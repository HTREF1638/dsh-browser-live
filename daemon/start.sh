#!/usr/bin/env bash
# 启动内置浏览器（共享 Chromium + 实时可视面板）
#   bash start.sh            启动（幂等）
#   bash start.sh --restart  重启
#   bash start.sh --stop     停止（并阻止自动拉起）
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
PORT="${BROWSERD_PORT:-41777}"
RUNDIR=/root/browser-live
PIDFILE=$RUNDIR/browserd.pid
KEEPERPID=$RUNDIR/keeper.pid
FLAG=$RUNDIR/stopped
LOG=$RUNDIR/browserd.log
NODE=/usr/local/bin/node
[ -x "$NODE" ] || NODE="$(command -v node)"

mkdir -p "$RUNDIR"

# 不依赖 curl：Termux / 最小 Ubuntu 镜像常常没有 curl，
# 那种环境下 browserd 明明起来了，这里也会一路等到超时、报假失败。
is_up() {
  "$NODE" -e "fetch('http://127.0.0.1:${PORT}/health',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
}

stop_all() {
  echo 1 >"$FLAG"
  for f in "$PIDFILE" "$KEEPERPID"; do
    [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"
  done
  # 按 profile 路径精确清理本套 Chromium（不模糊杀整组进程）
  PAT="user-data-dir=$RUNDIR/profile"
  for p in $(ps -eo pid,args 2>/dev/null | grep -F "$PAT" | grep -v grep | awk '{print $1}'); do
    kill "$p" 2>/dev/null
  done
  sleep 1
  rm -f "$FLAG"
}

case "${1:-}" in
  --stop) stop_all; echo "已停止"; exit 0 ;;
  --restart) stop_all ;;
esac

if is_up; then
  echo "已在运行：http://127.0.0.1:${PORT}/"
  exit 0
fi

rm -f "$FLAG"
# eval 是能力最强的指令（可读写页面可见的一切）；daemon 默认关闭，
# 这里显式开启供 Agent 诊断使用。不需要时删掉这一行即可。
export BROWSERD_ALLOW_EVAL="${BROWSERD_ALLOW_EVAL:-1}"
setsid nohup bash "$HERE/keeper.sh" >>"$LOG" 2>&1 &
echo $! >"$KEEPERPID"
disown 2>/dev/null || true

for _ in $(seq 1 60); do
  if is_up; then
    echo "就绪：http://127.0.0.1:${PORT}/"
    echo "守护进程：$(cat "$KEEPERPID" 2>/dev/null)  日志：$LOG"
    exit 0
  fi
  sleep 0.5
done

echo "启动超时，日志如下：$LOG"
tail -25 "$LOG"
exit 1
