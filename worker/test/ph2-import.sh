#!/usr/bin/env bash
# 改进阶段 2 第三期·AI 拆题导入的服务端（PRD 7.1）：建任务、传页（图进 KV 不进 D1）、开始、
# cron 排队识别（失败重试、可疑页当场第二遍、识别完图即删）、拆题（跨段并回、拆坏了整份失败可重拆）、
# 体检、核对（改题记字段、点没问题、整页没问题、重拍只重识别这一页）、入库（字段、出自第几页）、放弃、花费与上限。
#
# 替身看不懂图：测试把要回什么埋在"照片"的字节里（STUBPAGE:<转写稿页码>:<改几个字母>[:garble][:bad] / STUBFAIL），
# 期望的题数、页码从转写稿（worker/src/ocr-bench/truth-data.js）现算。
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

D1_NAME=$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')
[ -n "$D1_NAME" ] || { echo "从 wrangler.toml 读不到 database_name"; exit 1; }

PORT=8768          # 端口表见 CLAUDE.md
STUB_PORT=8885
ROOT="http://127.0.0.1:$PORT"
BASE="$ROOT/api"
STUB="http://127.0.0.1:$STUB_PORT"
WORK=$(mktemp -d)
PASS=0; FAIL=0
PIN=1; POUT=2      # 读图单价（元 / 百万 tokens）；替身每次识别回 1000 / 500 tokens
TIN=3; TOUT=4      # 拆题单价；替身每次拆题回 2000 / 1000 tokens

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

echo "== 准备：迁移 =="
rm -rf .wrangler
cat > .dev.vars <<'VARS'
JWT_SECRET=test-secret-ph2imp
SETUP_TOKEN=test-setup-ph2imp
ENCRYPTION_KEY=test-encryption-key-ph2imp
AI_RETRY_DELAYS_MS=20,20
VARS
for m in migrations/*.sql; do
  npx wrangler d1 execute "$D1_NAME" --local --file="$m" >/dev/null 2>&1 || { echo "迁移 $m 失败"; exit 1; }
done

echo "== 启动 AI 替身与服务（--test-scheduled：用 /__scheduled 手动触发每分钟那一次）=="
node test/ai-stub.mjs "$STUB_PORT" > /tmp/ph2-import-stub.log 2>&1 &
STUB_PID=$!
DEV_LOG=/tmp/ph2-import-dev.log
setsid npx wrangler dev --local --test-scheduled --port $PORT > "$DEV_LOG" 2>&1 < /dev/null &
SERVER_PID=$!
ready=0
for i in $(seq 1 150); do curl -s -m 2 -o /dev/null "$BASE/health" && { ready=1; break; }; sleep 1; done
[ "$ready" = "1" ] || { echo "服务 150 秒没起来："; tail -20 "$DEV_LOG"; exit 1; }

curl -s -o /dev/null -X POST "$BASE/setup" -H 'X-Setup-Token: test-setup-ph2imp' -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}'
ADMIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d '{"username":"admin","password":"adminpass123"}' | jq -r '.token')
PW=$(curl -s -X POST "$BASE/admin/users" -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' -d '{"username":"IMP01","subjects":[]}' | jq -r '.initialPassword')
STU=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' -d "$(jq -n --arg p "$PW" '{username:"IMP01",password:$p}')" | jq -r '.token')

code() { curl -s -o "$WORK/last.json" -w '%{http_code}' -H 'Content-Type: application/json' "$@"; }
A() { curl -s -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' "$@"; }
# 用 miniflare 自己的 /cdn-cgi/local/scheduled：/__scheduled 被静态资源（SPA 回落）接走了，到不了 Worker
tick() { curl -s -m 300 -o /dev/null "$ROOT/cdn-cgi/local/scheduled?cron=*+*+*+*+*"; }
img() { printf 'data:image/jpeg;base64,%s' "$(printf '\xff\xd8\xff%s' "$1" | base64 -w0)"; }
put_page() { code -X PUT "$BASE/admin/import/jobs/$1/pages/$2" -H "Authorization: Bearer $ADMIN" -d "$(jq -nc --arg i "$(img "$3")" '{image:$i}')"; }
kv_keys() { npx wrangler kv key list --binding IMPORT_IMAGES --local 2>/dev/null | jq -r 'length'; }
stats() { curl -s "$STUB/stats"; }

# 期望值从转写稿现算：第 121、122、123 页各有几道题、题号从几到几
read -r N121 N122 N123 LAST122 LAST123 < <(node -e "
import('./src/ocr-bench/truth-data.js').then(({ TRUTH_PAGES }) => {
  const q = (p) => TRUTH_PAGES.find((x) => x.page === p).questions;
  console.log(q(121).length, q(122).length, q(123).length, q(122).at(-1), q(123).at(-1));
});")
echo "  （转写稿：第 121 页 $N121 题、第 122 页 $N122 题（到第 $LAST122 题）、第 123 页 $N123 题（到第 $LAST123 题））"

echo
echo "== 配置：读图用 stub-import、拆题用 stub-split，都带单价 =="
A -X PUT "$BASE/admin/ai/settings/PARSING" -d "$(jq -n --arg u "$STUB/v1" --argjson pi $PIN --argjson po $POUT '{baseUrl:$u,apiKey:"stub-key",model:"stub-import",visionCapable:true,priceInPerM:$pi,priceOutPerM:$po}')" >/dev/null
A -X PUT "$BASE/admin/ai/settings/TEXT_PARSING" -d "$(jq -n --arg u "$STUB/v1" --argjson pi $TIN --argjson po $TOUT '{baseUrl:$u,apiKey:"stub-key",model:"stub-split",priceInPerM:$pi,priceOutPerM:$po}')" >/dev/null

echo
echo "== 权限 =="
for spec in "GET /admin/import/jobs" "POST /admin/import/jobs" "GET /admin/import/jobs/x" "PUT /admin/import/jobs/x/pages/1" \
            "POST /admin/import/jobs/x/start" "PATCH /admin/import/jobs/x/questions/q1" "POST /admin/import/jobs/x/issues/resolve" \
            "POST /admin/import/jobs/x/pages/1/ok" "PUT /admin/import/jobs/x/pages/1/retake" "POST /admin/import/jobs/x/commit" \
            "POST /admin/import/jobs/x/abandon" "POST /admin/import/jobs/x/resplit" "POST /admin/import/jobs/x/questions/marks" \
            "POST /admin/import/jobs/x/fill-options"; do
  set -- $spec
  check "学员令牌调 $1 $2 → 403" "$(code -X "$1" "$BASE$2" -H "Authorization: Bearer $STU" -d '{}')" "403"
done
check "不存在的任务 → 404" "$(code "$BASE/admin/import/jobs/imp-nope" -H "Authorization: Bearer $ADMIN")" "404"
check "不存在的学科 → 404" "$(code -X POST "$BASE/admin/import/jobs" -H "Authorization: Bearer $ADMIN" -d '{"subjectCode":"nope"}')" "404"

echo
echo "== 建任务、传页：图进 KV，D1 只记键 =="
check "建任务 → 201、状态上传中、没写名字给一个默认名" \
  "$(code -X POST "$BASE/admin/import/jobs" -H "Authorization: Bearer $ADMIN" -d '{"subjectCode":"pubeng"}')/$(jq -r '"\(.status)/\(.title | test("公共英语 导入"))"' "$WORK/last.json")" "201/上传中/true"
JOB=$(jq -r '.id' "$WORK/last.json")
check "传第 1 张（第 121 页）→ 200" "$(put_page "$JOB" 1 'STUBPAGE:121:0')" "200"
check "传第 2 张（第 122 页，改 3 个字母、第 2 行出乱码）→ 200" "$(put_page "$JOB" 2 'STUBPAGE:122:3:garble')" "200"
check "传第 3 张（识别会失败）→ 200" "$(put_page "$JOB" 3 'STUBFAIL')" "200"
check "第 0 张、第 51 张 → 400" "$(put_page "$JOB" 0 'x')/$(put_page "$JOB" 51 'x')" "400/400"
check "不是图片 → 400" "$(code -X PUT "$BASE/admin/import/jobs/$JOB/pages/4" -H "Authorization: Bearer $ADMIN" -d '{"image":"data:text/plain;base64,aGk="}')" "400"
check "KV 里排着 3 张图" "$(kv_keys)" "3"
check "D1 里只有键，没有图" "$(one "SELECT COUNT(*) || '/' || SUM(image_key IS NOT NULL) FROM import_pages WHERE job_id = '$JOB';")/$(one "SELECT COUNT(*) FROM import_pages WHERE text LIKE '%data:image%' OR image_key LIKE '%base64%';")" "3/3/0"

echo
echo "== 开始：页序要连着、本月到上限要明说继续 =="
GAP=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"缺页的"}' | jq -r '.id')
put_page "$GAP" 1 'STUBPAGE:121:0' >/dev/null; put_page "$GAP" 3 'STUBPAGE:123:0' >/dev/null
check "中间缺一张 → 422 page_gap" "$(code -X POST "$BASE/admin/import/jobs/$GAP/start" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.error' "$WORK/last.json")" "422/page_gap"
A -X POST "$BASE/admin/import/jobs/$GAP/abandon" >/dev/null
# 本月先记 1 元的花费（这时还没调过模型），再把上限设成 0.0001 元
exec_sql "INSERT OR REPLACE INTO ai_spend_monthly (month, cost_yuan, calls, calls_without_price) VALUES (strftime('%Y-%m', 'now', '+8 hours'), 1, 1, 0);"
A -X PUT "$BASE/admin/ai/budget" -d '{"yuan":0.0001}' >/dev/null
check "到了上限、不说继续 → 409 over_budget" "$(code -X POST "$BASE/admin/import/jobs/$JOB/start" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.error' "$WORK/last.json")" "409/over_budget"
check "说继续 → 200，审计记下是超额开始的" \
  "$(code -X POST "$BASE/admin/import/jobs/$JOB/start" -H "Authorization: Bearer $ADMIN" -d '{"confirmOverBudget":true,"estimateYuan":0.01}')/$(one "SELECT COUNT(*) FROM admin_audit WHERE action = 'import_job.start_over_budget' AND target = '$JOB';")" "200/1"
A -X PUT "$BASE/admin/ai/budget" -d '{"yuan":null}' >/dev/null
check "开始之后不能再加页 → 409" "$(put_page "$JOB" 4 'STUBPAGE:123:0')" "409"

echo
echo "== 后台排队识别（cron）=="
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "第一次醒来：第 1、2 张识别了，第 3 张失败一次、放回排队" \
  "$(one "SELECT group_concat(page_no || ':' || status || ':' || attempts, ',') FROM (SELECT * FROM import_pages WHERE job_id = '$JOB' ORDER BY page_no);")" "1:已识别:1,2:已识别:1,3:待识别:1"
check "读出了书上印的页码" "$(one "SELECT group_concat(printed_page, ',') FROM (SELECT * FROM import_pages WHERE job_id = '$JOB' AND printed_page IS NOT NULL ORDER BY page_no);")" "121,122"
check "第 2 张有乱码：趁图还在用另一个提示词再识别了一遍（只有这一张）" \
  "$(stats | jq -r '[.importOcrCalls[] | select(endswith("#alt"))] | join(",")')" "STUBPAGE:122:3:garble#alt"
check "两次识别不一致的地方记下来了" "$(one "SELECT json_array_length(issues_json, '\$.altDiffs') > 0 FROM import_pages WHERE job_id = '$JOB' AND page_no = 2;")" "1"
check "识别完的两张图已经从 KV 删了，失败待重试的那张还在" "$(kv_keys)/$(one "SELECT group_concat(page_no) FROM import_pages WHERE job_id = '$JOB' AND image_key IS NOT NULL;")" "1/3"
tick; tick
check "第 3 张连失败 3 次：标失败、图也删了" "$(one "SELECT status || ':' || attempts || ':' || (image_key IS NULL) FROM import_pages WHERE job_id = '$JOB' AND page_no = 3;")/$(kv_keys)" "失败:3:1/0"
check "页都有结果了 → 拆题 → 待核对" "$(one "SELECT status FROM import_jobs WHERE job_id = '$JOB';")" "待核对"
A "$BASE/admin/import/jobs/$JOB" > "$WORK/job.json"
check "拆出来的题数 = 第 121、122 页转写稿的题数（$N121 + $N122）" "$(jq -r '[.draft.sections[].questions[]] | length' "$WORK/job.json")" "$((N121 + N122))"
check "两页拆出来的题接成一部分、题号从 1 连到 $LAST122" \
  "$(jq -r '"\(.draft.sections | length)/\([.draft.sections[0].questions[].no] | first)-\([.draft.sections[0].questions[].no] | last)"' "$WORK/job.json")" "1/1-$LAST122"
WANT_COST=$(awk -v a=$PIN -v b=$POUT -v c=$TIN -v d=$TOUT 'BEGIN { printf "%.6f", (3*(1000*a + 500*b) + (2000*c + 1000*d)) / 1e6 }')
check "花费 = 识别 3 次（含第二遍）+ 拆题 1 次，按各自单价现算 = $WANT_COST 元" "$(one "SELECT printf('%.6f', cost_yuan) FROM import_jobs WHERE job_id = '$JOB';")" "$WANT_COST"
check "可疑处：失败的那张、乱码那一行、两次识别不一致都在" \
  "$(jq -r '[.issues[].rule] | (index("failed") != null) and (index("garbled") != null) and (index("double") != null)' "$WORK/job.json")" "true"

echo
echo "== 核对：可疑处没处理完不能入库 =="
check "入库 → 409 issues_pending" "$(code -X POST "$BASE/admin/import/jobs/$JOB/commit" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.error' "$WORK/last.json")" "409/issues_pending"
QID=$(jq -r '.draft.sections[0].questions[1].id' "$WORK/job.json")
check "改第 2 题的题干 → 200，记下改了 stem" \
  "$(code -X PATCH "$BASE/admin/import/jobs/$JOB/questions/$QID" -H "Authorization: Bearer $ADMIN" -d '{"stem":"改过的题干 ____."}')/$(jq -r '.changed | join(",")' "$WORK/last.json")" "200/stem"
check "题型改成这门课没有的 → 400" "$(code -X PATCH "$BASE/admin/import/jobs/$JOB/questions/$QID" -H "Authorization: Bearer $ADMIN" -d '{"questionType":"nope"}')" "400"
check "改一道不存在的题 → 404" "$(code -X PATCH "$BASE/admin/import/jobs/$JOB/questions/q999" -H "Authorization: Bearer $ADMIN" -d '{"stem":"x"}')" "404"

echo
echo "== 重拍：只重新识别、重新拆这一页 =="
check "重拍第 3 张（换成第 123 页）→ 200，任务回到识别中" \
  "$(code -X PUT "$BASE/admin/import/jobs/$JOB/pages/3/retake" -H "Authorization: Bearer $ADMIN" -d "$(jq -nc --arg i "$(img 'STUBPAGE:123:0')" '{image:$i}')")/$(one "SELECT status FROM import_jobs WHERE job_id = '$JOB';")" "200/识别中"
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "只识别了第 3 张这一张、拆题只拆这一页" "$(stats | jq -r '"\(.importOcrCalls | join(","))/\(.splitCalls)"')" "STUBPAGE:123:0/1"
A "$BASE/admin/import/jobs/$JOB" > "$WORK/job.json"
check "回到待核对；题数加上第 123 页的 $N123 题，题号连到 $LAST123" \
  "$(jq -r '"\(.job.status)/\([.draft.sections[].questions[]] | length)/\([.draft.sections[].questions[].no] | max)"' "$WORK/job.json")" "待核对/$((N121 + N122 + N123))/$LAST123"
check "前两页改过的字还在（重拍不碰别的页）" "$(jq -r --arg q "$QID" '[.draft.sections[].questions[] | select(.id == $q) | .stem] | first' "$WORK/job.json")" "改过的题干 ____."
check "失败那张的可疑处没了" "$(jq -r '[.issues[] | select(.rule == "failed")] | length' "$WORK/job.json")" "0"

echo
echo "== 处理可疑处、入库 =="
IDS=$(jq -c '[.issues[] | select(.resolved | not) | select(.rule != "garbled") | .id]' "$WORK/job.json")
check "逐条点没问题 → 200" "$(code -X POST "$BASE/admin/import/jobs/$JOB/issues/resolve" -H "Authorization: Bearer $ADMIN" -d "{\"ids\":$IDS}")" "200"
check "乱码那条没点：还剩可疑" "$(A "$BASE/admin/import/jobs/$JOB" | jq -r '.pendingIssues > 0')" "true"
check "第 2 张点「这页没问题」→ 可疑处清零" "$(code -X POST "$BASE/admin/import/jobs/$JOB/pages/2/ok" -H "Authorization: Bearer $ADMIN")/$(A "$BASE/admin/import/jobs/$JOB" | jq -r '.pendingIssues')" "200/0"

echo
echo "== 撤销「没问题」（逐题核对的撤销、上一题）：整页点过的那一页只撤这一条，别的照样算处理了 =="
A "$BASE/admin/import/jobs/$JOB" > "$WORK/ok.json"
GID=$(jq -r '[.issues[] | select(.rule == "garbled")][0].id' "$WORK/ok.json")
GP=$(jq -r '[.issues[] | select(.rule == "garbled")][0].pageNo' "$WORK/ok.json")
GN=$(jq -r --argjson p "$GP" '[.issues[] | select(.pageNo == $p)] | length' "$WORK/ok.json")
# 这一页的另一条（整页的标记撤了之后，它是逐条记着的）
RID=$(jq -r --arg g "$GID" --argjson p "$GP" '[.issues[] | select(.pageNo == $p and .id != $g)][0].id' "$WORK/ok.json")
check "（前提）乱码那条在整页点过的第 2 张、那一页还有别的可疑处；全都算处理了" \
  "$GP/$([ "$GN" -gt 1 ] && echo 多条)/$([ "$RID" != null ] && echo 有)/$(jq -r '"\(.pendingIssues)/\([.pages[] | select(.pageNo == 2) | .reviewed] | first)"' "$WORK/ok.json")" "2/多条/有/0/true"
unres() { code -X POST "$BASE/admin/import/jobs/$JOB/issues/resolve" -H "Authorization: Bearer $ADMIN" -d "$1"; }
# 乱码那条只靠整页点过算处理了（没逐条点）；另一条是逐条点过的。先撤逐条点过的那条：
# 整页的标记要撤掉，乱码那条得改成逐条记着，不然它跟着变回要看
check "（前提）乱码那条没逐条点过、另一条逐条点过" \
  "$(jq -r --arg g "$GID" --arg r "$RID" '"\(index($g) != null)/\(index($r) != null)"' <<<"$IDS")" "false/true"
check "撤销另一条 → 200；只有它变回要看，乱码那条照样处理了（这一页处理了的 $((GN - 1)) 条）；整页的标记撤了" \
  "$(unres "{\"ids\":[\"$RID\"],\"resolved\":false}")/$(A "$BASE/admin/import/jobs/$JOB" | jq -r --arg g "$GID" --arg r "$RID" --argjson p "$GP" '"\(.pendingIssues)/\([.issues[] | select(.id == $r) | .resolved] | first)/\([.issues[] | select(.id == $g) | .resolved] | first)/\([.issues[] | select(.pageNo == $p and .resolved)] | length)/\([.pages[] | select(.pageNo == $p) | .reviewed] | first)"')" \
  "200/1/false/true/$((GN - 1))/false"
check "同一个撤销再发一遍（断网重发）→ 照样 200、还是只有这一条" \
  "$(unres "{\"ids\":[\"$RID\"],\"resolved\":false}")/$(A "$BASE/admin/import/jobs/$JOB" | jq -r '.pendingIssues')" "200/1"
check "再撤销乱码那条（整页标记撤了之后它是逐条记着的）→ 它也变回要看" \
  "$(unres "{\"ids\":[\"$GID\"],\"resolved\":false}")/$(A "$BASE/admin/import/jobs/$JOB" | jq -r --arg g "$GID" '"\(.pendingIssues)/\([.issues[] | select(.id == $g) | .resolved] | first)"')" "200/2/false"
check "参数不对 → 400：resolved 不是真假、ids 空" \
  "$(unres "{\"ids\":[\"$GID\"],\"resolved\":\"no\"}")/$(unres '{"ids":[],"resolved":false}')" "400/400"
check "再点没问题 → 可疑处清零" \
  "$(unres "{\"ids\":[\"$GID\",\"$RID\"]}")/$(A "$BASE/admin/import/jobs/$JOB" | jq -r '.pendingIssues')" "200/0"
check "入库 → 200" "$(code -X POST "$BASE/admin/import/jobs/$JOB/commit" -H "Authorization: Bearer $ADMIN" -d '{}')" "200"
jq -e '.examId' "$WORK/last.json" >/dev/null 2>&1 || echo "    （入库的回应：$(head -c 400 "$WORK/last.json")）"
EXAM=$(jq -r '.examId' "$WORK/last.json")
check "任务已入库、记下内容组" "$(one "SELECT status || ':' || exam_id FROM import_jobs WHERE job_id = '$JOB';")" "已入库:$EXAM"
check "内容组是上传来源、题数对、答案缺（等出答案）" \
  "$(one "SELECT e.origin || ':' || COUNT(q.question_id) || ':' || MIN(q.answer_state) || MAX(q.answer_state) FROM exams e JOIN questions q ON q.exam_id = e.exam_id WHERE e.exam_id = '$EXAM';")" "UPLOAD:$((N121 + N122 + N123)):缺答案缺答案"
check "每道题记下出自书上第几页（121、122、123 各自的题数）" \
  "$(one "SELECT group_concat(source_page || '=' || n, ',') FROM (SELECT source_page, COUNT(*) AS n FROM questions WHERE exam_id = '$EXAM' GROUP BY source_page ORDER BY source_page);")" "121=$N121,122=$N122,123=$N123"
check "改过的那道记下了 edited_fields，别的没有" \
  "$(one "SELECT COUNT(*) || ':' || MAX(edited_fields) FROM questions WHERE exam_id = '$EXAM' AND edited_fields IS NOT NULL;")" '1:["stem"]'
check "选项照原样入库（A. … 那种）" "$(one "SELECT json_extract(options, '\$[0]') LIKE 'A. %' FROM questions WHERE exam_id = '$EXAM' ORDER BY question_id LIMIT 1;")" "1"
check "入库之后不能再改、不能放弃" \
  "$(code -X PATCH "$BASE/admin/import/jobs/$JOB/questions/$QID" -H "Authorization: Bearer $ADMIN" -d '{"stem":"x"}')/$(code -X POST "$BASE/admin/import/jobs/$JOB/abandon" -H "Authorization: Bearer $ADMIN")" "409/409"
check "删掉这个内容组：任务记录留着、不再指向它" \
  "$(code -X DELETE "$BASE/admin/bank/exams/$EXAM" -H "Authorization: Bearer $ADMIN")/$(one "SELECT status || ':' || IFNULL(exam_id, '空') FROM import_jobs WHERE job_id = '$JOB';")" "200/已入库:空"

echo
echo "== 拆坏了：自动再试到上限才失败、文字留着、可以重拆 =="
BADJ=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"拆不了的"}' | jq -r '.id')
put_page "$BADJ" 1 'STUBPAGE:121:0:bad' >/dev/null
A -X POST "$BASE/admin/import/jobs/$BADJ/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "形状不对：这一分钟只试 1 次，任务还在拆题中、这批等下一分钟（原因写着格式不对）" \
  "$(stats | jq -r '.splitCalls')/$(one "SELECT j.status || ':' || c.status || ':' || (c.error LIKE '%格式不对%第 1 次%') FROM import_jobs j JOIN import_split_chunks c ON c.job_id = j.job_id WHERE j.job_id = '$BADJ';")" "1/拆题中:待拆:1"
tick; tick
check "又醒来两次：一共试满 3 次（形状不对不切小）、整份失败、说清哪一批没拆成" \
  "$(stats | jq -r '.splitCalls')/$(one "SELECT status || ':' || (error LIKE '%1 批没拆成%第 1 页%') FROM import_jobs WHERE job_id = '$BADJ';")" "3/失败:1"
check "识别出的文字留着" "$(one "SELECT length(text) > 100 FROM import_pages WHERE job_id = '$BADJ';")" "1"
check "重拆 → 直接回到拆题中（不用再识别），没有拆好的批可留、重拆 1 批" \
  "$(code -X POST "$BASE/admin/import/jobs/$BADJ/resplit" -H "Authorization: Bearer $ADMIN")/$(jq -r '"\(.status)/\(.kept)/\(.retry)"' "$WORK/last.json")/$(one "SELECT status FROM import_jobs WHERE job_id = '$BADJ';")" "200/拆题中/0/1/拆题中"
check "拆题中不能再点重拆 → 409" "$(code -X POST "$BASE/admin/import/jobs/$BADJ/resplit" -H "Authorization: Bearer $ADMIN")" "409"
# 醒来一次会拆所有拆题中的任务：留着它的话，后面几段的拆题次数都要算上它
check "（收尾）这份放弃掉 → 200" "$(code -X POST "$BASE/admin/import/jobs/$BADJ/abandon" -H "Authorization: Bearer $ADMIN")" "200"

echo
echo "== 放弃：排队的图一并删掉 =="
AB=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"放弃的"}' | jq -r '.id')
put_page "$AB" 1 'STUBPAGE:121:0' >/dev/null; put_page "$AB" 2 'STUBPAGE:122:0' >/dev/null
BEFORE=$(kv_keys)
check "放弃 → 200，删了 2 张图" "$(code -X POST "$BASE/admin/import/jobs/$AB/abandon" -H "Authorization: Bearer $ADMIN")/$(jq -r '.imagesDeleted' "$WORK/last.json")/$((BEFORE - $(kv_keys)))" "200/2/2"
check "放弃过的不能再放弃 → 409" "$(code -X POST "$BASE/admin/import/jobs/$AB/abandon" -H "Authorization: Bearer $ADMIN")" "409"
check "列表里看得到各个任务和状态" "$(A "$BASE/admin/import/jobs?subjectCode=pubeng" | jq -r --arg a "$AB" '[.jobs[] | select(.job_id == $a) | .status] | first')" "已放弃"
check "D1 里从头到尾没有图片内容" "$(one "SELECT COUNT(*) FROM import_pages WHERE text LIKE '%base64%' OR text_alt LIKE '%base64%';")/$(one "SELECT COUNT(*) FROM import_jobs WHERE draft_json LIKE '%data:image%';")" "0/0"

echo
echo "== Word / Excel：读成文字直接拆题，资料上的答案一起读出来（2026-12）=="
# 文件在 node 里现拼（test/lib/office-fixtures.mjs），用导入页同一个解析器（src/import/doc-text.js）读成段——
# 浏览器里就是这一步。期望的题数、答案从样例现算，不写死
node --input-type=module -e "
import { documentPages } from './src/import/doc-text.js';
import { makeDocx, makeXlsx, SAMPLE_DOCX_BODY, SAMPLE_XLSX_SHEETS } from './test/lib/office-fixtures.mjs';
import { writeFileSync } from 'node:fs';
// Word：样例 + 答案表里多一条对不上题的（第 4 题）
const body = [...SAMPLE_DOCX_BODY, '4. D'];
const docx = await documentPages('样例.docx', makeDocx(body, { numbering: true }));
const xlsx = await documentPages('样例.xlsx', makeXlsx(SAMPLE_XLSX_SHEETS));
const rows = SAMPLE_XLSX_SHEETS[0].rows;
const ai = rows[0].indexOf('答案');
writeFileSync('$WORK/docs.json', JSON.stringify({
  docx, xlsx,
  docxQuestions: body.filter((b) => b && b.numId).length,
  xlsxAnswers: rows.slice(1).map((r) => r[ai]).join(','),
}));
" || { echo "  拼样例文件失败"; FAIL=$((FAIL+1)); }
put_text() {   # 任务 页序 文件 第几段（从 1 起）
  code -X PUT "$BASE/admin/import/jobs/$1/pages/$2" -H "Authorization: Bearer $ADMIN" \
    -d "$(jq -c --arg f "$3" --argjson k "$4" '(if ($f | endswith(".xlsx")) then .xlsx else .docx end) as $d
          | { text: $d.pages[$k - 1], source: { kind: $d.kind, filename: $f, part: $k, parts: ($d.pages | length) } }' "$WORK/docs.json")"
}
NDQ=$(jq -r '.docxQuestions' "$WORK/docs.json")
check "（前提）样例 Word 读成 1 段、标出了 1 张图；Excel 读成 1 段" \
  "$(jq -r '"\(.docx.pages | length)/\(.docx.images)/\(.xlsx.pages | length)"' "$WORK/docs.json")" "1/1/1"

DOCJ=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"Word 导入"}' | jq -r '.id')
KV0=$(kv_keys)
check "传一段 Word 文字 → 200、直接是已识别" "$(put_text "$DOCJ" 1 '样例.docx' 1)/$(jq -r '.status' "$WORK/last.json")" "200/已识别"
check "空文字、不认识的 kind、超长 → 400" \
  "$(code -X PUT "$BASE/admin/import/jobs/$DOCJ/pages/2" -H "Authorization: Bearer $ADMIN" -d '{"text":"  ","source":{"kind":"docx","filename":"a.docx","part":1,"parts":1}}')/$(code -X PUT "$BASE/admin/import/jobs/$DOCJ/pages/2" -H "Authorization: Bearer $ADMIN" -d '{"text":"x","source":{"kind":"pdf","filename":"a.pdf","part":1,"parts":1}}')/$(code -X PUT "$BASE/admin/import/jobs/$DOCJ/pages/2" -H "Authorization: Bearer $ADMIN" -d "$(jq -nc --arg t "$(head -c 4001 /dev/zero | tr '\0' 'x')" '{text:$t,source:{kind:"docx",filename:"a.docx",part:1,parts:1}}')")" "400/400/400"
check "文字不进 KV；D1 记下了来自哪个文件的第几段" \
  "$(($(kv_keys) - KV0))/$(one "SELECT kind || ':' || filename || ':' || part || '/' || parts FROM import_page_sources WHERE job_id = '$DOCJ' AND page_no = 1;")" "0/docx:样例.docx:1/1"
put_text "$DOCJ" 2 '样例.docx' 1 >/dev/null
check "同一个位置换成照片：来源跟着去掉；再删掉这一页 → 200" \
  "$(put_page "$DOCJ" 2 'STUBPAGE:121:0')/$(one "SELECT COUNT(*) FROM import_page_sources WHERE job_id = '$DOCJ' AND page_no = 2;")/$(code -X DELETE "$BASE/admin/import/jobs/$DOCJ/pages/2" -H "Authorization: Bearer $ADMIN")/$(kv_keys)" "200/0/200/$KV0"
check "全是文档：开始 → 直接进识别中（不用识别）" "$(code -X POST "$BASE/admin/import/jobs/$DOCJ/start" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.status' "$WORK/last.json")" "200/识别中"
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "醒来一次：没调读图模型、拆题 1 次、进待核对" \
  "$(stats | jq -r '"\(.importOcrCalls | length)/\(.splitCalls)"')/$(one "SELECT status FROM import_jobs WHERE job_id = '$DOCJ';")" "0/1/待核对"
check "拆题提示里写的是第几段、来自哪个 Word 文件，而且要了资料上的答案" \
  "$(curl -s "$STUB/last-prompt" | jq -r '[.prompts[] | select(test("拆成大题和题目"))] | last | (test("【第 1 段，来自Word 文档「样例.docx」") and test("answerKey") and test("资料里印着这道题的答案"))')" "true"
A "$BASE/admin/import/jobs/$DOCJ" > "$WORK/doc.json"
check "拆出 $NDQ 道题（样例里带自动编号的段数）、这一页标着来自样例.docx" \
  "$(jq -r '"\([.draft.sections[].questions[]] | length)/\(.pages[0].source.filename)"' "$WORK/doc.json")" "$NDQ/样例.docx"
check "题后的「答案：B」「解析：…」读进了第 1 题" \
  "$(jq -r '[.draft.sections[].questions[] | select(.no == 1)][0] | "\(.answer)/\(.explanation)"' "$WORK/doc.json")" "B/large 和 big 同义。"
check "文末答案表按题号对回第 2、3 题" \
  "$(jq -r '[.draft.sections[].questions[] | select(.no == 2 or .no == 3) | .answer] | join(",")' "$WORK/doc.json")" "B,C"
check "答案表里对不上题的第 4 题：整份列一条可疑（说清找不到第 4 题）" \
  "$(jq -r '[.issues[] | select(.rule == "answerKey")] | "\(length)/\(.[0].message | test("第 4 题.*没有第 4 题"))"' "$WORK/doc.json")" "1/true"
check "带图的第 3 题：模型说要看图，标成可疑" "$(jq -r '[.issues[] | select(.rule == "doubt") | .message] | any(test("要看图"))' "$WORK/doc.json")" "true"
check "文档的页不能重拍 → 409 not_a_photo" \
  "$(code -X PUT "$BASE/admin/import/jobs/$DOCJ/pages/1/retake" -H "Authorization: Bearer $ADMIN" -d "$(jq -nc --arg i "$(img 'STUBPAGE:121:0')" '{image:$i}')")/$(jq -r '.error' "$WORK/last.json")" "409/not_a_photo"
Q2=$(jq -r '[.draft.sections[].questions[] | select(.no == 2)][0].id' "$WORK/doc.json")
check "把第 2 题的资料答案改成 E（不是选项里的字母）→ 记下改了 answer，多一条可疑" \
  "$(code -X PATCH "$BASE/admin/import/jobs/$DOCJ/questions/$Q2" -H "Authorization: Bearer $ADMIN" -d '{"answer":"E"}')/$(jq -r '.changed | join(",")' "$WORK/last.json")/$(A "$BASE/admin/import/jobs/$DOCJ" | jq -r '[.issues[] | select(.rule == "answer")] | length')" "200/answer/1"
# 改回 B，同时在题干里写【不服】：替身出答案时故意选别的，验"资料为准、模型不同意要报出来"
check "改回 B（题干加【不服】）→ 那条可疑没了" \
  "$(code -X PATCH "$BASE/admin/import/jobs/$DOCJ/questions/$Q2" -H "Authorization: Bearer $ADMIN" -d '{"answer":" B ","stem":"She ___ to school every day. 【不服】"}')/$(A "$BASE/admin/import/jobs/$DOCJ" | jq -r '[.issues[] | select(.rule == "answer")] | length')" "200/0"
A -X POST "$BASE/admin/import/jobs/$DOCJ/issues/resolve" -d "$(A "$BASE/admin/import/jobs/$DOCJ" | jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}')" >/dev/null
check "入库 → 200，$NDQ 道都带着资料答案" "$(code -X POST "$BASE/admin/import/jobs/$DOCJ/commit" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.withMaterialAnswer' "$WORK/last.json")" "200/$NDQ"
DEX=$(jq -r '.examId' "$WORK/last.json")
check "资料答案存进核答案的旗标；资料上的解析直接落库；答案本身还缺（等出答案那一步按题型落）" \
  "$(one "SELECT group_concat(f.book_answer, ',') FROM (SELECT * FROM questions WHERE exam_id = '$DEX' ORDER BY ord) q JOIN answer_review_flags f ON f.question_id = q.question_id;")/$(one "SELECT answer_explanation FROM questions WHERE exam_id = '$DEX' AND ord = 1;")/$(one "SELECT COUNT(*) FROM questions WHERE exam_id = '$DEX' AND answer_state = '缺答案';")" "B,B,C/large 和 big 同义。/$NDQ"
check "出答案 → 200，$NDQ 道都按资料出" "$(code -X POST "$BASE/admin/bank/exams/$DEX/ai-answers" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '"\(.generated)/\(.withMaterialAnswer)"' "$WORK/last.json")" "200/$NDQ/$NDQ"
check "答案就是资料的（模型不服的那道也照资料）、来源记 OFFICIAL、待核" \
  "$(one "SELECT group_concat(answer || ':' || answer_source || ':' || answer_state, ',') FROM (SELECT * FROM questions WHERE exam_id = '$DEX' ORDER BY ord);")" "B:OFFICIAL:待核,B:OFFICIAL:待核,C:OFFICIAL:待核"
check "资料带解析的第 1 题解析没被 AI 盖掉；没带的第 3 题用 AI 写的" \
  "$(one "SELECT answer_explanation FROM questions WHERE exam_id = '$DEX' AND ord = 1;")/$(one "SELECT answer_explanation LIKE '替身解析%' FROM questions WHERE exam_id = '$DEX' AND ord = 3;")" "large 和 big 同义。/1"
A "$BASE/admin/bank/exams/$DEX/answer-queue" > "$WORK/queue.json"
check "核答案：模型不服的第 2 题排最前、说清两边各是什么；和资料一致的两道在「其余」里可以整组确认" \
  "$(jq -r '"\([.flagged[] | .ord] | join(","))/\(.flagged[0].reasons[0].text | test("AI 做这道题选的是 A，资料答案是 B"))/\([.rest[] | .ord] | join(","))"' "$WORK/queue.json")" "2/true/1,3"

echo
echo "== Excel 和照片混在一个任务里；出答案失败时资料答案照样落库 =="
MIX=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"Excel 加照片"}' | jq -r '.id')
put_text "$MIX" 1 '样例.xlsx' 1 >/dev/null
put_page "$MIX" 2 'STUBPAGE:121:0' >/dev/null
check "有照片：开始 → 待识别（照片要排队识别）" "$(code -X POST "$BASE/admin/import/jobs/$MIX/start" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.status' "$WORK/last.json")" "200/待识别"
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "只识别了照片那一页、拆题 1 次、进待核对" \
  "$(stats | jq -r '"\(.importOcrCalls | join(","))/\(.splitCalls)"')/$(one "SELECT status FROM import_jobs WHERE job_id = '$MIX';")" "STUBPAGE:121:0/1/待核对"
check "拆题提示里讲了 Excel 一行一题、答案列" "$(curl -s "$STUB/last-prompt" | jq -r '[.prompts[] | select(test("拆成大题和题目"))] | last | test("从 Excel 读出来的部分")')" "true"
A "$BASE/admin/import/jobs/$MIX" > "$WORK/mix.json"
check "Excel 每行一道题、答案列读进了答案（和表里的一样）；照片那页的题没有资料答案" \
  "$(jq -r '[.draft.sections[].questions[] | select(.pageNo == 1) | .answer] | join(",")' "$WORK/mix.json")/$(jq -r '[.draft.sections[].questions[] | select(.pageNo == 2) | .answer] | map(select(. != null)) | length' "$WORK/mix.json")" "$(jq -r '.xlsxAnswers' "$WORK/docs.json")/0"
A -X POST "$BASE/admin/import/jobs/$MIX/issues/resolve" -d "$(jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}' "$WORK/mix.json")" >/dev/null
for p in 1 2; do A -X POST "$BASE/admin/import/jobs/$MIX/pages/$p/ok" >/dev/null; done
MEX=$(A -X POST "$BASE/admin/import/jobs/$MIX/commit" -d '{}' | jq -r '.examId')
NXQ=$(jq -r '[.draft.sections[].questions[] | select(.pageNo == 1)] | length' "$WORK/mix.json")
NPQ=$(jq -r '[.draft.sections[].questions[] | select(.pageNo == 2)] | length' "$WORK/mix.json")
# 文字解析 AI 指向替身的 /fail/：每次调用 500
A -X PUT "$BASE/admin/ai/settings/TEXT_PARSING" -d "$(jq -n --arg u "$STUB/fail/v1" '{baseUrl:$u,apiKey:"stub-key",model:"stub-split",priceInPerM:3,priceOutPerM:4}')" >/dev/null
check "AI 全失败：带资料答案的 $NXQ 道照样有答案（OFFICIAL、待核），照片那 $NPQ 道记失败" \
  "$(code -X POST "$BASE/admin/bank/exams/$MEX/ai-answers" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '"\(.generated)/\(.failures | length)"' "$WORK/last.json")/$(one "SELECT COUNT(*) FROM questions WHERE exam_id = '$MEX' AND answer_source = 'OFFICIAL' AND answer_state = '待核' AND answer IS NOT NULL;")" "200/$NXQ/$NPQ/$NXQ"
A -X PUT "$BASE/admin/ai/settings/TEXT_PARSING" -d "$(jq -n --arg u "$STUB/v1" --argjson pi $TIN --argjson po $TOUT '{baseUrl:$u,apiKey:"stub-key",model:"stub-split",priceInPerM:$pi,priceOutPerM:$po}')" >/dev/null

echo
echo "== 分批拆题：拆好的批留着、只重拆没拆成的；没拆成的下一分钟自动再试；太长的切两半（2026-12）=="
put_raw() {   # 任务 页序 文字 [一共几段，默认 5]（当成一份 Word 里的第几段）
  code -X PUT "$BASE/admin/import/jobs/$1/pages/$2" -H "Authorization: Bearer $ADMIN" \
    -d "$(jq -nc --arg t "$3" --argjson k "$2" --argjson n "${4:-5}" '{text: $t, source: {kind: "docx", filename: "分批.docx", part: $k, parts: $n}}')"
}
qs() {   # 从第几题起、几道、题干补多长（让一页够长、切得动）
  local i pad=${3:-}
  for ((i = $1; i < $1 + $2; i++)); do printf '%s\n' "$i. 第${i}题的题干${pad}：下面哪一项说法正确？" "A) 甲  B) 乙  C) 丙  D) 丁"; done
}
FLK=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"分批"}' | jq -r '.id')
for k in 1 2 3 4; do put_raw "$FLK" "$k" "$(qs $(( (k - 1) * 3 + 1 )) 3)" >/dev/null; done
put_raw "$FLK" 5 "$(qs 13 3)
STUBSPLITFLAKY" >/dev/null
A -X POST "$BASE/admin/import/jobs/$FLK/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=3&flakyStatus=500"
tick
A "$BASE/admin/import/jobs/$FLK" > "$WORK/flk.json"
check "（前提）5 段分成 2 批：第 1–4 段一批、第 5 段一批" "$(jq -r '[.split.pieces[].label] | join(",")' "$WORK/flk.json")" "第 1–4 段,第 5 段"
check "醒来一次：第 1 批拆好存下；第 5 段那批服务商报错（500 不当场重发）、这一分钟不连着试；任务还在拆题中" \
  "$(stats | jq -r '.splitCalls')/$(jq -r '"\(.job.status)/\(.split.done)/\(.split.pieces[1].status)/\(.split.pieces[1].error | test("HTTP 500.*第 1 次"))"' "$WORK/flk.json")" "2/拆题中/1/待拆/true"
tick; tick
A "$BASE/admin/import/jobs/$FLK" > "$WORK/flk.json"
check "又醒来两次还是报错：这批试满 3 次记失败，拆好的第 1 批还留着（没再调用）" \
  "$(stats | jq -r '"\(.splitCalls)/\([.splitLog[] | select(.pages[0] == 1)] | length)"')/$(jq -r '"\(.job.status)/\(.split.done)/\(.split.failed)/\(.split.pieces[0].status)"' "$WORK/flk.json")" "4/1/失败/1/1/已拆"
check "失败原因说清哪一批、为什么、拆好的留着、重拆只拆没拆成的" \
  "$(jq -r '.job.error | (test("第 5 段") and test("HTTP 500") and test("另外 1 批已经拆好") and test("只重拆没拆成"))' "$WORK/flk.json")" "true"
check "拆好的那批结果在库里（第 1–4 段的 12 道题）" \
  "$(one "SELECT json_array_length(json_extract(result_json, '\$.sections[0].questions')) FROM import_split_chunks WHERE job_id = '$FLK' AND status = '已拆';")" "12"
curl -s -o /dev/null "$STUB/stats?reset=1"
check "重新拆题 → 拆题中，留着 1 批、重拆 1 批" \
  "$(code -X POST "$BASE/admin/import/jobs/$FLK/resplit" -H "Authorization: Bearer $ADMIN")/$(jq -r '"\(.status)/\(.kept)/\(.retry)"' "$WORK/last.json")" "200/拆题中/1/1"
tick
A "$BASE/admin/import/jobs/$FLK" > "$WORK/flk.json"
check "重拆只调了 1 次、只拆第 5 段，而且看得到第 4 段的结尾；进待核对" \
  "$(stats | jq -r '"\(.splitCalls)/\(.splitLog | map(.pages | join("+")) | join(","))/\(.splitLog[0].sawTail)"')/$(jq -r '.job.status' "$WORK/flk.json")" "1/5/true/待核对"
check "草稿里第 1–15 题一道不少、不重、按页序" "$(jq -r '[.draft.sections[].questions[].no] | map(tostring) | join(",")' "$WORK/flk.json")" "$(seq -s, 1 15)"
check "花费：失败的调用也算进任务（报错那几次没有用量，算 0）" "$(one "SELECT cost_yuan > 0 FROM import_jobs WHERE job_id = '$FLK';")" "1"
A -X POST "$BASE/admin/import/jobs/$FLK/abandon" >/dev/null

# 服务商偶尔出一次错：下一分钟自己再试，成功就进待核对，人不用管
AUT=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"偶尔出错"}' | jq -r '.id')
put_raw "$AUT" 1 "$(qs 1 3)
STUBSPLITFLAKY" >/dev/null
A -X POST "$BASE/admin/import/jobs/$AUT/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=1"
tick
check "服务商报 500：原因带上服务商的话，等下一分钟" \
  "$(one "SELECT c.status || ':' || (c.error LIKE '%HTTP 500%stub flaky%') FROM import_split_chunks c WHERE c.job_id = '$AUT';")" "待拆:1"
tick
check "下一分钟自己再试成功 → 待核对，3 道题" \
  "$(stats | jq -r '.splitCalls')/$(A "$BASE/admin/import/jobs/$AUT" | jq -r '"\(.job.status)/\([.draft.sections[].questions[]] | length)"')" "2/待核对/3"
A -X POST "$BASE/admin/import/jobs/$AUT/abandon" >/dev/null

# 一页 16 道题，模型一次最多写 5 道（再多就像真模型那样写到上限、JSON 被截断）：切两半、再切两半，直到写得下
PAD='，这道题讲教育心理学里的一个概念：学生在已有经验上主动建构新知识，教师应当怎样组织教学活动和评价'
HLV=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"太长"}' | jq -r '.id')
put_raw "$HLV" 1 "$(qs 1 16 "$PAD")" >/dev/null
A -X POST "$BASE/admin/import/jobs/$HLV/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?splitMax=5"
tick
check "醒来一次最多领 6 批（免费计划一次醒来的子请求有上限），剩下的下一分钟接着拆" \
  "$(stats | jq -r '.splitCalls')/$(one "SELECT status FROM import_jobs WHERE job_id = '$HLV';")" "6/拆题中"
tick
A "$BASE/admin/import/jobs/$HLV" > "$WORK/hlv.json"
check "醒来两次拆完：16 道被截断 → 8+8 还截断 → 4 截各 4 道（调用里的题数）" \
  "$(stats | jq -r '[.splitLog[].questions] | sort | map(tostring) | join(",")')/$(jq -r '.job.status' "$WORK/hlv.json")" "4,4,4,4,8,8,16/待核对"
check "最后是 4 截，都是这一页的一部分、都拆好了（切小时记的原因拆好后清掉）" \
  "$(jq -r '"\(.split.total)/\([.split.pieces[] | select(.label == "第 1 段的一部分" and .status == "已拆" and .error == null)] | length)"' "$WORK/hlv.json")" "4/4"
check "第 2–4 截的调用看得到前面那截的结尾（第 1 截没有）" \
  "$(stats | jq -r '[.splitLog[] | select(.questions <= 5) | .sawTail] | map(select(.)) | length')" "3"
check "草稿里第 1–16 题一道不少、不重、按顺序" "$(jq -r '[.draft.sections[].questions[].no] | map(tostring) | join(",")' "$WORK/hlv.json")" "$(seq -s, 1 16)"
check "截断那几次的花费也算进任务（3 次截断 + 4 次成功）" \
  "$(one "SELECT ROUND(cost_yuan * 1e6) FROM import_jobs WHERE job_id = '$HLV';")" "$(node -e "console.log(Math.round((3 * (2000 * $TIN + 8000 * $TOUT) + 4 * (2000 * $TIN + 1000 * $TOUT))))")"
A -X POST "$BASE/admin/import/jobs/$HLV/abandon" >/dev/null

# 卡住的：旧版本整份一次拆、中途被杀的任务（拆题中、一批都没有）；这一版醒来中途被杀、卡在拆题中的批
ORP=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"卡住的"}' | jq -r '.id')
put_raw "$ORP" 1 "$(qs 1 3)" >/dev/null
A -X POST "$BASE/admin/import/jobs/$ORP/start" -d '{}' >/dev/null
exec_sql "UPDATE import_jobs SET status = '拆题中', updated_at = datetime('now', '-20 minutes') WHERE job_id = '$ORP';"
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
check "拆题中、一批都没有、20 分钟没动：重新分批拆完 → 待核对" "$(stats | jq -r '.splitCalls')/$(one "SELECT status FROM import_jobs WHERE job_id = '$ORP';")" "1/待核对"
exec_sql "UPDATE import_jobs SET status = '拆题中', draft_json = NULL WHERE job_id = '$ORP'; UPDATE import_split_chunks SET status = '拆题中', result_json = NULL, updated_at = datetime('now') WHERE job_id = '$ORP';"
tick
check "批刚领走（拆题中、刚动过）：别的醒来不抢、不收尾" "$(stats | jq -r '.splitCalls')/$(one "SELECT status FROM import_jobs WHERE job_id = '$ORP';")" "1/拆题中"
exec_sql "UPDATE import_split_chunks SET updated_at = datetime('now', '-20 minutes') WHERE job_id = '$ORP';"
tick
check "批卡在拆题中 20 分钟：放回去重拆 → 待核对" "$(stats | jq -r '.splitCalls')/$(one "SELECT status FROM import_jobs WHERE job_id = '$ORP';")" "2/待核对"
A -X POST "$BASE/admin/import/jobs/$ORP/abandon" >/dev/null

echo "== 限流（429）：当场等两回、还不行就往后排，不算重试次数；这次醒来不再领新的批；限流过的没拆好时一次只拆 1 批（2026-12）=="
in_range() { if [ -n "$1" ] && [ "$1" -ge "$2" ] 2>/dev/null && [ "$1" -le "$3" ]; then echo yes; else echo "no:$1"; fi; }
waitsec() { one "SELECT CAST(ROUND((julianday(next_try_at) - julianday('now')) * 86400) AS INTEGER) FROM import_split_chunks WHERE job_id = '$1' AND page_from = $2;"; }
BSY=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"限流"}' | jq -r '.id')
for k in 1 2 3 4; do put_raw "$BSY" "$k" "$(qs $(( (k - 1) * 3 + 1 )) 3)" >/dev/null; done
put_raw "$BSY" 5 "$(qs 13 3)
STUBSPLITFLAKY" >/dev/null
A -X POST "$BASE/admin/import/jobs/$BSY/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=3&flakyStatus=429"
tick
A "$BASE/admin/import/jobs/$BSY" > "$WORK/bsy.json"
check "第 5 段那批：当场等两回再发（一共 3 次）都被限流；第 1 批照常拆好" \
  "$(stats | jq -r '"\(.splitCalls)/\(.flakyLeft)/\([.splitLog[] | select(.pages[0] == 5)] | length)"')/$(jq -r '.split.done' "$WORK/bsy.json")" "4/0/3/1"
check "限流的批放回待拆：不算重试次数（attempts 0）、记 1 回限流、原因说限流和几分钟后再试；页面上标着在等" \
  "$(one "SELECT status || '/' || attempts || '/' || rate_hits FROM import_split_chunks WHERE job_id = '$BSY' AND page_from = 5;")/$(jq -r '"\(.split.pieces[1].busy)/\(.split.pieces[1].error | test("限流.*1 分钟后再试（第 1 回）"))"' "$WORK/bsy.json")" "待拆/0/1/true/true"
check "下一次最早 1 分钟后（50–70 秒）" "$(in_range "$(waitsec "$BSY" 5)" 50 70)" "yes"
tick
check "1 分钟没到：醒来也不领它（不调用），任务还在拆题中" \
  "$(stats | jq -r '.splitCalls')/$(one "SELECT status FROM import_jobs WHERE job_id = '$BSY';")" "4/拆题中"
exec_sql "UPDATE import_split_chunks SET next_try_at = datetime('now', '-1 seconds') WHERE job_id = '$BSY' AND page_from = 5;"
tick
A "$BASE/admin/import/jobs/$BSY" > "$WORK/bsy.json"
check "到点了再拆：成功 → 待核对，15 道题一道不少" \
  "$(stats | jq -r '.splitCalls')/$(jq -r '"\(.job.status)/\([.draft.sections[].questions[]] | length)"' "$WORK/bsy.json")" "5/待核对/15"
A -X POST "$BASE/admin/import/jobs/$BSY/abandon" >/dev/null

# 一轮里有批被限流：这一轮拆完就停，不再领新的批（再领也是被拒，白占它的等待次数）
STP=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"限流停领"}' | jq -r '.id')
put_raw "$STP" 1 "$(qs 1 1)
STUBSPLITFLAKY" 12 >/dev/null
for k in $(seq 2 12); do put_raw "$STP" "$k" "$(qs "$k" 1)" 12 >/dev/null; done
A -X POST "$BASE/admin/import/jobs/$STP/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=3&flakyStatus=429"
tick
check "（前提）12 段分 3 批" "$(A "$BASE/admin/import/jobs/$STP" | jq -r '[.split.pieces[].label] | join(",")')" "第 1–4 段,第 5–8 段,第 9–12 段"
check "第一轮 2 批一起拆：第 1 批被限流（发了 3 次）、第 2 批拆好；这一轮完就停，第 3 批这次没领" \
  "$(stats | jq -r '"\(.splitCalls)/\([.splitLog[] | select(.pages[0] == 9)] | length)"')/$(one "SELECT group_concat(s, ',') FROM (SELECT status || ':' || attempts || ':' || rate_hits AS s FROM import_split_chunks WHERE job_id = '$STP' ORDER BY page_from);")" \
  "4/0/待拆:0:1,已拆:1:0,待拆:0:0"
A -X POST "$BASE/admin/import/jobs/$STP/abandon" >/dev/null

# 限流过、还没拆好的批在：一次只拆 1 批（服务商那边还紧）；没有就 2 批一起
CON=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"并发"}' | jq -r '.id')
for k in $(seq 1 12); do put_raw "$CON" "$k" "$(qs "$k" 1)" 12 >/dev/null; done
A -X POST "$BASE/admin/import/jobs/$CON/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?splitDelay=300"
tick
check "平常：同时在拆的最多 2 批，3 批一次醒来拆完" \
  "$(stats | jq -r '"\(.splitMaxInflight)/\(.splitCalls)"')/$(one "SELECT status FROM import_jobs WHERE job_id = '$CON';")" "2/3/待核对"
exec_sql "UPDATE import_jobs SET status = '拆题中', draft_json = NULL WHERE job_id = '$CON'; UPDATE import_split_chunks SET status = '待拆', result_json = NULL, rate_hits = CASE WHEN page_from = 9 THEN 1 ELSE 0 END WHERE job_id = '$CON';"
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?splitDelay=300"
tick
check "有一批限流过、还没拆好：一次只拆 1 批，照样一批一批拆完" \
  "$(stats | jq -r '"\(.splitMaxInflight)/\(.splitCalls)"')/$(one "SELECT status FROM import_jobs WHERE job_id = '$CON';")" "1/3/待核对"
curl -s -o /dev/null "$STUB/stats?reset=1"
A -X POST "$BASE/admin/import/jobs/$CON/abandon" >/dev/null

# 服务商说要等很久（Retry-After 超过 30 秒）：当场不等，按它往后排；被拒满 6 回记失败；重新拆题从头算
RA=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"等很久"}' | jq -r '.id')
put_raw "$RA" 1 "$(qs 1 3)
STUBSPLITFLAKY" >/dev/null
A -X POST "$BASE/admin/import/jobs/$RA/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=1&flakyStatus=429&flakyRetryAfter=200"
tick
check "Retry-After: 200：只发 1 次（不当场等）、按它往后排（190–210 秒）、原因说 4 分钟后再试" \
  "$(stats | jq -r '.splitCalls')/$(in_range "$(waitsec "$RA" 1)" 190 210)/$(one "SELECT error LIKE '%4 分钟后再试%' FROM import_split_chunks WHERE job_id = '$RA';")" "1/yes/1"
exec_sql "UPDATE import_split_chunks SET rate_hits = 5, next_try_at = datetime('now', '-1 seconds') WHERE job_id = '$RA';"
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?flaky=3&flakyStatus=429"
tick
A "$BASE/admin/import/jobs/$RA" > "$WORK/ra.json"
check "第 6 回还被限流：这批记失败（重试次数还是 0），任务失败，原因说限流、等了 6 回" \
  "$(one "SELECT status || '/' || attempts || '/' || rate_hits FROM import_split_chunks WHERE job_id = '$RA';")/$(jq -r '"\(.job.status)/\(.job.error | (test("限流") and test("等了 6 回")))"' "$WORK/ra.json")" "失败/0/6/失败/true"
check "重新拆题：限流的回数、等待清零" \
  "$(code -X POST "$BASE/admin/import/jobs/$RA/resplit" -H "Authorization: Bearer $ADMIN")/$(one "SELECT status || '/' || rate_hits || '/' || IFNULL(next_try_at, '空') FROM import_split_chunks WHERE job_id = '$RA';")" "200/待拆/0/空"
tick
check "重拆成功 → 待核对" "$(one "SELECT status FROM import_jobs WHERE job_id = '$RA';")" "待核对"
A -X POST "$BASE/admin/import/jobs/$RA/abandon" >/dev/null

echo
echo "== 模型把选择题的选项丢了：拆完从原文找回；已经在核对的草稿一键找回（2026-12）=="
# 照用户的 Word 资料：选项「A. …  B. …」挤在一行、题后「答案：X」。替身 dropOptions=1 照真模型把 options 全回 null
OPT=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"选项"}' | jq -r '.id')
put_raw "$OPT" 1 "一、单项选择题
1. 学习过程中，下面不属于学习者因素的是（ ）
A. 已有知识  B. 学习动机  C. 教室灯光  D. 认知风格
答案：C
2. 下列关于记忆叙述正确的是（ ）
A. 记忆只有一种  B. 遗忘先快后慢
C. 复述没有作用  D. 记忆与理解无关
3. 这道题原文里没有选项（ ）
答案：A" 1 >/dev/null
A -X POST "$BASE/admin/import/jobs/$OPT/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
curl -s -o /dev/null "$STUB/stats?dropOptions=1"
tick
A "$BASE/admin/import/jobs/$OPT" > "$WORK/opt.json"
optq() { jq -r --argjson n "$2" '[.draft.sections[].questions[] | select(.no == $n)][0].options | if . == null then "null" else join("|") end' "$1"; }
check "拆题 1 次、进待核对，3 道题" \
  "$(stats | jq -r '.splitCalls')/$(jq -r '"\(.job.status)/\([.draft.sections[].questions[]] | length)"' "$WORK/opt.json")" "1/待核对/3"
check "模型没给选项：第 1 题（四个挤在一行）从原文找回来了" "$(optq "$WORK/opt.json" 1)" "A. 已有知识|B. 学习动机|C. 教室灯光|D. 认知风格"
check "第 2 题（两行各两个）也找回来了" "$(optq "$WORK/opt.json" 2)" "A. 记忆只有一种|B. 遗忘先快后慢|C. 复述没有作用|D. 记忆与理解无关"
check "原文里就没有选项的第 3 题：还是空的、报「选项不齐」；有选项的两道不报" \
  "$(optq "$WORK/opt.json" 3)/$(jq -r '[.issues[] | select(.rule == "options") | .message] | "\(length)/\(.[0] | test("第 3 题"))"' "$WORK/opt.json")" "null/1/true"
# 这次上线之前拆好的草稿：选项是空的。用改题接口把第 1、2 题的选项清掉模拟
Q1=$(jq -r '[.draft.sections[].questions[] | select(.no == 1)][0].id' "$WORK/opt.json")
Q2O=$(jq -r '[.draft.sections[].questions[] | select(.no == 2)][0].id' "$WORK/opt.json")
A -X PATCH "$BASE/admin/import/jobs/$OPT/questions/$Q1" -d '{"options":null}' >/dev/null
A -X PATCH "$BASE/admin/import/jobs/$OPT/questions/$Q2O" -d '{"options":["A. 记忆只有一种","B. 遗忘先快后慢"]}' >/dev/null
check "（前提）清掉之后 3 处「选项不齐」" "$(A "$BASE/admin/import/jobs/$OPT" | jq -r '[.issues[] | select(.rule == "options")] | length')" "3"
check "从原文找回选项 → 200，补了 2 道（空的、只有 A、B 的），1 道原文里没有" \
  "$(code -X POST "$BASE/admin/import/jobs/$OPT/fill-options" -H "Authorization: Bearer $ADMIN")/$(jq -r '"\(.filled)/\(.missing)"' "$WORK/last.json")" "200/2/1"
A "$BASE/admin/import/jobs/$OPT" > "$WORK/opt.json"
check "存进了草稿：第 1、2 题又是四个选项，只剩第 3 题报「选项不齐」" \
  "$(optq "$WORK/opt.json" 1)/$(optq "$WORK/opt.json" 2 | tr '|' '\n' | wc -l)/$(jq -r '[.issues[] | select(.rule == "options")] | length' "$WORK/opt.json")" \
  "A. 已有知识|B. 学习动机|C. 教室灯光|D. 认知风格/4/1"
check "再点一次什么都不动（断网重发也一样）" \
  "$(code -X POST "$BASE/admin/import/jobs/$OPT/fill-options" -H "Authorization: Bearer $ADMIN")/$(jq -r '"\(.filled)/\(.missing)"' "$WORK/last.json")" "200/0/1"
A -X POST "$BASE/admin/import/jobs/$OPT/abandon" >/dev/null
check "不在核对的任务 → 409；没有的任务 → 404" \
  "$(code -X POST "$BASE/admin/import/jobs/$OPT/fill-options" -H "Authorization: Bearer $ADMIN")/$(code -X POST "$BASE/admin/import/jobs/imp-nope/fill-options" -H "Authorization: Bearer $ADMIN")" "409/404"

echo
echo "== 问答题：答案里的分点被拆成了题，按原文的加粗、空行并回去（2026-12-20）=="
# 照用户的复习资料：题目整行加粗、题和题之间空行；答案里的「1. 外部条件」「2. 内部条件」长得像题号。
# 替身照偷懒的模型把分点拆成单独的题、分点下面那几行丢掉。期望从样例现算
node --input-type=module -e "
import { documentPages } from './src/import/doc-text.js';
import { makeDocx } from './test/lib/office-fixtures.mjs';
import { writeFileSync } from 'node:fs';
const Q = ['简述奥苏贝尔提出的意义学习及其条件。', '影响自我效能感的因素有哪些？'];
const ANS = [
  ['有意义学习的实质是新旧知识建立非任意的、实质性的联系。', '1. 外部条件：学习材料本身具有逻辑意义。', '2. 内部条件', '① 学习者具备有意义学习的心向；', '② 认知结构中具备能够同化新知识的适当知识。'],
  ['1. 直接经验：成功经验提升自我效能感。', '2. 替代经验：观察水平相近的榜样的成败。'],
];
const body = [{ text: '三、简答题', bold: true }, '', { text: '【sentence_translate】1. ' + Q[0], bold: true }, ...ANS[0], '', '',
  { text: '【sentence_translate】2. ' + Q[1], bold: true }, ...ANS[1]];
const d = await documentPages('简答.docx', makeDocx(body));
writeFileSync('$WORK/essay.json', JSON.stringify({ text: d.pages.join('\\n'), pages: d.pages.length, q: Q, a: ANS.map((x) => x.join('\\n')),
  points: ANS.flat().filter((l) => /^\\d+\\. /.test(l)).length }));
" || { echo "  拼样例文件失败"; FAIL=$((FAIL+1)); }
check "（前提）读成 1 段，题目行标了【加粗】、题和题之间留了空行" \
  "$(jq -r '"\(.pages)/\(.text | test("意义学习及其条件。 【加粗】"))/\(.text | test("适当知识。\n\n"))"' "$WORK/essay.json")" "1/true/true"
ESS=$(A -X POST "$BASE/admin/import/jobs" -d '{"subjectCode":"pubeng","title":"简答"}' | jq -r '.id')
code -X PUT "$BASE/admin/import/jobs/$ESS/pages/1" -H "Authorization: Bearer $ADMIN" \
  -d "$(jq -c '{text: .text, source: {kind: "docx", filename: "简答.docx", part: 1, parts: 1}}' "$WORK/essay.json")" >/dev/null
A -X POST "$BASE/admin/import/jobs/$ESS/start" -d '{}' >/dev/null
curl -s -o /dev/null "$STUB/stats?reset=1"
tick
A "$BASE/admin/import/jobs/$ESS" > "$WORK/ess.json"
NPT=$(jq -r '.points' "$WORK/essay.json")
check "（前提）替身把 $NPT 个分点也拆成了题（一共 $((NPT + 2)) 道）；拆题提示里讲了加粗和空行" \
  "$(stats | jq -r '.splitLog | last | .questions')/$(curl -s "$STUB/last-prompt" | jq -r '[.prompts[] | select(test("拆成大题和题目"))] | last | (test("意义学习及其条件。 【加粗】") and test("前面隔着空行") and test("【加粗】只是格式记号"))')" "$((NPT + 2))/true"
check "草稿里只剩 2 道题，就是那两道问答" \
  "$(jq -r '[.draft.sections[].questions[] | .stem] | join("|")' "$WORK/ess.json")" "$(jq -r '.q | join("|")' "$WORK/essay.json")"
check "每道的答案按原文并回来了（分点下面那几行也在）" \
  "$(jq -r '[.draft.sections[].questions[] | .answer] | tojson' "$WORK/ess.json")" "$(jq -r '.a | tojson' "$WORK/essay.json")"
check "题干、答案里都没有【加粗】；每道题记了一处可疑（说哪几个分点被并了回来）" \
  "$(jq -r '([.draft.sections[].questions[] | .stem, .answer] | map(test("加粗")) | any)' "$WORK/ess.json")/$(jq -r '[.issues[] | select(.rule == "doubt") | .message] | "\(length)/\(.[0] | test("「1. 外部条件.*「2. 内部条件.*并回"))"' "$WORK/ess.json")" "false/2/true"

echo
echo "== 核对页删题只打标记，入库时才删；能撤销、能一次标几道（2026-12-20）=="
# 接着用上面这份简答：两道题各一处可疑。标第 2 道（最后一道，标掉它不会让别的题"跳号"）
EQ1=$(jq -r '.draft.sections[0].questions[0].id' "$WORK/ess.json")
EQ2=$(jq -r '.draft.sections[0].questions[1].id' "$WORK/ess.json")
P0=$(jq -r '.pendingIssues' "$WORK/ess.json")
Q2N=$(jq -r --arg q "$EQ2" '[.issues[] | select(.qid == $q and (.resolved | not))] | length' "$WORK/ess.json")
check "（前提）第 2 道有自己的可疑处、两道各是一个 id" "$([ "$Q2N" -gt 0 ] && [ "$EQ1" != "$EQ2" ] && [ "$EQ2" != null ] && echo yes)" "yes"
mark() { code -X POST "$BASE/admin/import/jobs/$1/questions/marks" -H "Authorization: Bearer $ADMIN" -d "$2"; }
check "标记删除第 2 道 → 200；题还在草稿里、记进 deleted；它的可疑处不算了" \
  "$(mark "$ESS" "{\"ids\":[\"$EQ2\"],\"deleted\":true}")/$(A "$BASE/admin/import/jobs/$ESS" | jq -r --arg q "$EQ2" '"\([.draft.sections[].questions[]] | length)/\(.draft.deleted | join(","))/\(.pendingIssues)/\([.issues[] | select(.qid == $q)] | length)"')" \
  "200/2/$EQ2/$((P0 - Q2N))/0"
check "同一个请求再发一遍（断网重发）→ 照样 200、还是标着这一道" "$(mark "$ESS" "{\"ids\":[\"$EQ2\",\"$EQ2\"],\"deleted\":true}")/$(jq -r '.deleted | join(",")' "$WORK/last.json")" "200/$EQ2"
check "撤销 → 200，可疑处回来了、deleted 空了" \
  "$(mark "$ESS" "{\"ids\":[\"$EQ2\"],\"deleted\":false}")/$(A "$BASE/admin/import/jobs/$ESS" | jq -r '"\(.draft.deleted | length)/\(.pendingIssues)"')" "200/0/$P0"
check "参数不对 → 400：deleted 不是真假、ids 空、ids 不是字符串、没给 ids" \
  "$(mark "$ESS" "{\"ids\":[\"$EQ2\"],\"deleted\":\"yes\"}")/$(mark "$ESS" '{"ids":[],"deleted":true}')/$(mark "$ESS" '{"ids":[1],"deleted":true}')/$(mark "$ESS" '{"deleted":true}')" "400/400/400/400"
check "有一道不存在 → 404，说清是哪道，存在的那道也没标上" \
  "$(mark "$ESS" "{\"ids\":[\"$EQ1\",\"q-nope\"],\"deleted\":true}")/$(jq -r '"\(.error)/\(.missing | join(","))"' "$WORK/last.json")/$(A "$BASE/admin/import/jobs/$ESS" | jq -r '.draft.deleted | length')" "404/question_not_found/q-nope/0"
check "一次标两道 → 200；全标了入库 → 422（一道题都不剩）" \
  "$(mark "$ESS" "{\"ids\":[\"$EQ1\",\"$EQ2\"],\"deleted\":true}")/$(jq -r '.deleted | length' "$WORK/last.json")/$(A "$BASE/admin/import/jobs/$ESS" | jq -r '.pendingIssues')/$(code -X POST "$BASE/admin/import/jobs/$ESS/commit" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '.error' "$WORK/last.json")" \
  "200/2/0/422/no_questions"
mark "$ESS" "{\"ids\":[\"$EQ1\"],\"deleted\":false}" >/dev/null
A -X POST "$BASE/admin/import/jobs/$ESS/issues/resolve" -d "$(A "$BASE/admin/import/jobs/$ESS" | jq -c '{ids: [.issues[] | select(.resolved | not) | .id]}')" >/dev/null
check "撤销第 1 道、处理完它的可疑处，入库 → 200：只入了第 1 道，回应里说删了 1 道" \
  "$(code -X POST "$BASE/admin/import/jobs/$ESS/commit" -H "Authorization: Bearer $ADMIN" -d '{}')/$(jq -r '"\(.questions)/\(.deleted)"' "$WORK/last.json")" "200/1/1"
EEX=$(jq -r '.examId' "$WORK/last.json")
check "库里就是第 1 道的题干；审计记下删了几道" \
  "$(one "SELECT group_concat(stem, '|') FROM questions WHERE exam_id = '$EEX';")/$(one "SELECT json_extract(after_json, '\$.deleted') FROM admin_audit WHERE action = 'import_job.commit' AND target = '$ESS';")" \
  "$(jq -r '.q[0]' "$WORK/essay.json")/1"
check "入库之后不能再标 → 409" "$(mark "$ESS" "{\"ids\":[\"$EQ1\"],\"deleted\":true}")" "409"
A -X DELETE "$BASE/admin/bank/exams/$EEX" >/dev/null

echo
echo "== 小结: $PASS 通过, $FAIL 失败 =="
exit $([ "$FAIL" = 0 ] && echo 0 || echo 1)
