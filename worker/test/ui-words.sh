#!/usr/bin/env bash
# 背单词的浏览器检查，三种宽度各走一遍（2026-12-24，用户："能把它做成给定中文，让我输入英文的背单词的题目吗？"）：
#   后台：选一份 Word → 当场说认出几组几个单词 → 只要单词 → 一个词不要 → 入库 → 一下全部确认并发布（全程不调 AI）；
#   学员：首页有「背单词」→ 选 unit → 看中文写英文、回车就到下一个 → 写错的给正确写法、过几个词再考 →
#        中途退出能接着背 → 小结 → 只再背写错的 → 回来看进度。
# 每种宽度自己一门课、一个学员。UI_SHOTS=目录 可截图。
set -uo pipefail
cd "$(dirname "$0")/.."

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8757          # 端口表见 CLAUDE.md
BASE="http://127.0.0.1:$PORT/api"

cleanup() {
  [ -n "${SERVER_PGID:-}" ] && kill -- -"$SERVER_PGID" 2>/dev/null
  rm -f .dev.vars
}
trap cleanup EXIT

[ -d public ] || { echo "worker/public 不存在。先跑：npm run build --prefix web"; exit 1; }

echo "== 准备本地数据库 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-uiwd
SETUP_TOKEN=test-setup-uiwd
ENCRYPTION_KEY=test-encryption-key-uiwd
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "执行 $m 失败"; exit 1; }
done
source test/lib/d1.sh

echo "== 启动服务（没配 AI：只要单词的这条路不该用到它） =="
DEV_LOG=/tmp/ui-words-dev.log
setsid npx wrangler dev --local --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PGID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-uiwd' \
  -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
SUBJECTS=(); USERS=(); PASSES=()
for k in 0 1 2; do
  A -X POST "$BASE/admin/subjects" -d "{\"name\":\"单词课$k\",\"code\":\"wd$k\",\"totalScore\":20}" >/dev/null
  P=$(A -X POST "$BASE/admin/users" -d "{\"username\":\"WORD0$k\",\"subjects\":[\"wd$k\"]}" | jq -r '.initialPassword')
  [ -n "$P" ] && [ "$P" != null ] || { echo "建学员账号失败"; exit 1; }
  SUBJECTS+=("wd$k"); USERS+=("WORD0$k"); PASSES+=("$P")
done

echo "== 浏览器检查 =="
UI_BASE="http://127.0.0.1:$PORT" UI_SUBJECTS="${SUBJECTS[*]}" UI_USERS="${USERS[*]}" UI_PASSES="${PASSES[*]}" node test/ui-words.mjs
rc=$?
CALLS=$(one "SELECT COUNT(*) FROM ai_usage_logs;")
[ "$CALLS" = "0" ] || { echo "!! 全程不该调 AI，用量表里有 $CALLS 条"; rc=1; }
exit $rc
