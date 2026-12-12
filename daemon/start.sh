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

is_up() { curl -s -m 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; }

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
