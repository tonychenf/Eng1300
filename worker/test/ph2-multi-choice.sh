#!/usr/bin/env bash
# 多选题、改题型（2026-12-22，用户："选择的时候现在只能单选，但是可能有多选……如果要进一步修改题型的话，可以进入校对页"），服务端整条：
#   迁移 0026（补题型、老题按答案改成多选、重跑不冲掉管理员改的）→ 导入一份带多选题的 Word（模型把题型全写成单选）→
#   旧草稿一键改题型 → 出答案（资料几个字母的照资料、没有的要全部选项）→ 核答案队列 → 校对页接口改题型
#   （单选 ↔ 多选 ↔ 简答 ↔ 填空，学员做过的只许单选 ↔ 多选）→ 学员练习、模考、错题本。
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8761          # 端口表见 CLAUDE.md
STUB_PORT=8880
ROOT="http://127.0.0.1:$PORT"
BASE="$ROOT/api"
STUB="http://127.0.0.1:$STUB_PORT"
WORK=$(mktemp -d)
PASS=0; FAIL=0

check() {
  local desc="$1" got="$2" want="$3"
  if [ "$got" = "$want" ]; then PASS=$((PASS+1)); echo "  OK   $desc";
  else FAIL=$((FAIL+1)); echo "  FAIL $desc (期望 $want, 实际 $got)"; fi
}
cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill -- "-$SERVER_PID" 2>/dev/null
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null
  rm -rf "$ROOT_DIR/.wrangler" "$WORK"
  rm -f .dev.vars
}
trap cleanup EXIT
source "$ROOT_DIR/test/lib/d1.sh"
[ -d public ] || { echo "worker/public 不存在。先跑：npm run build --prefix web"; exit 1; }

echo "== 准备：0026 之前的库，里面有几道按单选存着的题 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-ph2mc
SETUP_TOKEN=test-setup-ph2mc
ENCRYPTION_KEY=test-encryption-key-ph2mc
VARS
migrate() { npx wrangler d1 execute "$D1_NAME" --local --file="$1" >/dev/null 2>&1 || { echo "迁移 $1 失败"; exit 1; }; }
for m in migrations/*.sql; do [[ "$m" < "migrations/0026" ]] && migrate "$m"; done
# 老题：题号、题型、答案、答案状态、资料答案（答案都是 0026 之前存得进去的样子）
OLD='["A. 甲","B. 乙","C. 丙","D. 丁"]'
{
  echo "INSERT INTO exams (exam_id, course_code, title, year, month, label, order_key, status) VALUES ('old-1', 'biochem-main', '老题', 0, 0, '老题', 1, '待校对');"
  echo "INSERT INTO sections (section_id, exam_id, ord, type) VALUES ('old-1-s', 'old-1', 1, '选择题');"
  ord=0
  for spec in 'ABD|已确认|' 'C、A|待核|' 'ABE|待核|' 'A|待核|A、B、D' 'A|已确认|A、C' '|缺答案|bc' 'B|待核|B'; do
    IFS='|' read -r ans st book <<< "$spec"; ord=$((ord+1))
    echo "INSERT INTO questions (question_id, exam_id, section_id, course_code, subject_id, ord, section_type, question_type, stem, options, answer, answer_state, answer_source, status)
      SELECT 'old-$ord', 'old-1', 'old-1-s', 'biochem-main', subject_id, $ord, '选择题', 'single_choice', '老题 $ord', '$OLD', NULLIF('$ans', ''), '$st', 'AI', '草稿' FROM courses WHERE course_code = 'biochem-main';"
    [ -z "$book" ] || echo "INSERT INTO answer_review_flags (question_id, book_answer) VALUES ('old-$ord', '$book');"
  done
} > "$WORK/old.sql"
npx wrangler d1 execute "$D1_NAME" --local --file="$WORK/old.sql" > "$WORK/old.log" 2>&1 || { echo "老题没写进去："; tail -5 "$WORK/old.log"; exit 1; }
check "0026 之前一门课都没有多选题型" "$(one "SELECT COUNT(*) FROM subject_question_types WHERE answer_shape = 'CHOICE_MANY';")" "0"
order_of() { one "SELECT group_concat(type_code, ',') FROM (SELECT type_code FROM subject_question_types t JOIN subjects s ON s.subject_id = t.subject_id WHERE s.code = '$1' AND type_code <> 'multi_choice' ORDER BY t.sort_order);"; }
BIO_ORDER=$(order_of biochem)
[[ "$BIO_ORDER" == *single_choice* ]] || { echo "读不到生化的题型顺序（$BIO_ORDER）"; exit 1; }
migrate migrations/0026_multi_choice.sql

echo
echo "== 迁移 0026：补题型 =="
check "有单选题型的课都有了多选，英语不加（真题里没有）" \
  "$(one "SELECT group_concat(code, ',') FROM (SELECT s.code FROM subjects s JOIN subject_question_types t ON t.subject_id = s.subject_id AND t.answer_shape = 'CHOICE_MANY' ORDER BY s.code);")" \
  "$(one "SELECT group_concat(code, ',') FROM (SELECT s.code FROM subjects s JOIN subject_question_types t ON t.subject_id = s.subject_id AND t.type_code = 'single_choice' WHERE s.code <> 'english' ORDER BY s.code);")"
check "生化：多选紧跟在单选后面，别的题型先后不变" \
  "$(one "SELECT m.sort_order - o.sort_order FROM subject_question_types m JOIN subject_question_types o ON o.subject_id = m.subject_id AND o.type_code = 'single_choice' JOIN subjects s ON s.subject_id = m.subject_id WHERE s.code = 'biochem' AND m.type_code = 'multi_choice';")/$(order_of biochem)" "1/$BIO_ORDER"
check "没有两种题型排在同一个位置" \
  "$(one "SELECT COUNT(*) FROM (SELECT subject_id, sort_order FROM subject_question_types WHERE subject_id IN (SELECT subject_id FROM subject_question_types WHERE type_code = 'multi_choice') GROUP BY 1, 2 HAVING COUNT(*) > 1);")" "0"
old() { one "SELECT replace(question_type, '_choice', '') || ':' || COALESCE(answer, '-') || ':' || answer_state || ':' || answer_source FROM questions WHERE question_id = 'old-$1';"; }
echo "== 迁移 0026：老题 =="
check "答案存着 ABD 的已确认题 → 多选，答案不变、还是已确认" "$(old 1)" "multi:ABD:已确认:AI"
check "「C、A」→ 多选，按字母排好" "$(old 2)" "multi:AC:待核:AI"
check "ABE、只有四个选项：不动" "$(old 3)" "single:ABE:待核:AI"
check "没确认、资料答案「A、B、D」→ 多选，答案照资料、待核" "$(old 4)" "multi:ABD:待核:OFFICIAL"
check "确认过 A、资料答案却是「A、C」：人看过的不动" "$(old 5)" "single:A:已确认:AI"
check "缺答案、资料答案「bc」→ 多选 BC、待核" "$(old 6)" "multi:BC:待核:OFFICIAL"
check "资料答案就一个字母：还是单选" "$(old 7)" "single:B:待核:AI"
exec_sql "DELETE FROM subject_question_types WHERE type_code = 'multi_choice' AND subject_id = (SELECT subject_id FROM subjects WHERE code = 'pubeng');
          UPDATE questions SET question_type = 'single_choice', answer = 'AB' WHERE question_id = 'old-1';"
migrate migrations/0026_multi_choice.sql
# 后来加的迁移也要跑：服务起来之后用的是现在这一版代码（少了 0027 的表，导入的 cron 当场报没有这张表）
for m in migrations/*.sql; do [[ "$m" > "migrations/0026_multi_choice.sql" ]] && migrate "$m"; done
check "再部署一次：管理员删掉的多选题型不插回来，改过的题不再改" \
  "$(one "SELECT COUNT(*) FROM subject_question_types t JOIN subjects s ON s.subject_id = t.subject_id WHERE s.code = 'pubeng' AND type_code = 'multi_choice';")/$(old 1)" "0/single:AB:已确认:AI"
exec_sql "UPDATE questions SET question_type = 'multi_choice', answer = 'ABD' WHERE question_id = 'old-1';
          UPDATE system_settings SET value = '1000' WHERE key IN ('limit.exam_per_minute', 'limit.exam_per_day');"

echo
echo "== 启动 AI 替身与服务，开一门新课 =="
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ph2-multi-choice-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ph2-multi-choice-dev.log
setsid npx wrangler dev --local --test-scheduled --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-ph2mc' -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
code() { curl -s -o "$WORK/last.json" -w '%{http_code}' -H 'Content-Type: application/json' "$@"; }
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
for p in PARSING TEXT_PARSING; do
  A -X PUT "$BASE/admin/ai/settings/$p" -d "$(jq -n --arg u "$STUB/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-split"}')" >/dev/null
done
check "开一门新课（不参照别的）→ 201" "$(code -X POST "$BASE/admin/subjects" -H "Authorization: Bearer $ADMIN" -d '{"name":"多选课","code":"mc01","totalScore":20}')" "201"
SID=$(jq -r '.subject.subjectId' "$WORK/last.json")
check "新课自带多选题型，排在单选后面" \
  "$(one "SELECT group_concat(type_code || ':' || answer_shape, ',') FROM (SELECT * FROM subject_question_types WHERE subject_id = $SID ORDER BY sort_order LIMIT 2);")" "single_choice:CHOICE_ONE,multi_choice:CHOICE_MANY"
PW=$(A -X POST "$BASE/admin/users" -d '{"username":"MC01","subjects":["mc01"]}' | jq -r '.initialPassword')
STU=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d "$(jq -n --arg p "$PW" '{username:"MC01",password:$p}')" | jq -r '.token')
U() { curl -s -H "Authorization: Bearer $STU" -H 'Content-Type: application/json' "$@"; }

echo
echo "== 导入一份 Word：第二部分是多选（模型把题型全写成单选、选项只读到 D） =="
cat > "$WORK/doc.txt" <<'DOC'
一、单项选择题
1. 下列第一项是
A) 甲一  B) 乙一  C) 丙一  D) 丁一
答案：B
2. 下列两项都对
A) 甲二  B) 乙二  C) 丙二  D) 丁二
答案：A、C
3. 下列没给答案
A) 甲三  B) 乙三  C) 丙三  D) 丁三
【short_answer】4. 简述甲的特点。
甲的特点是一
二、多项选择题
1. 下列属于五项之内的有
A) 甲四  B) 乙四  C) 丙四  D) 丁四  E) 戊四
答案：E、A、C
2. 下列没给答案的多选有
A) 甲五  B) 乙五  C) 丙五  D) 丁五
3. 【不服】下列资料说是两项
A) 甲六  B) 乙六  C) 丙六  D) 丁六
答案：AB
4. 【只选一个】下列没给答案
A) 甲七  B) 乙七  C) 丙七  D) 丁七
DOC
JOB=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"mc01","title":"多选一章"}' | jq -r '.id')
A -X PUT "$BASE/admin/import/jobs/$JOB/pages/1" -d "$(jq -Rs '{text: ., source: {kind: "docx", filename: "多选.docx", part: 1, parts: 1}}' "$WORK/doc.txt")" >/dev/null
A -X POST "$BASE/admin/import/jobs/$JOB/start" -d '{}' >/dev/null
for i in 1 2; do curl -s -m 300 -o /dev/null "$ROOT/cdn-cgi/local/scheduled?cron=*+*+*+*+*"; done
job() { A "$BASE/admin/import/jobs/$JOB" > "$WORK/job.json"; }
job
brief() { jq -r '[.draft.sections[].questions[] | "\(.no):\(.questionType | sub("_choice"; "")):\(.answer // "-")"] | join(" ")' "$WORK/job.json"; }
WANT_DRAFT="1:single:B 2:multi:AC 3:single:- 4:short_answer:甲的特点是一 1:multi:ACE 2:multi:- 3:multi:AB 4:multi:-"
check "拆题之后：大题名写多选的、答案有几个字母的都是多选，答案按字母排好" "$(brief)" "$WANT_DRAFT"
check "多选第 1 题的选项 E 从原文找回来了" "$(jq -r '[.draft.sections[].questions[] | select(.stem | contains("五项之内")) | .options | length] | first' "$WORK/job.json")" "5"
check "大题名写着单选、答案却有两个的那道标了疑点；别的多选没有" \
  "$(jq -r '[.issues[] | select(.rule == "doubt" or .rule == "answer") | .qid] as $q | [.draft.sections[].questions[] | select(.id as $i | $q | index($i)) | .stem] | unique | join(",")' "$WORK/job.json")" "下列两项都对"
check "页面拿得到题型的作答形态" "$(jq -r '[.types[] | select(.code == "multi_choice" or .code == "single_choice") | .answerShape] | join(",")' "$WORK/job.json")" "CHOICE_ONE,CHOICE_MANY"

echo "== 旧草稿（加多选题型之前拆的，都按单选放着）：一下改过来 =="
exec_sql "UPDATE import_jobs SET draft_json = replace(draft_json, 'multi_choice', 'single_choice') WHERE job_id = '$JOB';"
job
check "先确认改坏了：一道多选都没有" "$(brief | grep -o ':multi:' | wc -l | tr -d ' ')" "0"
N_MULTI=$(grep -o ':multi:' <<< "$WANT_DRAFT" | wc -l | tr -d ' ')
check "学员令牌 → 403" "$(code -X POST "$BASE/admin/import/jobs/$JOB/settle-choices" -H "Authorization: Bearer $STU" -d '{}')" "403"
check "一键改题型 → 改了 $N_MULTI 道" "$(code -X POST "$BASE/admin/import/jobs/$JOB/settle-choices" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.changed' "$WORK/last.json")" "200/$N_MULTI"
job
check "  和拆题时自动定的一样" "$(brief)" "$WANT_DRAFT"
check "  再点一次：0 道" "$(code -X POST "$BASE/admin/import/jobs/$JOB/settle-choices" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.changed' "$WORK/last.json")" "200/0"

echo
echo "== 入库、出答案 =="
A -X POST "$BASE/admin/import/jobs/$JOB/issues/resolve" -d "$(jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}' "$WORK/job.json")" >/dev/null
check "入库 → 200" "$(code -X POST "$BASE/admin/import/jobs/$JOB/commit" -H "Authorization: Bearer $ADMIN" -d '{}')" "200"
EXAM=$(jq -r '.examId' "$WORK/last.json")
check "出答案 → 200，没有失败的" "$(code -X POST "$BASE/admin/bank/exams/$EXAM/ai-answers" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.failures | length' "$WORK/last.json")" "200/0"
Q() { one "SELECT question_id FROM questions WHERE exam_id = '$EXAM' AND instr(stem, '$1') > 0;"; }
state() { one "SELECT replace(question_type, '_choice', '') || ':' || COALESCE(answer, '-') || ':' || answer_state || ':' || answer_source || ':' || status FROM questions WHERE question_id = '$1';"; }
M1=$(Q '五项之内'); M2=$(Q '没给答案的多选'); M3=$(Q '资料说是两项'); M4=$(Q '只选一个'); S1=$(Q '第一项是'); S2=$(Q '两项都对'); S3=$(Q '下列没给答案'); T1=$(Q '简述甲')
S3=$(one "SELECT question_id FROM questions WHERE exam_id = '$EXAM' AND stem = '下列没给答案';")
check "资料答案 ACE：照资料" "$(state "$M1")" "multi:ACE:待核:OFFICIAL:草稿"
check "没有资料答案的多选：AI 选出的几个都存下（替身回前两个）" "$(state "$M2")" "multi:AB:待核:AI:草稿"
check "AI 选的和资料不一样：答案还是资料的，写进疑点" "$(state "$M3")/$(one "SELECT (instr(stem_problem, 'CD') > 0) || '/' || (instr(stem_problem, 'AB') > 0) FROM answer_review_flags WHERE question_id = '$M3';")" "multi:AB:待核:OFFICIAL:草稿/1/1"
check "多选题 AI 只选出一个：收下，写进疑点让人看" "$(state "$M4")/$(one "SELECT instr(stem_problem, '只选出了一个') > 0 FROM answer_review_flags WHERE question_id = '$M4';")" "multi:A:待核:AI:草稿/1"

echo
echo "== 核答案队列 =="
queue() { A "$BASE/admin/bank/exams/$1/answer-queue"; }
queue "$EXAM" > "$WORK/q.json"
item() { jq -r --arg q "$1" '[.flagged[], .rest[]] | map(select(.questionId == $q)) | first' "$WORK/q.json"; }
check "多选题标着 many、题型名是「多项选择」；单选的不是" "$(item "$M1" | jq -r '"\(.many)/\(.typeName)"') $(item "$S1" | jq -r '"\(.many)/\(.typeName)"')" "true/多项选择 false/单项选择"
check "ACE 和资料「ACE」一致，不算疑点" "$(item "$M1" | jq -r '.reasons | length')" "0"
check "页面拿得到本课的单选、多选（当场换题型用）" "$(jq -r '[.types[] | select(.widget == "choice") | .answerShape] | sort | join(",")' "$WORK/q.json")" "CHOICE_MANY,CHOICE_ONE"
# 老数据：单选题、资料答案几个字母
exec_sql "UPDATE questions SET question_type = 'single_choice', answer = 'A' WHERE question_id = '$S2';"
queue "$EXAM" > "$WORK/q.json"
check "单选题、资料答案「AC」：提示换成多选、答案 AC" "$(item "$S2" | jq -r '"\(.typeHint.code)/\(.typeHint.answer)/\([.reasons[].kind] | index("type") != null)"')" "multi_choice/AC/true"
queue old-1 > "$WORK/qold.json"
check "确认过的单选题、资料答案有几个字母：单列出来（不排回队列），别的不列" \
  "$(jq -r '"\([.doubtful[].questionId] | join(","))/\([.flagged[].questionId] | index("old-5"))"' "$WORK/qold.json")" "old-5/null"

echo
echo "== 改题型：单选 ↔ 多选 =="
patchq() { code -X PATCH "$BASE/admin/bank/questions/$1" -H "Authorization: Bearer $ADMIN" -d "$2"; }
err() { jq -r '.error // "-"' "$WORK/last.json"; }
check "一下改成多选、答案「C、A」、确认 → 存成 AC 已确认" \
  "$(patchq "$S2" '{"questionType":"multi_choice","answer":"C、A","answerState":"已确认"}')/$(state "$S2")" "200/multi:AC:已确认:OFFICIAL:草稿"
check "已确认的多选（两个答案）改回单选 → 422，一个字没动" \
  "$(patchq "$S2" '{"questionType":"single_choice","answerState":"已确认"}')/$(err)/$(state "$S2")" "422/answer_key_unusable/multi:AC:已确认:OFFICIAL:草稿"
check "换成单选、答案 A、确认 → 可以" "$(patchq "$S2" '{"questionType":"single_choice","answer":"A","answerState":"已确认"}')/$(state "$S2")" "200/single:A:已确认:OFFICIAL:草稿"
check "只改题型、没说确认 → 退回待核" "$(patchq "$S2" '{"questionType":"multi_choice"}')/$(state "$S2")" "200/multi:A:待核:OFFICIAL:草稿"
check "多选答案里有选项没有的字母：确认不了" "$(patchq "$M2" '{"answer":"AE","answerState":"已确认"}')/$(err)" "422/answer_key_unusable"
check "没有的题型 → 400" "$(patchq "$S2" '{"questionType":"nope"}')/$(err)" "400/invalid_type"

echo "== 改题型：答案换地方的 =="
check "简答（一个采分点）→ 单选、没给选项 → 422 options_required，没动" \
  "$(patchq "$T1" '{"questionType":"single_choice"}')/$(err)/$(one "SELECT question_type || '/' || (SELECT COUNT(*) FROM question_items WHERE question_id = '$T1') FROM questions WHERE question_id = '$T1';")" \
  "422/options_required/short_answer/$(one "SELECT COUNT(*) FROM question_items WHERE question_id = '$T1';")"
check "简答 → 多选，带上选项、答案、确认 → 采分点没了，答案是字母" \
  "$(patchq "$T1" '{"questionType":"multi_choice","options":["A. 一","B. 二","C. 三","D. 四"],"answer":"BA","answerState":"已确认"}')/$(state "$T1")/$(one "SELECT COUNT(*) FROM question_items WHERE question_id = '$T1';")" "200/multi:AB:已确认:$(one "SELECT answer_source FROM questions WHERE question_id = '$T1';"):草稿/0"
check "多选 → 简答、同一次加两个采分点并确认：选项和字母都没了，采分点从 1 编" \
  "$(patchq "$T1" '{"questionType":"short_answer","addItems":[{"answer":"要点一","weight":1},{"answer":"要点二","weight":2}],"answerState":"已确认"}')/$(one "SELECT question_type || '/' || COALESCE(options, '-') || '/' || COALESCE(answer, '-') || '/' || answer_state FROM questions WHERE question_id = '$T1';")/$(one "SELECT group_concat(item_ord || item_kind || answer || CAST(weight AS INTEGER), ',') FROM (SELECT * FROM question_items WHERE question_id = '$T1' ORDER BY item_ord);")" \
  "200/short_answer/-/-/已确认/1SCORE_POINT要点一1,2SCORE_POINT要点二2"
check "简答 → 填空、题干两个空：两个采分点的字正好填进两个空，退回待核" \
  "$(patchq "$T1" '{"questionType":"fill_text","stem":"甲＿＿，乙＿＿"}')/$(one "SELECT answer_state FROM questions WHERE question_id = '$T1';")/$(one "SELECT group_concat(item_ord || item_kind || answer, ',') FROM (SELECT * FROM question_items WHERE question_id = '$T1' ORDER BY item_ord);")" "200/待核/1BLANK要点一,2BLANK要点二"
check "填空 → 简答、同一次改掉第 1 点、删掉第 2 点（对着搬过来的采分点说）" \
  "$(patchq "$T1" '{"questionType":"short_answer","items":[{"ord":1,"answer":"改过的"}],"removeItems":[2],"answerState":"已确认"}')/$(one "SELECT group_concat(item_ord || item_kind || answer, ',') FROM question_items WHERE question_id = '$T1';")" "200/1SCORE_POINT改过的"
check "选择题 → 简答、没有采分点就想确认 → 422，题型也没改" \
  "$(patchq "$S3" '{"questionType":"short_answer","answerState":"已确认"}')/$(one "SELECT question_type || '/' || (options IS NOT NULL) FROM questions WHERE question_id = '$S3';")" "422/single_choice/1"

echo
echo "== 校对页的一个按钮（答案已确认 + 题目已发布 + 标记已校对一起存） =="
A -X POST "$BASE/admin/bank/exams/$EXAM/confirm-rest" -d "$(queue "$EXAM" | jq -c '{ids: [.rest[].questionId]}')" >/dev/null
check "一次存三样" \
  "$(patchq "$M1" '{"answerState":"已确认","status":"已发布","reviewed":true}')/$(state "$M1")/$(one "SELECT reviewed FROM questions WHERE question_id = '$M1';")" "200/multi:ACE:已确认:OFFICIAL:已发布/1"
check "还没有答案的题存不了，说得出为什么" "$(patchq "$M1" '{"answer":null,"answerState":"已确认","status":"已发布","reviewed":true}')/$(jq -r '.message | length > 0' "$WORK/last.json")/$(state "$M1")" "422/true/multi:ACE:已确认:OFFICIAL:已发布"
GETQ=$(A "$BASE/admin/bank/exams/$EXAM")
check "校对页拿得到题型列表和每道题的题型名" \
  "$(jq -r --arg q "$M1" '"\([.types[].code] | sort | join(","))/\([.sections[].questions[] | select(.question_id == $q) | .typeName] | first)"' <<< "$GETQ")" \
  "$(one "SELECT group_concat(type_code, ',') FROM (SELECT type_code FROM subject_question_types WHERE subject_id = $SID ORDER BY type_code);")/多项选择"

echo
echo "== 发布，学员做多选题 =="
for q in "$M2" "$M3" "$S1" "$S2" "$S3" "$T1"; do patchq "$q" '{"answerState":"已确认"}' >/dev/null; done
patchq "$M4" '{"answer":"AD","answerState":"已确认"}' >/dev/null
A -X POST "$BASE/admin/bank/exams/$EXAM/publish" -d '{}' > "$WORK/pub.json"
N_ALL=$(one "SELECT COUNT(*) FROM questions WHERE exam_id = '$EXAM';")
check "整章发布：$N_ALL 道都发布了" "$(jq -r '.published' "$WORK/pub.json")/$(one "SELECT COUNT(*) FROM questions WHERE exam_id = '$EXAM' AND status = '已发布';")" "$N_ALL/$N_ALL"
N_MQ=$(one "SELECT COUNT(*) FROM questions WHERE exam_id = '$EXAM' AND question_type = 'multi_choice';")
V=$(A "$BASE/admin/subjects/$SID/template" | jq -r '.version')
check "组卷模板能选多选题：$N_MQ 道多选" \
  "$(code -X PUT "$BASE/admin/subjects/$SID/template" -H "Authorization: Bearer $ADMIN" -d "$(jq -nc --argjson v "$V" --argjson n "$N_MQ" '{version:$v,items:[{label:"多选题",filter:{questionTypes:["multi_choice"]},pickUnit:"QUESTION",questionCount:$n,scorePerQuestion:(20 / $n)}]}')")" "200"
AID=$(U -X POST "$BASE/exams/generate" -d '{"courseCode":"mc01-main"}' | jq -r '.attemptId // empty')
[ -n "$AID" ] || { echo "组卷失败"; exit 1; }
U "$BASE/attempts/$AID" > "$WORK/att.json"
check "卷子里每道多选题都告诉页面能选几个（many）" "$(jq -r '[.. | objects | select(has("questionId") and has("many")) | .many] | "\(length)/\(all)"' "$WORK/att.json")" "$N_MQ/true"
ans() { U -o /dev/null -X PUT "$BASE/attempts/$AID/answers" -d "$(jq -nc --arg q "$1" --arg a "$2" '{questionId:$q,answer:$a}')"; }
ans "$M1" 'EAC'      # 全对，先后随便
ans "$M2" 'A'        # 少选
ans "$M3" 'ABC'      # 多选
[ "$N_MQ" -ge 5 ] && ans "$S2" 'A'
U -X POST "$BASE/attempts/$AID/submit" -d '{}' >/dev/null
rec() { one "SELECT is_correct || '/' || (score > 0) || '/' || COALESCE(user_answer, '-') FROM answer_records WHERE attempt_id = '$AID' AND question_id = '$1';"; }
check "全选对了：对（点的先后不影响）" "$(rec "$M1" | cut -d/ -f1,2)" "1/1"
check "少选、多选都不得分" "$(rec "$M2" | cut -d/ -f1,2) $(rec "$M3" | cut -d/ -f1,2)" "0/0 0/0"
U "$BASE/wrongbook?courseCode=mc01-main" > "$WORK/wb.json"
check "少选的进了错题本：你的答案 A、正确答案 AB" "$(jq -r --arg q "$M2" '[.. | objects | select(.questionId? == $q)] | first | "\(.lastAnswer)/\(.correctAnswer)"' "$WORK/wb.json")" "A/AB"
PID=$(U -X POST "$BASE/practice/start" -d '{"courseCode":"mc01-main"}' | jq -r '.attemptId // .id // empty')
seen=""
for i in $(seq 1 "$N_ALL"); do
  NX=$(U "$BASE/practice/$PID/next"); QID=$(jq -r '.question.questionId // empty' <<< "$NX"); [ -n "$QID" ] || break
  [ "$(jq -r '.question.many' <<< "$NX")" = "$(one "SELECT CASE question_type WHEN 'multi_choice' THEN 'true' ELSE 'false' END FROM questions WHERE question_id = '$QID';")" ] || seen="$seen!$QID"
  if [ "$QID" = "$M1" ]; then
    PA=$(U -X POST "$BASE/practice/$PID/answer" -d "$(jq -nc --arg q "$QID" '{questionId:$q,answer:"ACE"}')"); seen="$seen M1:$(jq -r '"\(.isCorrect)/\(.correctAnswer)"' <<< "$PA")"
  else U -o /dev/null -X POST "$BASE/practice/$PID/answer" -d "$(jq -nc --arg q "$QID" '{questionId:$q,answer:"A"}')"; fi
done
check "练习：每道题的 many 都和题型对得上；多选选全了算对、反馈里给出全部字母" "$seen" " M1:1/ACE"

echo
echo "== 学员做过的题：单选 ↔ 多选随便换，换答案结构的不行 =="
check "多选 → 单选（答案一个字母、确认）→ 可以" "$(patchq "$M2" '{"questionType":"single_choice","answer":"B","answerState":"已确认"}')/$(state "$M2")" "200/single:B:已确认:AI:已发布"
check "只改题型不确认 → 撤回草稿、待核（不把没核过的留在线上）" "$(patchq "$M2" '{"questionType":"multi_choice"}')/$(state "$M2")" "200/multi:B:待核:AI:草稿"
check "多选 → 简答 → 409 question_type_locked，没动" "$(patchq "$M1" '{"questionType":"short_answer"}')/$(err)/$(state "$M1")" "409/question_type_locked/multi:ACE:已确认:OFFICIAL:已发布"
check "线上不变量：已发布却判不满分的题 0 道" "$(A "$BASE/admin/bank/stats" | jq -r '[.. | objects | .publishedUngradable? // empty] | map(if type == "array" then length else . end) | add // 0')" "0"

echo
echo "== 小结: $PASS 通过, $FAIL 失败 =="
[ "$FAIL" = 0 ]
