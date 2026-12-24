#!/usr/bin/env bash
# 组卷改版的端到端（2026-12-24）：在真的 workerd + D1 上，自己组卷 / 老师出的卷子 → 作答 → 交卷 → AI 批改 → 成绩。
#
# 大部分规则在 free-paper.test.mjs 里测过（node + sqlite，快）。这一套只测那边测不出来的：
#   - 线上 D1 一条语句最多 100 个绑定参数，sqlite 没有这个上限：150 题的卷要组得出、交得了、报告打得开；
#   - 一张卷 20 道主观题，AI 批改一次最多 12 道，要接着批完，成绩按得分率折算；
#   - 英语作文的评分标准满分 30，在"每题一样重"的卷里只算 1 题，不能一篇顶 30 题。
# 期望值从库里的题和采分点现算。
set -uo pipefail
cd "$(dirname "$0")/.."

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8756          # 端口表见 CLAUDE.md
STUB_PORT=8876
BASE="http://127.0.0.1:$PORT/api"
WORK=$(mktemp -d)
PASS=0; FAIL=0
check() {
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "  OK   $1";
  else FAIL=$((FAIL+1)); echo "  FAIL $1 (期望 $3, 实际 $2)"; fi
}
cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill -- "-$SERVER_PID" 2>/dev/null
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null
  rm -f .dev.vars; rm -rf "$WORK"
}
trap cleanup EXIT
[ -d public ] || { echo "worker/public 不存在。先跑：npm run build --prefix web"; exit 1; }

echo "== 准备本地数据库：英语 + 公共英语，全部确认并发布 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-papers
SETUP_TOKEN=test-setup-papers
ENCRYPTION_KEY=test-encryption-key-papers
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "迁移 $m 失败"; exit 1; }
done
for s in english pubeng; do
  SEED_SUBJECT_DIR="$(pwd)/../data/subjects/$s" node ../scripts/build-seed-sql.mjs "$WORK/seed-$s" > "$WORK/seed.log" 2>&1 \
    || { echo "$s 种子生成失败："; cat "$WORK/seed.log"; exit 1; }
  cat "$WORK/seed-$s"/*.sql > "$WORK/$s.sql"
  npx wrangler d1 execute "$D1_NAME" --local --file="$WORK/$s.sql" >/dev/null 2>&1 || { echo "导入 $s 失败"; exit 1; }
done
source test/lib/d1.sh
exec_sql "UPDATE questions SET answer_state = '已确认', answer_reviewed_by = 'papers' WHERE answer_state = '待核';
          UPDATE system_settings SET value = '1000' WHERE key IN ('limit.exam_per_minute', 'limit.exam_per_day');"
npx wrangler d1 execute "$D1_NAME" --local --file=test/fixtures/publish-all.sql >/dev/null 2>&1

node test/ai-stub.mjs "$STUB_PORT" > "$WORK/stub.log" 2>&1 & STUB_PID=$!
DEV_LOG=/tmp/papers-dev.log
setsid npx wrangler dev --local --port $PORT > "$DEV_LOG" 2>&1 < /dev/null & SERVER_PID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

J='Content-Type: application/json'
curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-papers' -H "$J" -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H "$J" -d '{"username":"admin","password":"adminpass123"}' | jq -r .token)
A() { curl -s -H "Authorization: Bearer $ADMIN" -H "$J" "$@"; }
A -o /dev/null -X PUT "$BASE/admin/ai/settings/TUTORING" \
  -d "$(jq -n --arg u "http://127.0.0.1:$STUB_PORT/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-model",protocol:"openai"}')"
P=$(A -X POST "$BASE/admin/users" -d '{"username":"PAPER1","subjects":["english","pubeng"]}' | jq -r .initialPassword)
STU=$(curl -s -X POST "$BASE/auth/login" -H "$J" -d "$(jq -n --arg p "$P" '{username:"PAPER1",password:$p}')" | jq -r .token)
S() { curl -s -H "Authorization: Bearer $STU" -H "$J" "$@"; }
code() { S -o "$WORK/last.json" -w '%{http_code}' "$@"; }
answer() { S -o /dev/null -X PUT "$BASE/attempts/$1/answers" -d "$(jq -n --arg q "$2" --arg a "$3" '{questionId:$q, answer:$a}')"; }

echo
echo "== 一百多题的卷：组卷、交卷、报告（D1 一条语句最多 100 个绑定参数） =="
EN=$(one "SELECT course_code FROM courses c JOIN subjects s ON s.subject_id = c.subject_id WHERE s.code = 'english';")
S "$BASE/exams/options?courseCode=$EN" > "$WORK/opt.json"
# 英语的题都跟着文章走（整篇一起考）：最大的两种题型各要大约 70 题
BIG=$(jq -c '[.groups[] | select(.needsAi == false)] | sort_by(-.questions) | .[:2] | map({key, count: (70 / (.questions / .units) | floor)})' "$WORK/opt.json")
check "options：至少有两种不用 AI 批改的题型、都是整篇的" "$(jq -r '[.groups[] | select(.needsAi == false and .passage)] | length >= 2' "$WORK/opt.json")" "true"
check "组 140 题左右的卷 → 201" "$(code -X POST "$BASE/exams/generate" -d "$(jq -n --arg c "$EN" --argjson t "$BIG" '{courseCode:$c, mode:"FREE", types:$t}')")" "201"
AT=$(jq -r .attemptId "$WORK/last.json"); N=$(jq -r .questionCount "$WORK/last.json")
check "（前提）题数 $N 超过 100：真的压到了参数上限" "$([ "$N" -gt 100 ] && [ "$N" -le 150 ] && echo 是)" "是"
check "上卷的题一道不重、和报的题数一致" "$(one "SELECT COUNT(DISTINCT question_id) FROM attempt_questions WHERE attempt_id = '$AT';")" "$N"
check "不止出自一份卷子" "$(one "SELECT COUNT(DISTINCT s.exam_id) > 1 FROM attempt_questions a JOIN questions q ON q.question_id = a.question_id JOIN sections s ON s.section_id = q.section_id WHERE a.attempt_id = '$AT';")" "1"
# 前 40 道按标准答案答，后面的空着
sql "SELECT a.question_id AS q, q.answer AS a FROM attempt_questions a JOIN questions q ON q.question_id = a.question_id WHERE a.attempt_id = '$AT' AND q.answer IS NOT NULL ORDER BY a.ord LIMIT 40;" \
  | jq -r '.[0].results[] | [.q, .a] | @tsv' > "$WORK/key.tsv"
while IFS=$'\t' read -r q a; do answer "$AT" "$q" "$a"; done < "$WORK/key.tsv"
check "交卷 → 200" "$(code -X POST "$BASE/attempts/$AT/submit" -d '{}')" "200"
check "每道题都有作答记录" "$(one "SELECT COUNT(*) FROM answer_records WHERE attempt_id = '$AT';")" "$N"
check "报告打得开 → 200" "$(code "$BASE/attempts/$AT/report")" "200"
check "报告：不设分值、答对 40 题" "$(jq -r '"\(.attempt.scoreMode)/\(.attempt.totalScore)"' "$WORK/last.json")" "PERCENT/40"
check "历史：得分率 = 40 / $N" "$(S "$BASE/history" | jq -r --arg a "$AT" --argjson n "$N" '.attempts[] | select(.attempt_id == $a) | ((.rate - 40 / $n) | fabs) < 0.0001')" "true"
check "做错的都进了错题本" "$(one "SELECT COUNT(*) FROM wrong_items WHERE last_attempt_id = '$AT';")" "$((N - 40))"

echo
echo "== 20 道主观题：AI 一次最多批 12 道，接着批完；按得分率折算 =="
PE=pubeng-main
S "$BASE/exams/options?courseCode=$PE" > "$WORK/opt2.json"
AIK=$(jq -c '[.groups[] | select(.needsAi)] | sort_by(.questions)' "$WORK/opt2.json")
# 几种翻译凑 20 道
TYPES=$(jq -c '. as $g | reduce range(0; length) as $i ({left: 20, out: []}; ($g[$i]) as $x | ([.left, $x.units] | min) as $n | if $n > 0 then {left: (.left - $n), out: (.out + [{key: $x.key, count: $n}])} else . end) | .out' <<< "$AIK")
check "组 20 道翻译题 → 201" "$(code -X POST "$BASE/exams/generate" -d "$(jq -n --arg c "$PE" --argjson t "$TYPES" '{courseCode:$c, mode:"FREE", types:$t}')")" "201"
AT2=$(jq -r .attemptId "$WORK/last.json")
check "一张卷就这 20 题" "$(jq -r .questionCount "$WORK/last.json")" "20"
# 5 道空着，10 道全对，最后 5 道只答到单数的采分点。按采分点多少排：只有一个采分点的题没有"答到一半"
sql "SELECT a.question_id AS q FROM attempt_questions a WHERE a.attempt_id = '$AT2'
      ORDER BY (SELECT COUNT(*) FROM question_items i WHERE i.question_id = a.question_id) >= 2, a.ord;" | jq -r '.[0].results[].q' > "$WORK/qs.txt"
i=0; HALF=()
while read -r q; do
  i=$((i+1))
  if [ $i -gt 15 ]; then answer "$AT2" "$q" "【单号】第 $i 题"; HALF+=("$q"); elif [ $i -gt 5 ]; then answer "$AT2" "$q" "【全对】第 $i 题"; fi
done < "$WORK/qs.txt"
check "交卷 → 200，20 道都待批改" "$(code -X POST "$BASE/attempts/$AT2/submit" -d '{}')/$(jq -r .pendingAi "$WORK/last.json")" "200/20"
R1=$(S -X POST "$BASE/ai/attempts/$AT2/run" -d '{}')
check "第一轮：批了 12 道、还剩 8 道，先不分析错题" "$(jq -r '"\(.subjective.graded + .subjective.blank)/\(.remaining.subjective)/\(.wrongItems.done)"' <<< "$R1")" "12/8/0"
check "历史里说还有 8 道没批" "$(S "$BASE/history" | jq -r --arg a "$AT2" '.attempts[] | select(.attempt_id == $a) | .pending_ai')" "8"
R2=$(S -X POST "$BASE/ai/attempts/$AT2/run" -d '{}')
check "第二轮：剩下的 8 道批完" "$(jq -r '"\(.subjective.graded + .subjective.blank)/\(.remaining.subjective)"' <<< "$R2")" "8/0"
IN=$(printf "'%s'," "${HALF[@]}"); IN=${IN%,}
# 期望：10 道满分 + 5 道各得"单数采分点的权重 / 全部权重"（一题算 1，四舍五入到 2 位，同判分循环）
WANT=$(sql "SELECT SUM(CASE WHEN item_ord % 2 = 1 THEN weight ELSE 0 END) * 1.0 / SUM(weight) AS r FROM question_items WHERE question_id IN ($IN) GROUP BY question_id;" \
  | jq -r '[.[0].results[].r | . * 100 | round | . / 100] | add + 10')
GOT=$(one "SELECT ROUND(total_score, 2) FROM attempts WHERE attempt_id = '$AT2';")
check "成绩：答对 $WANT / 20 题（答到一半的题算半道）" "$(jq -n --argjson a "$GOT" --argjson b "$WANT" '(($a - $b) | fabs) < 0.011')" "true"
check "（前提）确实有只得一部分的题" "$(jq -n --argjson b "$WANT" '$b > 10 and $b < 15')" "true"
check "再点一次：没有要批的了" "$(S -X POST "$BASE/ai/attempts/$AT2/run" -d '{}' | jq -r '"\(.subjective.graded)/\(.remaining.subjective)"')" "0/0"

echo
echo "== 英语作文在不设分值的卷里只算 1 题 =="
ESSAY=$(jq -r '.groups[] | select(.needsAi) | .key' "$WORK/opt.json" | head -1)
check "1 篇客观题 + 1 篇作文 → 201" "$(code -X POST "$BASE/exams/generate" -d "$(jq -n --arg c "$EN" --argjson t "$BIG" --arg e "$ESSAY" '{courseCode:$c, mode:"FREE", types:[{key:$t[0].key,count:1},{key:$e,count:1}]}')")" "201"
AT3=$(jq -r .attemptId "$WORK/last.json")
EQ=$(one "SELECT a.question_id FROM attempt_questions a JOIN questions q ON q.question_id = a.question_id WHERE a.attempt_id = '$AT3' AND q.question_type = 'essay';")
answer "$AT3" "$EQ" "My school life is busy and happy. I have many friends."
S -o /dev/null -X POST "$BASE/attempts/$AT3/submit" -d '{}'
check "作文批好了" "$(S -X POST "$BASE/ai/attempts/$AT3/run" -d '{}' | jq -r .essay.status)" "graded"
RAW=$(one "SELECT ai_score FROM answer_records WHERE attempt_id = '$AT3' AND question_id = '$EQ';")
FULL=$(one "SELECT json_extract(payload, '\$.totalScore') FROM subject_rubrics WHERE rubric_type = 'essay' LIMIT 1;" 2>/dev/null)
[ -n "$FULL" ] && [ "$FULL" != null ] || FULL=30
check "（前提）按评分标准得了 $RAW / $FULL 分" "$(jq -n --argjson r "$RAW" '$r > 1')" "true"
check "本卷只记 $RAW / $FULL 道题" "$(jq -n --argjson s "$(one "SELECT total_score FROM attempts WHERE attempt_id = '$AT3';")" --argjson r "$RAW" --argjson f "$FULL" '(($s - $r / $f) | fabs) < 0.006')" "true"

echo
echo "== 老师从整个题库里挑题出一张卷，学员反复考 =="
UNITS=$(A -X POST "$BASE/admin/papers/draw" -d "$(jq -n --arg c "$EN" '{courseCode:$c, total:120}')" | jq -c '[.units[] | {kind, id}]')
NP=$(A -X POST "$BASE/admin/papers" -d "$(jq -n --arg c "$EN" --argjson u "$UNITS" '{courseCode:$c, title:"期末模拟", status:"已发布", units:$u}')")
PID=$(jq -r .paper.paperId <<< "$NP"); PQ=$(jq -r '[.units[].count] | add' <<< "$NP")
check "随机补 120 题左右（$PQ 题，超过 100）存成卷子、发布" "$([ "$PQ" -gt 100 ] && [ "$PQ" -le 150 ] && jq -r .paper.status <<< "$NP")" "已发布"
check "学员的组卷页看得到这张卷和题数" "$(S "$BASE/exams/options?courseCode=$EN" | jq -r --arg p "$PID" '.papers[] | select(.paperId == $p) | "\(.title)/\(.questionCount)"')" "期末模拟/$PQ"
for k in 1 2; do
  check "第 $k 次考 → 201、就是这 $PQ 题" "$(code -X POST "$BASE/exams/generate" -d "$(jq -n --arg c "$EN" --arg p "$PID" '{courseCode:$c, mode:"PAPER", paperId:$p}')")/$(jq -r '"\(.questionCount)/\(.title)"' "$WORK/last.json")" "201/$PQ/期末模拟"
  AT4=$(jq -r .attemptId "$WORK/last.json")
  S -o /dev/null -X POST "$BASE/attempts/$AT4/submit" -d '{}'
done
check "两次考的是同一套题" "$(one "SELECT COUNT(DISTINCT question_id) FROM attempt_questions WHERE attempt_id IN (SELECT attempt_id FROM attempts WHERE paper_id = '$PID');")" "$PQ"
check "学员碰不到出卷子的接口" "$(code "$BASE/admin/papers")" "403"

echo
echo "== 小结: $PASS 通过, $FAIL 失败 =="
[ "$FAIL" -eq 0 ]
