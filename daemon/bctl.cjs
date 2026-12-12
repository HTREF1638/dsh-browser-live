#!/usr/bin/env node
'use strict';
/**
 * bctl —— 给 Agent 用的命令行遥控器
 *
 *   node bctl.cjs status
 *   node bctl.cjs goto <url|关键词>
 *   node bctl.cjs click-sel "#login"
 *   node bctl.cjs click-text "登录"
 *   node bctl.cjs click 120 300            # 视口 CSS 像素坐标
 *   node bctl.cjs type "你好"
 *   node bctl.cjs key Enter
 *   node bctl.cjs scroll 600
 *   node bctl.cjs eval "document.title"
 *   node bctl.cjs text [limit]
 *   node bctl.cjs shot out.jpg [--viewport]
 *   node bctl.cjs back | forward | reload
 *   node bctl.cjs wait 800
 *   node bctl.cjs resize 412 860
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = Number(process.env.BROWSERD_PORT || 41777);
const HOST = '127.0.0.1';

/** /api/* 需要 token：环境变量优先，其次读宿主侧 0600 的 token 文件 */
function readToken() {
  const env = (process.env.BROWSERD_TOKEN || '').trim();
  if (env) return env;
  for (const f of [process.env.BROWSERD_TOKEN_FILE, '/root/browser-live/token', path.join(os.tmpdir(), 'browserd.token')]) {
    if (!f) continue;
    try {
      const t = fs.readFileSync(f, 'utf8').trim();
      if (t) return t;
    } catch { /* next */ }
  }
  return '';
}
const TOKEN = readToken();

function call(payload, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      { host: HOST, port: PORT, path: '/api/cmd', method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
        } },
      (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let obj; try { obj = JSON.parse(text); } catch { return reject(new Error(`服务返回非 JSON: ${text.slice(0, 200)}`)); }
          if (res.statusCode === 403) return reject(new Error('鉴权失败：读不到 token（/root/browser-live/token）或 token 不匹配'));
          if (!obj.ok) return reject(new Error(obj.error || '指令失败'));
          resolve(obj);
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED'
      ? `browserd 未运行（127.0.0.1:${PORT}）。先执行：bash start.sh`
      : e.message)));
    req.end(body);
  });
}

const [cmd, ...rest] = process.argv.slice(2);

function num(v, name) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} 需要数字，收到：${v}`);
  return n;
}

(async () => {
  try {
    switch (cmd) {
      case 'status': {
        const s = await call({ cmd: 'status' });
        console.log(JSON.stringify(s, null, 2));
        break;
      }
      case 'goto':
      case 'open': {
        console.log(JSON.stringify(await call({ cmd: 'goto', url: rest.join(' ') })));
        break;
      }
      case 'back': case 'forward': case 'reload': {
        console.log(JSON.stringify(await call({ cmd })));
        break;
      }
      case 'click': {
        if (rest.length < 2) throw new Error('用法：click <x> <y>');
        console.log(JSON.stringify(await call({ cmd: 'click', x: num(rest[0], 'x'), y: num(rest[1], 'y') })));
        break;
      }
      case 'click-sel': case 'clickSel': {
        console.log(JSON.stringify(await call({ cmd: 'clickSel', selector: rest.join(' ') })));
        break;
      }
      case 'click-text': case 'clickText': {
        console.log(JSON.stringify(await call({ cmd: 'clickText', text: rest.join(' ') })));
        break;
      }
      case 'type': {
        console.log(JSON.stringify(await call({ cmd: 'type', text: rest.join(' ') })));
        break;
      }
      case 'key': {
        console.log(JSON.stringify(await call({ cmd: 'key', name: rest[0] })));
        break;
      }
      case 'scroll': {
        console.log(JSON.stringify(await call({ cmd: 'scroll', dy: num(rest[0] || 500, 'dy') })));
        break;
      }
      case 'eval': {
        const r = await call({ cmd: 'eval', expression: rest.join(' ') });
        const v = r.value;
        console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
        break;
      }
      case 'snapshot': {
        const r = await call({ cmd: 'snapshot', limit: num(rest[0] || 120, 'limit') });
        console.log(`snapId=${r.snapId} 共 ${r.count} 个可交互元素`);
        for (const e of r.elements) {
          console.log(`  ${e.ref.padEnd(10)} ${e.tag.padEnd(7)} ${String(e.type || '').padEnd(8)} ${e.text.slice(0, 48)}`);
        }
        break;
      }
      case 'click-ref': case 'clickRef': {
        console.log(JSON.stringify(await call({ cmd: 'clickRef', ref: rest[0] })));
        break;
      }
      case 'done': case 'human-done': {
        console.log(JSON.stringify(await call({ cmd: 'human_done' })));
        break;
      }
      case 'tabs': {
        console.log(JSON.stringify(await call({ cmd: 'tabs' }), null, 2));
        break;
      }
      case 'tab': {
        console.log(JSON.stringify(await call({ cmd: 'tab', to: rest[0] || 'primary' })));
        break;
      }
      case 'text': {
        const r = await call({ cmd: 'text', limit: num(rest[0] || 8000, 'limit') });
        console.log(r.text);
        break;
      }
      case 'title': {
        console.log(JSON.stringify(await call({ cmd: 'title' })));
        break;
      }
      case 'wait': {
        console.log(JSON.stringify(await call({ cmd: 'wait', ms: num(rest[0] || 500, 'ms') })));
        break;
      }
      case 'resize': {
        console.log(JSON.stringify(await call({ cmd: 'resize', w: num(rest[0], 'w'), h: num(rest[1], 'h') })));
        break;
      }
      case 'shot': {
        // 截图只能落在 daemon 的 BROWSERD_SHOTS 目录里：这里只传文件名，
        // 由 daemon 决定实际路径并回显（避免越界写入）。
        const given = rest.find((a) => !a.startsWith('--'));
        const name = given ? path.basename(given) : `shot-${Date.now()}.jpg`;
        const full = !rest.includes('--viewport');
        const r = await call({ cmd: 'shot', out: name, full });
        console.log(JSON.stringify(r));
        break;
      }
      default:
        console.log(`bctl — 内置浏览器遥控器

  status                      浏览器状态（URL / 视口 / 连接数）
  goto <url|关键词>            打开网址或直接搜索
  back | forward | reload     历史与刷新
  click <x> <y>               视口 CSS 像素坐标点击
  click-sel "<CSS>"           按选择器点击
  click-text "文字"            按可见文字点击
  type "文字"                 输入文本（中文可直接用）
  key Enter|Backspace|...     特殊键
  scroll <dy>                 滚动，正数向下
  eval "<JS>"                 执行 JS 并返回值
  snapshot [limit]            列出可交互元素（带 ref）
  click-ref <ref>             按 ref 点击
  done                        标记「我完成了」（通知 Agent）
  tabs | tab <primary|popup|close>  多标签
  text [limit]                页面正文
  shot [name.jpg] [--viewport] 截图到 BROWSERD_SHOTS 目录（默认整屏高清）
  resize <w> <h>              改视口
  wait <ms>                   等待

实时画面：http://127.0.0.1:${PORT}/`);
    }
  } catch (e) {
    console.error('✗ ' + e.message);
    process.exit(1);
  }
})();
