// 批量核对答案（改进阶段 2 第三期 D，PRD 7.2）。挂在 /api/admin/bank 下：
//
//   GET  /exams/:examId/answer-queue   要核的题按疑点排好：题面有问题 → 和书上手写 / 原书答案页不一致 → AI 拿不准 → 其余
//   POST /exams/:examId/confirm-rest   "其余没有疑点的"整组确认：逐题跑标准答案自检，过的确认、不过的留下并说原因
//   POST /exams/:examId/answer-page    传一张原书答案页：识别出"题号 → 答案"，和 AI 答案逐题比，一致的确认、不一致的排最前
//   GET  /exams/:examId/checklist      核对单（Markdown）：拿不准的排前
//
// 一题一题的"对 / 改"不在这里：沿用校对页那个保存接口（PATCH /bank/questions/:id，带标准答案自检和确认留痕），
// 不另写一套"什么算确认"。
import { Hono } from 'hono';
import { answerKeyProblems } from '../lib/answer-check.js';
import { answerKey } from '../lib/answer-key.js';
import { loadPackByCourse } from '../lib/subject-pack.js';
import { chat, costOf, resolveSettings } from '../lib/ai.js';
import { auditStmt } from '../lib/audit.js';
import { ANSWER_CONFIRMED } from '../lib/pickable.js';
import { JUDGE_KINDS } from '../lib/question-items.js';
import { answerLetters, choiceTypes, isManyShape, severalLetters } from '../lib/choice.js';

export const answersRouter = new Hono();
const bad = (c, status, error, message, extra = {}) => c.json({ error, message, ...extra }, status);
const BATCH = 40;

// 两个答案算不算一样：选择题比字母，其余去掉空白、全半角、大小写、句末标点再比。
// 多空题的几个空之间用什么隔开不算（资料上写"甲；乙"，现在的答案拼出来是"甲 / 乙"）
export function sameAnswer(a, b) {
  const n = (x) => String(x ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/[.。;；,，]+$/, '')
    .replace(/[/;；,，、|]+/g, '/').toLowerCase();
  return n(a) !== '' && n(a) === n(b);
}

/** 这道题的两个答案算不算一样：选择题按选项字母比（多选题不分先后："B、A、D" = "ABD"），别的按上面那条。 */
function sameFor(q, a, b) {
  if (q.options) {
    const [x, y] = [a, b].map((v) => answerLetters(v));
    if (x && y) return x.join('') === y.join('');
  }
  return sameAnswer(a, b);
}

/**
 * 题型像是认错了（2026-12-22，用户："选择的时候现在只能单选，但是可能有多选"）：
 *   单选题，资料、书上的答案却是几个选项字母 → 更像多选；多选题，答案只有一个字母（没说是不定项） → 可能漏了、也可能是单选。
 * 回 { text, code, name, answer }：换成哪个题型、换完答案该是什么（不改就是 null）；没毛病、这门课没有另一种题型时回 null / 只有 text。
 */
function typeHint(q, cur, types) {
  if (q.widget !== 'choice' || !q.options) return null;
  const { one, many } = choiceTypes(types);
  if (!isManyShape({ answerShape: q.answer_shape })) {
    const from = severalLetters(q.book_answer, JSON.parse(q.options)) ? q.book_answer : severalLetters(cur, JSON.parse(q.options)) ? cur : null;
    if (!from) return null;
    const answer = severalLetters(from).join('');
    const text = `${from === cur && !q.book_answer ? '答案' : '资料上的答案'}是 ${answer}，有 ${answer.length} 个字母，题型却是「${q.type_name || '单选'}」：更像多选题`;
    return many ? { text, code: many.code, name: many.name, answer } : { text: `${text}（这门课没有多选题型，要在「能力包」页加一个）` };
  }
  if (answerLetters(cur)?.length === 1 && !/不定项/.test(`${q.section_type} ${q.stem}`)) {
    const text = `题型是「${q.type_name || '多选'}」，答案只有一个字母：是不是漏了，或者其实是单选题`;
    return one ? { text, code: one.code, name: one.name, answer: null } : { text };
  }
  return null;
}

/**
 * 一道题现在的答案（给人看、拿去和书上比）：单答案题是 answer，多空题拼各空，按采分点判的题拼采分点。
 * 采分点以前没算进来（2026-12-22）：名词解释、简答、论述每一道都显示"还没有答案"、「对」点不了，
 * 只能一道道手填——判分用的采分点其实都在。
 */
function currentAnswer(q, items) {
  if (q.points) {
    const pts = q.points.filter(Boolean);
    return pts.length > 1 ? pts.map((p, i) => `${i + 1}）${p}`).join('；') : pts[0] ?? null;
  }
  if (q.answer != null && String(q.answer).trim()) return String(q.answer).trim();
  const inputs = items.filter((r) => r.item_kind === 'BLANK' || r.item_kind === 'OPTION').map((r) => r.answer).filter(Boolean);
  return inputs.length ? inputs.join(' / ') : null;
}

// 几个采分点里哪几个在资料答案里找不到（返回第几个，从 1 数）。采分点是 AI 从资料那一大段里拆、压短了的，
// 逐字比永远"不一致"——那样每道论述题都要人点一遍。改成看这一点的用字有多少出自资料：汉字按相邻两个字、
// 英文按词，一半以上对不上就是 AI 自己加的。
//
// CPU：免费档一次请求只有 10 毫秒，一章几十道论述、每道上千字。所以资料那一段只把全角字母、标点换掉、不逐字 NFKC
// （同 import-options.js），每一点够一半或者肯定不够一半就停。造 60 道 × 1500 字 × 5 点，本机 3–4 毫秒。
const plain = (x) => String(x ?? '').replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .toLowerCase();
export function pointsNotIn(points, ref) {
  const hay = plain(ref).replace(/\s+/g, '');
  const out = [];
  points.forEach((p, i) => {
    const pieces = plain(p).match(/[a-z0-9]+/g) || [];
    for (const run of plain(p).replace(/\s+/g, '').match(/\p{Script=Han}+/gu) || []) {
      if (run.length === 1) pieces.push(run);
      for (let k = 0; k + 2 <= run.length; k++) pieces.push(run.slice(k, k + 2));
    }
    let need = Math.ceil(pieces.length / 2);          // 还要找到几块才够一半
    let spare = pieces.length - need;                 // 还能找不到几块
    for (const x of pieces) {
      if (need <= 0 || spare < 0) break;
      if (hay.includes(x)) need--; else spare--;
    }
    if (need > 0) out.push(i + 1);
  });
  return out;
}

/** 书上（资料、答案页、手写）的答案和现在的对不对得上：对得上回 null，对不上回一句哪里不一样。 */
function differs(q, cur, ref, where) {
  if (q.points?.length > 1) {
    const miss = pointsNotIn(q.points, ref);
    return miss.length ? `第 ${miss.join('、')} 个采分点在${where}里找不到，看看是不是 AI 自己加的` : null;
  }
  return sameFor(q, ref, cur) ? null : '';
}

/** 这门课里答案还没确认完的第一个内容组（按内容组的排序）：开课引导的「去核答案」、核完一章接着核下一章都用它。 */
export const nextPendingStmt = (db, courseCode, exceptExamId = '') => db.prepare(
  `SELECT e.exam_id, e.label, COUNT(*) AS n FROM exams e JOIN questions q ON q.exam_id = e.exam_id
    WHERE e.course_code = ? AND e.exam_id <> ? AND q.answer_state <> ? AND q.retired_at IS NULL
    GROUP BY e.exam_id ORDER BY e.order_key, e.exam_id LIMIT 1`
).bind(courseCode, exceptExamId, ANSWER_CONFIRMED);
export const shapeNextPending = (row) => (row ? { examId: row.exam_id, label: row.label, pending: Number(row.n) } : null);

async function loadExam(db, examId) {
  const exam = await db.prepare('SELECT exam_id, label, course_code, status FROM exams WHERE exam_id = ?').bind(examId).first();
  if (!exam) return null;
  const { results: qs } = await db.prepare(
    `SELECT q.question_id, q.ord, q.section_type, q.question_type, q.stem, q.options, q.answer, q.answer_explanation,
            q.answer_state, q.answer_source, q.source_page, q.retired_at, q.status,
            t.grading_strategy AS strategy, t.name AS type_name, t.input_widget AS widget, t.answer_shape,
            f.confidence, f.stem_problem, f.handwritten, f.book_answer
       FROM questions q LEFT JOIN answer_review_flags f ON f.question_id = q.question_id
       LEFT JOIN subject_question_types t ON t.subject_id = q.subject_id AND t.type_code = q.question_type
      WHERE q.exam_id = ? ORDER BY q.section_id, q.ord, q.question_id`
  ).bind(examId).all();
  const { results: types } = await db.prepare(
    `SELECT t.type_code AS code, t.name, t.input_widget AS widget, t.answer_shape AS answerShape
       FROM subject_question_types t JOIN courses co ON co.subject_id = t.subject_id
      WHERE co.course_code = ? ORDER BY t.sort_order, t.type_code`
  ).bind(exam.course_code).all();
  const { results: items } = await db.prepare(
    'SELECT * FROM question_items WHERE question_id IN (SELECT question_id FROM questions WHERE exam_id = ?) ORDER BY question_id, item_ord'
  ).bind(examId).all();
  const itemsBy = new Map();
  for (const r of items) { if (!itemsBy.has(r.question_id)) itemsBy.set(r.question_id, []); itemsBy.get(r.question_id).push(r); }
  // 按采分点判的题：points 是各采分点的话（一个都没有就是空数组）；别的题是 null
  for (const q of qs) {
    const judges = (itemsBy.get(q.question_id) || []).filter((r) => JUDGE_KINDS.includes(r.item_kind));
    q.points = judges.length || q.strategy === 'AI_SCORE_POINTS' ? judges.map((r) => String(r.answer ?? '').trim()) : null;
  }
  return { exam, qs: qs.filter((q) => !q.retired_at), itemsBy, types };
}

/** 一道题的疑点和排位（越小越靠前）。 */
export function reviewRank(q, cur, types = []) {
  const reasons = [];
  const hint = typeHint(q, cur, types);
  if (hint) reasons.push({ kind: 'type', text: hint.text });
  if (q.stem_problem) reasons.push({ kind: 'stem', text: `做题时发现的问题：${q.stem_problem}` });
  // book_answer 有两个来处：导入时资料上印着的答案、后来传的原书答案页，都是"原书上的答案"
  const book = q.book_answer && cur ? differs(q, cur, q.book_answer, '资料答案') : null;
  if (book !== null) reasons.push({ kind: 'book', text: book || `原书上的答案是「${q.book_answer}」，现在的答案是「${cur}」` });
  const hand = q.handwritten && cur ? differs(q, cur, q.handwritten, '书上手写的答案') : null;
  if (hand !== null) reasons.push({ kind: 'hand', text: hand || `书上手写的是「${q.handwritten}」，AI 答的是「${cur}」` });
  if (q.confidence === '低' || q.confidence === '中') reasons.push({ kind: 'unsure', text: `AI 自己说拿不准（把握：${q.confidence}）` });
  if (!cur && q.answer_state !== ANSWER_CONFIRMED) {
    reasons.push({ kind: 'missing', text: q.points ? '还没有采分点（这类题交卷后按采分点批改）' : '还没有答案' });
  }
  const rank = reasons.some((r) => r.kind === 'stem') ? 0
    : reasons.some((r) => ['type', 'book', 'hand'].includes(r.kind)) ? 1
      : reasons.some((r) => r.kind === 'unsure' || r.kind === 'missing') ? 2 : 3;
  return { rank, reasons, hint };
}

function shapeQuestion(q, items, rk) {
  return {
    questionId: q.question_id, ord: q.ord, sectionType: q.section_type, questionType: q.question_type,
    stem: q.stem, options: q.options ? JSON.parse(q.options) : null, answer: currentAnswer(q, items),
    answerKey: answerKey(q, items), explanation: q.answer_explanation, answerState: q.answer_state, answerSource: q.answer_source,
    sourcePage: q.source_page, handwritten: q.handwritten, bookAnswer: q.book_answer, confidence: q.confidence,
    items: items.map((r) => ({ ord: r.item_ord, kind: r.item_kind, answer: r.answer })),
    // 按采分点判的题：逐点给人看、能改；reference 是拆采分点依据的那段（资料答案，没有就是原来的整段参考答案）
    points: q.points ? items.filter((r) => JUDGE_KINDS.includes(r.item_kind)).map((r) => ({ ord: r.item_ord, answer: r.answer, weight: r.weight })) : null,
    reference: q.points ? q.book_answer || q.answer || null : null,
    // 多选题要能点几个选项；typeHint 是"题型像是认错了"时一下能换成的那个
    typeName: q.type_name || q.question_type, many: q.widget === 'choice' && isManyShape({ answerShape: q.answer_shape }),
    typeHint: rk.hint?.code ? rk.hint : null,
    rank: rk.rank, reasons: rk.reasons,
  };
}

answersRouter.get('/exams/:examId/answer-queue', async (c) => {
  const data = await loadExam(c.env.DB, c.req.param('examId'));
  if (!data) return bad(c, 404, 'not_found', '没有这个内容组');
  const todo = [];
  // 已经确认过、可是资料答案有几个字母、题却是单选的：多半是以前只选得了一个时确认的。不重新排进队列（人看过的不替人推翻），
  // 单列出来、给到校对页那道题的入口
  const doubtful = [];
  let confirmed = 0;
  let bookSame = 0;
  for (const q of data.qs) {
    const items = data.itemsBy.get(q.question_id) || [];
    const cur = currentAnswer(q, items);
    const rk = reviewRank(q, cur, data.types);
    // 和书上一致 = 有答案、又没有"对不上"这条疑点（不另比一遍：比对是这个接口里最费 CPU 的一步）
    if (q.book_answer && cur && !rk.reasons.some((r) => r.kind === 'book')) bookSame++;
    if (q.answer_state === ANSWER_CONFIRMED) {
      confirmed++;
      if (rk.hint?.answer) doubtful.push({ questionId: q.question_id, ord: q.ord, sectionType: q.section_type, answer: cur, text: rk.hint.text });
      continue;
    }
    todo.push(shapeQuestion(q, items, rk));
  }
  todo.sort((a, b) => a.rank - b.rank || a.ord - b.ord);
  const flagged = todo.filter((q) => q.rank < 3);
  const rest = todo.filter((q) => q.rank === 3);
  const book = data.qs.filter((q) => q.book_answer);
  const [notes, next] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM exam_parsing_notes WHERE exam_id = ? AND resolved = 0').bind(data.exam.exam_id),
    nextPendingStmt(c.env.DB, data.exam.course_code, data.exam.exam_id),
  ]);
  return c.json({
    // status：核完之后页面上给「发布」还是说「已发布」（逐题核对的最后一步，2026-12-21）
    exam: { examId: data.exam.exam_id, label: data.exam.label, status: data.exam.status },
    total: data.qs.length, confirmed, flagged, rest, doubtful,
    // 这两样这一页处理不了、要去校对页：没勾掉的存疑记录（有一条就发布不了）、标着存疑的题（不随整章发布）
    openNotes: Number(notes.results[0]?.n || 0),
    types: data.types,   // 单选 / 多选当场换题型要用
    held: data.qs.filter((q) => q.status === '存疑').length,
    // 答案确认了、还没发布的：先跳过几道就发布了这一章，后来核完的那几道要再发布一次（2026-12-22）
    unpublished: data.qs.filter((q) => q.answer_state === ANSWER_CONFIRMED && q.status === '草稿').length,
    nextExam: shapeNextPending(next.results[0]),
    bookCompare: book.length ? { compared: book.length, same: bookSame, rate: bookSame / book.length } : null,
  });
});

answersRouter.post('/exams/:examId/confirm-rest', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const data = await loadExam(db, c.req.param('examId'));
  if (!data) return bad(c, 404, 'not_found', '没有这个内容组');
  const body = await c.req.json().catch(() => ({}));
  const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
  if (!ids.size) return bad(c, 400, 'invalid_request', '要给出整组确认的题');
  let pack;
  try { pack = await loadPackByCourse(db, data.exam.course_code); } catch (e) {
    return bad(c, 422, 'subject_pack_broken', `这门课的能力包读不出来，一道题都判不了：${e.message}`);
  }
  const confirmed = [];
  const kept = [];
  for (const q of data.qs) {
    if (!ids.has(q.question_id) || q.answer_state === ANSWER_CONFIRMED) continue;
    const items = data.itemsBy.get(q.question_id) || [];
    // 整组确认只确认"没有疑点的"：页面给的名单里混进了有疑点的，也留下来让人一道道看
    const rk = reviewRank(q, currentAnswer(q, items), data.types);
    if (rk.rank < 3) { kept.push({ questionId: q.question_id, ord: q.ord, reason: rk.reasons.map((r) => r.text).join('；') }); continue; }
    const problems = answerKeyProblems(pack, q, items, `第 ${q.ord} 题`);
    if (problems.length) { kept.push({ questionId: q.question_id, ord: q.ord, reason: problems.join('；') }); continue; }
    confirmed.push(q.question_id);
  }
  const who = me?.username || `user:${me?.id ?? '?'}`;
  const st = confirmed.map((id) => db.prepare(
    `UPDATE questions SET answer_state = '已确认', answer_reviewed_by = ?, answer_reviewed_at = datetime('now')
      WHERE question_id = ? AND answer_state <> '已确认'`
  ).bind(who, id));
  st.push(auditStmt(db, { actorId: me.id, action: 'answers.confirm_rest', target: data.exam.exam_id, after: { basis: '整组确认', confirmed, kept: kept.map((k) => k.questionId) } }));
  for (let i = 0; i < st.length; i += BATCH) await db.batch(st.slice(i, i + BATCH));
  return c.json({ ok: true, confirmed: confirmed.length, kept });
});

export const ANSWER_PAGE_PROMPT = [
  '这是一页书后的答案页照片。请把上面的题号和答案一一读出来，只输出 JSON，不要任何别的文字。',
  '形状：{"answers":[{"no":1,"answer":"C"},{"no":2,"answer":"absorb"}]}',
  '- 选择题答案写字母；填空、拼写写原文；一道题有几个答案用 / 隔开。',
  '- 看不清的那一题不要写，不要猜。',
].join('\n');

/** 答案页识别结果 → { 题号: 答案 }。形状不对就抛错。 */
export function parseAnswerPage(content) {
  let data;
  try { data = JSON.parse(String(content).replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch {
    const e = new Error(`答案页识别结果不是 JSON（开头：${String(content).slice(0, 60)}）`); e.code = 'answer_page_bad_shape'; throw e;
  }
  if (!data || !Array.isArray(data.answers)) {
    const e = new Error(`答案页识别结果没有 answers 数组（顶层键：${Object.keys(data || {}).join(',') || '空'}）`); e.code = 'answer_page_bad_shape'; throw e;
  }
  const out = new Map();
  for (const a of data.answers) {
    const no = Number(a?.no);
    const ans = String(a?.answer ?? '').trim();
    if (Number.isInteger(no) && ans) out.set(no, ans);
  }
  return out;
}

answersRouter.post('/exams/:examId/answer-page', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const data = await loadExam(db, c.req.param('examId'));
  if (!data) return bad(c, 404, 'not_found', '没有这个内容组');
  const body = await c.req.json().catch(() => ({}));
  const image = String(body.image ?? '');
  const m = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return bad(c, 400, 'invalid_image', '图片要是浏览器压缩好的 data:image/jpeg;base64,…');
  if (m[2].length * 0.75 > 4 * 1024 * 1024) return bad(c, 413, 'image_too_large', '压缩后的图片超过 4MB');
  const settings = await resolveSettings(c.env, 'PARSING');
  if (!settings) return bad(c, 422, 'ai_not_configured', '「图片解析 AI」还没配');
  // 一张答案页一次调用，当场识别、当场比；图只在这一次请求里，不存（同识别实测、导入）
  let book;
  let cost = null;
  try {
    const r = await chat(c.env, {
      purpose: 'PARSING', feature: 'answer_page', settings, maxTokens: 3000, timeoutMs: 90000,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }, { type: 'text', text: ANSWER_PAGE_PROMPT }] }],
    });
    cost = costOf(settings, r.usage);
    book = parseAnswerPage(r.content);
  } catch (e) {
    return bad(c, 422, e.code || 'answer_page_failed', `答案页没认出来：${e.message || e}`);
  }
  // 按题号对：一个内容组里几部分都从 1 编号时，答案页对不上是哪一部分——这种情况只比没有重号的题号
  const byNo = new Map();
  for (const q of data.qs) { if (!byNo.has(q.ord)) byNo.set(q.ord, []); byNo.get(q.ord).push(q); }
  const who = me?.username || `user:${me?.id ?? '?'}`;
  const st = [];
  let same = 0;
  const diff = [];
  const ambiguous = [];
  const stemKept = [];
  for (const [no, ans] of book) {
    const hits = byNo.get(no) || [];
    if (hits.length !== 1) { if (hits.length > 1) ambiguous.push(no); continue; }
    const q = hits[0];
    const cur = currentAnswer(q, data.itemsBy.get(q.question_id) || []);
    st.push(db.prepare(
      `INSERT INTO answer_review_flags (question_id, book_answer, book_checked_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(question_id) DO UPDATE SET book_answer = excluded.book_answer, book_checked_at = excluded.book_checked_at, updated_at = datetime('now')`
    ).bind(q.question_id, ans));
    if (cur && differs(q, cur, ans, '') === null) {
      same++;
      // 一致的确认（依据 = 原书比对）；已经确认过的不动。几个采分点只是"都出自书上"、不是逐字一样，不在这里替人确认
      // （没有别的疑点就进"其余"，最后一下确认）。题面本身有问题的不替人确认：答案对上了，题面坏不坏还得人看
      if (q.stem_problem && q.answer_state !== ANSWER_CONFIRMED) stemKept.push(no);
      else if (q.answer_state !== ANSWER_CONFIRMED && sameFor(q, ans, cur)) {
        st.push(db.prepare(
          `UPDATE questions SET answer_state = '已确认', answer_reviewed_by = ?, answer_reviewed_at = datetime('now')
            WHERE question_id = ? AND answer_state <> '已确认'`
        ).bind(`${who}（与原书答案页一致）`, q.question_id));
      }
    } else diff.push({ questionId: q.question_id, ord: no, book: ans, ai: cur });
  }
  st.push(auditStmt(db, { actorId: me.id, action: 'answers.answer_page', target: data.exam.exam_id, after: { basis: '原书比对', read: book.size, same, diff: diff.length, cost } }));
  for (let i = 0; i < st.length; i += BATCH) await db.batch(st.slice(i, i + BATCH));
  const compared = same + diff.length;
  return c.json({ ok: true, read: book.size, compared, same, diff, ambiguous, stemKept, rate: compared ? same / compared : null, cost });
});

answersRouter.get('/exams/:examId/checklist', async (c) => {
  const data = await loadExam(c.env.DB, c.req.param('examId'));
  if (!data) return bad(c, 404, 'not_found', '没有这个内容组');
  const rows = data.qs.map((q) => {
    const items = data.itemsBy.get(q.question_id) || [];
    return { q, cur: currentAnswer(q, items), rk: reviewRank(q, currentAnswer(q, items), data.types) };
  }).sort((a, b) => a.rk.rank - b.rk.rank || a.q.ord - b.q.ord);
  const L = [`# 答案核对单：${data.exam.label}`, '', `共 ${rows.length} 题，已确认 ${rows.filter((r) => r.q.answer_state === ANSWER_CONFIRMED).length} 题。拿不准的排在前面。`, ''];
  L.push('| 题 | 题干 | 答案 | 状态 | 要看的 |', '|---|---|---|---|---|');
  for (const { q, cur, rk } of rows) {
    const stem = String(q.stem || '').replace(/\s+/g, ' ').replace(/\|/g, '｜').slice(0, 60);
    L.push(`| ${q.section_type} 第 ${q.ord} 题${q.source_page ? `（第 ${q.source_page} 页）` : ''} | ${stem} | ${String(cur ?? '—').replace(/\|/g, '｜')} | ${q.answer_state} | ${rk.reasons.map((r) => r.text).join('；').replace(/\|/g, '｜') || ''} |`);
  }
  return c.text(L.join('\n'), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
});
