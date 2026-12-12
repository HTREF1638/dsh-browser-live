# dsh-browser-live

**DSH 原生插件：让 Agent 和你共用同一块浏览器屏幕。**

左侧一个竖标签 → 点开就是抽屉里的实时浏览器：你用手指点、划、打字；Agent 用 `browser_*` 工具导航、点击、填表。
两边操作的是**同一个 Chromium**、同一页、同一份 Cookie，所以「登录、扫码、短信验证码、滑块人机验证、支付确认」这类只有人能做的步骤，可以自然交棒：

```
Agent: browser_open → 填账号密码 → 看到滑块 → 说明一句 → browser_wait_human
                                        ↓
                              你在抽屉里拖一下滑块
                                        ↓
Agent: URL 变了，browser_wait_human 立刻返回 → 继续干活
```

```
┌──────────── 你的手机浏览器（DSH Web GUI）────────────┐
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

目标站点普遍带 `X-Frame-Options`，iframe 会白屏，而且 Agent 摸不到 DOM。这里用真 Chromium：
`Page.startScreencast` 推 JPEG 帧给人看，`Input.dispatchMouseEvent / dispatchKeyEvent / insertText` 把人的操作回放进去。
于是**不受同源策略限制**，并且人和 Agent 共享同一个会话。

## 组成

| 路径 | 作用 |
|---|---|
| `lib/index.js` | 宿主半侧：自启 daemon + 挂载 MCP stdio 客户端 |
| `lib/server.cjs` | MCP 服务端：`browser_*` 工具 → daemon HTTP API |
| `lib/client.js` | 浏览器半侧：左侧竖标签 + 抽屉 iframe（手写 bundle，无构建） |
| `daemon/browserd.cjs` | 共享 Chromium + 实时视图服务（零第三方依赖，只用 `ws`） |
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
| `browser_open` | 打开网址（非网址按搜索词），人同步看见 |
| `browser_look` | URL/标题/视口 + 实时截图（图片直回会话，同时落盘） |
| `browser_do` | `click` / `click_text` / `click_selector` / `type` / `key` / `scroll` / `eval` / `resize` |
| `browser_read` | 结构化状态 + 正文文本 |
| `browser_wait_human` | 交棒：等页面跳转（登录完成 / 验证码通过 / 扫码确认），超时返回 |

工具只有在**新会话**里才会挂上（Cordis 提供方不接管已激活的会话）。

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

## License

MIT
