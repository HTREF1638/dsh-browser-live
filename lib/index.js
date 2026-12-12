import * as McpClient from '@deepseek-ai/dsh-mcp-client';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

export const name = 'dsh-browser-live';
export const inject = ['tools'];

const PORT = Number(process.env.BROWSERD_PORT || 41777);

/** 依序找可用的启动脚本：环境变量 → 包内 daemon/ → 本机遗留路径 */
function launcherCandidates() {
  const list = [];
  if (process.env.BROWSERD_LAUNCHER) list.push(process.env.BROWSERD_LAUNCHER);
  list.push(fileURLToPath(new URL('../daemon/start.sh', import.meta.url)));
  list.push('/sdcard/Download/DSH/browser-live/start.sh');
  return list;
}

/** 让 browserd 在后台跑起来：面板与工具都靠它。已在跑就什么都不做。 */
async function ensureBrowserd(ctx) {
  const alive = async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (await alive()) return '已在运行';
  const launcher = launcherCandidates().find((f) => fs.existsSync(f));
  if (!launcher) return '未找到启动脚本（daemon/start.sh 或 BROWSERD_LAUNCHER）';
  try {
    const child = spawn('bash', [launcher], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
  } catch (error) {
    return `启动失败：${error.message}`;
  }
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    if (await alive()) return '已拉起';
  }
  return '拉起了但还没就绪';
}

export async function apply(ctx) {
  // 1) 浏览器服务自启（不阻塞插件加载）
  ctx.effect(() => {
    let cancelled = false;
    ensureBrowserd(ctx).then((msg) => {
      if (!cancelled) ctx.logger?.info?.(`[browser-live] ${msg}`);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, 'browser-live: ensure daemon');

  // 2) 浏览器工具（MCP stdio 子进程）
  const config = McpClient.Config({
    transport: 'stdio',
    serverName: 'browser-live',
    command: process.execPath,
    args: [fileURLToPath(new URL('./server.cjs', import.meta.url))],
    failOnStartupError: false,
    toolCallTimeoutMs: 180000,
    reconnect: { enabled: true },
  });

  let child;
  ctx.effect(function* () {
    child = ctx.plugin(McpClient, config);
    yield child.dispose;
  }, 'browser-live: tools');

  await child.await().catch(() => {});
}
