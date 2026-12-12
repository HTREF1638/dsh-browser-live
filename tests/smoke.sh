#!/usr/bin/env bash
# dsh-browser-live 回归用例（只需 HTTP 层，不需要 Chromium）
#   bash tests/smoke.sh [port]
# 期望：全部 PASS，退出码 0
set -u

PORT="${1:-${BROWSERD_PORT:-41777}}"
BASE="http://127.0.0.1:${PORT}"
TOKEN_FILE="${BROWSERD_TOKEN_FILE:-/root/browser-live/token}"
TOKEN="${BROWSERD_TOKEN:-}"
[ -z "$TOKEN" ] && [ -r "$TOKEN_FILE" ] && TOKEN="$(tr -d '\n' < "$TOKEN_FILE")"

pass=0; fail=0
ok()   { printf '  PASS  %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  FAIL  %s\n     %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# code <method> <path> [extra curl args...]
code() {
  local method="$1" path="$2"; shift 2
  curl -s -o /dev/null -w '%{http_code}' -m 10 -X "$method" "${BASE}${path}" "$@" 2>/dev/null
}
body() {
  local method="$1" path="$2"; shift 2
  curl -s -m 10 -X "$method" "${BASE}${path}" "$@" 2>/dev/null
}

echo "== dsh-browser-live smoke @ ${BASE} =="
[ -n "$TOKEN" ] && echo "   token: 已加载（${#TOKEN} 字符）" || echo "   token: 未找到（鉴权用例会全部按 403 期望）"
echo

# 1 /health 只回 ok，不泄漏 url/title
b="$(body GET /health)"
if printf '%s' "$b" | grep -q '"ok":true' && ! printf '%s' "$b" | grep -qi 'url\|title'; then
  ok "1  GET /health 仅返回 {ok:true}"
else bad "1  GET /health 泄漏了状态" "$b"; fi

# 2 /api/cmd 无凭证 → 403
c="$(code POST /api/cmd -H 'content-type: application/json' -d '{"cmd":"status"}')"
[ "$c" = "403" ] && ok "2  POST /api/cmd 无凭证 → 403" || bad "2  POST /api/cmd 无凭证 → $c"

# 3 /api/cmd 带 Bearer → 200 且含 lastDialog
b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"status"}')"
if [ -n "$TOKEN" ] && printf '%s' "$b" | grep -q '"lastDialog"'; then
  ok "3  POST /api/cmd 带 Bearer → 200（含 lastDialog）"
else bad "3  POST /api/cmd 带 Bearer 失败" "$(printf '%s' "$b" | head -c 120)"; fi

# 4 伪造 Origin + 无凭证 → 403
c="$(code POST /api/cmd -H 'content-type: application/json' -H 'Origin: https://evil.example' -d '{"cmd":"status"}')"
[ "$c" = "403" ] && ok "4  POST 伪造 Origin 无凭证 → 403" || bad "4  伪造 Origin 无凭证 → $c"

# 5 同源 Origin + 无凭证 → 仍 403（源不是凭证，token 才是）
c="$(code POST /api/cmd -H 'content-type: application/json' -H "Origin: ${BASE}" -d '{"cmd":"status"}')"
[ "$c" = "403" ] && ok "5  同源 Origin 但无 token → 403" || bad "5  同源无 token → $c"

# 6 /api/state 无凭证 → 403
c="$(code GET /api/state)"
[ "$c" = "403" ] && ok "6  GET /api/state 无凭证 → 403" || bad "6  GET /api/state 无凭证 → $c"

# 7 javascript: 被协议白名单拒绝
b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" \
      -d '{"cmd":"goto","url":"javascript:alert(document.cookie)"}')"
if printf '%s' "$b" | grep -q '不允许的协议：javascript'; then
  ok "7  goto javascript: → 拒绝"
else bad "7  goto javascript: 未被拒绝" "$(printf '%s' "$b" | head -c 120)"; fi

# 8 file:// 默认被拒
b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" \
      -d '{"cmd":"goto","url":"file:///etc/passwd"}')"
if printf '%s' "$b" | grep -q '不允许的协议：file'; then
  ok "8  goto file:// → 拒绝"
else bad "8  goto file:// 未被拒绝" "$(printf '%s' "$b" | head -c 120)"; fi

# 9 shot 越界路径被拒
b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" \
      -d '{"cmd":"shot","full":false,"out":"/tmp/evil-smoke.jpg"}')"
if printf '%s' "$b" | grep -q '必须位于'; then
  ok "9  shot out=/tmp/... → 拒绝"
else bad "9  shot 越界未被拒绝" "$(printf '%s' "$b" | head -c 120)"; fi

# 10 面板页可访问，且注入了一次性 view secret（不含占位符）
h="$(body GET /)"
if printf '%s' "$h" | grep -q '__BROWSERD_VIEW_SECRET__'; then
  bad "10 面板页仍是占位符（未注入）"
elif printf '%s' "$h" | grep -q 'VIEW_SECRET = '; then
  ok "10 面板页已注入 view secret"
else bad "10 面板页异常"; fi

# 11 WS 无凭证 → 拒绝
ws="$(curl -s -o /dev/null -w '%{http_code}' -m 5 \
      -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
      -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
      "${BASE}/ws" 2>/dev/null)"
[ "$ws" = "401" ] || [ "$ws" = "400" ] && ok "11 WS 无凭证 → 拒绝（$ws）" || bad "11 WS 无凭证 → $ws"

# 12 用面板里的 secret 连 WS → 101
secret="$(printf '%s' "$h" | sed -n "s/.*VIEW_SECRET = '\([^']*\)'.*/\1/p" | head -1)"
if [ -n "$secret" ]; then
  ws="$(curl -s -o /dev/null -w '%{http_code}' -m 5 \
        -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
        -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
        "${BASE}/ws?t=${secret}" 2>/dev/null)"
  [ "$ws" = "101" ] && ok "12 WS 带面板 secret → 101" || bad "12 WS 带 secret → $ws"
else
  bad "12 未能从面板页提取 secret"
fi

# ---- 以下用例需要真实 Chromium（没有浏览器时自动跳过） ----
TARGET="$(body GET /api/state -H "authorization: Bearer ${TOKEN}" 2>/dev/null | sed -n 's/.*"targetId":\([^,]*\).*/\1/p')"
if [ -z "$TARGET" ] || [ "$TARGET" = "null" ]; then
  echo "  SKIP  13-16（当前没有可用页面）"
else
  b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"snapshot","limit":5}')"
  if printf '%s' "$b" | grep -q '"snapId"' && printf '%s' "$b" | grep -q '"elements"'; then
    ok "13 snapshot 返回带 ref 的元素清单"
  else bad "13 snapshot 失败" "$(printf '%s' "$b" | head -c 120)"; fi

  b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"clickRef","ref":"no-such-ref"}')"
  printf '%s' "$b" | grep -q '找不到 ref' && ok "14 clickRef 非法 ref → 拒绝" || bad "14 非法 ref 未被拒绝" "$(printf '%s' "$b" | head -c 100)"

  before="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"status"}' | sed -n 's/.*"humanDoneAt":\([0-9]*\).*/\1/p')"
  body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"human_done"}' >/dev/null
  after="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"status"}' | sed -n 's/.*"humanDoneAt":\([0-9]*\).*/\1/p')"
  [ "${after:-0}" -gt "${before:-0}" ] && ok "15 human_done 写入信号" || bad "15 human_done 未生效" "before=$before after=$after"

  b="$(body POST /api/cmd -H 'content-type: application/json' -H "authorization: Bearer ${TOKEN}" -d '{"cmd":"tabs"}')"
  printf '%s' "$b" | grep -q '"active"' && ok "16 tabs 返回当前标签" || bad "16 tabs 失败" "$(printf '%s' "$b" | head -c 100)"
fi

echo
echo "== 结果：PASS ${pass} / FAIL ${fail} =="
[ "$fail" -eq 0 ] || exit 1
