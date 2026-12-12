#!/usr/bin/env bash
# 把 dsh-browser-live 装进指定 DSH profile（幂等）
#   bash scripts/install.sh [--profile web] [--pkg-dir /path/to/dsh-browser-live]
set -eu

PROFILE_NAME=web
PKG_DIR="$(cd "$(dirname "$0")/.." && pwd)"

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE_NAME="$2"; shift 2 ;;
    --pkg-dir) PKG_DIR="$2"; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="$DSH_HOME/profiles/$PROFILE_NAME"
DSH_PKG="${DSH_PKG:-$(dirname "$(dirname "$(command -v dsh)")")/lib/node_modules/@deepseek-ai/dsh}"

[ -d "$PROFILE" ] || { echo "找不到 profile：$PROFILE"; exit 1; }
[ -d "$DSH_PKG" ] || { echo "找不到 dsh 包目录：$DSH_PKG（用 DSH_PKG=... 指定）"; exit 1; }

echo "1/5 让插件能解析 DSH 依赖"
ln -sfn "$DSH_PKG/node_modules" "$PKG_DIR/node_modules"

echo "2/5 登记到 profile（先备份）"
STAMP=$(date +%Y%m%d-%H%M%S)
cp -f "$PROFILE/package.json" "$PROFILE/package.json.browserbak-$STAMP"
cp -f "$PROFILE/cordis.patch.yml" "$PROFILE/cordis.patch.yml.browserbak-$STAMP" 2>/dev/null || true
python3 - "$PROFILE/package.json" "$PKG_DIR" <<'PY'
import json, sys
path, pkg = sys.argv[1], sys.argv[2]
with open(path, encoding='utf-8') as f:
    data = json.load(f)
data.setdefault('dependencies', {})['dsh-browser-live'] = f'link:{pkg}'
profile = data.setdefault('dsh', {}).setdefault('profile', {})
bundles = profile.setdefault('bundles', [])
if 'dsh-browser-live' not in bundles:
    at = bundles.index('dsh-app-integration') + 1 if 'dsh-app-integration' in bundles else len(bundles)
    bundles.insert(at, 'dsh-browser-live')
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write('\n')
print('   bundles =', ', '.join(bundles))
PY

echo "3/5 建立 profile 侧软链"
ln -sfn "$PKG_DIR" "$PROFILE/node_modules/dsh-browser-live"

echo "4/5 启动共享浏览器 daemon"
bash "$PKG_DIR/daemon/start.sh" | tail -2

echo "5/5 组合校验（不启动）"
if command -v dsh >/dev/null 2>&1; then
  if dsh --profile "$PROFILE_NAME" --dump-config >/tmp/dshbrowser-dump.yml 2>/tmp/dshbrowser-dump.err; then
    grep -q 'dsh-browser-live' /tmp/dshbrowser-dump.yml \
      && echo "   ✓ 组合通过" \
      || { echo "   ✗ 配置树里没看到插件行"; exit 1; }
  else
    echo "   ✗ 组合失败，见 /tmp/dshbrowser-dump.err"; exit 1
  fi
fi

cat <<'EOF'

装好了。生效需要 DSH 重新加载插件图：
  1) 重启 DSH（重启 dsh web 进程或 DSH App）
  2) 刷新 Web GUI 页面

重启后：左侧边缘出现竖排「浏览器」按钮；新会话里 Agent 获得 browser_* 工具。
EOF
