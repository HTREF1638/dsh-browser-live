#!/usr/bin/env node
'use strict';
/**
 * browserd —— 共享 Chromium 与实时可视浏览器服务
 *
 * 一个进程同时提供两件事：
 *   1) 供用户查看与操作：http://127.0.0.1:PORT/ 提供实时画面、地址栏与输入转发
 *   2) 供 Agent 调用：POST /api/cmd 提供一组原子指令（goto/click/type/eval/shot…）
 * 两侧操作同一个 Chromium 页面：用户的每次点击都会反映到 Agent 侧，Agent 的每次导航也会立即呈现给用户。
 *
 * 依赖：仅 Node 内置模块 + ws（从 dsh 的 node_modules 里找）。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');

/* ------------------------------------------------------------------ deps */
function loadWs() {
  const tries = [
    'ws',
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/ws',
    path.join(process.env.DSH_PREFIX || '/usr/local/lib/node_modules/@deepseek-ai/dsh', 'node_modules/ws'),
  ];
  for (const t of tries) {
    try { return require(t); } catch { /* next */ }
  }
  throw new Error('找不到 ws 模块（需要 /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/ws）');
}
const WebSocket = loadWs();

/* ---------------------------------------------------------------- config */
const CFG = {
  port: Number(process.env.BROWSERD_PORT || 41777),
  cdpPort: Number(process.env.BROWSERD_CDP_PORT || 9222),
  chrome:
    process.env.BROWSERD_CHROME ||
    '/root/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux-arm64/chrome-headless-shell',
  libs: process.env.BROWSERD_LIBS || '/root/browser-live/sysroot/usr/lib/aarch64-linux-gnu',
  profile: process.env.BROWSERD_PROFILE || '/root/browser-live/profile',
  home: process.env.BROWSERD_HOME || 'https://cn.bing.com',
  vw: Number(process.env.BROWSERD_W || 412),
  vh: Number(process.env.BROWSERD_H || 860),
  dpr: Number(process.env.BROWSERD_DPR || 2),
  quality: Number(process.env.BROWSERD_QUALITY || 72),
  pidFile: '/root/browser-live/browserd.pid',
  shotDir: process.env.BROWSERD_SHOTS || path.join(os.tmpdir(), 'browserd-shots'),
  tokenFile: process.env.BROWSERD_TOKEN_FILE || '/root/browser-live/token',
  allowFile: process.env.BROWSERD_ALLOW_FILE === '1',
  allowEval: process.env.BROWSERD_ALLOW_EVAL === '1',
  allowOrigins: (process.env.BROWSERD_ALLOW_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean),
};

const LOG = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ---------------------------------------------------------------- 鉴权 */
/* 127.0.0.1 在 Android 上是全设备共享的：任何本机进程都能打这个端口。
   因此 /api/* 一律要 token（token 落在宿主侧 0600 文件里，容器外读不到）；
   面板页面则用「打开时注入的一次性 view secret」连 WebSocket，
   使任意网页无法凭 Origin 直连 WS（跨域读不到页面正文里的 secret）。 */
let API_TOKEN = (process.env.BROWSERD_TOKEN || '').trim();
const VIEW_SECRET_FILE = process.env.BROWSERD_VIEW_SECRET_FILE
  || path.join(path.dirname(CFG.tokenFile || '/root/browser-live/token'), 'view-secret');

/** 面板凭证：落盘复用，daemon 重启后已经打开的面板仍能重连（否则每次重启都要手动刷） */
function ensureViewSecret() {
  const env = (process.env.BROWSERD_VIEW_SECRET || '').trim();
  if (env) return env;
  try {
    const t = fs.readFileSync(VIEW_SECRET_FILE, 'utf8').trim();
    if (t) return t;
  } catch { /* ignore */ }
  const v = crypto.randomBytes(18).toString('base64url');
  try {
    fs.mkdirSync(path.dirname(VIEW_SECRET_FILE), { recursive: true });
    fs.writeFileSync(VIEW_SECRET_FILE, v, { mode: 0o600 });
    fs.chmodSync(VIEW_SECRET_FILE, 0o600);
  } catch (e) { LOG('view-secret 落盘失败（仅内存生效）:', e.message); }
  return v;
}
const VIEW_SECRET = ensureViewSecret();

function ensureToken() {
  if (API_TOKEN) return API_TOKEN;
  try {
    if (fs.existsSync(CFG.tokenFile)) {
      const t = fs.readFileSync(CFG.tokenFile, 'utf8').trim();
      if (t) { API_TOKEN = t; return API_TOKEN; }
    }
  } catch { /* ignore */ }
  API_TOKEN = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(CFG.tokenFile), { recursive: true });
    fs.writeFileSync(CFG.tokenFile, API_TOKEN, { mode: 0o600 });
    fs.chmodSync(CFG.tokenFile, 0o600);
  } catch (e) {
    LOG('token 落盘失败（仅内存生效）:', e.message);
  }
  return API_TOKEN;
}

const timingEq = (a, b) => {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && ab.length > 0 && crypto.timingSafeEqual(ab, bb);
};

const selfOrigins = () => [
  `http://127.0.0.1:${CFG.port}`, `http://localhost:${CFG.port}`,
  `https://127.0.0.1:${CFG.port}`, `https://localhost:${CFG.port}`,
].concat(CFG.allowOrigins);

/** 无 Origin = 本机非浏览器客户端（CLI / node / MCP 子进程） */
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return selfOrigins().includes(origin);
}

function apiAuthed(req, url) {
  if (!API_TOKEN) return false;
  const raw = String(req.headers.authorization || '');
  const bearer = raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';
  const supplied = bearer || String(req.headers['x-browserd-token'] || '') || String(url.searchParams.get('token') || '');
  return supplied.length > 0 && timingEq(supplied, API_TOKEN);
}

function viewAuthed(url) {
  const t = String(url.searchParams.get('t') || '');
  if (!t) return false;
  if (API_TOKEN && timingEq(t, API_TOKEN)) return true;
  return timingEq(t, VIEW_SECRET);
}

/* ------------------------------------------------------------------- CDP */
class CDP {
  constructor(url) {
    this.url = url;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      this.ws.on('open', () => resolve(this));
      this.ws.on('error', reject);
      this.ws.on('close', () => {
        this.closed = true;
        for (const [, p] of this.pending) p.reject(new Error('CDP closed'));
        this.pending.clear();
      });
      this.ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method) {
          const set = this.listeners.get(msg.method);
          if (set) for (const cb of set) { try { cb(msg.params); } catch (e) { LOG('listener', msg.method, e.message); } }
        }
      });
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('CDP closed'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(cb);
    return () => this.listeners.get(method).delete(cb);
  }
  once(method, timeoutMs = 20000) {
    return new Promise((resolve) => {
      const off = this.on(method, (p) => { off(); resolve(p); });
      if (timeoutMs > 0) setTimeout(() => { off(); resolve(null); }, timeoutMs);
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

/* ------------------------------------------------------------ http utils */
const get = (url, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* -------------------------------------------------------------- browser */
const state = {
  chromePid: null,
  cdp: null,
  targetId: null,
  vw: CFG.vw,
  vh: CFG.vh,
  dpr: CFG.dpr,
  frame: null,        // Buffer jpeg
  frameSeq: 0,
  frameAt: 0,
  url: 'about:blank',
  title: '',
  loading: false,
  lastError: null,
  lastDialog: null,
  humanDoneAt: 0,
  tabRole: 'primary',
  lastUrl: null,
  startedAt: Date.now(),
};

const clients = new Set();       // live-view websockets
const connSeq = new Map();       // ws -> 连接序号（最新连接的页面拥有视口尺寸的主导权）
let lastConnSeq = 0;

function broadcastMeta() {
  const meta = JSON.stringify({
    t: 'meta',
    url: state.url,
    title: state.title,
    vw: state.vw,
    vh: state.vh,
    loading: state.loading,
    clients: clients.size,
  });
  for (const ws of clients) { try { ws.send(meta); } catch { /* ignore */ } }
}

function broadcastFrame(buf) {
  for (const ws of clients) {
    try { ws.send(buf, { binary: true }); } catch { /* ignore */ }
  }
}

/* --------------------------------------------------------- chrome launch */
async function probeCdp() {
  try {
    const r = await get(`http://127.0.0.1:${CFG.cdpPort}/json/version`, 1500);
    if (r.status !== 200) return null;
    return JSON.parse(r.body);
  } catch { return null; }
}

async function launchChrome() {
  const existing = await probeCdp();
  if (existing) { LOG('复用已有 Chromium', existing.Browser); return; }

  if (!fs.existsSync(CFG.chrome)) throw new Error(`Chromium 不存在：${CFG.chrome}`);
  fs.mkdirSync(CFG.profile, { recursive: true });
  const args = [
    '--headless',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    `--remote-debugging-port=${CFG.cdpPort}`,
    `--remote-allow-origins=http://127.0.0.1:${CFG.port}`,
    `--user-data-dir=${CFG.profile}`,
    `--window-size=${CFG.vw},${CFG.vh}`,
    '--lang=zh-CN',
    'about:blank',
  ];
  const env = { ...process.env };
  env.LD_LIBRARY_PATH = [CFG.libs, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  env.HOME = CFG.profile;
  env.FONTCONFIG_FILE = process.env.FONTCONFIG_FILE || '/root/browser-live/fonts.conf';
  env.FONTCONFIG_PATH = process.env.FONTCONFIG_PATH || '/root/browser-live';
  env.XDG_CACHE_HOME = '/root/browser-live/fontcache';
  env.TZ = env.TZ || 'Asia/Shanghai';
  env.LANG = 'zh_CN.UTF-8';
  env.LANGUAGE = 'zh_CN';

  const child = spawn(CFG.chrome, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: false });
  state.chromePid = child.pid;
  const tail = [];
  const capture = (buf) => {
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 60) tail.shift();
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('exit', (code, sig) => {
    LOG(`Chromium 退出 code=${code} sig=${sig}`);
    LOG('Chromium 最后输出:\n' + tail.slice(-12).join('\n'));
    state.chromePid = null;
  });

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const v = await probeCdp();
    if (v) { LOG('Chromium 就绪', v.Browser); return; }
    await sleep(250);
  }
  throw new Error(`Chromium 启动超时\n${tail.slice(-8).join('')}`);
}

async function pageTarget() {
  const r = await get(`http://127.0.0.1:${CFG.cdpPort}/json/list`);
  const list = JSON.parse(r.body || '[]');
  const page = list.find((t) => t.type === 'page');
  if (page) return page;
  // 新建一个空白页（新版 Chromium 要求 PUT）
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: CFG.cdpPort, path: '/json/new?about:blank', method: 'PUT' },
      (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.end();
  });
  const r2 = await get(`http://127.0.0.1:${CFG.cdpPort}/json/list`);
  return JSON.parse(r2.body || '[]').find((t) => t.type === 'page');
}

/* ---------------------------------------------------------- 标签与弹窗 */
/* Chrome 自己创建的 popup 会保留 opener 关系（OAuth 回调依赖它），所以我们不去拦 window.open，
   只把「视图」切到新标签上；popup 关闭后自动切回原页。 */
const tabs = { primary: null, popup: null };
let popupWatcher = null;

function stopScreencast(entry) {
  if (!entry || !entry.cdp || entry.cdp.closed) return;
  entry.cdp.send('Page.stopScreencast', {}).catch(() => {});
}

function bindTarget(target, role) {
  return (async () => {
    const cdp = await new CDP(target.webSocketDebuggerUrl).ready;
    const entry = { targetId: target.id, cdp, role, url: target.url || '' };

    cdp.on('Page.screencastFrame', (p) => {
      if (state.cdp === cdp) {
        state.frame = Buffer.from(p.data, 'base64');
        state.frameSeq++;
        state.frameAt = Date.now();
        broadcastFrame(state.frame);
      }
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    });
    cdp.on('Page.frameNavigated', (p) => {
      if (!p.frame || p.frame.parentId) return;
      entry.url = p.frame.url;
      if (state.cdp === cdp) { state.url = p.frame.url; broadcastMeta(); }
    });
    cdp.on('Page.loadEventFired', () => {
      if (state.cdp !== cdp) return;
      state.loading = false;
      broadcastMeta();
    });
    cdp.on('Page.windowOpen', (p) => {
      if (role !== 'popup') openPopup(p || {});
    });
    cdp.on('Page.javascriptDialogOpening', (p) => {
      state.lastDialog = { type: p.type, message: String(p.message || '').slice(0, 300), at: Date.now() };
      LOG('dialog:', p.type, p.message);
      cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => {});
    return entry;
  })();
}

async function switchTo(entry) {
  if (!entry || !entry.cdp || entry.cdp.closed) throw new Error('标签不可用');
  const prev = state.cdp;
  state.cdp = entry.cdp;
  state.targetId = entry.targetId;
  state.tabRole = entry.role;
  if (prev && prev !== entry.cdp) stopScreencast({ cdp: prev });
  await applyViewport(state.vw, state.vh, state.dpr);
  await entry.cdp.send('Page.startScreencast', {
    format: 'jpeg', quality: CFG.quality, maxWidth: 0, maxHeight: 0, everyNthFrame: 1,
  }).catch(() => {});
  await refreshMeta().catch(() => {});
  await seedFrame();
  broadcastMeta();
  LOG('切换视图 →', entry.role, entry.targetId);
  return entry;
}

/** 页面自己开了新窗口：Chrome 已经建好 target，这里只负责接住并切过去 */
async function openPopup(info) {
  if (tabs.popup) return;
  LOG('window.open 被调用：', JSON.stringify({ url: String(info.url || '').slice(0, 120), name: info.windowName || '' }));
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const list = JSON.parse((await get(`http://127.0.0.1:${CFG.cdpPort}/json/list`)).body || '[]');
      const cand = list.find((t) => t.type === 'page' && t.id !== tabs.primary.targetId && !String(t.url || '').startsWith('devtools://'));
      if (cand) {
        const entry = await bindTarget(cand, 'popup');
        tabs.popup = entry;
        await switchTo(entry);
        startPopupWatcher();
        return entry;
      }
    } catch { /* 下一轮 */ }
    await sleep(250);
  }
  LOG('window.open：没有等到新标签，保持当前页');
  return null;
}

function startPopupWatcher() {
  if (popupWatcher) return;
  popupWatcher = setInterval(async () => {
    if (!tabs.popup) { clearInterval(popupWatcher); popupWatcher = null; return; }
    try {
      const list = JSON.parse((await get(`http://127.0.0.1:${CFG.cdpPort}/json/list`)).body || '[]');
      const still = list.some((t) => t.id === tabs.popup.targetId);
      if (!still) {
        LOG('popup 已关闭，切回主标签');
        const dead = tabs.popup;
        tabs.popup = null;
        try { dead.cdp.close(); } catch { /* ignore */ }
        await switchTo(tabs.primary);
      }
    } catch { /* 忽略单次失败 */ }
  }, 1000);
  popupWatcher.unref?.();
}

async function attach() {
  const target = await pageTarget();
  if (!target) throw new Error('没有可用的页面 target');
  const entry = await bindTarget(target, 'primary');
  tabs.primary = entry;
  await switchTo(entry);
  LOG('已接管页面', target.id);
}

async function seedFrame() {
  try {
    const shot = await state.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: CFG.quality });
    state.frame = Buffer.from(shot.data, 'base64');
    state.frameAt = Date.now();
  } catch { /* ignore */ }
}

async function applyViewport(w, h, dpr) {
  const width = Math.max(240, Math.min(1600, Math.round(w)));
  const height = Math.max(120, Math.min(3000, Math.round(h)));
  if (width === state.vw && height === state.vh && dpr === state.dpr) return;
  state.vw = width; state.vh = height; state.dpr = dpr;
  await state.cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: dpr, mobile: false, screenWidth: width, screenHeight: height,
  });
  broadcastMeta();
  LOG(`视口 ${width}x${height} @${dpr}x`);
}

async function refreshMeta() {
  try {
    const r = await state.cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify({u:location.href,t:document.title})',
      returnByValue: true,
    });
    const v = JSON.parse(r.result.value || '{}');
    const nu = v.u || state.url;
    const nt = String(v.t ?? '');
    if (nu !== state.url || nt !== state.title) {
      state.url = nu;
      state.title = nt;
      broadcastMeta();
    }
  } catch { /* ignore */ }
}
setInterval(refreshMeta, 1500).unref?.();

/* ------------------------------------------------------------- actions */
const KEYMAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

async function mouse(type, x, y, extra = {}) {
  await state.cdp.send('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y),
    button: extra.button ?? 'left',
    buttons: extra.buttons ?? 0,
    clickCount: extra.clickCount ?? 0,
    ...extra.more,
  });
}

async function click(x, y) {
  await mouse('mouseMoved', x, y, { button: 'none', buttons: 0 });
  await mouse('mousePressed', x, y, { buttons: 1, clickCount: 1 });
  await sleep(18);
  await mouse('mouseReleased', x, y, { buttons: 0, clickCount: 1 });
}

async function key(name) {
  const k = KEYMAP[name] || KEYMAP[name?.[0]?.toUpperCase() + name?.slice?.(1)] || null;
  if (!k) throw new Error(`未知键名：${name}`);
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  if (k.text) {
    await state.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: k.text, unmodifiedText: k.text });
  } else {
    await state.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  }
  await state.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function typeText(text) {
  if (!text) return;
  await state.cdp.send('Input.insertText', { text });
}

const ALLOWED_SCHEMES = new Set(['http', 'https', 'about']);

async function nav(url) {
  let target = String(url || '').trim();
  if (!target) throw new Error('空 URL');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    target = /^[\w-]+(\.[\w-]+)+/.test(target) || target.includes('://') ? `https://${target}` : `https://www.bing.com/search?q=${encodeURIComponent(target)}`;
  }
  // 只判断「像不像 URL」会让 javascript: / file: / data: 全部通过，
  // 等于给出一个本地文件读取 + 任意脚本执行通道。
  const scheme = target.slice(0, target.indexOf(':')).toLowerCase();
  if (!ALLOWED_SCHEMES.has(scheme) && !(scheme === 'file' && CFG.allowFile)) {
    throw new Error(`不允许的协议：${scheme}:（仅 http/https/about:blank；需要 file:// 时置 BROWSERD_ALLOW_FILE=1）`);
  }
  state.loading = true;
  state.lastUrl = target;
  broadcastMeta();
  // 先挂监听再导航：缓存命中/空白页会在注册前就发完 loadEventFired，变成白等满 20 秒。
  const loadedP = state.cdp.once('Page.loadEventFired', 20000);
  try {
    // 网络抖动时 CDP 的 Page.navigate 本身也可能超时；不能因此把整个工具调用判死
    await state.cdp.send('Page.navigate', { url: target }, 15000);
  } catch (e) {
    LOG('导航指令未在 15s 内返回：', e.message);
    await state.cdp.send('Page.stopLoading', {}).catch(() => {});
  }
  const loaded = await Promise.race([loadedP, sleep(20000)]);
  state.loading = false;
  await sleep(loaded ? 300 : 900);
  await refreshMeta();
  return state.url;
}

async function evaluate(expression) {
  const r = await state.cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

async function clickSelector(selector) {
  const box = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({block:'center', inline:'center'});
    const r = el.getBoundingClientRect();
    return {x: r.left + r.width/2, y: r.top + r.height/2, w: r.width, h: r.height};
  })()`);
  if (!box) throw new Error(`找不到元素：${selector}`);
  await click(box.x, box.y);
  return box;
}

async function clickText(text) {
  const box = await evaluate(`(() => {
    const wanted = ${JSON.stringify(text)}.trim();
    const cands = [...document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],[onclick],label,li,span,div')];
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    let hit = cands.find((el) => norm(el.innerText) === wanted || norm(el.value) === wanted);
    if (!hit) hit = cands.find((el) => { const t = norm(el.innerText) || norm(el.value); return t && t.includes(wanted) && t.length <= wanted.length + 30; });
    if (!hit) return null;
    hit.scrollIntoView({block:'center', inline:'center'});
    const r = hit.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {x: r.left + r.width/2, y: r.top + r.height/2, tag: hit.tagName, text: norm(hit.innerText || hit.value).slice(0, 120)};
  })()`);
  if (!box) throw new Error(`找不到文字元素：${text}`);
  await click(box.x, box.y);
  return box;
}

async function scrollBy(dy) {
  await state.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: Math.round(state.vw / 2), y: Math.round(state.vh / 2),
    deltaX: 0, deltaY: dy, button: 'none', buttons: 0,
  });
}

/** 生成可交互元素清单（带稳定 ref），供 Agent 按 ref 精确点击 */
async function snapshot(limit = 120) {
  const snapId = crypto.randomBytes(3).toString('hex');
  const list = await evaluate(`(() => {
    const sel = 'a,button,input,textarea,select,[role=button],[role=link],[contenteditable="true"]';
    const out = [];
    let i = 0;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.bottom < -2000 || r.top > (window.innerHeight + 4000)) continue;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
      const ref = '${snapId}-' + (++i);
      el.setAttribute('data-dshbl-ref', ref);
      out.push({
        ref,
        tag: el.tagName.toLowerCase(),
        type: el.type || null,
        text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
                .replace(/\\s+/g, ' ').trim().slice(0, 80),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        disabled: !!el.disabled,
      });
      if (out.length >= ${limit}) break;
    }
    return out;
  })()`);
  return { snapId, count: list.length, elements: list };
}

async function clickRef(ref) {
  if (!ref) throw new Error('缺少 ref');
  const info = await evaluate(`(() => {
    const el = document.querySelector('[data-dshbl-ref="${String(ref).replace(/"/g, '')}"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase(),
             text: (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60) };
  })()`);
  if (!info) throw new Error(`找不到 ref：${ref}（页面可能已变化，重新 snapshot 一次）`);
  await click(info.x, info.y);
  return info;
}

async function pageText(limit = 8000) {
  return evaluate(`document.body ? document.body.innerText.slice(0, ${limit}) : ''`);
}

async function shotFull() {
  // 刚发生的滚动/点击可能还没完成合成，直接截会拿到一张白帧
  await sleep(160);
  const r = await state.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, captureBeyondViewport: false });
  return Buffer.from(r.data, 'base64');
}

/** 取一帧“足够新”的画面：帧太旧就等片头更新，避免返回滚动前/白屏的旧帧 */
async function freshFrame(maxWaitMs = 500) {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    if (state.frame && Date.now() - state.frameAt < 250) return state.frame;
    await sleep(60);
  }
  return state.frame;
}

/* ---------------------------------------------------------- watchdog */
let restarting = false;
let crashTimes = [];
async function watchdog() {
  if (restarting) return;
  if (state.chromePid && state.cdp && !state.cdp.closed) return;
  restarting = true;
  try {
    crashTimes = crashTimes.filter((t) => Date.now() - t < 60000);
    crashTimes.push(Date.now());
    if (crashTimes.length > 4) {
      LOG('Chromium 一分钟内崩溃 4 次，暂停自愈 30 秒');
      await sleep(30000);
      crashTimes = [];
      restarting = false;
      return;
    }
    LOG('看门狗：重建浏览器');
    state.cdp = null;
    try { state.chromePid && process.kill(state.chromePid, 'SIGKILL'); } catch { /* ignore */ }
    state.chromePid = null;
    await sleep(500);
    await launchChrome();
    await attach();
    await seedFrame();
    if (state.lastUrl && /^https?:/i.test(state.lastUrl)) {
      await nav(state.lastUrl).catch(() => {});
      LOG('看门狗：已回到', state.lastUrl);
    }
    LOG('看门狗：已恢复');
  } catch (e) {
    LOG('看门狗失败', e.message);
  } finally {
    restarting = false;
  }
}
setInterval(watchdog, 5000).unref?.();

/* --------------------------------------------------------------- server */
const LIVE_HTML = fs.readFileSync(path.join(__dirname, 'live.html'), 'utf8')
  .replace('__BROWSERD_VIEW_SECRET__', VIEW_SECRET);

function forbidden(res) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end('forbidden');
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function handleCmd(body) {
  const { cmd } = body;
  switch (cmd) {
    case 'goto': return { url: await nav(body.url) };
    case 'back': await evaluate('history.back()'); await sleep(600); await refreshMeta(); return { url: state.url };
    case 'forward': await evaluate('history.forward()'); await sleep(600); await refreshMeta(); return { url: state.url };
    case 'reload': await state.cdp.send('Page.reload', { ignoreCache: !!body.hard }); await sleep(900); await refreshMeta(); return { url: state.url };
    case 'click': await click(Number(body.x), Number(body.y)); return { ok: true, x: body.x, y: body.y };
    case 'clickSel': return { ok: true, ...(await clickSelector(body.selector)) };
    case 'clickText': return { ok: true, ...(await clickText(body.text)) };
    case 'type': await typeText(body.text ?? ''); return { ok: true, chars: (body.text || '').length };
    case 'key': await key(body.name || body.key); return { ok: true };
    case 'scroll': await scrollBy(Number(body.dy || 500)); return { ok: true, dy: body.dy };
    case 'eval':
      if (!CFG.allowEval) throw new Error('eval 已禁用（需要时置 BROWSERD_ALLOW_EVAL=1）');
      return { value: await evaluate(body.expression) };
    case 'text': return { text: await pageText(Number(body.limit || 8000)) };
    case 'title': return { title: await evaluate('document.title'), url: await evaluate('location.href') };
    case 'resize': await applyViewport(Number(body.w), Number(body.h), Number(body.dpr || state.dpr)); return { vw: state.vw, vh: state.vh };
    case 'wait': await sleep(Number(body.ms || 500)); return { ok: true };
    case 'shot': {
      const buf = body.full === false ? await freshFrame() : await shotFull();
      if (body.out) {
        // 原来 body.out 直接进 writeFileSync，等于给调用方一个任意路径写入原语
        const dir = path.resolve(CFG.shotDir);
        const raw = String(body.out);
        const out = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(dir, raw);
        if (out !== dir && !out.startsWith(dir + path.sep)) {
          throw new Error(`shot: out 必须位于 ${dir} 之内`);
        }
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, buf);
        return { path: out, bytes: buf.length, vw: state.vw, vh: state.vh, dpr: state.dpr };
      }
      return { base64: buf.toString('base64'), bytes: buf.length, vw: state.vw, vh: state.vh, dpr: state.dpr };
    }
    case 'snapshot': return snapshot(Number(body.limit || 120));
    case 'clickRef': return clickRef(body.ref);
    case 'human_done': state.humanDoneAt = Date.now(); broadcastMeta(); return { at: state.humanDoneAt };
    case 'tabs': return {
      active: state.tabRole,
      primary: tabs.primary ? { id: tabs.primary.targetId, url: tabs.primary.url } : null,
      popup: tabs.popup ? { id: tabs.popup.targetId, url: tabs.popup.url } : null,
    };
    case 'tab': {
      const where = String(body.to || 'primary');
      if (where === 'primary') {
        if (!tabs.primary) throw new Error('没有主标签');
        await switchTo(tabs.primary);
        return { active: 'primary', url: state.url };
      }
      if (where === 'popup') {
        if (!tabs.popup) throw new Error('当前没有弹窗标签');
        await switchTo(tabs.popup);
        return { active: 'popup', url: state.url };
      }
      if (where === 'close') {
        if (!tabs.popup) throw new Error('当前没有弹窗标签');
        try { await tabs.popup.cdp.send('Page.close', {}); } catch { /* ignore */ }
        return { closing: tabs.popup.targetId };
      }
      throw new Error(`未知目标：${where}`);
    }
    case 'status': return status();
    case 'ping': return { pong: true };
    default: throw new Error(`未知指令：${cmd}`);
  }
}

function status() {
  return {
    url: state.url, title: state.title, loading: state.loading,
    vw: state.vw, vh: state.vh, dpr: state.dpr,
    frameSeq: state.frameSeq, frameAgeMs: Date.now() - state.frameAt,
    clients: clients.size, chromePid: state.chromePid, targetId: state.targetId,
    uptimeS: Math.round((Date.now() - state.startedAt) / 1000), lastError: state.lastError,
    lastDialog: state.lastDialog || null,
    humanDoneAt: state.humanDoneAt || 0,
    tab: { active: state.tabRole, hasPopup: !!tabs.popup },
    auth: { api: !!API_TOKEN, allowEval: CFG.allowEval, allowFile: CFG.allowFile },
    viewUrl: `http://127.0.0.1:${CFG.port}/`,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${CFG.port}`);
  const p = url.pathname;

  if (p === '/' || p === '/index.html') {
    if (!originOk(req)) return forbidden(res);
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:",
      'x-content-type-options': 'nosniff',
    });
    return res.end(LIVE_HTML);
  }
  if (p === '/health') return json(res, 200, { ok: true });   // 不再泄漏 url/title
  if (p.startsWith('/api/') && !apiAuthed(req, url)) return forbidden(res);
  if (p === '/api/state') return json(res, 200, status());
  if (p === '/api/shot.jpg') {
    const buf = state.frame || Buffer.alloc(0);
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'no-store' });
    return res.end(buf);
  }
  if (p === '/api/cmd' && req.method === 'POST') {
    const parts = [];
    let bytes = 0;
    req.on('data', (d) => {
      bytes += d.length;
      if (bytes > 1024 * 1024) { req.destroy(); return; }   // 1 MiB 上限
      parts.push(d);
    });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
      try { json(res, 200, { ok: true, ...(await handleCmd(body)) }); }
      catch (e) { json(res, 500, { ok: false, error: e.message }); }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 2 * 1024 * 1024,
  // WebSocket 不受同源策略保护：任意网页都能 new WebSocket('ws://127.0.0.1:41777/ws')。
  // 因此要求面板凭证 ?t=<view secret>（页面正文里的 secret 跨域读不到）。
  verifyClient: (info, done) => {
    const u = new URL(info.req.url, `http://127.0.0.1:${CFG.port}`);
    if (!originOk(info.req)) { LOG('拒绝来源不符的 WS：', info.req.headers.origin); return done(false, 403, 'forbidden origin'); }
    if (!viewAuthed(u)) { LOG('拒绝缺少面板凭证的 WS 连接'); return done(false, 401, 'unauthorized'); }
    return done(true);
  },
});

wss.on('connection', (ws) => {
  clients.add(ws);
  const mySeq = ++lastConnSeq;
  connSeq.set(ws, mySeq);
  ws.send(JSON.stringify({ t: 'meta', url: state.url, title: state.title, vw: state.vw, vh: state.vh, loading: state.loading, clients: clients.size }));
  if (state.frame) ws.send(state.frame, { binary: true });
  broadcastMeta();

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    try {
      switch (m.t) {
        case 'click': await click(m.x * state.vw, m.y * state.vh); break;
        case 'move': await mouse('mouseMoved', m.x * state.vw, m.y * state.vh, { button: 'none', buttons: 0 }); break;
        case 'wheel': await scrollBy(m.dy); break;
        case 'key': await key(m.name); break;
        case 'text': await typeText(m.text); break;
        case 'goto': await nav(m.url); break;
        case 'back': await evaluate('history.back()'); break;
        case 'forward': await evaluate('history.forward()'); break;
        case 'reload': await state.cdp.send('Page.reload', {}); break;
        case 'human': state.humanDoneAt = Date.now(); broadcastMeta(); LOG('用户点击「我完成了」'); break;
        case 'resize': {
          // 只有最新连接的面板能改视口，避免旧页面（含僵尸连接）抢尺寸
          if (connSeq.get(ws) === lastConnSeq) await applyViewport(m.w, m.h, m.dpr || 2);
          break;
        }
        default: break;
      }
    } catch (e) { LOG('ws cmd 失败', m.t, e.message); }
  });
  ws.on('close', () => {
    clients.delete(ws);
    const wasNewest = connSeq.get(ws) === lastConnSeq;
    connSeq.delete(ws);
    if (wasNewest) lastConnSeq = Math.max(0, ...connSeq.values());
    broadcastMeta();
  });
  ws.on('error', () => { /* ignore */ });
});

/* ------------------------------------------------------------------ boot */
async function main() {
  ensureToken();
  try { fs.mkdirSync(CFG.shotDir, { recursive: true }); } catch { /* ignore */ }
  try { fs.mkdirSync('/root/browser-live', { recursive: true }); fs.writeFileSync(CFG.pidFile, String(process.pid)); } catch { /* ignore */ }

  // 端口占用检查（本进程重启时先探活）
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      LOG(`端口 ${CFG.port} 已被占用，可能已有实例在跑：http://127.0.0.1:${CFG.port}/`);
      process.exit(0);
    }
    LOG('server error', e.message);
    process.exit(1);
  });

  await new Promise((resolve) => server.listen(CFG.port, '127.0.0.1', resolve));
  LOG(`实时视图 http://127.0.0.1:${CFG.port}/`);

  await launchChrome();
  await attach();
  if (process.env.BROWSERD_NO_NAV !== '1') {
    await nav(process.env.BROWSERD_HOME_OVERRIDE || CFG.home).catch((e) => LOG('首页加载失败', e.message));
  }
  LOG('就绪');
}

process.on('uncaughtException', (e) => {
  state.lastError = e.message;
  LOG('uncaughtException', e.stack || e.message);
});
process.on('unhandledRejection', (e) => {
  state.lastError = String(e && e.message || e);
  LOG('unhandledRejection', state.lastError);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    LOG(`收到 ${sig}，退出`);
    try { if (state.chromePid) process.kill(state.chromePid, 'SIGTERM'); } catch { /* ignore */ }
    process.exit(0);
  });
}

main().catch((e) => { LOG('启动失败', e.message); process.exit(1); });
