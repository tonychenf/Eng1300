// 后台「组卷」（2026-12-24）：老师从整个题库里挑题出一张卷，存下来给学员反复考。
//   GET    /papers/options?courseCode=   每类题有多少、在哪几份资料里、还有多少道用不上
//   GET    /papers/pool?…                 在题库里搜题，一页 20 份
//   POST   /papers/draw                   按题型随机补几道（避开已经在卷子里的）
//   GET    /papers、GET /papers/:id、POST /papers、PUT /papers/:id、DELETE /papers/:id
import { Hono } from 'hono';
import { loadPackByCourse } from '../lib/subject-pack.js';
import {
  questionGroups, scopeGroups, publicGroups, allocate, drawUnits, resolveUnits, partsOf, checkPaperSize, unusableCounts,
  parseMinutes, parseScores, parseExamIds, parseWants, paperError, plainSectionName, USABLE, CTX, PAPER_LIMITS,
} from '../lib/free-paper.js';
import { PAPER_STATUSES, paperUnits, usableCounts } from '../lib/papers.js';
import { nextPendingStmt, shapeNextPending } from './admin-answers.js';
import { lastWriteLanded } from '../lib/write-guard.js';

export const papersRouter = new Hono();
const POOL_PAGE = 20;

const bad = (c, status, error, message, extra = {}) => c.json({ error, message, ...extra }, status);

// 条件写错、题不够这些要说给人听的错误统一在这里回 422；别的照旧抛出去（500）
papersRouter.onError((e, c) => {
  if (e.paperError) return bad(c, 422, e.code, e.message, e.extra);
  throw e;
});

const courseOf = async (db, code) => {
  const course = code ? await db.prepare(
    `SELECT co.*, s.name AS subject_name FROM courses co LEFT JOIN subjects s ON s.subject_id = co.subject_id WHERE co.course_code = ?`
  ).bind(String(code)).first() : null;
  if (!course) throw paperError('course_not_found', '没有这门课');
  return course;
};

papersRouter.get('/papers/options', async (c) => {
  const db = c.env.DB;
  const course = await courseOf(db, c.req.query('courseCode'));
  const pack = await loadPackByCourse(db, course.course_code);
  const groups = await questionGroups(db, pack, course.course_code);
  const [exams, pending] = await db.batch([
    db.prepare(
      `SELECT exam_id, COALESCE(label, title) AS label FROM exams WHERE course_code = ? AND status = '已发布' ORDER BY order_key DESC, exam_id`
    ).bind(course.course_code),
    nextPendingStmt(db, course.course_code),
  ]);
  const inExam = (id) => groups.reduce((n, g) => n + (g.byExam[id]?.questions || 0), 0);
  return c.json({
    course: { courseCode: course.course_code, name: course.course_name },
    exams: exams.results.map((e) => ({ examId: e.exam_id, label: e.label, questions: inExam(e.exam_id) })).filter((e) => e.questions > 0),
    groups: publicGroups(groups),
    limits: PAPER_LIMITS,
    unusable: { ...(await unusableCounts(db, course.course_code)), nextPending: shapeNextPending(pending.results[0]) },
  });
});

const publicUnit = (u) => ({
  kind: u.kind, id: u.id, key: u.key, name: u.name, passage: u.passage, needsAi: u.needsAi, count: u.questionIds.length,
  label: u.label, title: u.title, text: u.text, options: u.options,
});

papersRouter.get('/papers/pool', async (c) => {
  const db = c.env.DB;
  const course = await courseOf(db, c.req.query('courseCode'));
  const pack = await loadPackByCourse(db, course.course_code);
  const examIds = parseExamIds(c.req.query('examIds') ? c.req.query('examIds').split(',') : null);
  const key = c.req.query('key') || '';
  const q = String(c.req.query('q') || '').trim().slice(0, 60);
  const offset = Math.max(0, Number.parseInt(c.req.query('offset') || '0', 10) || 0);
  // 带文章的一类可能有几种写法的大题名（「一、阅读理解」「阅读理解」），归类只有 plainSectionName 一处认得
  let raws = null;
  if (key.startsWith('p:')) {
    const g = (await questionGroups(db, pack, course.course_code)).find((x) => x.key === key);
    raws = JSON.stringify(g ? g.raw : [plainSectionName(key.slice(2))]);
  }
  const scope = examIds ? JSON.stringify(examIds) : null;
  // 答案也搜：拼写题的题干是中文加空格，按英文单词搜只有答案里有
  // 搜字用 instr 不用 LIKE：题干里有下划线（填空）和百分号，都是 LIKE 的通配符
  const { results } = await db.prepare(
    `SELECT CASE WHEN ${CTX} THEN 'S' ELSE 'Q' END AS kind, CASE WHEN ${CTX} THEN q.section_id ELSE q.question_id END AS id
       FROM questions q JOIN sections s ON s.section_id = q.section_id JOIN exams e ON e.exam_id = q.exam_id
      WHERE q.course_code = ?1 AND ${USABLE}
        AND (?2 IS NULL OR q.exam_id IN (SELECT value FROM json_each(?2)))
        AND (?3 = '' OR (NOT ${CTX} AND q.question_type = ?3))
        AND (?4 IS NULL OR (${CTX} AND s.type IN (SELECT value FROM json_each(?4))))
        AND (?5 = '' OR instr(lower(q.stem || ' ' || COALESCE(q.options, '') || ' ' || COALESCE(q.answer, '') || ' ' || COALESCE(s.passage_title, '')
              || ' ' || COALESCE(s.passage_text, '') || ' ' || COALESCE(s.writing_prompt, '')), lower(?5)) > 0)
      GROUP BY 1, 2
      ORDER BY MIN(e.order_key) DESC, MIN(e.exam_id), MIN(s.ord), MIN(q.ord), 2
      LIMIT ${POOL_PAGE + 1} OFFSET ?6`
  ).bind(course.course_code, scope, key.startsWith('t:') ? key.slice(2) : '', raws, q, offset).all();
  const page = results.slice(0, POOL_PAGE);
  const { units } = await resolveUnits(db, pack, { courseCode: course.course_code, units: page, full: true });
  return c.json({ units: units.map(publicUnit), next: results.length > POOL_PAGE ? offset + POOL_PAGE : null });
});

const parseUnits = (raw) => {
  if (!Array.isArray(raw) || raw.length > PAPER_LIMITS.questions
    || raw.some((u) => !['Q', 'S'].includes(u?.kind) || typeof u.id !== 'string' || !u.id)) {
    throw paperError('invalid_units', `题目清单的格式不对（一张卷最多 ${PAPER_LIMITS.questions} 道）`);
  }
  const seen = new Set();
  return raw.map(({ kind, id }) => ({ kind, id })).filter((u) => !seen.has(`${u.kind}:${u.id}`) && seen.add(`${u.kind}:${u.id}`));
};

papersRouter.post('/papers/draw', async (c) => {
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({}));
  const course = await courseOf(db, body.courseCode);
  const pack = await loadPackByCourse(db, course.course_code);
  const examIds = parseExamIds(body.examIds);
  const groups = scopeGroups(await questionGroups(db, pack, course.course_code), examIds);
  if (!groups.length) throw paperError('insufficient_questions', '选的范围里没有能用的题');
  const have = parseUnits(body.exclude || []);
  const wants = body.types ? parseWants(body.types, groups) : allocate(groups, Number(body.total) || PAPER_LIMITS.defaultTotal);
  const drawn = await drawUnits(db, { courseCode: course.course_code, groups, wants, examIds, userId: c.get('user').id, recentAvoid: 0, strict: false,
    exclude: { questionIds: have.filter((u) => u.kind === 'Q').map((u) => u.id), sectionIds: have.filter((u) => u.kind === 'S').map((u) => u.id) } });
  const { units } = await resolveUnits(db, pack, { courseCode: course.course_code, units: drawn.units, full: true });
  return c.json({ units: units.map(publicUnit), asked: wants.reduce((n, w) => n + w.count, 0) });
});

const shape = (p) => ({
  paperId: p.paper_id, courseCode: p.course_code, courseName: p.course_name, title: p.title, status: p.status,
  timeLimitMinutes: p.time_limit_minutes, scoreMode: p.score_mode, scores: p.scores ? JSON.parse(p.scores) : null,
  version: p.version, updatedAt: p.updated_at,
});

papersRouter.get('/papers', async (c) => {
  const db = c.env.DB;
  const code = c.req.query('courseCode') || null;
  const { results } = await db.prepare(
    `SELECT p.*, co.course_name,
            (SELECT COUNT(*) FROM attempts a WHERE a.paper_id = p.paper_id AND a.status <> '进行中') AS taken
       FROM papers p JOIN courses co ON co.course_code = p.course_code
      WHERE ?1 IS NULL OR p.course_code = ?1 ORDER BY p.updated_at DESC, p.paper_id`
  ).bind(code).all();
  const counts = results.length ? await usableCounts(db, results.map((p) => p.paper_id)) : new Map();
  return c.json({ papers: results.map((p) => ({ ...shape(p), taken: p.taken, questionCount: counts.get(p.paper_id) || 0 })) });
});

async function detail(db, paperId) {
  const p = await db.prepare(
    'SELECT p.*, co.course_name FROM papers p JOIN courses co ON co.course_code = p.course_code WHERE p.paper_id = ?'
  ).bind(paperId).first();
  if (!p) return null;
  const pack = await loadPackByCourse(db, p.course_code);
  const { units, gone } = await resolveUnits(db, pack, { courseCode: p.course_code, units: await paperUnits(db, paperId), full: true });
  return { paper: shape(p), units: units.map(publicUnit), gone: gone.length };
}

papersRouter.get('/papers/:id', async (c) => {
  const d = await detail(c.env.DB, c.req.param('id'));
  return d ? c.json(d) : bad(c, 404, 'not_found', '这张卷子已经删掉了');
});

/**
 * 校验页面提交的卷子。现在用不了的题（停用了、撤回了）存的时候直接去掉、数出来告诉人：
 * 它们在页面上已经不显示了，拦着不让存的话，人找不到该去掉哪一道。
 */
async function checkPaper(db, body, courseCode) {
  const pack = await loadPackByCourse(db, courseCode);
  const title = String(body.title ?? '').trim();
  if (!title) throw paperError('title_required', '给卷子起个名字');
  if (title.length > 40) throw paperError('title_too_long', '卷子的名字最多 40 个字');
  const status = body.status ?? '草稿';
  if (!PAPER_STATUSES.includes(status)) throw paperError('invalid_status', '状态只认 草稿 / 已发布');
  const { units, gone } = await resolveUnits(db, pack, { courseCode, units: parseUnits(body.units) });
  checkPaperSize(units);
  const minutes = parseMinutes(body.timeLimitMinutes);
  const { scoreMode, scores } = parseScores(body.scores);
  partsOf(units, await questionGroups(db, pack, courseCode), { scoreMode, scores });   // 按分值算时，缺分值的在这里报
  const used = new Set(units.map((u) => u.key));
  return { title, status, minutes, scoreMode, dropped: gone.length,
    // 卷子里没有的那几类，分值不存：以后加进来要重新填，不拿一个早忘了的数顶上
    scores: scores ? JSON.stringify(Object.fromEntries(Object.entries(scores).filter(([k]) => used.has(k)))) : null,
    rows: JSON.stringify(units.map((u, i) => [i + 1, u.kind, u.kind === 'Q' ? u.id : null, u.sectionId])) };
}

const insertUnits = (db, paperId, rows, guard = '1 = 1', binds = []) => db.prepare(
  `INSERT INTO paper_units (paper_id, ord, kind, question_id, section_id)
   SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
     FROM json_each(?) WHERE ${guard}`
).bind(paperId, rows, ...binds);

const auditOf = (db, { me, action, courseCode, target, after, guard = '1 = 1', binds = [] }) => db.prepare(
  `INSERT INTO admin_audit (actor_id, action, subject_id, target, after_json)
   SELECT ?, ?, (SELECT subject_id FROM courses WHERE course_code = ?), ?, ? WHERE ${guard}`
).bind(me.id, action, courseCode, target, JSON.stringify(after), ...binds);

papersRouter.post('/papers', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const course = await courseOf(db, body.courseCode);
  const p = await checkPaper(db, body, course.course_code);
  const paperId = `ppr-${crypto.randomUUID()}`;
  await db.batch([
    db.prepare(
      `INSERT INTO papers (paper_id, course_code, title, status, time_limit_minutes, score_mode, scores, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(paperId, course.course_code, p.title, p.status, p.minutes, p.scoreMode, p.scores, me.id),
    insertUnits(db, paperId, p.rows),
    auditOf(db, { me, action: 'paper.create', courseCode: course.course_code, target: paperId, after: { title: p.title, status: p.status } }),
  ]);
  return c.json({ ...(await detail(db, paperId)), dropped: p.dropped }, 201);
});

// 只改状态（列表页的「发布」「撤回」）：题目清单一行不动。暂时用不了的题（那一章撤回去改了）留在卷子里，改好了自己回来；
// 撤回不查题——题全用不了的时候正是要撤回的时候
async function setStatus(c, cur, version, status) {
  const db = c.env.DB;
  if (!PAPER_STATUSES.includes(status)) throw paperError('invalid_status', '状态只认 草稿 / 已发布');
  const d = await detail(db, cur.paper_id);
  if (status === '已发布' && !d.units.length) throw paperError('insufficient_questions', '这张卷里的题现在都用不了（停用了、撤回了，或者答案退回待核），发布不了');
  const out = await db.batch([
    auditOf(db, { me: c.get('user'), action: 'paper.update', courseCode: cur.course_code, target: cur.paper_id, after: { title: cur.title, status },
      guard: '(SELECT version FROM papers WHERE paper_id = ?) = ?', binds: [cur.paper_id, version] }),
    db.prepare("UPDATE papers SET status = ?, version = version + 1, updated_at = datetime('now') WHERE paper_id = ? AND version = ?")
      .bind(status, cur.paper_id, version),
  ]);
  if (!lastWriteLanded(out)) return bad(c, 409, 'paper_changed', '这张卷子刚被改过，请刷新后再改');
  return c.json({ ...(await detail(db, cur.paper_id)), dropped: 0 });
}

papersRouter.put('/papers/:id', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const paperId = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const cur = await db.prepare('SELECT * FROM papers WHERE paper_id = ?').bind(paperId).first();
  if (!cur) return bad(c, 404, 'not_found', '这张卷子已经删掉了');
  const version = Number(body.version);
  if (!Number.isInteger(version)) return bad(c, 400, 'version_required', '缺少卷子的版本号（页面加载时拿到的 version）');
  if (body.units === undefined) return setStatus(c, cur, version, body.status);
  const p = await checkPaper(db, body, cur.course_code);
  // 写入守卫（lib/write-guard.js 的规矩）：每一句都带版本号，让它失效的那句排最后
  const guard = '(SELECT version FROM papers WHERE paper_id = ?) = ?';
  const gb = [paperId, version];
  const out = await db.batch([
    db.prepare(`DELETE FROM paper_units WHERE paper_id = ? AND ${guard}`).bind(paperId, ...gb),
    insertUnits(db, paperId, p.rows, guard, gb),
    auditOf(db, { me, action: 'paper.update', courseCode: cur.course_code, target: paperId, after: { title: p.title, status: p.status }, guard, binds: gb }),
    db.prepare(
      `UPDATE papers SET title = ?, status = ?, time_limit_minutes = ?, score_mode = ?, scores = ?,
              version = version + 1, updated_at = datetime('now') WHERE paper_id = ? AND version = ?`
    ).bind(p.title, p.status, p.minutes, p.scoreMode, p.scores, paperId, version),
  ]);
  if (!lastWriteLanded(out)) return bad(c, 409, 'paper_changed', '这张卷子刚被改过，请刷新后再改');
  return c.json({ ...(await detail(db, paperId)), dropped: p.dropped });
});

// 删卷子不动学员的成绩：每次考试的题目、部分名称、卷名都存在那次作答自己身上，不现读这里
papersRouter.delete('/papers/:id', async (c) => {
  const db = c.env.DB;
  const paperId = c.req.param('id');
  const cur = await db.prepare('SELECT * FROM papers WHERE paper_id = ?').bind(paperId).first();
  if (!cur) return bad(c, 404, 'not_found', '这张卷子已经删掉了');
  await db.batch([
    db.prepare('DELETE FROM paper_units WHERE paper_id = ?').bind(paperId),
    auditOf(db, { me: c.get('user'), action: 'paper.delete', courseCode: cur.course_code, target: paperId, after: { title: cur.title } }),
    db.prepare('DELETE FROM papers WHERE paper_id = ?').bind(paperId),
  ]);
  return c.json({ ok: true });
});
