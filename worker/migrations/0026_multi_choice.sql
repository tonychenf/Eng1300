-- 多项选择题型（2026-12-22，用户："选择的时候现在只能单选，但是可能有多选"）。
--
-- 以前每门课只有「单项选择」：资料上写着「答案：ABD」的题也只能按单选存，核答案时点一下就定了一个字母，
-- 学员端是单选按钮、只点得了一个——按标准答案谁也答不对。
--
-- 多选题的答案、作答都是按字母排好的一串（"ABD"），整道比对：多选、少选、错选都不得分（自考的规矩）。
-- 归一化器 choice-set 不分先后和分隔符。
--
-- 已经有人确认过一个字母、资料答案却是几个字母的题不在这里动（人看过的不替人改）：核答案页把它们单列出来，
-- 点过去在校对页改题型。
--
-- 门闩：题型是管理员能改、能删的配置（后台「能力包」页），只在第一次加；以后部署不插回来、不改回去。
-- 门闩记录和被门闩的几句同属一次 d1 execute --file，排在最后。

-- ① 排序：给新题型腾出"紧跟在单项选择后面"的位置。
--    「自考英语」不加：真题里没有多选题，它的题型和蓝本保持一致；要用时在「能力包」页自己加。
UPDATE subject_question_types
   SET sort_order = sort_order + 1
 WHERE NOT EXISTS (SELECT 1 FROM seed_state WHERE name = 'multi-choice-type')
   AND subject_id IN (
     SELECT t.subject_id FROM subject_question_types t JOIN subjects s ON s.subject_id = t.subject_id
      WHERE t.type_code = 'single_choice' AND t.answer_shape = 'CHOICE_ONE' AND s.code <> 'english'
        AND NOT EXISTS (SELECT 1 FROM subject_question_types m
                         WHERE m.subject_id = t.subject_id AND (m.type_code = 'multi_choice' OR m.answer_shape = 'CHOICE_MANY')))
   AND sort_order > (SELECT o.sort_order FROM subject_question_types o
                      WHERE o.subject_id = subject_question_types.subject_id AND o.type_code = 'single_choice');

-- ② 题型本身：进不进练习照单选题那一行。
INSERT OR IGNORE INTO subject_question_types
  (subject_id, type_code, name, is_objective, in_practice, needs_ai, input_widget, ai_review_on_miss,
   normalizers, sort_order, answer_shape, grading_strategy)
SELECT t.subject_id, 'multi_choice', '多项选择', 1, t.in_practice, 0, 'choice', 0,
       '["cjk-width","choice-set"]', t.sort_order + 1, 'CHOICE_MANY', 'EXACT'
  FROM subject_question_types t JOIN subjects s ON s.subject_id = t.subject_id
 WHERE t.type_code = 'single_choice' AND t.answer_shape = 'CHOICE_ONE' AND s.code <> 'english'
   AND NOT EXISTS (SELECT 1 FROM subject_question_types m
                    WHERE m.subject_id = t.subject_id AND m.answer_shape = 'CHOICE_MANY')
   AND NOT EXISTS (SELECT 1 FROM seed_state WHERE name = 'multi-choice-type');

-- ③ 已经按单选存着、答案却是几个选项字母（"ABD""A、C"）的题：改成多选，答案按字母排好。
--    只认"每个字母都在选项范围里、没有重复"的（按选项个数算到第几个字母）。学员做过的也改：答案本来就是这几个字母，
--    只是以前选不了几个。
UPDATE questions
   SET question_type = 'multi_choice', answer = v.sorted
  FROM (SELECT question_id AS qid, raw,
               CASE WHEN instr(raw, 'A') THEN 'A' ELSE '' END || CASE WHEN instr(raw, 'B') THEN 'B' ELSE '' END ||
               CASE WHEN instr(raw, 'C') THEN 'C' ELSE '' END || CASE WHEN instr(raw, 'D') THEN 'D' ELSE '' END ||
               CASE WHEN instr(raw, 'E') THEN 'E' ELSE '' END || CASE WHEN instr(raw, 'F') THEN 'F' ELSE '' END ||
               CASE WHEN instr(raw, 'G') THEN 'G' ELSE '' END || CASE WHEN instr(raw, 'H') THEN 'H' ELSE '' END AS sorted
          FROM (SELECT question_id,
                       upper(replace(replace(replace(replace(replace(replace(answer, '、', ''), '，', ''), ',', ''), '；', ''), ';', ''), ' ', '')) AS raw
                  FROM questions WHERE question_type = 'single_choice' AND length(answer) > 1)) AS v
 WHERE v.qid = questions.question_id
   AND NOT EXISTS (SELECT 1 FROM seed_state WHERE name = 'multi-choice-type')
   AND length(v.raw) BETWEEN 2 AND 8 AND length(v.sorted) = length(v.raw)
   AND json_valid(questions.options) AND json_array_length(questions.options) >= unicode(substr(v.sorted, -1)) - 64
   AND NOT EXISTS (SELECT 1 FROM question_items i WHERE i.question_id = questions.question_id)
   AND EXISTS (SELECT 1 FROM subject_question_types m
                WHERE m.subject_id = questions.subject_id AND m.type_code = 'multi_choice');

-- ④ 资料上的答案是几个字母（answer_review_flags.book_answer），题却按单选、由 AI 挑了一个字母，还没人确认过的：
--    改成多选、答案照资料（导入时"资料为准"的老规矩），仍是「待核」——核答案时整组确认就行，不用一道道改。
UPDATE questions
   SET question_type = 'multi_choice', answer = v.sorted, answer_state = '待核', answer_source = 'OFFICIAL'
  FROM (SELECT question_id AS qid, raw,
               CASE WHEN instr(raw, 'A') THEN 'A' ELSE '' END || CASE WHEN instr(raw, 'B') THEN 'B' ELSE '' END ||
               CASE WHEN instr(raw, 'C') THEN 'C' ELSE '' END || CASE WHEN instr(raw, 'D') THEN 'D' ELSE '' END ||
               CASE WHEN instr(raw, 'E') THEN 'E' ELSE '' END || CASE WHEN instr(raw, 'F') THEN 'F' ELSE '' END ||
               CASE WHEN instr(raw, 'G') THEN 'G' ELSE '' END || CASE WHEN instr(raw, 'H') THEN 'H' ELSE '' END AS sorted
          FROM (SELECT question_id,
                       upper(replace(replace(replace(replace(replace(replace(book_answer, '、', ''), '，', ''), ',', ''), '；', ''), ';', ''), ' ', '')) AS raw
                  FROM answer_review_flags WHERE length(book_answer) > 1)) AS v
 WHERE v.qid = questions.question_id
   AND NOT EXISTS (SELECT 1 FROM seed_state WHERE name = 'multi-choice-type')
   AND questions.question_type = 'single_choice' AND questions.answer_state <> '已确认'
   AND length(v.raw) BETWEEN 2 AND 8 AND length(v.sorted) = length(v.raw)
   AND json_valid(questions.options) AND json_array_length(questions.options) >= unicode(substr(v.sorted, -1)) - 64
   AND NOT EXISTS (SELECT 1 FROM question_items i WHERE i.question_id = questions.question_id)
   AND EXISTS (SELECT 1 FROM subject_question_types m
                WHERE m.subject_id = questions.subject_id AND m.type_code = 'multi_choice');

INSERT OR IGNORE INTO seed_state (name, sha) VALUES ('multi-choice-type', 'v1');
