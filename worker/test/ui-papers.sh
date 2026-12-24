#!/usr/bin/env bash
# 组卷改版的浏览器检查，三种宽度各走一遍（2026-12-24，用户："感觉现在组卷功能比较死板……直接在题库里面选题，
# 或者是按类型合并，也可以按照卷子来选，也可以不按照卷子来选……不需要我填分值，用答对的百分比来计算就好了"）：
#   老师：组卷 → 搜题库、选、随机补 → 走开再回来还在 → 发布；
#   学员：看得到老师的卷子 → 考、交卷、成绩是百分比；什么都不填直接开考；只从几份资料里选、按题型调几道；
#        中途走开能接着考；填了时长和分值照填的来；历史、首页都是百分比；按真题结构那种还在。
# 每种宽度自己一个学员、一张卷。UI_SHOTS=目录 可截图。
set -uo pipefail
cd "$(dirname "$0")/.."

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8755          # 端口表见 CLAUDE.md
STUB_PORT=8875
BASE="http://127.0.0.1:$PORT/api"
TPL_JSON="$(pwd)/../data/subjects/pubeng/exam-template.json"
WORK=$(mktemp -d)

cleanup() {
  [ -n "${SERVER_PGID:-}" ] && kill -- -"$SERVER_PGID" 2>/dev/null
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null
  rm -f .dev.vars
  rm -rf "$WORK"
}
trap cleanup EXIT

[ -d public ] || { echo "worker/public 不存在。先跑：npm run build --prefix web"; exit 1; }

echo "== 准备本地数据库：公共英语全部导入，翻译题的采分点当作已确认，全部发布 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-uipp
SETUP_TOKEN=test-setup-uipp
ENCRYPTION_KEY=test-encryption-key-uipp
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "执行 $m 失败"; exit 1; }
done
SEED_SUBJECT_DIR="$(pwd)/../data/subjects/pubeng" node ../scripts/build-seed-sql.mjs "$WORK/seed" > "$WORK/seed.log" 2>&1 \
  || { echo "公共英语种子生成失败："; cat "$WORK/seed.log"; exit 1; }
for f in "$WORK"/seed/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$f" >/dev/null 2>&1 || { echo "导入 $f 失败"; exit 1; }
done
source test/lib/d1.sh
# 线上那 32 道翻译题等管理员在后台确认；这里直接当作确认过，才组得出整卷
exec_sql "UPDATE questions SET answer_state = '已确认', answer_reviewed_by = 'ui-papers' WHERE course_code = 'pubeng-main';
          UPDATE system_settings SET value = '1000' WHERE key IN ('limit.exam_per_minute', 'limit.exam_per_day');"
npx wrangler d1 execute "$D1_NAME" --local --file=test/fixtures/publish-all.sql >/dev/null 2>&1
check_pub=$(one "SELECT COUNT(*) FROM questions WHERE course_code = 'pubeng-main' AND status = '已发布';")
echo "  已发布 $check_pub 题"
[ "$check_pub" -gt 0 ] || { echo "一道题都没发布出来"; exit 1; }

echo "== 启动 AI 替身与服务 =="
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ui-papers-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ui-papers-dev.log
setsid npx wrangler dev --local --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PGID=$!
ready=0
for i in $(seq 1 150); do
  curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1
done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-uipp' \
  -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
curl -s -o /dev/null -X PUT "$BASE/admin/ai/settings/TUTORING" -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --arg u "http://127.0.0.1:$STUB_PORT/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-model",protocol:"openai"}')"
PASSES=()
for k in 0 1 2; do
  P=$(curl -s -X POST "$BASE/admin/users" -H "Authorization: Bearer $ADMIN" \
    -H 'Content-Type: application/json' -d "{\"username\":\"PAPER$k\",\"subjects\":[\"pubeng\"]}" | jq -r '.initialPassword')
  [ -n "$P" ] && [ "$P" != null ] || { echo "建学员账号失败"; exit 1; }
  PASSES+=("$P")
done

# 拼写单词有一个得分单元，页面按"一空一框"存成 {"1":"…"}；接口预填也用这个形状，页面才认得是填过的
# 浏览器按题干认题、查该填什么。题干开头（去空白前 24 个字）当键：重复了就认不出是哪道，当场停
KEYS=$(sql "SELECT q.stem, q.question_type AS qt, q.answer FROM questions q WHERE q.course_code = 'pubeng-main';" \
  | jq -c '[.[0].results[] | {key: (.stem | gsub("\\s"; "") | .[0:24]), value: {qt, answer}}] | from_entries')
NK=$(echo "$KEYS" | jq 'length')
# 教学重点和样卷里有几句完全一样的题（同一个键）：答案也一样就无所谓认成哪道；答案不一样就当场停
CONFLICT=$(sql "SELECT q.stem, q.question_type AS qt, q.answer FROM questions q WHERE q.course_code = 'pubeng-main';" \
  | jq '[.[0].results[] | {k: (.stem | gsub("\\s"; "") | .[0:24]), v: "\(.qt)|\(.answer)"}] | group_by(.k)
        | map(select((map(.v) | unique | length) > 1)) | length')
echo "  题干键 $NK 个；同一个键答案不同的 $CONFLICT 组"
[ "$CONFLICT" = "0" ] || { echo "有题干开头一样、答案不同的题，浏览器认不出是哪道"; exit 1; }

# 留 3 道待核的，看管理员的提示
exec_sql "UPDATE questions SET answer_state = '待核', status = '草稿' WHERE question_id IN (SELECT question_id FROM questions WHERE course_code = 'pubeng-main' AND question_type = 'phrase_translate' ORDER BY question_id LIMIT 3);"

echo "== 浏览器检查 =="
UI_BASE="http://127.0.0.1:$PORT" UI_PASSES="${PASSES[*]}" UI_KEYS="$KEYS" node test/ui-papers.mjs
