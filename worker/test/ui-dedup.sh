#!/usr/bin/env bash
# 查重的浏览器检查，三种宽度各走一遍（2026-12-22，用户："如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）：
#   导入核对页：一打开就说有几道已经有了、名单能点开看、能"还是要加"；差一两个字的一下全不要；答案不一样的单独看；
#              按页看里也标着；入库只加没有的；整份都有了的说清楚、没有入库按钮；
#   上传题库页：试解析列出重复的，整份都有时按不动，勾上"也加进去"才行。
# UI_SHOTS=目录 可截图。
set -uo pipefail
cd "$(dirname "$0")/.."

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8758          # 端口表见 CLAUDE.md
STUB_PORT=8877
BASE="http://127.0.0.1:$PORT/api"
STUB="http://127.0.0.1:$STUB_PORT"
WORK=$(mktemp -d)

cleanup() {
  [ -n "${SERVER_PGID:-}" ] && kill -- -"$SERVER_PGID" 2>/dev/null
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null
  rm -f .dev.vars
  rm -rf "$WORK"
}
trap cleanup EXIT

[ -d public ] || { echo "worker/public 不存在。先跑：npm run build --prefix web"; exit 1; }

echo "== 准备本地数据库 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-uidd
SETUP_TOKEN=test-setup-uidd
ENCRYPTION_KEY=test-encryption-key-uidd
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "执行 $m 失败"; exit 1; }
done
source test/lib/d1.sh

echo "== 启动服务与 AI 替身 =="
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ui-dedup-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ui-dedup-dev.log
setsid npx wrangler dev --local --test-scheduled --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PGID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-uidd' \
  -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
for p in PARSING TEXT_PARSING; do
  A -X PUT "$BASE/admin/ai/settings/$p" -d "$(jq -n --arg u "$STUB/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-split"}')" >/dev/null
done

cat > "$WORK/a.txt" <<'DOC'
一、单项选择题
1. 学习者有意识地制定的有关学习过程的方案称为
A) 学习策略  B) 学习动机  C) 学习风格  D) 学习迁移
答案：A
2. 下列关于负强化的说法，哪一项是正确的
A) 撤去厌恶刺激  B) 给予惩罚  C) 不予理睬  D) 给予奖励
答案：A
3. 提出最近发展区理论的心理学家是哪一位
A) 皮亚杰  B) 维果茨基  C) 布鲁纳  D) 奥苏贝尔
答案：B
4. 先前学习对后继学习产生的影响在心理学上叫做
A) 顺向迁移  B) 逆向迁移  C) 负迁移  D) 零迁移
答案：A
5. 在课堂上及时表扬学生属于下列哪一种做法
A) 正强化  B) 负强化  C) 惩罚  D) 消退
答案：A
DOC
# 1、3 一样；2 答案不一样；4、5 各认错一个字；6 新的
cat > "$WORK/b.txt" <<'DOC'
一、单项选择题
1. 学习者有意识地制定的有关学习过程的方案称为（　　）。
A) 学习策略  B) 学习动机  C) 学习风格  D) 学习迁移
答案：A
2. 下列关于负强化的说法，哪一项是正确的
A) 撤去厌恶刺激  B) 给予惩罚  C) 不予理睬  D) 给予奖励
答案：B
3. 提出最近发展区理论的心理学家是哪一位
A) 皮亚杰  B) 维果茨基  C) 布鲁纳  D) 奥苏贝尔
4. 先前学习对后继学习产生的影晌在心理学上叫做
A) 顺向迁移  B) 逆向迁移  C) 负迁移  D) 零迁移
答案：A
5. 在课堂上及时表杨学生属于下列哪一种做法
A) 正强化  B) 负强化  C) 惩罚  D) 消退
答案：A
6. 这一道题库里从来没有出现过
A) 子  B) 丑  C) 寅  D) 卯
答案：C
DOC
tick() { for i in 1 2; do curl -s -m 300 -o /dev/null "http://127.0.0.1:$PORT/cdn-cgi/local/scheduled?cron=*+*+*+*+*"; done; }
new_job() { # 学科 名字 文字文件 → 任务号（还没开始拆）
  local j; j=$(A -X POST "$BASE/admin/import/jobs" -d "$(jq -n --arg s "$1" --arg t "$2" '{subjectCode: $s, title: $t}')" | jq -r '.id')
  A -X PUT "$BASE/admin/import/jobs/$j/pages/1" -d "$(jq -Rs '{text: ., source: {kind: "docx", filename: "卷子.docx", part: 1, parts: 1}}' "$3")" >/dev/null
  A -X POST "$BASE/admin/import/jobs/$j/start" -d '{}' >/dev/null
  echo "$j"
}
# 每种宽度自己一门课：先入库一份期末卷，再放一份改过几处的、一份一字不差的，都停在待核对
SUBJECTS=(); OLDS=(); JOBS_B=(); JOBS_C=()
for k in 0 1 2; do A -X POST "$BASE/admin/subjects" -d "{\"name\":\"查重课$k\",\"code\":\"dd$k\",\"totalScore\":20}" >/dev/null; SUBJECTS+=("dd$k"); done
FIRST=(); for k in 0 1 2; do FIRST+=("$(new_job "dd$k" '期末卷' "$WORK/a.txt")"); tick; done
for k in 0 1 2; do
  J=${FIRST[$k]}
  IDS=$(A "$BASE/admin/import/jobs/$J" | jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}')
  [ "$IDS" = '{"ids":[]}' ] || A -X POST "$BASE/admin/import/jobs/$J/issues/resolve" -d "$IDS" >/dev/null
  OLDS+=("$(A -X POST "$BASE/admin/import/jobs/$J/commit" -d '{}' | jq -r '.examId')")
  JOBS_B+=("$(new_job "dd$k" '期末卷（改过几处）' "$WORK/b.txt")"); tick
  JOBS_C+=("$(new_job "dd$k" '期末卷（又传一次）' "$WORK/a.txt")"); tick
done
[ "$(one "SELECT COUNT(*) FROM import_jobs WHERE status = '待核对';")/$(one "SELECT COUNT(*) FROM questions;")" = "6/15" ] || { echo "准备的任务不对：$(one "SELECT group_concat(status) FROM import_jobs;")"; exit 1; }

echo "== 浏览器检查 =="
UI_BASE="http://127.0.0.1:$PORT" UI_ADMIN="$ADMIN" UI_SUBJECTS="${SUBJECTS[*]}" UI_OLDS="${OLDS[*]}" UI_JOBS_B="${JOBS_B[*]}" UI_JOBS_C="${JOBS_C[*]}" node test/ui-dedup.mjs
