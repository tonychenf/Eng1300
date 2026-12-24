// 自己组卷（2026-12-24，用户："直接在题库里面选题，或者按类型合并，也可以按照卷子来选，也可以不按照卷子来选"）。
//
// 和 paper.js（按真题结构组卷：固定模板、整卷发布的那一套）分开：这里的卷子由人现说——从哪些题里选、
// 每一类要几道——什么都不说就从这门课能用的题里按比例抽。老师挑好存下来的卷子（lib/papers.js）
// 也走这里的后半段：认出每份东西是哪一类、分成几个部分。
//
// 题怎么归类只有一处（groupKey）：
//   单独的题按**题型**合并（t:single_choice）。每份资料的大题名各写各的（「一、单选」「选择题」），题型是统一的；
//   带文章、写作要求的按**大题名**合并（p:阅读理解），整篇一起选，几道题都行。
//   以前按模板抽时，一篇的题数要正好等于模板要求的，差一题整篇都用不上。
import { pickableSql } from './pickable.js';
import { pickDiverse, tagAccuracy } from './paper.js';
import { PAPER_LIMITS, plainSectionName } from './paper-share.js';

export { PAPER_LIMITS, allocate, plainSectionName, scopeGroups, share } from './paper-share.js';

export function paperError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, extra, paperError: true });
}

/** 这个大题离开上下文就读不懂：有原文，或者有写作要求（几篇作文放进同一部分，页面只显示得了一个要求）。 */
export const CTX = `(COALESCE(s.passage_text, '') <> '' OR COALESCE(s.writing_prompt, '') <> '')`;
const FROM = `FROM questions q JOIN sections s ON s.section_id = q.section_id JOIN exams e ON e.exam_id = q.exam_id`;
/** 能进卷子的题：和模板组卷同一个口径（已发布、答案已确认、没停用，所在的内容组也已发布）。 */
export const USABLE = `${pickableSql('q')} AND e.status = '已发布'`;

const groupKey = (ctx, sectionType, questionType) => (ctx ? `p:${plainSectionName(sectionType)}` : `t:${questionType}`);

/**
 * 这门课每一类题有多少、分布在哪几份资料里。返回按卷面顺序排好的
 * [{ key, name, passage, needsAi, units, questions, byExam: { examId: { units, questions } }, raw }]。
 * units：单独的题是道数，带文章的是篇数。题型没在学科里声明的不列——它判不了分，进了卷子一交卷就炸。
 */
export async function questionGroups(db, pack, courseCode) {
  const { results } = await db.prepare(
    `SELECT q.exam_id, ${CTX} AS ctx, CASE WHEN ${CTX} THEN s.type ELSE q.question_type END AS kind,
            COUNT(*) AS questions, COUNT(DISTINCT q.section_id) AS sections, MIN(s.ord) AS first_ord,
            group_concat(DISTINCT q.question_type) AS types
       ${FROM}
      WHERE q.course_code = ? AND ${USABLE}
      GROUP BY q.exam_id, 2, 3`
  ).bind(courseCode).all();
  const order = [...pack.types.keys()];
  const by = new Map();
  for (const r of results) {
    const types = String(r.types).split(',');
    if (types.some((t) => !pack.types.has(t))) continue;
    const key = groupKey(r.ctx, r.kind, r.kind);
    let g = by.get(key);
    if (!g) {
      g = { key, name: r.ctx ? key.slice(2) : pack.typeOf(r.kind).name, passage: Boolean(r.ctx), needsAi: false,
        units: 0, questions: 0, byExam: {}, raw: [], pos: r.ctx ? r.first_ord : order.indexOf(r.kind) };
      by.set(key, g);
    }
    const units = r.ctx ? r.sections : r.questions;
    g.needsAi = g.needsAi || types.some((t) => pack.typeOf(t).needsAi);
    g.pos = Math.min(g.pos, r.ctx ? r.first_ord : g.pos);
    g.units += units;
    g.questions += r.questions;
    const e = g.byExam[r.exam_id] || (g.byExam[r.exam_id] = { units: 0, questions: 0 });
    e.units += units;
    e.questions += r.questions;
    if (!g.raw.includes(r.kind)) g.raw.push(r.kind);
  }
  // 卷面顺序：单独的客观题 → 带文章的 → 要 AI 批改的（名词解释、问答、作文），同一档里按学科声明的题型顺序 / 原卷上的先后
  const rank = (g) => (g.needsAi ? 2 : g.passage ? 1 : 0);
  return [...by.values()].sort((a, b) => rank(a) - rank(b) || Number(a.passage) - Number(b.passage)
    || a.pos - b.pos || a.name.localeCompare(b.name, 'zh'));
}

const foldKey = (...parts) => parts.map((x) => String(x ?? '')).join('|').toLowerCase().replace(/[\s\p{P}]+/gu, '');

/**
 * 按类别随机抽。wants：[{ key, count }]；exclude：已经在卷子里的 { questionIds, sectionIds }。
 * 尽量避开最近几次考过的、考点尽量铺开（和模板组卷同一个挑法）；题库里重复的题（查重之前传的）一张卷只出一遍。
 * 不够数时：strict 就报错说差几道，否则抽到多少给多少（老师「随机补」时）。
 * 返回 { units: [{ kind, id }], warnings }。
 */
export async function drawUnits(db, { courseCode, groups, wants, examIds = null, exclude = {}, userId, recentAvoid = 3,
  difficulty = '随机', strict = true }) {
  if (!wants.length) return { units: [], warnings: [] };
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const scope = examIds?.length ? JSON.stringify(examIds) : null;
  const skipQ = JSON.stringify(exclude.questionIds || []);
  const skipS = JSON.stringify(exclude.sectionIds || []);
  const recent = (col) => `aq.${col} FROM attempt_questions aq WHERE aq.attempt_id IN (
      SELECT attempt_id FROM attempts WHERE user_id = ? AND course_code = ? AND mode = 'EXAM' ORDER BY started_at DESC, rowid DESC LIMIT ?)`;
  const recentBinds = [userId, courseCode, recentAvoid];
  const stmts = wants.map(({ key, count }) => {
    const g = byKey.get(key);
    // 候选不全取：题库上千道时一次搬回来，免费档 10 毫秒的 CPU 吃不消。库里随机取要的三倍多，够考点铺开用
    const limit = Math.min(count * 3 + 40, 450);
    if (g.passage) {
      return db.prepare(
        `SELECT s.section_id AS id, s.section_id IN (SELECT ${recent('section_id')}) AS recent,
                substr(s.passage_text, 1, 120) AS a, substr(s.writing_prompt, 1, 120) AS b,
                (SELECT group_concat(DISTINCT x.tag_id) FROM question_knowledge_points x
                   JOIN questions q2 ON q2.question_id = x.question_id WHERE q2.section_id = s.section_id) AS tags
           ${FROM}
          WHERE q.course_code = ? AND ${USABLE} AND ${CTX} AND s.type IN (SELECT value FROM json_each(?))
            AND (? IS NULL OR q.exam_id IN (SELECT value FROM json_each(?)))
            AND s.section_id NOT IN (SELECT value FROM json_each(?))
          GROUP BY s.section_id ORDER BY recent, random() LIMIT ?`
      ).bind(...recentBinds, courseCode, JSON.stringify(g.raw), scope, scope, skipS, limit);
    }
    return db.prepare(
      `SELECT q.question_id AS id, q.question_id IN (SELECT ${recent('question_id')}) AS recent,
              q.stem AS a, q.options AS b,
              (SELECT group_concat(x.tag_id) FROM question_knowledge_points x WHERE x.question_id = q.question_id) AS tags
         ${FROM}
        WHERE q.course_code = ? AND ${USABLE} AND NOT ${CTX} AND q.question_type = ?
          AND (? IS NULL OR q.exam_id IN (SELECT value FROM json_each(?)))
          AND q.question_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY recent, random() LIMIT ?`
    ).bind(...recentBinds, courseCode, key.slice(2), scope, scope, skipQ, limit);
  });
  const pools = await db.batch(stmts);
  const accuracy = difficulty === '随机' ? new Map() : await tagAccuracy(db, userId, courseCode);

  const units = [];
  const warnings = [];
  const usedTags = new Set();
  const seen = new Set();
  wants.forEach(({ key, count }, i) => {
    const g = byKey.get(key);
    const rows = pools[i].results.map((r) => ({ ...r, tags: new Set(r.tags ? String(r.tags).split(',') : []) }));
    let taken = 0;
    let again = 0;
    // 先从最近没考过的里挑，挑完了再动考过的
    for (const pool of [rows.filter((r) => !r.recent), rows.filter((r) => r.recent)]) {
      const left = new Set(pool);
      while (taken < count && left.size) {
        const { picked } = pickDiverse([...left], (r) => r.tags, usedTags, difficulty, accuracy);
        left.delete(picked);
        const same = foldKey(picked.a, picked.b);
        if (same && seen.has(`${key}|${same}`)) continue;
        seen.add(`${key}|${same}`);
        for (const t of picked.tags) usedTags.add(t);
        units.push({ kind: g.passage ? 'S' : 'Q', id: picked.id });
        taken++;
        if (picked.recent) again++;
      }
    }
    if (taken < count && strict) {
      throw paperError('insufficient_questions',
        `「${g.name}」现在只有 ${taken} ${g.passage ? '篇' : '道'}能用，不够 ${count} ${g.passage ? '篇' : '道'}（重复的只算一次）`);
    }
    if (again) warnings.push(`「${g.name}」有 ${again} ${g.passage ? '篇' : '道'}最近考过`);
  });
  return { units, warnings, knowledgePointCount: usedTags.size };
}

/**
 * 把一串 { kind, id } 认成卷子里的一份一份东西，次序照旧。单独的题一道一份，带文章的一篇一份、取这篇现在能用的全部题。
 * 现在用不了的（停用了、撤回了、答案退回待核）放在 gone 里。
 * full = true 时带上题干、选项、出处，给老师的组卷页看。
 */
export async function resolveUnits(db, pack, { courseCode, units, full = false }) {
  const qIds = units.filter((u) => u.kind === 'Q').map((u) => u.id);
  const sIds = units.filter((u) => u.kind === 'S').map((u) => u.id);
  const { results } = await db.prepare(
    `SELECT q.question_id, q.section_id, q.question_type, s.type AS section_type, ${CTX} AS ctx
            ${full ? ', q.stem, q.options, s.passage_title, substr(s.passage_text, 1, 160) AS passage, substr(s.writing_prompt, 1, 160) AS prompt, e.label' : ''}
       ${FROM}
      WHERE q.course_code = ? AND ${USABLE}
        AND ((NOT ${CTX} AND q.question_id IN (SELECT value FROM json_each(?)))
          OR (${CTX} AND q.section_id IN (SELECT value FROM json_each(?))))
      ORDER BY q.section_id, q.ord, q.question_id`
  ).bind(courseCode, JSON.stringify(qIds), JSON.stringify(sIds)).all();
  const byId = new Map();
  for (const r of results) {
    if (!pack.types.has(r.question_type)) continue;
    const id = r.ctx ? `S:${r.section_id}` : `Q:${r.question_id}`;
    let u = byId.get(id);
    if (!u) {
      const type = pack.typeOf(r.question_type);
      u = { kind: r.ctx ? 'S' : 'Q', id: r.ctx ? r.section_id : r.question_id, sectionId: r.section_id,
        key: groupKey(r.ctx, r.section_type, r.question_type),
        name: r.ctx ? plainSectionName(r.section_type) : type.name, passage: Boolean(r.ctx), needsAi: false, questionIds: [] };
      if (full) {
        u.label = r.label;
        u.title = r.passage_title || null;
        u.text = r.ctx ? (r.passage || r.prompt) : r.stem;
        u.options = r.ctx || !r.options ? null : JSON.parse(r.options);
      }
      byId.set(id, u);
    }
    u.needsAi = u.needsAi || pack.typeOf(r.question_type).needsAi;
    u.questionIds.push(r.question_id);
  }
  const found = [];
  const gone = [];
  for (const u of units) {
    const hit = byId.get(`${u.kind}:${u.id}`);
    if (hit) found.push(hit); else gone.push({ kind: u.kind, id: u.id });
  }
  return { units: found, gone };
}

const CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const cn = (n) => (n <= 10 ? CN[n - 1] : n < 20 ? `十${CN[n - 11]}` : n % 10 ? `${CN[Math.floor(n / 10) - 1]}十${CN[(n % 10) - 1]}` : `${CN[n / 10 - 1]}十`);

/**
 * 分成卷面上的几个部分：同一类单独的题合成一个部分；带文章的一篇一个部分（页面一个部分只显示得了一篇原文）。
 * groups 给出各类的先后。scores：按分值时每一类每题几分；不设分值时每题记 1，成绩就是答对的百分比。
 */
export function partsOf(units, groups, { scoreMode = 'PERCENT', scores = null } = {}) {
  const pos = new Map(groups.map((g, i) => [g.key, i]));
  const byKey = new Map();
  for (const u of units) byKey.set(u.key, [...(byKey.get(u.key) || []), u]);
  const parts = [];
  const keys = [...byKey.keys()].sort((a, b) => (pos.get(a) ?? 1e6) - (pos.get(b) ?? 1e6));
  for (const key of keys) {
    const list = byKey.get(key);
    const { name, passage } = list[0];
    const score = scoreMode === 'SCORE' ? Number(scores?.[key]) : 1;
    if (!(score > 0)) throw paperError('score_missing', `按分值算的话，「${name}」要填每题几分`);
    const push = (label, us) => parts.push({
      ord: parts.length + 1, key, label, note: null, scorePerQuestion: score,
      questions: us.flatMap((u) => u.questionIds.map((questionId) => ({ questionId, sectionId: u.sectionId }))),
    });
    if (!passage) push(name, list);
    else list.forEach((u, i) => push(list.length > 1 ? `${name}（${cn(i + 1)}）` : name, [u]));
  }
  return parts;
}

/** 一张卷的上限：总题数、要 AI 批改的题数。units 是 resolveUnits 认出来的。 */
export function checkPaperSize(units, limits = PAPER_LIMITS) {
  const total = units.reduce((n, u) => n + u.questionIds.length, 0);
  const ai = units.filter((u) => u.needsAi).reduce((n, u) => n + u.questionIds.length, 0);
  if (!total) throw paperError('insufficient_questions', '这张卷里一道题都没有');
  if (total > limits.questions) throw paperError('too_many_questions', `一张卷最多 ${limits.questions} 道题，现在是 ${total} 道`);
  if (ai > limits.aiQuestions) {
    throw paperError('too_many_ai_questions', `要 AI 批改的题（名词解释、问答、作文这类）一张卷最多 ${limits.aiQuestions} 道，现在是 ${ai} 道`);
  }
  return { total, ai };
}

/** 考多久：不填、0 = 不限时（记 0）。 */
export function parseMinutes(v) {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > PAPER_LIMITS.minutes) {
    throw paperError('invalid_time_limit', `考试时长要是 1–${PAPER_LIMITS.minutes} 的整数分钟，不填就是不限时`);
  }
  return n;
}

/** 每类每题几分：不给 = 按答对的百分比算。给了就要是 0.5 的倍数。返回 { scoreMode, scores }。 */
export function parseScores(raw) {
  if (raw === undefined || raw === null) return { scoreMode: 'PERCENT', scores: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw paperError('invalid_scores', '分值的格式不对');
  const scores = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (!(n > 0) || n > 1000 || !Number.isInteger(n * 2)) throw paperError('invalid_scores', '每题分值要是 0.5 的倍数且大于 0');
    scores[k] = n;
  }
  return { scoreMode: 'SCORE', scores };
}

/** 从哪几份资料里选：null = 全部。 */
export function parseExamIds(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw paperError('invalid_scope', '选题范围的格式不对');
  return raw.length ? [...new Set(raw)] : null;
}

/** 每一类抽几份：[{ key, count }]，count 是 0 的去掉。类别要在这个范围里有、数量不能超过有的。 */
export function parseWants(raw, groups) {
  if (!Array.isArray(raw)) throw paperError('invalid_types', '题型的格式不对');
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const seen = new Set();
  const wants = [];
  for (const t of raw) {
    const count = Number(t?.count);
    if (!Number.isInteger(count) || count < 0) throw paperError('invalid_types', '每种题的数量要是整数');
    if (!count) continue;
    const g = byKey.get(t.key);
    if (!g) throw paperError('insufficient_questions', '选的题型里有一种，在这个范围里没有能用的题，请重新选一下');
    if (seen.has(t.key)) throw paperError('invalid_types', `「${g.name}」写了两遍`);
    seen.add(t.key);
    if (count > g.units) {
      throw paperError('insufficient_questions', `「${g.name}」在这个范围里只有 ${g.units} ${g.passage ? '篇' : '道'}，不够 ${count} ${g.passage ? '篇' : '道'}`);
    }
    wants.push({ key: t.key, count });
  }
  if (!wants.length) throw paperError('invalid_types', '至少选一种题');
  return wants;
}

/** 给页面看的类别（不带内部字段）。 */
export const publicGroups = (groups) => groups.map((g) => ({
  key: g.key, name: g.name, passage: g.passage, needsAi: g.needsAi, units: g.units, questions: g.questions, byExam: g.byExam,
}));

/** 题库里还用不上的题：答案没确认的、答案确认了但还没发布的。停用的不算。 */
export async function unusableCounts(db, courseCode) {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(q.answer_state <> '已确认'), 0) AS unconfirmed,
            COALESCE(SUM(q.answer_state = '已确认' AND NOT (q.status = '已发布' AND e.status = '已发布')), 0) AS unpublished
       ${FROM} WHERE q.course_code = ? AND q.retired_at IS NULL`
  ).bind(courseCode).first();
  return { unconfirmed: Number(row.unconfirmed), unpublished: Number(row.unpublished) };
}

/**
 * 建一次考试要写的两句，和给学员看的构成。三种组卷（按真题结构、自己组、老师出的）都从这里落库。
 * 题目行一次写完（json_each），不再一道一句：150 道题就是 150 句。
 *
 * **卷面总分从这些行现加**（§6.4.7），不算"题数 × 每题分"：一道题在本卷值多少分只由 attempt_questions 那一行说了算。
 */
export function attemptWrites(db, { attemptId, userId, courseCode, kind, scoreMode, paperId = null, title = null,
  difficulty = '随机', timeLimitMinutes, parts }) {
  let ord = 0;
  const rows = [];
  const sections = parts.map((part) => {
    const mine = part.questions.map((q) => [++ord, q.questionId, q.sectionId, part.ord, part.scorePerQuestion]);
    rows.push(...mine);
    return { sectionOrd: part.ord, sectionType: part.label, questionCount: mine.length, scorePerQuestion: part.scorePerQuestion,
      totalScore: mine.reduce((n, r) => n + r[4], 0), note: part.note || null };
  });
  const writes = [
    db.prepare(
      `INSERT INTO attempts (attempt_id, user_id, course_code, mode, status, difficulty, time_limit_minutes, section_meta,
                             paper_kind, score_mode, paper_id, paper_title)
       VALUES (?, ?, ?, 'EXAM', '进行中', ?, ?, ?, ?, ?, ?, ?)`
      // 每个部分的名称和提示组卷时就存下来（P1-X5、G2）：报告读这一份，不现读模板——
      // 作答记录只存了 section_ord，模板改名、调顺序之后现读会把旧报告的部分名改错
    ).bind(attemptId, userId, courseCode, difficulty, timeLimitMinutes,
      JSON.stringify(parts.map((p) => ({ ord: p.ord, label: p.label, note: p.note || null }))), kind, scoreMode, paperId, title),
    db.prepare(
      `INSERT INTO attempt_questions (attempt_id, ord, question_id, section_id, section_ord, score_per_question)
       SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
              json_extract(value, '$[3]'), json_extract(value, '$[4]') FROM json_each(?)`
    ).bind(attemptId, JSON.stringify(rows)),
  ];
  return { writes, sections, questionCount: ord, totalScore: Math.round(rows.reduce((n, r) => n + r[4], 0) * 100) / 100 };
}
