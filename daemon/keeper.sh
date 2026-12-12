#!/usr/bin/env bash
# 守护循环：browserd 意外退出时 2 秒后自动拉起（stop 标志存在时不再拉起）
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
NODE=/usr/local/bin/node
[ -x "$NODE" ] || NODE="$(command -v node)"
FLAG=/root/browser-live/stopped
LOG=/root/browser-live/browserd.log
mkdir -p /root/browser-live

while true; do
  if [ -f "$FLAG" ]; then
    echo "$(date '+%H:%M:%S') keeper: 检测到停止标志，退出" >>"$LOG"
    exit 0
  fi
  "$NODE" "$HERE/browserd.cjs" >>"$LOG" 2>&1
  code=$?
  echo "$(date '+%H:%M:%S') keeper: browserd 退出（code=$code），2 秒后重启" >>"$LOG"
  sleep 2
done
