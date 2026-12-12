#!/usr/bin/env bash
# 卸载 dsh-browser-live（保留 daemon 运行环境）
set -eu
PROFILE_NAME=web
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE_NAME="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done
PROFILE="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE_NAME"
[ -d "$PROFILE" ] || { echo "找不到 profile：$PROFILE"; exit 1; }

python3 - "$PROFILE/package.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path, encoding='utf-8') as f:
    data = json.load(f)
data.get('dependencies', {}).pop('dsh-browser-live', None)
bundles = data.get('dsh', {}).get('profile', {}).get('bundles', [])
while 'dsh-browser-live' in bundles:
    bundles.remove('dsh-browser-live')
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write('\n')
print('   bundles =', ', '.join(bundles))
PY
rm -f "$PROFILE/node_modules/dsh-browser-live"
echo "已卸载。重启 DSH + 刷新页面后生效。"
