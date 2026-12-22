#!/usr/bin/env bash
# 查重（2026-12-22，用户："如果上传相同的试卷，是不是会出现相同的题呀？……如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"），服务端整条：
#   先导入一份卷子、出答案 → 同一份再导一次：全认出来、入不了库、什么都没写 →
#   改过几处的同一份：一样的排除、答案不一样和几乎一样的让人看、排除了的不冒出"题号跳了" → 还是要加 / 又不加 → 入库 →
#   停用了的不算有、别的学科不算 → 题库文件（json-direct）上传：试解析列出来、只加没有的、keepDup。
# 比法本身（归一化、整篇原文、选项乱序……）在 bank-dup.test.mjs 里测，这里测接口接对了没有。
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8759          # 端口表见 CLAUDE.md
STUB_PORT=8878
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

echo "== 准备 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-ph2dd
SETUP_TOKEN=test-setup-ph2dd
ENCRYPTION_KEY=test-encryption-key-ph2dd
VARS
for m in migrations/*.sql; do npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "迁移 $m 失败"; exit 1; }; done
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ph2-dedup-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ph2-dedup-dev.log
setsid npx wrangler dev --local --test-scheduled --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-ph2dd' -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
code() { curl -s -o "$WORK/last.json" -w '%{http_code}' -H 'Content-Type: application/json' -H "Authorization: Bearer $ADMIN" "$@"; }
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
err() { jq -r '.error // "-"' "$WORK/last.json"; }
for p in PARSING TEXT_PARSING; do
  A -X PUT "$BASE/admin/ai/settings/$p" -d "$(jq -n --arg u "$STUB/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-split"}')" >/dev/null
done
for s in dd01 dd02; do A -X POST "$BASE/admin/subjects" -d "{\"name\":\"查重课 $s\",\"code\":\"$s\",\"totalScore\":20}" >/dev/null; done
check "（前提）两门新课开好了" "$(one "SELECT COUNT(*) FROM subjects WHERE code IN ('dd01', 'dd02');")" "2"
SID=$(one "SELECT subject_id FROM subjects WHERE code = 'dd01';")

# 导一份 Word（浏览器读好的文字）走到待核对。参数：学科 名字 文字文件；JOB 是任务号
import_doc() {
  JOB=$(A -X POST "$BASE/admin/import/jobs" -d "$(jq -n --arg s "$1" --arg t "$2" '{subjectCode: $s, title: $t}')" | jq -r '.id')
  A -X PUT "$BASE/admin/import/jobs/$JOB/pages/1" -d "$(jq -Rs '{text: ., source: {kind: "docx", filename: "卷子.docx", part: 1, parts: 1}}' "$3")" >/dev/null
  A -X POST "$BASE/admin/import/jobs/$JOB/start" -d '{}' >/dev/null
  for i in 1 2; do curl -s -m 300 -o /dev/null "$ROOT/cdn-cgi/local/scheduled?cron=*+*+*+*+*"; done
  job
}
job() { A "$BASE/admin/import/jobs/$JOB" > "$WORK/job.json"; }
# 草稿里第 N 道（按题号）的 id；排除了的题号；要看的可疑处
qid() { jq -r --argjson n "$1" '[.draft.sections[].questions[] | select(.no == $n) | .id] | first' "$WORK/job.json"; }
outs() { jq -r '([.draft.sections[].questions[] | {(.id): .no}] | add) as $no | [.duplicates[] | select(.kept | not) | .ids[] | $no[.]] | sort | join(",")' "$WORK/job.json"; }
open() { jq -r '([.draft.sections[].questions[] | {(.id): .no}] | add) as $no | [.issues[] | select(.resolved | not) | "\(.rule)\(if .kind then "-" + .kind else "" end):\($no[.qid // ""] // "-")"] | sort | join(" ")' "$WORK/job.json"; }
resolve_all() { A -X POST "$BASE/admin/import/jobs/$JOB/issues/resolve" -d "$(jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}' "$WORK/job.json")" >/dev/null; }
commit() { code -X POST "$BASE/admin/import/jobs/$JOB/commit" -d '{}'; }
in_bank() { one "SELECT COUNT(*) FROM questions WHERE subject_id = $SID;"; }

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
【short_answer】6. 简述学习策略的种类
认知策略
元认知策略
资源管理策略
DOC

echo
echo "== 第一次导入：什么都不重复 =="
import_doc dd01 '期末卷' "$WORK/a.txt"
check "拆出 6 道，一道重复的都没有" "$(jq -r '[.draft.sections[].questions[]] | length' "$WORK/job.json")/$(jq -r '.duplicates | length' "$WORK/job.json")" "6/0"
resolve_all
check "入库 → 200，加了 6 道、重复 0 道" "$(commit)/$(jq -r '"\(.questions)/\(.duplicates)"' "$WORK/last.json")" "200/6/0"
E1=$(jq -r '.examId' "$WORK/last.json")
job
check "入库之后再打开：不会说自己的题和自己重复" "$(jq -r '"\(.duplicates | length)/\([.issues[] | select(.rule == "dup")] | length)"' "$WORK/job.json")" "0/0"
A -X POST "$BASE/admin/bank/exams/$E1/ai-answers" -d '{}' > "$WORK/gen.json"
check "（前提）简答题的答案是 AI 拆的采分点，不在 answer 里" \
  "$(one "SELECT (answer IS NULL) || '/' || ((SELECT COUNT(*) FROM question_items i WHERE i.question_id = q.question_id AND item_kind = 'SCORE_POINT') > 0) FROM questions q WHERE exam_id = '$E1' AND question_type = 'short_answer';")" "1/1"

echo
echo "== 同一份再导一次：一道都不加 =="
import_doc dd01 '期末卷（又传一次）' "$WORK/a.txt"
check "6 道全认出来了，没有要看的" "$(outs)/$(open)" "1,2,3,4,5,6/"
check "说得出和哪一份的第几题一样" "$(jq -r '[.duplicates[] | "\(.label)-\(.no)"] | sort | join(" ")' "$WORK/job.json")" "期末卷-1 期末卷-2 期末卷-3 期末卷-4 期末卷-5 期末卷-6"
check "（前提）每一条都指着那份卷里的题" "$(jq -r --arg e "$E1" '[.duplicates[] | select(.examId == $e and (.questionId | startswith($e)))] | length' "$WORK/job.json")" "6"
N_EXAMS=$(one "SELECT COUNT(*) FROM exams;")
check "入库 → 422 all_duplicates，说清有几道" "$(commit)/$(err)/$(jq -r '.message | test("6 道")' "$WORK/last.json")" "422/all_duplicates/true"
check "  题库还是 6 道，没有建出空的内容组，任务还停在待核对" "$(in_bank)/$(one "SELECT COUNT(*) FROM exams;")/$(jq -r '.job.status' "$WORK/job.json")" "6/$N_EXAMS/待核对"
A -X POST "$BASE/admin/import/jobs/$JOB/abandon" -d '{}' >/dev/null

echo
echo "== 改过几处的同一份 =="
# 1 一样；2 答案不一样；3 这份没写答案，旁边手写了两个没划掉的（这道不重复的话是一处要看的）；4 认错一个字；5 选项换了先后（答案还是「正强化」）；6 一样；7 新的；8 和 7 一样（拍重了）
cat > "$WORK/b.txt" <<'DOC'
一、单项选择题
1. 学习者有意识地制定的有关学习过程的方案称为（　　）。
A) 学习策略  B) 学习动机  C) 学习风格  D) 学习迁移
答案：A
2. 下列关于负强化的说法，哪一项是正确的
A) 撤去厌恶刺激  B) 给予惩罚  C) 不予理睬  D) 给予奖励
答案：B
3. 提出最近发展区理论的心理学家是哪一位【手写：B】【手写：C】
A) 皮亚杰  B) 维果茨基  C) 布鲁纳  D) 奥苏贝尔
4. 先前学习对后继学习产生的影晌在心理学上叫做
A) 顺向迁移  B) 逆向迁移  C) 负迁移  D) 零迁移
答案：A
5. 在课堂上及时表扬学生属于下列哪一种做法
A) 负强化  B) 正强化  C) 惩罚  D) 消退
答案：B
【short_answer】6. 简述学习策略的种类
认知策略
元认知策略
资源管理策略
7. 这一道题库里从来没有出现过
A) 子  B) 丑  C) 寅  D) 卯
答案：C
8. 这一道题库里从来没有出现过
A) 子  B) 丑  C) 寅  D) 卯
答案：C
DOC
import_doc dd01 '期末卷（改过）' "$WORK/b.txt"
check "一样的（含没写答案的、选项换了先后的、这份里重复的）都排除" "$(outs)" "1,3,5,6,8"
check "要看的只有两处：答案不一样的、差一个字的；没有冒出「题号跳了」" "$(open)" "dup-answer:2 dup-near:4"
check "第 3 题注明这份没写答案；第 8 题说和这份资料里第 7 题一样" \
  "$(jq -r --arg a "$(qid 3)" --arg b "$(qid 8)" '[.duplicates[] | select(.ids[0] == $a or .ids[0] == $b) | "\(.where)/\(.no)/\(.noAnswer)"] | sort | join(" ")' "$WORK/job.json")" "bank/3/true here/7/false"
check "答案不一样的那句：两边的答案、怎么处理都写着，带着题库里那道的编号" \
  "$(jq -r --arg e "$E1" '.issues[] | select(.kind == "answer") | "\(.message | contains("这份是「B. 给予惩罚」，题库里是「A. 撤去厌恶刺激」"))/\(.message | contains("要加就点「没问题」"))/\(.bank.examId == $e)"' "$WORK/job.json")" "true/true/true"
check "  （前提）排除了的第 3 题自己带着疑点（手写的两个没划掉），不拿来问人" "$(jq -r '[.draft.sections[].questions[] | select(.no == 3) | (.doubt // "" | contains("没划掉"))] | join(",")' "$WORK/job.json")" "true"
check "两处没看就入库 → 409" "$(commit)/$(err)" "409/issues_pending"

echo "== 还是要加 / 又不加了 =="
K1=$(qid 1)
keep() { code -X POST "$BASE/admin/import/jobs/$JOB/questions/keep" -d "$1"; }
check "说第 1 题还是要加 → 200" "$(keep "{\"ids\":[\"$K1\"],\"keep\":true}")" "200"
job
check "  不排除了，名单里还列着、标着要加" "$(outs)/$(jq -r --arg q "$K1" '[.duplicates[] | select(.ids[0] == $q) | .kept] | join(",")' "$WORK/job.json")" "3,5,6,8/true"
check "  不加了 → 又排除" "$(keep "{\"ids\":[\"$K1\"],\"keep\":false}")/$(job; outs)" "200/1,3,5,6,8"
check "草稿里没有的题 → 404；没说 keep → 400" "$(keep '{"ids":["q999"],"keep":true}') $(keep "{\"ids\":[\"$K1\"]}")" "404 400"
check "没登录 → 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/admin/import/jobs/$JOB/questions/keep" -H 'Content-Type: application/json' -d '{}')" "401"

echo "== 改了就重新比 =="
K2=$(qid 2)
A -X PATCH "$BASE/admin/import/jobs/$JOB/questions/$K2" -d '{"answer":"A"}' >/dev/null; job
check "第 2 题的答案改成和题库里一样 → 自动排除，要看的少一处" "$(outs)/$(open)" "1,2,3,5,6,8/dup-near:4"
A -X PATCH "$BASE/admin/import/jobs/$JOB/questions/$K2" -d '{"answer":"B"}' >/dev/null
A -X POST "$BASE/admin/import/jobs/$JOB/questions/marks" -d "{\"ids\":[\"$(qid 7)\"],\"deleted\":true}" >/dev/null; job
check "标记删除第 7 题 → 第 8 题不再算重复（留的是它）" "$(outs)" "1,3,5,6"
check "  和题库不沾边的题删掉，下一道照旧说题号跳了（要确认是故意的）" "$(open)" "dup-answer:2 dup-near:4 number:8"
A -X POST "$BASE/admin/import/jobs/$JOB/questions/marks" -d "{\"ids\":[\"$(qid 7)\"],\"deleted\":false}" >/dev/null; job

echo "== 入库：只加没有的 =="
K4=$(qid 4)
A -X POST "$BASE/admin/import/jobs/$JOB/questions/marks" -d "{\"ids\":[\"$K4\"],\"deleted\":true}" >/dev/null; job
check "和题库里差一个字的第 4 题不要了：少一处要看的，没有冒出「第 5 题的题号跳了」" "$(open)" "dup-answer:2"
K5=$(qid 5); keep "{\"ids\":[\"$K5\"],\"keep\":true}" >/dev/null; job
check "  第 5 题还是要加的时候也没有（以前会说题号从 3 跳到了 5）" "$(outs)/$(open)" "1,3,6,8/dup-answer:2"
keep "{\"ids\":[\"$K5\"],\"keep\":false}" >/dev/null; job
resolve_all
check "入库 → 200：加 2 道，5 道已经有了，删掉 1 道" "$(commit)/$(jq -r '"\(.questions)/\(.duplicates)/\(.deleted)"' "$WORK/last.json")" "200/2/5/1"
E2=$(jq -r '.examId' "$WORK/last.json")
check "  加进去的是答案不一样的那道和新的那道，资料答案都在" \
  "$(one "SELECT group_concat(substr(stem, 1, 6) || ':' || (SELECT book_answer FROM answer_review_flags f WHERE f.question_id = q.question_id), ' ') FROM (SELECT * FROM questions WHERE exam_id = '$E2' ORDER BY question_id) q;")" "下列关于负强:B 这一道题库里:C"
check "  操作记录里记了几道重复的" "$(one "SELECT json_extract(after_json, '\$.duplicates') FROM admin_audit WHERE action = 'import_job.commit' ORDER BY id DESC LIMIT 1;")" "5"

echo
echo "== 停用了的不算有，别的学科不算 =="
OLD3=$(one "SELECT question_id FROM questions WHERE exam_id = '$E1' AND instr(stem, '最近发展区') > 0;")
check "停用题库里的第 3 题 → 200" "$(code -X POST "$BASE/admin/bank/questions/$OLD3/retire" -d '{}')/$(one "SELECT retired_at IS NOT NULL FROM questions WHERE question_id = '$OLD3';")" "200/1"
import_doc dd01 '期末卷（停用之后）' "$WORK/a.txt"
check "那一道不再算重复，会加进去；第 2 题两份里有一份答案对得上，照样排除" "$(outs)/$(open)" "1,2,4,5,6/"
A -X POST "$BASE/admin/import/jobs/$JOB/abandon" -d '{}' >/dev/null
import_doc dd02 '另一门课的同一份' "$WORK/a.txt"
check "另一门课里导同一份：一道都不算重复" "$(outs)" ""
A -X POST "$BASE/admin/import/jobs/$JOB/abandon" -d '{}' >/dev/null

echo
echo "== 题库文件上传（json-direct） =="
jq -n '{groupId: "x", label: "文件卷", answerState: "已确认", answerSource: "OFFICIAL", answerReviewedBy: "t", answerReviewedAt: "2026-12-22",
  parsingNotes: [{kind: "解析存疑", note: "这一条说的是重复的那道", questionOrders: [1]}, {kind: "解析存疑", note: "这一条说的是新的那道", questionOrders: [3]}],
  sections: [
    {type: "单项选择题", order: 1, questions: [
      {order: 1, questionType: "single_choice", stem: "学习者有意识地制定的有关学习过程的方案称为", options: ["A. 学习策略", "B. 学习动机", "C. 学习风格", "D. 学习迁移"], answer: "A"},
      {order: 2, questionType: "single_choice", stem: "下列关于负强化的说法，哪一项是正确的", options: ["A. 撤去厌恶刺激", "B. 给予惩罚", "C. 不予理睬", "D. 给予奖励"], answer: "D"}]},
    {type: "再来一部分", order: 2, questions: [
      {order: 3, questionType: "single_choice", stem: "文件里新的一道题", options: ["A. 东", "B. 南", "C. 西", "D. 北"], answer: "C"}]},
    {type: "全是有的", order: 3, questions: [
      {order: 4, questionType: "single_choice", stem: "在课堂上及时表扬学生属于下列哪一种做法", options: ["A. 正强化", "B. 负强化", "C. 惩罚", "D. 消退"], answer: "A"}]}]}' > "$WORK/f.json"
up() { curl -s -o "$WORK/up.json" -w '%{http_code}' -X POST "$BASE/admin/bank/import?subjectCode=dd01&filename=f.json$1" -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/octet-stream' --data-binary @"$WORK/f.json"; }
BEFORE=$(in_bank)
check "试解析：4 道里 2 道已经有了、要加 2 道，答案不一样的说出来，没写库" \
  "$(up '&dryRun=1')/$(jq -r '"\(.duplicates | length)/\(.questions)/\([.similar[].kind] | join(","))"' "$WORK/up.json")/$(in_bank)" "200/2/2/answer/$BEFORE"
check "上传 → 200：只加没有的 2 道" "$(up '')/$(jq -r '.questions' "$WORK/up.json")/$(( $(in_bank) - BEFORE ))" "200/2/2"
G=$(jq -r '.groupId' "$WORK/up.json")
check "  全是重复题的那一部分没有建出来；只说重复题的解析记录没留，说新题的留着" \
  "$(one "SELECT group_concat(type, ',') FROM (SELECT type FROM sections WHERE exam_id = '$G' ORDER BY ord);")/$(one "SELECT group_concat(note, ',') FROM exam_parsing_notes WHERE exam_id = '$G';")" "单项选择题,再来一部分/这一条说的是新的那道"
check "再传一次 → 422 all_duplicates" "$(up '')/$(jq -r '.error' "$WORK/up.json")" "422/all_duplicates"
check "说了照样加（keepDup=1）→ 4 道全加" "$(up '&keepDup=1')/$(jq -r '.questions' "$WORK/up.json")" "200/4"

echo
echo "== 小结: $PASS 通过, $FAIL 失败 =="
[ "$FAIL" -eq 0 ]
