#!/usr/bin/env bash
# 给已有的表补新列。
#
# 与 rebuild-legacy-schema.sh 的区别，也是它不需要门闩的理由：
# **加列是增量动作，不删任何数据。** 门闩那条规矩（见 CLAUDE.md）针对的是会删数据的
# 动作——判断错一次就没法挽回。加列判断错了最多是多建一列，而这里连这个都不会：
# 有没有那一列是直接从 PRAGMA table_info 读出来的事实，不是从 DDL 文本猜的。
#
# 为什么不写进迁移：SQLite 的 ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS，
# 第二次跑会报"duplicate column name"，而迁移循环没有 || true，一失败整条线就断。
# 新库从建表语句里就带着这些列，所以对新库这一步是零写入的空操作。
#
# 用法：ensure-columns.sh --local|--remote
set -uo pipefail

MODE="${1:-}"
case "$MODE" in --local|--remote) ;; *) echo "用法：$0 --local|--remote"; exit 2 ;; esac

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../../worker"
D1_NAME="${D1_NAME:-$(grep -E '^database_name' wrangler.toml | head -1 | sed -E 's/.*"([^"]*)".*/\1/')}"
[ -n "$D1_NAME" ] || { echo "读不到 database_name"; exit 1; }
FLAGS=""; [ "$MODE" = "--remote" ] && FLAGS="--yes"
d1() { npx wrangler d1 execute "$D1_NAME" "$MODE" $FLAGS "$@"; }

# 一张表查一次列清单，缓存起来。
#
# 原来是"有没有这张表"一次查询、"有没有这一列"再一次查询，逐列来。
# N6 把清单从 5 列加到 17 列之后，光这两件事就是三十几次 d1 调用，
# 每次要起一个 node 进程——本地测试这一步从几十秒涨到十几分钟，
# 线上每次部署多花好几分钟。列清单本来一次就能全拿到。
declare -A TABLE_COLS
load_cols() {
  local t="$1" out="" i ok=0
  [ -n "${TABLE_COLS[$t]+x}" ] && return
  # 没读到和"表还不存在"（读到了、一列都没有）是两回事。以前命令失败也落成空，照样往下走：这张表的列一个都不补、
  # 脚本照样通过（2026-12-22 全套回归时撞上一次，exam_parsing_notes 被当成还不存在）。多试两次，还不行就停
  for i in 1 2 3; do
    [ "$i" = 1 ] || sleep "${ENSURE_RETRY_SLEEP:-3}"
    out=$(d1 --json --command "SELECT name FROM pragma_table_info('$t')" 2>/dev/null) \
      && jq -e '.[0].results | type == "array"' >/dev/null 2>&1 <<< "$out" && { ok=1; break; }
  done
  # 在主 shell 里读的（见下面那个循环），exit 停得掉整个脚本
  [ "$ok" = 1 ] || { echo "  !! 读不到 $t 的列清单（试了 3 次），中止：$(head -c 200 <<< "$out")"; exit 1; }
  out=$(jq -r '.[0].results[].name' <<< "$out")
  if [ -z "$out" ]; then TABLE_COLS[$t]=""; else TABLE_COLS[$t]="|$(printf '%s' "$out" | tr '\n' '|')|"; fi
}
has_table() { load_cols "$1"; [ -n "${TABLE_COLS[$1]}" ] && echo 1; }
has_column() {
  load_cols "$1"
  case "${TABLE_COLS[$1]}" in *"|$2|"*) echo 1 ;; *) echo 0 ;; esac
}
# 所有目标列的 NULL 行数，**一张表一次查回来**。
#
# 逐列查的话，17 个列光这一项就是十几次 d1 调用，每次都要起一个 node 进程
# （本地 4.5 秒、线上更久）。
#
# 为什么不是拼成一条 UNION ALL 全查回来：**D1 的 workerd 把 compound SELECT
# 的分支数卡得很低**，实测 5 条能过、10 条报 `too many terms in compound SELECT`
# （标准 SQLite 的默认上限是 500）。而且它报的是错误对象、不是非零退出码，
# jq 取不到 results 就静静返回空——症状是每一列都"读不到空值行数"。
# 改成一张表一条 SELECT、每个目标列一个 SUM，就没有分支数这回事了。
declare -A NULLS
refresh_nulls() {
  NULLS=()
  local -A want=()
  local spec t rest c
  for spec in "${SPECS[@]}" "${REQUIRED[@]}"; do
    t="${spec%%|*}"; rest="${spec#*|}"; c="${rest%%|*}"
    [ -n "${TABLE_COLS[$t]:-}" ] || continue
    case "${TABLE_COLS[$t]}" in *"|$c|"*) ;; *) continue ;; esac
    case " ${want[$t]:-} " in *" $c "*) ;; *) want[$t]="${want[$t]:-} $c" ;; esac
  done
  local sel k v
  for t in "${!want[@]}"; do
    sel=""
    for c in ${want[$t]}; do
      [ -n "$sel" ] && sel="$sel, "
      # 空表上 SUM 返回 NULL 而不是 0，套一层 COALESCE——
      # 不套的话"这张表还没有数据"会被读成"读不到"，然后当成故障。
      sel="$sel COALESCE(SUM(CASE WHEN $c IS NULL THEN 1 ELSE 0 END), 0) AS $c"
    done
    while IFS='=' read -r k v; do
      [ -n "$k" ] && NULLS["$t.$k"]="$v"
    done < <(d1 --json --command "SELECT $sel FROM $t" 2>/dev/null \
             | jq -r '.[0].results[0]? // {} | to_entries[] | "\(.key)=\(.value)"')
  done
}
# 取缓存里的值。**取不到就让调用方停下，不回落成 0**——0 的意思是"这一列填满了"，
# 正好是合法结果，回落等于把"我没读到"伪装成"没问题"。
# 这里只能打印加退出码：调用点都写在 $( ) 里，那是子 shell，exit 杀不掉外面的脚本。
null_count() {
  local v="${NULLS[$1.$2]:-}"
  [ -n "$v" ] || { echo "  !! 读不到 $1.$2 的空值行数" >&2; return 1; }
  printf '%s' "$v"
}

# 表｜列｜类型（ADD COLUMN 的类型部分，不能带 NOT NULL 无默认值）
SPECS=(
  "answer_records|item_results|TEXT"
  "answer_records|score_rate|REAL"
  "attempts|pending_manual|INTEGER NOT NULL DEFAULT 0"
  "subject_question_types|answer_shape|TEXT"
  "subject_question_types|grading_strategy|TEXT"
  "exams|order_key|INTEGER"
  "exams|label|TEXT"
  "exams|meta|TEXT"
  "exams|origin|TEXT"
  "questions|answer_state|TEXT"
  "questions|answer_source|TEXT"
  "questions|answer_reviewed_by|TEXT"
  "questions|answer_reviewed_at|TEXT"
  "exam_parsing_notes|note_kind|TEXT"
  "exam_parsing_notes|corrected_from|TEXT"
  "exam_parsing_notes|corrected_to|TEXT"
  "exam_parsing_notes|corrected_by|TEXT"
  "exam_parsing_notes|corrected_at|TEXT"
  # CR-M2：令牌版本号。带默认值，补列时旧行自动是 0，不用回填
  "users|token_version|INTEGER NOT NULL DEFAULT 0"
  # CR-H4：单题停用。空就是没停用——旧行本来就没停用，不用回填，也不进 REQUIRED
  "questions|retired_at|TEXT"
  "questions|retired_by|TEXT"
  # 改进阶段 2（迁移 0019）。带默认值的不用回填；记账、单价、section_meta 空就是"没有"，也不回填
  "subjects|auto_grant_new_users|INTEGER NOT NULL DEFAULT 0"
  "subjects|practice_ai_grading|INTEGER NOT NULL DEFAULT 1"
  "courses|template_version|INTEGER NOT NULL DEFAULT 0"
  "ai_settings|price_in_per_m|REAL"
  "ai_settings|price_out_per_m|REAL"
  "ai_usage_logs|subject_id|INTEGER"
  "ai_usage_logs|user_id|INTEGER"
  "ai_usage_logs|cost_yuan|REAL"
  "attempts|section_meta|TEXT"
  # 组卷改版（2026-12-24，迁移 0028）：空 = 改版之前的卷 / 按分值算，不回填
  "attempts|paper_kind|TEXT"
  "attempts|score_mode|TEXT"
  "attempts|paper_id|TEXT"
  "attempts|paper_title|TEXT"
  "courses|exam_score_mode|TEXT"
  # 改进阶段 2 第三期（AI 拆题导入）：出自第几页、核对时改过哪些字段。别的来源的题空着，不回填
  "questions|source_page|INTEGER"
  "questions|edited_fields|TEXT"
  # 拆题限流了往后排（2026-12）：0025 建的表上线之后才加的两列。带默认值 / 空就是"没限流过"，不回填
  "import_split_chunks|rate_hits|INTEGER NOT NULL DEFAULT 0"
  "import_split_chunks|next_try_at|TEXT"
)

# 补完列还要**回填**：新库从建表语句和种子里就带着值，旧库补出来的列全是 NULL，
# 而判分要读 grading_strategy，读不到就抛错（读不到值不回落默认值，见 CLAUDE.md）。
#
# 回填每次部署都跑，不加门闩，靠的是 `WHERE 该列 IS NULL` 这个条件自限：
#   - 管理员在后台改过的值不会被冲掉（那些行不是 NULL）
#   - 上一次部署补了列却没填上值（中途失败）的库，这次会被补齐
# 门闩那条规矩针对的是会删数据的动作，这里一行都不删。
# questions.answer_state 回填成"已确认"的依据：库里现有的题全是英语真题，
# 答案来自官方答案页（§6.4.10 的 OFFICIAL）。这不是"读不到就当合法"——
# 这一列是这次才加的，旧行没有它不代表答案可疑，而是这个维度以前不存在。
# 生化那批题由种子显式写 缺答案 / 待核，不经过这里。
#
# exams.order_key 回填成 year*100+month，**但只填年月是真的那些行**。
# 没有年月的学科（生化按章节）在库里把 year/month 写成 0，照着算会得到 order_key=0，
# 而 0 是个合法的排序键——那一章会静默排到所有内容组的最前面，不报错。
# 算不出来就留空，让下面的 REQUIRED 检查把它点名、让部署当场失败：
# 章节号只有导入那份数据的人知道，脚本猜不出来，也不该猜。
#
# 两张"题型码 → 作答形态 / 判分策略"的表要列全所有学科的题型码。公共英语（0018，2026-11-07）的四个码
# 真实部署里用不上（补列排在迁移前，0018 插这几行时两列已经在了），补进来是让表完整：n5-items 的旧库模拟
# 先跑全部迁移再删列，漏了哪个码，那一行就回填不出来、补列步骤当场红。以后加学科、加题型码同样补在这里。
backfill_sql() {
  case "$1.$2" in
    subject_question_types.answer_shape) cat <<'SQL'
UPDATE subject_question_types SET answer_shape = CASE type_code
    WHEN 'single_choice' THEN 'CHOICE_ONE'
    WHEN 'multi_choice'  THEN 'CHOICE_MANY'
    WHEN 'fill_text'     THEN 'TEXT_SHORT'
    WHEN 'essay'         THEN 'TEXT_LONG'
    WHEN 'term_explain'  THEN 'TEXT_LONG'
    WHEN 'short_answer'  THEN 'TEXT_LONG'
    WHEN 'spell_word'          THEN 'TEXT_SHORT'
    WHEN 'phrase_translate'    THEN 'TEXT_SHORT'
    WHEN 'sentence_translate'  THEN 'TEXT_LONG'
    WHEN 'paragraph_translate' THEN 'TEXT_LONG'
  END WHERE answer_shape IS NULL;
SQL
      ;;
    subject_question_types.grading_strategy) cat <<'SQL'
UPDATE subject_question_types SET grading_strategy = CASE type_code
    WHEN 'single_choice' THEN 'EXACT'
    WHEN 'multi_choice'  THEN 'EXACT'
    WHEN 'fill_text'     THEN 'EXACT'
    WHEN 'essay'         THEN 'AI_DIMENSION'
    WHEN 'term_explain'  THEN 'AI_SCORE_POINTS'
    WHEN 'short_answer'  THEN 'AI_SCORE_POINTS'
    WHEN 'spell_word'          THEN 'EXACT'
    WHEN 'phrase_translate'    THEN 'AI_SCORE_POINTS'
    WHEN 'sentence_translate'  THEN 'AI_SCORE_POINTS'
    WHEN 'paragraph_translate' THEN 'AI_SCORE_POINTS'
  END WHERE grading_strategy IS NULL;
SQL
      ;;
    exams.order_key) cat <<'SQL'
UPDATE exams SET order_key = year * 100 + month
 WHERE order_key IS NULL AND year > 0 AND month > 0;
SQL
      ;;
    exams.label) cat <<'SQL'
UPDATE exams SET label = title WHERE label IS NULL;
SQL
      ;;
    exams.origin) cat <<'SQL'
UPDATE exams SET origin = 'SEED' WHERE origin IS NULL;
SQL
      ;;
    questions.answer_state) cat <<'SQL'
UPDATE questions SET answer_state = '已确认' WHERE answer_state IS NULL;
SQL
      ;;
    questions.answer_source) cat <<'SQL'
UPDATE questions SET answer_source = 'OFFICIAL' WHERE answer_source IS NULL;
SQL
      ;;
    exam_parsing_notes.note_kind) cat <<'SQL'
UPDATE exam_parsing_notes SET note_kind = '解析存疑' WHERE note_kind IS NULL;
SQL
      ;;
    *) return 1 ;;
  esac
}

# 回填之后仍为 NULL 的列会让整个学科判不了分。**让部署当场失败**，
# 而不是把一个读不到判分策略的学科放上线：管理员自己加过的题型不在上面那张对照表里，
# 那就得有人去后台补，猜一个策略填进去比报错危险得多。
REQUIRED=(
  "subject_question_types|answer_shape"
  "subject_question_types|grading_strategy"
  "exams|order_key"
  "exams|label"
  "exams|origin"
  "questions|answer_state"
  "questions|answer_source"
  "exam_parsing_notes|note_kind"
)

# 先在**主 shell** 里把用到的表的列清单读出来。
# 这一步不能省，也不能挪进下面的循环：下面的 has_table / has_column 都写在 $( ) 里，
# 那是子 shell——子 shell 读得到父 shell 的变量，但它写进缓存的东西回不来，
# 于是"缓存"会在每次调用里重新查一遍，等于没缓存（我就是这么白跑了一轮 3 分钟）。
for t in $(printf '%s\n' "${SPECS[@]}" "${REQUIRED[@]}" | cut -d'|' -f1 | sort -u); do
  load_cols "$t"
done

added=0
for spec in "${SPECS[@]}"; do
  TABLE="${spec%%|*}"; rest="${spec#*|}"
  COL="${rest%%|*}"; TYPE="${rest##*|}"
  if [ -z "$(has_table "$TABLE")" ]; then
    echo "  -- $TABLE 还不存在，跳过（迁移还没跑？）"; continue
  fi
  if [ "$(has_column "$TABLE" "$COL")" != "0" ]; then
    echo "  -- $TABLE.$COL 已存在，跳过"; continue
  fi
  echo "  ++ 给 $TABLE 加列 $COL $TYPE"
  d1 --command "ALTER TABLE $TABLE ADD COLUMN $COL $TYPE;" >/dev/null 2>&1 || { echo "  !! 加列失败"; exit 1; }
  # 加完立刻回读确认。ALTER 成功但列没出现是不会报错的那类失败。
  # 回读前要把缓存扔掉，否则读到的是加列之前那份，这条检查就永远通不过。
  unset "TABLE_COLS[$TABLE]"; load_cols "$TABLE"
  [ "$(has_column "$TABLE" "$COL")" != "0" ] || { echo "  !! 加完仍读不到 $TABLE.$COL"; exit 1; }
  added=$((added+1))
done
refresh_nulls
declare -A BEFORE_NULLS
for k in "${!NULLS[@]}"; do BEFORE_NULLS[$k]="${NULLS[$k]}"; done

did_backfill=0
for spec in "${SPECS[@]}"; do
  TABLE="${spec%%|*}"; rest="${spec#*|}"; COL="${rest%%|*}"
  SQL="$(backfill_sql "$TABLE" "$COL")" || continue
  [ -n "$(has_table "$TABLE")" ] || continue
  [ "$(has_column "$TABLE" "$COL")" != "0" ] || continue
  before="$(null_count "$TABLE" "$COL")" || { echo "  !! 中止：$TABLE.$COL 的空值行数读不到"; exit 1; }
  [ "$before" = "0" ] && { echo "  -- $TABLE.$COL 没有待回填的行"; continue; }
  echo "  ++ 回填 $TABLE.$COL（$before 行）"
  d1 --command "$SQL" >/dev/null 2>&1 || { echo "  !! 回填失败"; exit 1; }
  did_backfill=1
done
# 回填完再整体查一次。逐列查"填了几行"要多十几次调用，而这个数只用来打印小结。
[ "$did_backfill" = "1" ] && refresh_nulls
filled=0
for k in "${!BEFORE_NULLS[@]}"; do
  filled=$((filled + BEFORE_NULLS[$k] - ${NULLS[$k]:-${BEFORE_NULLS[$k]}}))
done

problems=0
for spec in "${REQUIRED[@]}"; do
  TABLE="${spec%%|*}"; COL="${spec##*|}"
  [ -n "$(has_table "$TABLE")" ] || continue
  left="$(null_count "$TABLE" "$COL")" || { echo "  !! 中止：$TABLE.$COL 的空值行数读不到"; exit 1; }
  [ "$left" = "0" ] && continue
  echo "  !! $TABLE.$COL 还有 $left 行是空的，回填对照表里没有它们："
  # 打印哪几行没填上。每张表的"身份列"不一样，写死 subject_id/type_code 的话
  # 这条查询在别的表上会直接报错，而报错会盖掉真正的原因。
  case "$TABLE" in
    subject_question_types) IDCOLS="subject_id, type_code" ;;
    exams)                  IDCOLS="exam_id, course_code" ;;
    questions)              IDCOLS="question_id, exam_id" ;;
    exam_parsing_notes)     IDCOLS="id, exam_id" ;;
    *)                      IDCOLS="rowid" ;;
  esac
  d1 --command "SELECT $IDCOLS FROM $TABLE WHERE $COL IS NULL LIMIT 20;" 2>&1 | tail -25
  problems=$((problems+1))
done
[ "$problems" = "0" ] || { echo "补列：有 $problems 个列没填全，中止部署"; exit 1; }

echo "补列：本次新增 $added 列，回填 $filled 行。"
