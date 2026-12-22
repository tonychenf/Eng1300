#!/usr/bin/env bash
# 多选题、改题型、回到刚才那道、一个按钮校对完的浏览器检查，三种宽度各走一遍（2026-12-22，用户当天提的三件事）：
#   核答案：资料答案有几个字母的一打开就按多选勾好，按一下连题型一起确认；能点选、能换回单选、能撤销；离开再进来停在原处；
#   核答案能跳过：跳过的不改库、别的看完再接着核，先发布也行（跳过的不发布），离开再进来还记得；
#   校对页：列表点开第 15 题、回来停在第 15 题；「✓ 确认校对无误，下一题」一下存三样进下一道；改题型；
#   学员：多选题能勾几个，练习、模考报告、错题本都说得清哪个漏选了；导入核对页也能多选。
# UI_SHOTS=目录 可截图。
set -uo pipefail
cd "$(dirname "$0")/.."

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8760          # 端口表见 CLAUDE.md
STUB_PORT=8879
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
JWT_SECRET=test-secret-uimc
SETUP_TOKEN=test-setup-uimc
ENCRYPTION_KEY=test-encryption-key-uimc
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "执行 $m 失败"; exit 1; }
done
source test/lib/d1.sh

echo "== 启动服务与 AI 替身 =="
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ui-multi-choice-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ui-multi-choice-dev.log
setsid npx wrangler dev --local --test-scheduled --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PGID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-uimc' \
  -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
for p in PARSING TEXT_PARSING TEACHING; do
  A -X PUT "$BASE/admin/ai/settings/$p" -d "$(jq -n --arg u "$STUB/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-split"}')" >/dev/null
done
SID=$(A -X POST "$BASE/admin/subjects" -d '{"name":"多选课","code":"mc01","totalScore":20}' | jq -r '.subject.subjectId')
[ "$SID" -gt 0 ] 2>/dev/null || { echo "新课没建成"; exit 1; }

# 每种宽度一章，每章 20 道：前 6 道各有各的用处，后面的把列表撑长（要看"回到刚才那道"）。另一章已发布的给学员做
OPT='["A. 甲","B. 乙","C. 丙","D. 丁"]'
{
  q() { # 章 题号 题型 题干 答案 答案状态 题目状态 [资料答案]
    echo "INSERT INTO questions (question_id, exam_id, section_id, course_code, subject_id, ord, section_type, question_type, stem, options, answer, answer_state, answer_source, answer_explanation, status)
      VALUES ('$1-q$2', '$1', '$1-s', 'mc01-main', $SID, $2, '选择题', '$3', '$4', $([ "$3" = short_answer ] && echo NULL || echo "'$OPT'"), NULLIF('$5', ''), '$6', 'AI', '解析 $2', '$7');"
    [ -z "${8:-}" ] || echo "INSERT INTO answer_review_flags (question_id, book_answer) VALUES ('$1-q$2', '$8');"
  }
  chapter() { echo "INSERT INTO exams (exam_id, course_code, title, year, month, label, order_key, status, origin) VALUES ('$1', 'mc01-main', '$2', 0, 0, '$2', $3, '$4', 'UPLOAD');
    INSERT INTO sections (section_id, exam_id, ord, type) VALUES ('$1-s', '$1', 1, '选择题');"; }
  for k in 0 1 2; do
    E="mc-$k"; chapter "$E" "第 $((k+1)) 章" $((k*10+10)) 待校对
    q "$E" 1 single_choice '资料答案有三个的题' A 待核 草稿 'A、B、D'
    q "$E" 2 multi_choice '资料和现在不一样的多选' AB 待核 草稿 'BD'
    q "$E" 3 multi_choice '没有疑点的多选' AC 待核 草稿 'AC'
    q "$E" 4 single_choice '普通单选' B 待核 草稿
    q "$E" 5 short_answer '模型认错了的多选' '' 待核 草稿
    echo "INSERT INTO question_items (question_id, item_ord, item_kind, answer, weight) VALUES ('$E-q5', 1, 'SCORE_POINT', '甲和丙', 1);"
    q "$E" 6 single_choice '还没有答案的题' '' 缺答案 草稿
    for n in $(seq 7 20); do q "$E" "$n" single_choice "第 $n 道凑数的单选" C 待核 草稿; done
  done
  # 核答案的跳过（2026-12-22）：每种宽度一章，前三道没有答案（要看），后两道没有疑点
  for k in 0 1 2; do
    E="sk-$k"; chapter "$E" "跳过第 $((k+1)) 章" $((k*10+100)) 待校对
    for n in 1 2 3; do q "$E" "$n" single_choice "拿不准的第 $n 题" '' 缺答案 草稿; done
    for n in 4 5; do q "$E" "$n" single_choice "没有疑点的第 $n 题" C 待核 草稿; done
  done
  chapter mc-learn "给学员的一章" 5 已发布
  q mc-learn 1 multi_choice '学员多选一' ABD 已确认 已发布
  q mc-learn 2 multi_choice '学员多选二' AC 已确认 已发布
  # 练习只抽挂了考点的题
  echo "INSERT INTO knowledge_points (tag_id, name, subject_id) VALUES ('kp-uimc', '多选考点', $SID); INSERT INTO question_knowledge_points (question_id, tag_id) VALUES ('mc-learn-q1', 'kp-uimc'), ('mc-learn-q2', 'kp-uimc');"
} > "$WORK/seed.sql"
exec_sql "$(cat "$WORK/seed.sql")"
[ "$(one "SELECT COUNT(*) FROM questions;")" = 77 ] || { echo "题没写进去"; exit 1; }
V=$(A "$BASE/admin/subjects/$SID/template" | jq -r '.version')
A -X PUT "$BASE/admin/subjects/$SID/template" -d "{\"version\":$V,\"items\":[{\"label\":\"多选题\",\"filter\":{\"questionTypes\":[\"multi_choice\"]},\"pickUnit\":\"QUESTION\",\"questionCount\":2,\"scorePerQuestion\":10}]}" | jq -e '.items | length == 1' >/dev/null || { echo "组卷模板没存上"; exit 1; }

# 每种宽度一个学员：一次模考、一次练习
USERS=(); PASSES=(); EXAMS=(); PRACS=()
for k in 0 1 2; do
  P=$(A -X POST "$BASE/admin/users" -d "{\"username\":\"UIMC$k\",\"subjects\":[\"mc01\"]}" | jq -r '.initialPassword')
  T=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d "$(jq -n --arg u "UIMC$k" --arg p "$P" '{username:$u,password:$p}')" | jq -r '.token')
  U() { curl -s -H "Authorization: Bearer $T" -H 'Content-Type: application/json' "$@"; }
  USERS+=("UIMC$k"); PASSES+=("$P")
  G=$(U -X POST "$BASE/exams/generate" -d '{"courseCode":"mc01-main"}'); S=$(U -X POST "$BASE/practice/start" -d '{"courseCode":"mc01-main"}')
  EXAMS+=("$(jq -r '.attemptId // empty' <<< "$G")"); PRACS+=("$(jq -r '.attemptId // .id // empty' <<< "$S")")
  [ -n "${EXAMS[$k]}" ] && [ -n "${PRACS[$k]}" ] || { echo "学员 $k 组不出卷：模考 $G｜练习 $S"; exit 1; }
done
echo "== 浏览器检查 =="
UI_BASE="http://127.0.0.1:$PORT" UI_ADMIN="$ADMIN" UI_USERS="${USERS[*]}" UI_PASSES="${PASSES[*]}" UI_EXAMS="${EXAMS[*]}" UI_PRACS="${PRACS[*]}" node test/ui-multi-choice.mjs
