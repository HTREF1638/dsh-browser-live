# dsh-browser-live

**DSH 原生插件：让 Agent 与用户共享同一个浏览器会话。**

左侧边缘一个竖标签 → 点开即为抽屉式实时浏览器：用户可触摸点击、滑动、键盘输入；Agent 通过 `browser_*` 工具导航、点击与填表。
两侧操作对象是**同一个 Chromium 实例**、同一页面、同一份 Cookie，因此「登录、扫码、短信验证码、滑块人机验证、支付确认」这类只能由用户完成的步骤，可以自然交接：

```
Agent: browser_open → 填账号密码 → 看到滑块 → 说明一句 → browser_wait_human
                                        ↓
                              用户在抽屉中完成滑块验证
                                        ↓
Agent: URL 变化，browser_wait_human 立即返回 → 继续执行后续步骤
```

```
┌──────────── 用户的浏览器（DSH Web GUI）────────────┐
│  [浏览器] ← 左侧竖标签                               │
│   ┌──────────── 抽屉 4:3 ────────────┐              │
│   │  ‹ › ⟳ [地址栏] 打开 ⌨ ⤢          │              │
│   │  ┌──────────────────────────┐    │  WebSocket   │
│   │  │   实时画面（JPEG 帧）      │◀───┼──────────┐   │
│   │  └──────────────────────────┘    │          │   │
│   └──────────────────────────────────┘          │   │
└─────────────────────────────────────────────────┼───┘
                                                  │
                             browserd（Node，零依赖）│
                          ┌───────────────────────┴────────┐
                          │  HTTP+WS  ·  CDP 客户端         │
                          └───────────────┬────────────────┘
                                          │ Chrome DevTools Protocol
                                   headless Chromium
                                          ▲
                    Agent 工具（MCP stdio）┘
```

## 为什么不用 iframe 直接开网页

目标站点普遍携带 `X-Frame-Options`，直接使用 iframe 会导致白屏，且 Agent 无法访问其 DOM。此处改用真实 Chromium：
由 `Page.startScreencast` 推送 JPEG 帧供用户查看，由 `Input.dispatchMouseEvent / dispatchKeyEvent / insertText` 将用户操作回放进渲染进程。
因此**不受同源策略限制**，并且用户与 Agent 共享同一个会话。

## 组成

| 路径 | 作用 |
|---|---|
| `lib/index.js` | 宿主半侧：自启 daemon + 挂载 MCP stdio 客户端 |
| `lib/server.cjs` | MCP 服务端：`browser_*` 工具 → daemon HTTP API |
| `lib/client.js` | 浏览器半侧：左侧竖标签 + 抽屉 iframe（手写 bundle，无构建） |
| `daemon/browserd.cjs` | 共享 Chromium + 实时视图服务（除 `ws` 外无第三方依赖） |
| `daemon/live.html` | 面板页面：工具栏 / 画布 / 键盘 / 拖拽滚动 |
| `daemon/bctl.cjs` | 命令行遥控器（Agent 侧备用通道） |
| `daemon/start.sh` `daemon/keeper.sh` | 启动与自愈守护 |

## 安装

前提：DSH（`dsh web`）已装好，Node ≥ 22，本机有可用的 Chromium（或 `chrome-headless-shell`）。

```bash
# 1) 把仓库放到一个固定位置，例如 ~/dsh-browser-live
# 2) 让插件能解析 DSH 依赖（DSH 的 node_modules 路径按实际安装调整）
ln -sfn "$(dirname "$(command -v dsh)")/../lib/node_modules/@deepseek-ai/dsh/node_modules" \
        ~/dsh-browser-live/node_modules

# 3) 登记到 profile（$DSH_HOME 默认 ~/.dsh）
bash scripts/install.sh                     # 幂等；会自动备份 profile
bash scripts/install.sh --profile web       # 指定 profile

# 4) 重启 DSH 并刷新 Web GUI 页面
```

`scripts/install.sh` 会做四件事：建立包软链、把 `dsh-browser-live` 写进 profile 的
`dependencies` 与 `dsh.profile.bundles`（先备份原文件）、建 profile 侧软链、用
`dsh --profile <name> --dump-config` 做**不启动**的组合校验。

卸载：

```bash
bash scripts/uninstall.sh
# 然后重启 DSH + 刷新页面
```

## 面板怎么用

| 控件 | 作用 |
|---|---|
| 地址栏 | 网址或搜索词，回车即达 |
| `‹` `›` `⟳` | 后退 / 前进 / 刷新 |
| 点画面 | 等于在网页上点一下 |
| 上下划 | 滚动 |
| `⌨` | 唤起软键盘往网页里打字（中文输入法可用，回车/退格也转发） |
| `✓` | 「我完成了」：通知 Agent 继续，`browser_wait_human` 会立刻返回（不再靠猜 URL） |
| 抽屉顶栏 `横` | 切换 4:3 横屏 ↔ 3:4 竖屏（即时生效，不重载） |
| 抽屉顶栏 `1×` | 缩放循环 1× → 1.5× → 2×（视口等比放大、仍保持比例） |
| 抽屉顶栏 `⤢` | 在新标签整页打开 |
| 抽屉顶栏 `✕` / ESC | 收起 |

### 视口比例是真的 4:3

面板不是「外形拉成 4:3 再把页面塞进去」，而是先按比例算出屏幕区尺寸，再把这个尺寸
原样报给 Chromium（`Emulation.setDeviceMetricsOverride`），所以**视口 = 显示区**，没有黑边、没有二次缩放，点击坐标不漂。

| 形态 | 面板宽 | Chromium 视口 | 比例 |
|---|---|---|---|
| 横屏（默认） | 387 px | 387 × 290 | 4:3 |
| 竖屏 | 387 px | 387 × 516 | 3:4 |
| 横屏 + 1.5× | 387 px | 581 × 435 | 4:3 |

## Agent 工具

| 工具 | 说明 |
|---|---|
| `browser_open` | 打开网址（非网址按搜索词处理），用户可同步查看 |
| `browser_look` | URL/标题/视口 + 实时截图（图片直回会话，同时落盘） |
| `browser_snapshot` | 列出可交互元素（链接/按钮/输入框…），每个带稳定 `ref` 与中心坐标 |
| `browser_do` | `click` / `click_text` / `click_selector` / **`click_ref`** / **`switch_tab`** / `type` / `key` / `scroll` / `eval` / `resize` |
| `browser_read` | 结构化状态 + 正文文本 |
| `browser_wait_human` | 交棒：等页面跳转（登录完成 / 验证码通过 / 扫码确认），超时返回 |

工具仅在**新建会话**中挂载（Cordis 提供方不接管已激活的会话）。

## 命令行（备用通道）

```bash
node daemon/bctl.cjs status
node daemon/bctl.cjs goto https://example.com
node daemon/bctl.cjs click-text "登录"
node daemon/bctl.cjs type "hello"
node daemon/bctl.cjs key Enter
node daemon/bctl.cjs shot out.jpg
```

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `BROWSERD_PORT` | `41777` | 面板与 API 端口 |
| `BROWSERD_CDP_PORT` | `9222` | Chromium 调试端口 |
| `BROWSERD_CHROME` | Playwright 的 headless-shell 路径 | Chromium 可执行文件 |
| `BROWSERD_LIBS` | `/root/browser-live/sysroot/usr/lib/aarch64-linux-gnu` | 额外动态库目录（精简环境下用） |
| `BROWSERD_PROFILE` | `/root/browser-live/profile` | 用户数据目录（Cookie/登录态） |
| `BROWSERD_HOME` | `https://cn.bing.com` | 启动首页 |
| `BROWSERD_LAUNCHER` | 包内 `daemon/start.sh` | daemon 启动脚本路径 |
| `BROWSERD_QUALITY` | `72` | JPEG 帧质量 |
| `BROWSERD_TOKEN` | 自动生成 | API 令牌；不设则生成并写入 `BROWSERD_TOKEN_FILE` |
| `BROWSERD_TOKEN_FILE` | `/root/browser-live/token` | 令牌文件（0600，仅容器内可读） |
| `BROWSERD_ALLOW_EVAL` | `0` | 是否允许 `eval` 指令（本仓 `start.sh` 默认置 1） |
| `BROWSERD_ALLOW_FILE` | `0` | 是否允许 `file://` 导航 |
| `BROWSERD_ALLOW_ORIGINS` | 空 | 额外允许的 Origin（逗号分隔），不要写 `*` |
| `BROWSERD_SHOTS` | `$TMPDIR/browserd-shots` | 截图落盘目录（`browser_look` 用，自动保留最近 50 张） |

## 交棒：信号优先，URL 兜底

`browser_wait_human` 会同时盯两件事：

1. 用户在面板里点 **`✓`**（WS 回传 `human_done`）→ 立刻返回，`via: "面板确认"`。
2. 兜底：页面 URL / 标题变了 → 返回，`via: "url"`。

扫码登录、滑块、短信验证码这类 **SPA 不换 URL** 的流程，从此不再干等到超时。

## 精确点击：snapshot + ref

`browser_snapshot` 遍历 `a/button/input/textarea/select/[role=button]/[role=link]`，
过滤不可见与离屏元素，给每个元素打上 `data-dshbl-ref="<snapId>-<n>"`，返回：

```json
{"ref":"873b59-3","tag":"input","type":"text","text":"","x":165,"y":198,"disabled":false}
```

之后用 `browser_do{"action":"click_ref","ref":"873b59-3"}` 点击 —— 元素会先 `scrollIntoView` 再取中心点，
比 `click_text` 的启发式可靠得多（`click_text` 仍保留作为兜底）。

## 多标签与弹窗

`window.open` 不再被改写成当前页导航。Chrome 自己创建的 popup 会保留 `opener` 关系
（OAuth 回跳依赖它），daemon 只把**视图**切到新标签：

- 弹窗出现 → 自动切换，`status.tab.active = "popup"`
- 弹窗关闭（或 `browser_do switch_tab=close`）→ 自动切回主标签
- 手动切换：`browser_do{"action":"switch_tab","tab":"primary|popup|close"}`

目前接住**一个**弹窗；同时弹多个只跟第一个。

## 性能

- **帧背压**：上一帧还在解码时只保留最新帧，中间帧直接丢弃（`requestAnimationFrame` + 单帧槽），滚动长页面不再堆内存
- **滚动合并**：`pointermove` 不再逐条发 CDP，按帧聚合后一次性 `mouseWheel`，120Hz 屏上不再发黏、不发热

## 安全模型

`127.0.0.1` 在 Android 上由全设备共享，不是每个 App 一个网络命名空间。因此本插件按「本机也不默认信任」设计：

| 面 | 措施 |
|---|---|
| `POST /api/cmd`（`eval` / `goto` / `shot` …） | 必须带 `authorization: Bearer <token>`；token 由 daemon 生成并落到 0600 文件，容器外的进程读不到 |
| `GET /api/*`（`state` / `shot.jpg`） | 同上，未认证一律 403 |
| `GET /health` | 只返回 `{"ok":true}`，不泄漏当前 URL / 标题 |
| `/ws`（实时画面 + 输入注入） | 需要面板凭证 `?t=<view secret>`；该 secret 由 daemon 在返回面板 HTML 时注入，跨域页面读不到正文，因此**任意网页无法直连** |
| 面板 HTML | 附带 `CSP: default-src 'self'`、`X-Content-Type-Options: nosniff` |
| Chromium CDP | `--remote-allow-origins=http://127.0.0.1:<port>`（不再用 `*`） |
| 导航协议 | 只允许 `http` / `https` / `about`；`file://` 需显式 `BROWSERD_ALLOW_FILE=1` |
| 截图落盘 | 只能写进 `BROWSERD_SHOTS` 目录，越界路径一律拒绝 |
| `eval` | 默认**关闭**，需要时显式 `BROWSERD_ALLOW_EVAL=1` |

**仍然存在的边界**（写清楚，不假装解决）：同机其它 Android App 仍然可以 `GET /` 拿到面板 HTML 里的 view secret，从而连上 `/ws` 观察画面、注入输入 —— 在只监听 localhost 的前提下，浏览器可达的东西本机其它进程也够得着。要更硬的隔离，需要把面板改为经 DSH 宿主代理（token 不下发到页面），或改用 Unix domain socket + 原生客户端。

## 回归测试

```bash
bash tests/smoke.sh          # 16 条：前 12 条纯 HTTP 层（不需要 Chromium），后 4 条需真实页面
```

覆盖：`/health` 不泄漏、`/api/*` 无凭证 403、伪造 Origin 403、同源无 token 403、
`javascript:` / `file://` 协议拒绝、`shot` 越界拒绝、面板 secret 注入、WS 无凭证拒绝 / 带 secret 101、
`snapshot` 元素清单、非法 `ref` 拒绝、`human_done` 信号、`tabs` 查询。

## 健壮性

- **daemon 自愈**：`keeper.sh` 循环守护，browserd 挂了 2 秒拉起
- **Chromium 自愈**：内置看门狗 5 秒重建浏览器，并回到崩溃前那个页面
- **视口主导权**：多个页面同时连着时，只有最新连接能改视口尺寸，断开时交棒给次新的
- **尺寸心跳**：面板每 2 秒幂等上报视口，避免早期丢消息导致的尺寸错位

## 已知限制

- 只支持 Chromium；不支持 Firefox/WebKit
- 单标签页（新窗口请求会在当前页打开）
- 有些站点（画廊、canvas 应用）在窄视口下需要配合 `1.5×/2×` 缩放
- 精简环境（无系统 fontconfig）需要自备字体，否则 Chromium 会 `SkFontMgr_FontConfigInterface` abort
- Chromium 以 `--no-sandbox` 运行（root/容器内的必要妥协）；被访问页面本身仍是任意来源，请当作不可信内容对待
- 同时只跟随**一个** popup；多弹窗场景只接第一个
- 弹窗内的 `window.opener` 回传依赖 Chrome 原生的窗口关系，若站点使用 `noopener` 特性则与普通标签一致

## License

MIT
