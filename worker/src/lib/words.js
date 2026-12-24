// 背单词（2026-12-24）：选 unit，看中文写英文，写错的过几个词再考，直到写对。
//
// 考的就是题库里「拼写单词」那种题（中文题面、一个英文答案）：能不能考和练习、模考同一个判据（pickableSql），
// 对不对用同一个判分器（gradeQuestion）。进度单独记在 word_progress，不动掌握度和错题本——
// 一轮里同一个词会考好几遍，混进去会把练习的掌握度冲花。
import { pickableSql } from './pickable.js';
import { gradeQuestion } from './grade.js';
import { answerKey } from './answer-key.js';
import { SPELL_TYPE, sharesSense, splitPos, wordHints, wordKey } from './word-sense.js';
import { auditStmt } from './audit.js';

/** 几门课一起数的那种查询里用：这门课有几个能背的单词。c 是 courses 的别名。 */
export const wordCountSql = (c) => `(SELECT COUNT(*) FROM questions wq
  WHERE wq.course_code = ${c}.course_code AND wq.question_type = '${SPELL_TYPE}' AND ${pickableSql('wq')})`;

/** 导入的资料里认出了单词表，这门课却没有「拼写单词」题型：补上（和公共英语那一行一样，排在最后）。 */
export async function ensureSpellType(db, job) {
  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO subject_question_types
         (subject_id, type_code, name, is_objective, in_practice, needs_ai, input_widget, ai_review_on_miss,
          normalizers, sort_order, answer_shape, grading_strategy)
       SELECT ?1, '${SPELL_TYPE}', '拼写单词', 1, 1, 0, 'text', 0, '["en-spelling"]',
              COALESCE((SELECT MAX(sort_order) FROM subject_question_types WHERE subject_id = ?1), 0) + 1, 'TEXT_SHORT', 'EXACT'`
    ).bind(job.subject_id),
    auditStmt(db, { actorId: job.created_by, action: 'pack.add_spell_word', subjectId: job.subject_id, target: job.job_id }),
  ]);
}

/**
 * 这门课有哪几组单词，各背到哪了。一组 = 内容组里的一个单词大题。
 * 名字：大题写了名字（Unit 3 …）就用它；没写的，内容组里只有这一组就用内容组的名字，有几组就用这一组的题都挂着、
 * 别的组没有的那个考点（「第二册第3课 My First Job」）；还认不出就写「第 N 组」。
 */
export async function wordUnits(db, courseCode, userId) {
  const { results } = await db.prepare(
    `SELECT s.section_id, s.passage_title, e.exam_id, e.label,
            COUNT(*) AS total,
            SUM(CASE WHEN p.streak >= 1 THEN 1 ELSE 0 END) AS known,
            SUM(CASE WHEN p.streak = 0 THEN 1 ELSE 0 END) AS missed
       FROM questions q
       JOIN sections s ON s.section_id = q.section_id
       JOIN exams e ON e.exam_id = q.exam_id
       LEFT JOIN word_progress p ON p.question_id = q.question_id AND p.user_id = ?
      WHERE q.course_code = ? AND q.question_type = '${SPELL_TYPE}' AND ${pickableSql('q')}
      GROUP BY s.section_id
      ORDER BY e.order_key, e.exam_id, s.ord, s.section_id`
  ).bind(userId, courseCode).all();

  const perExam = new Map();
  for (const r of results) perExam.set(r.exam_id, [...(perExam.get(r.exam_id) || []), r]);
  const unnamed = [...perExam.values()].filter((rows) => rows.length > 1 && rows.some((r) => !r.passage_title)).flat();
  const kpNames = unnamed.length ? await distinctKpNames(db, unnamed) : new Map();
  return results.map((r) => {
    const siblings = perExam.get(r.exam_id);
    const alone = siblings.length === 1 && !r.passage_title;
    const name = r.passage_title || (alone ? r.label : kpNames.get(r.section_id) || `第 ${siblings.indexOf(r) + 1} 组`);
    return {
      unitId: r.section_id, name, group: alone ? null : r.label,
      total: r.total, known: r.known, missed: r.missed,
    };
  });
}

async function distinctKpNames(db, sections) {
  const { results } = await db.prepare(
    `SELECT q.section_id, q.exam_id, k.name, COUNT(*) AS n
       FROM questions q
       JOIN question_knowledge_points qk ON qk.question_id = q.question_id
       JOIN knowledge_points k ON k.tag_id = qk.tag_id
      WHERE q.section_id IN (SELECT value FROM json_each(?))
        AND q.question_type = '${SPELL_TYPE}' AND ${pickableSql('q')}
      GROUP BY q.section_id, k.tag_id`
  ).bind(JSON.stringify(sections.map((s) => s.section_id))).all();
  const out = new Map();
  for (const s of sections) {
    const full = results.filter((r) => r.section_id === s.section_id && r.n === s.total);
    const own = full.filter((r) => !results.some((o) => o.exam_id === s.exam_id && o.section_id !== s.section_id && o.name === r.name));
    if (own.length === 1) out.set(s.section_id, own[0].name);
  }
  return out;
}

/** 0 → 没背过；写错过、还没重新记住 → 没记住；一次写对 → 记住了 */
const stateOf = (p) => (p.seen == null ? 'new' : p.streak >= 1 ? 'known' : 'missed');

function shuffle(list, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 排一轮：没记住的先考，再是没背过的，最后（scope = all 才有）记住了的；各自打乱。
 * 两个 unit 里同一个词、同一个意思的只考一遍。
 */
export function buildRound(words, { scope = 'todo', rand = Math.random } = {}) {
  const out = [];
  const seen = new Map();
  for (const state of scope === 'all' ? ['missed', 'new', 'known'] : ['missed', 'new']) {
    for (const w of shuffle(words.filter((x) => x.state === state), rand)) {
      const key = wordKey(w.word);
      const same = seen.get(key) || [];
      if (same.some((o) => sharesSense(o.stem, w.stem))) continue;
      seen.set(key, [...same, w]);
      out.push(w);
    }
  }
  return out;
}

/** 开一轮。答案不下发：写完一个、判了，才告诉它对不对、该怎么写。 */
export async function startRound(db, courseCode, userId, { unitIds, scope, rand }) {
  const { results } = await db.prepare(
    `SELECT q.question_id, q.section_id, q.stem, COALESCE(i.answer, q.answer) AS word, p.seen, p.streak
       FROM questions q
       LEFT JOIN question_items i ON i.question_id = q.question_id AND i.item_ord = 1
       LEFT JOIN word_progress p ON p.question_id = q.question_id AND p.user_id = ?
      WHERE q.course_code = ? AND q.question_type = '${SPELL_TYPE}' AND ${pickableSql('q')}
      ORDER BY q.exam_id, q.ord, q.question_id`
  ).bind(userId, courseCode).all();
  const all = results.map((r) => ({ id: r.question_id, unitId: r.section_id, stem: r.stem, word: r.word, state: stateOf(r) }));
  const wanted = new Set(unitIds);
  const mine = all.filter((w) => wanted.has(w.unitId));
  // 提示看整门课：别的 unit 里有个意思一样的词，照样不知道要写哪个
  const hints = wordHints(all);
  return {
    total: mine.length,
    known: mine.filter((w) => w.state === 'known').length,
    words: buildRound(mine, { scope, rand }).map((w) => {
      const { pos, meaning } = splitPos(w.stem);
      return { questionId: w.id, unitId: w.unitId, pos, meaning, hint: hints.get(w.id) || null, state: w.state };
    }),
  };
}

/** 判一个词。返回 { correct, answer（该写成什么）, also（也算对的写法） }。 */
export function judgeWord(pack, question, itemRows, answer) {
  const g = gradeQuestion(pack, question, answer, 0, { items: itemRows });
  return {
    correct: g.isCorrect === 1,
    answer: answerKey(question, itemRows, { defaultStrategy: pack.typeOf(question.question_type).gradingStrategy }).text,
  };
}

/**
 * 记一次。first：这一轮里第一次考到它。
 * 一次写对，连对加一；写错归零；写错之后重写对的不加（刚看过答案，不算记住）。
 * key 是页面给这次作答的编号：断网自动重发时同一个编号到两遍，只记一遍。
 */
export function progressWrite(db, { userId, questionId, correct, first, key }) {
  const wrong = correct ? 0 : 1;
  const gain = correct && first ? 1 : 0;
  return db.prepare(
    `INSERT INTO word_progress (user_id, question_id, seen, wrong, streak, last_key, updated_at)
     VALUES (?1, ?2, 1, ?3, ?4, ?5, datetime('now'))
     ON CONFLICT(user_id, question_id) DO UPDATE SET
       seen = word_progress.seen + 1,
       wrong = word_progress.wrong + ?3,
       streak = CASE WHEN ?3 = 1 THEN 0 ELSE word_progress.streak + ?4 END,
       last_key = excluded.last_key,
       updated_at = excluded.updated_at
     WHERE word_progress.last_key IS NOT excluded.last_key`
  ).bind(userId, questionId, wrong, gain, key);
}
