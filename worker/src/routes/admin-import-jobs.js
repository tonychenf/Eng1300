// AI 拆题导入的接口（改进阶段 2 第三期，PRD 7.1）。挂在 /api/admin/import 下，只有超级管理员能用。
//
//   POST   /jobs                         建任务（选学科、起名）
//   PUT    /jobs/:id/pages/:no           传一页（浏览器压好的 JPEG data URL）→ 放进 KV 排队，D1 只记键；
//                                         或者 Word / Excel 读出来的一段文字（{ text, source }）→ 直接"已识别"，不走读图模型
//   DELETE /jobs/:id/pages/:no           上传中删一页
//   POST   /jobs/:id/start               开始识别（带预估花费；本月到上限要明说继续；words 说单词表怎么办：both / only / off）
//   GET    /jobs、/jobs/:id              列表、进度 + 草稿 + 可疑处
//   PATCH  /jobs/:id/questions/:qid      核对时改题（记下改了哪些字段）
//   POST   /jobs/:id/questions/marks     标记删除 / 撤销（{ ids, deleted }，可以一次好几道）：入库时才真的删掉标记的题
//   POST   /jobs/:id/questions/keep      题库里已经有的（自动排除了的）还是要加 / 又不加了（{ ids, keep }）
//   POST   /jobs/:id/issues/resolve      可疑处点"没问题"
//   POST   /jobs/:id/fill-options        选项不齐的选择题从原文找回选项（拆题时模型丢了的）
//   POST   /jobs/:id/pages/:no/ok        这页没问题（这一页的可疑处都算处理了）
//   PUT    /jobs/:id/pages/:no/retake    重拍：只重新识别、重新拆这一页
//   POST   /jobs/:id/resplit             拆题失败后重拆：拆好的批留着，只重拆没拆成的批
//   POST   /jobs/:id/commit              入库（可疑处全部处理完才行）
//   POST   /jobs/:id/abandon             放弃（排队的图一并删掉）
//
// 识别和拆题不在这些请求里做：在 cron 每分钟一次的 processImportTick 里（lib/import-queue.js），关了页面也继续。
import { Hono } from 'hono';
import { budgetStatus } from '../lib/ai-budget.js';
import { auditStmt } from '../lib/audit.js';
import { planGroupImport } from '../import/group-import.js';
import { checkDraft } from '../lib/import-checks.js';
import { IMPORT_LIMITS, imageKey, subjectTypes, pieceLabel, planNow } from '../lib/import-queue.js';
import { fillOptionsFromSource } from '../lib/import-options.js';
import { settleChoiceTypes } from '../lib/import-choice.js';
import { findDuplicates } from '../lib/bank-dup.js';
import { WORDS_MODES, isListedWord } from '../lib/import-words.js';

export const importJobsRouter = new Hono();

const bad = (c, status, error, message, extra = {}) => c.json({ error, message, ...extra }, status);
const BATCH = 40;
const EDITABLE = ['stem', 'options', 'no', 'questionType', 'answer', 'explanation'];
// Word / Excel 读出来的一段：浏览器里按 doc-text.js 切好（一段不超过 2500 字），这里留点余量
const MAX_TEXT_PAGE = 4000;
const DOC_KINDS = ['docx', 'xlsx'];
// 入库之前（核对完）都能放弃；识别中、拆题中也能（排队的图一并删掉）
const ABANDONABLE = ['上传中', '待识别', '识别中', '拆题中', '待核对', '失败'];

async function loadJob(db, id) {
  const j = await db.prepare('SELECT * FROM import_jobs WHERE job_id = ?').bind(id).first();
  return j ? { ...j, draft: j.draft_json ? JSON.parse(j.draft_json) : null } : null;
}
async function saveDraft(db, jobId, draft, status) {
  return db.prepare(
    `UPDATE import_jobs SET draft_json = ?, updated_at = datetime('now') WHERE job_id = ? AND status = ?`
  ).bind(JSON.stringify(draft), jobId, status).run();
}
function parseImage(raw) {
  const image = String(raw ?? '');
  const m = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { error: '图片要是浏览器压缩好的 data:image/jpeg;base64,…' };
  if (m[2].length * 0.75 > IMPORT_LIMITS.maxImageBytes) return { error: `压缩后的图片超过 ${IMPORT_LIMITS.maxImageBytes / 1048576}MB` };
  return { image };
}
/** 文档读出来的一段：文字 + 来自哪个文件的第几段。形状不对就说清楚。 */
function parseTextPage(body) {
  const text = typeof body?.text === 'string' ? body.text.replace(/\r\n?/g, '\n').trim() : '';
  if (!text) return { error: '这一段没有文字' };
  if (text.length > MAX_TEXT_PAGE) return { error: `一段最多 ${MAX_TEXT_PAGE} 字，这一段 ${text.length} 字（浏览器那边该切得更细）` };
  const src = body.source || {};
  const kind = String(src.kind || '');
  if (!DOC_KINDS.includes(kind)) return { error: `source.kind 要是 ${DOC_KINDS.join(' / ')}` };
  const filename = String(src.filename || '').trim().slice(0, 120);
  if (!filename) return { error: '缺 source.filename（哪个文件）' };
  const part = Number(src.part);
  const parts = Number(src.parts);
  if (!Number.isInteger(part) || !Number.isInteger(parts) || part < 1 || parts < part) return { error: 'source.part / parts 要是 1 起的整数，part 不大于 parts' };
  return { text, source: { kind, filename, part, parts } };
}

/** 一页的来源：照片页是 null。 */
export const sourceOf = (row) => (row?.src_kind ? { kind: row.src_kind, filename: row.src_filename, part: row.src_part, parts: row.src_parts } : null);
const PAGE_SOURCE_JOIN = `LEFT JOIN import_page_sources ps ON ps.job_id = p.job_id AND ps.page_no = p.page_no`;
const PAGE_SOURCE_COLS = `ps.kind AS src_kind, ps.filename AS src_filename, ps.part AS src_part, ps.parts AS src_parts`;

// 核对时标记要删的题（2026-12-20 用户："这个删除是一个标记作用，统一确认导入的时候一起把这些题删掉"；也可以勾选几道一起标）。
// 标记存在草稿的 deleted 里，入库前随时能撤销；标记了的题不再查可疑处、入库时不进题库。
// 重拍一页时那一页的题换了新编号（编号不复用），旧标记指向的题已经不在了，读的时候按现有的题过滤掉
const markedOf = (draft) => {
  const have = new Set(draft.sections.flatMap((s) => s.questions.map((q) => q.id)));
  return new Set((draft.deleted || []).filter((id) => have.has(id)));
};
/** 去掉这几道题之后的草稿。大题留着位置（可疑处的编号按大题的位置算），删空了的不再按书上的题数比。 */
function withoutQuestions(draft, drop) {
  if (!drop.size) return draft;
  return {
    ...draft,
    sections: draft.sections.map((s) => {
      const questions = s.questions.filter((q) => !drop.has(q.id));
      return { ...s, questions, printedCount: questions.length ? s.printedCount : null };
    }),
  };
}
/** 查重、入库按它：去掉标记删除的。excluded：题库里已经有的（查重排除的），入库时一起去掉。 */
const effectiveDraft = (draft, excluded = new Set()) => withoutQuestions(draft, new Set([...markedOf(draft), ...excluded]));

const NO_DUPS = { duplicates: [], excluded: new Set(), flags: [], wordsElsewhere: 0 };
/**
 * 题库里、这份资料前面已经有的题（2026-12-22，用户："如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）。
 * 每次打开、入库时现查，不存结果：题改了、题库里那道停用了、别的资料先入库了，都会变。标记删除的题先去掉再比。
 * 只在待核对时查——入库之后，这份资料自己的题就在题库里了。
 */
async function dupsOf(db, job) {
  if (job.status !== '待核对' || !job.draft) return NO_DUPS;
  return findDuplicates(db, job.subject_id, effectiveDraft(job.draft).sections.map((s) => ({
    title: s.title || s.type, passage: s.passage,
    questions: s.questions.map((q) => ({ id: q.id, no: q.no, type: q.questionType, stem: q.stem, options: q.options, answer: q.answer, pageNo: q.pageNo })),
  })), { keep: job.draft.keepDup || [] });
}

function findQuestion(draft, qid) {
  for (const [si, s] of draft.sections.entries()) {
    const qi = s.questions.findIndex((q) => q.id === qid);
    if (qi >= 0) return { s, si, qi, q: s.questions[qi] };
  }
  return null;
}

/** 可疑处（体检 + 拆题时模型自己说拿不准的 + 查重时要人看的），带上处理了没有。dups 是 dupsOf 的结果。 */
export function issuesOf(rawJob, pages, types, dups = NO_DUPS) {
  if (!rawJob.draft) return [];
  // 标记删除的题不查。因为和题库里的一样才删的除外：它们是书上真有的题，题号要照样往下数（见下面 out）
  const marked = markedOf(rawJob.draft);
  const sameDeleted = new Set((rawJob.draft.deletedSame || []).filter((id) => marked.has(id)));
  const job = { ...rawJob, draft: withoutQuestions(rawJob.draft, new Set([...marked].filter((id) => !sameDeleted.has(id)))) };
  const typeMap = Object.fromEntries(types.map((t) => [t.code, t]));
  const pageInfo = pages.map((p) => {
    const iss = p.issues_json ? JSON.parse(p.issues_json) : {};
    return { pageNo: p.page_no, printedPage: p.printed_page, text: p.text, status: p.status, error: p.error, altDiffs: iss.altDiffs || [], source: sourceOf(p) };
  });
  let list = checkDraft(job.draft, pageInfo, typeMap);
  for (const [si, s] of job.draft.sections.entries()) {
    for (const q of s.questions) {
      if (q.doubt) list.push({ id: `doubt:${q.id}`, rule: 'doubt', scope: 'question', level: 'yellow', qid: q.id, sectionIdx: si, pageNo: q.pageNo, message: `第 ${q.no ?? '?'} 题：${q.doubt}` });
    }
  }
  // 资料的答案表里对不上题的（题号找不到、几部分都有这个题号分不清）：整份一条条列出来，人看过点"没问题"（要的话在题上手动填答案）
  for (const [k, u] of (job.draft.answerKeyUnmatched || []).entries()) {
    list.push({ id: `akey:${k}`, rule: 'answerKey', scope: 'job', level: 'yellow',
      message: `资料的答案表里${u.section ? `「${u.section}」` : ''}第 ${u.no} 题答案是「${u.answer}」，${u.reason}。需要的话在那道题上手动填答案` });
  }
  // 查重排除了的题不入库，它的可疑处不用人看。体检照旧连它们一起查完再去掉：先去掉再查，
  // 每排除一道，下一道就报"题号从 3 跳到了 5"，一份传过的卷子会冒出一堆假的
  const out = new Set([...dups.excluded, ...sameDeleted]);
  if (out.size) {
    const allOut = (qs) => qs.length > 0 && qs.every((q) => out.has(q.id));
    const all = job.draft.sections.flatMap((s) => s.questions);
    list = list.filter((i) => {
      if (i.qid) return !out.has(i.qid);
      if (i.scope === 'section') return !allOut(job.draft.sections[i.sectionIdx].questions);
      // 这一页的题都排除了，字认得清不清楚不要紧了；识别失败、字数太少的照样说（可能漏了题）
      if (i.scope === 'page' && ['garbled', 'double', 'page'].includes(i.rule)) return !allOut(all.filter((q) => q.pageNo === i.pageNo));
      return true;
    });
  }
  for (const f of dups.flags) {
    list.push({ id: f.id, rule: 'dup', kind: f.kind, scope: f.qid ? 'question' : 'section', level: 'yellow', message: `${f.message}。${f.advice}`,
      ...(f.qid ? { qid: f.qid } : { sectionIdx: f.sectionIdx }),
      pageNo: f.pageNo, sameAnswer: f.sameAnswer,
      ...(f.questionId ? { bank: { examId: f.examId, questionId: f.questionId } } : {}) });
  }
  const resolved = new Set(job.draft.resolved || []);
  const okPages = new Set(pages.filter((p) => p.reviewed).map((p) => p.page_no));
  return list.map((i) => ({
    ...i,
    // 题型不对必须改掉（入库会被拒），点"没问题"消不掉；其余的可以逐条点、也可以整页点"这页没问题"
    resolved: i.rule !== 'type' && (resolved.has(i.id) || (i.pageNo != null && okPages.has(i.pageNo))),
  }));
}

importJobsRouter.get('/jobs', async (c) => {
  const code = c.req.query('subjectCode');
  const { results } = await c.env.DB.prepare(
    `SELECT j.job_id, j.title, j.status, j.page_count, j.cost_yuan, j.exam_id, j.error, j.created_at, j.updated_at,
            s.code AS subject_code, s.name AS subject_name,
            (SELECT COUNT(*) FROM import_pages p WHERE p.job_id = j.job_id AND p.status IN ('已识别', '失败')) AS pages_done
       FROM import_jobs j JOIN subjects s ON s.subject_id = j.subject_id
      WHERE (? IS NULL OR s.code = ?) ORDER BY j.created_at DESC, j.rowid DESC LIMIT 50`
  ).bind(code ?? null, code ?? null).all();
  return c.json({ jobs: results });
});

importJobsRouter.post('/jobs', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({}));
  const subject = await db.prepare('SELECT subject_id, code, name, status FROM subjects WHERE code = ?').bind(String(body.subjectCode || '')).first();
  if (!subject) return bad(c, 404, 'subject_not_found', `没有学科 ${body.subjectCode}`);
  if (subject.status !== '启用') return bad(c, 422, 'subject_disabled', `学科「${subject.name}」已停用，不能往里导内容`);
  const title = String(body.title || '').trim().slice(0, 60)
    || `${subject.name} 导入 ${new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(5, 10)}`;
  const id = `imp-${crypto.randomUUID()}`;
  await db.batch([
    db.prepare(`INSERT INTO import_jobs (job_id, subject_id, title, status, created_by) VALUES (?, ?, ?, '上传中', ?)`)
      .bind(id, subject.subject_id, title, me.id),
    auditStmt(db, { actorId: me.id, action: 'import_job.create', subjectId: subject.subject_id, target: id, after: { title } }),
  ]);
  return c.json({ id, title, subjectCode: subject.code, status: '上传中' }, 201);
});

importJobsRouter.put('/jobs/:id/pages/:no', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '上传中') return bad(c, 409, 'not_uploading', `任务已经${job.status}，不能再加页（某一页要换就用「这页重拍」）`);
  const no = Number(c.req.param('no'));
  if (!Number.isInteger(no) || no < 1 || no > IMPORT_LIMITS.maxPages) return bad(c, 400, 'invalid_page', `页序要在 1–${IMPORT_LIMITS.maxPages} 之间`);
  const body = await c.req.json().catch(() => ({}));
  const old = await db.prepare('SELECT image_key FROM import_pages WHERE job_id = ? AND page_no = ?').bind(job.job_id, no).first();
  if (body.text !== undefined) {
    // Word / Excel 读出来的一段：本来就是字，直接"已识别"，不进 KV、不花识别的钱
    const tp = parseTextPage(body);
    if (tp.error) return bad(c, 400, 'invalid_text_page', tp.error);
    if (old?.image_key) await c.env.IMPORT_IMAGES.delete(old.image_key);
    await db.batch([
      db.prepare(
        `INSERT INTO import_pages (job_id, page_no, image_key, status, text) VALUES (?, ?, NULL, '已识别', ?)
         ON CONFLICT(job_id, page_no) DO UPDATE SET image_key = NULL, status = '已识别', text = excluded.text,
           text_alt = NULL, issues_json = NULL, printed_page = NULL, attempts = 0, error = NULL, updated_at = datetime('now')`
      ).bind(job.job_id, no, tp.text),
      db.prepare(
        `INSERT INTO import_page_sources (job_id, page_no, kind, filename, part, parts) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id, page_no) DO UPDATE SET kind = excluded.kind, filename = excluded.filename, part = excluded.part, parts = excluded.parts`
      ).bind(job.job_id, no, tp.source.kind, tp.source.filename, tp.source.part, tp.source.parts),
      db.prepare(`UPDATE import_jobs SET page_count = (SELECT COUNT(*) FROM import_pages WHERE job_id = ?), updated_at = datetime('now') WHERE job_id = ?`)
        .bind(job.job_id, job.job_id),
    ]);
    return c.json({ ok: true, pageNo: no, status: '已识别' });
  }
  const img = parseImage(body.image);
  if (img.error) return bad(c, 400, 'invalid_image', img.error);
  const key = imageKey(job.job_id, no, Date.now());
  await c.env.IMPORT_IMAGES.put(key, img.image, { expirationTtl: IMPORT_LIMITS.imageTtl });
  if (old?.image_key) await c.env.IMPORT_IMAGES.delete(old.image_key);
  await db.batch([
    db.prepare(
      `INSERT INTO import_pages (job_id, page_no, image_key, status) VALUES (?, ?, ?, '待识别')
       ON CONFLICT(job_id, page_no) DO UPDATE SET image_key = excluded.image_key, status = '待识别', text = NULL,
         text_alt = NULL, issues_json = NULL, attempts = 0, error = NULL, updated_at = datetime('now')`
    ).bind(job.job_id, no, key),
    // 这个位置原来是一段文档文字、现在换成照片：来源跟着去掉
    db.prepare('DELETE FROM import_page_sources WHERE job_id = ? AND page_no = ?').bind(job.job_id, no),
    db.prepare(`UPDATE import_jobs SET page_count = (SELECT COUNT(*) FROM import_pages WHERE job_id = ?), updated_at = datetime('now') WHERE job_id = ?`)
      .bind(job.job_id, job.job_id),
  ]);
  return c.json({ ok: true, pageNo: no });
});

importJobsRouter.delete('/jobs/:id/pages/:no', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '上传中') return bad(c, 409, 'not_uploading', `任务已经${job.status}，不能删页`);
  const no = Number(c.req.param('no'));
  const row = await db.prepare('SELECT image_key FROM import_pages WHERE job_id = ? AND page_no = ?').bind(job.job_id, no).first();
  if (!row) return bad(c, 404, 'page_not_found', `没有第 ${no} 页`);
  if (row.image_key) await c.env.IMPORT_IMAGES.delete(row.image_key);
  await db.batch([
    db.prepare('DELETE FROM import_page_sources WHERE job_id = ? AND page_no = ?').bind(job.job_id, no),
    db.prepare('DELETE FROM import_pages WHERE job_id = ? AND page_no = ?').bind(job.job_id, no),
    db.prepare(`UPDATE import_jobs SET page_count = (SELECT COUNT(*) FROM import_pages WHERE job_id = ?) WHERE job_id = ?`).bind(job.job_id, job.job_id),
  ]);
  return c.json({ ok: true });
});

importJobsRouter.post('/jobs/:id/start', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '上传中') return bad(c, 409, 'not_uploading', `任务已经${job.status}`);
  const { results: pages } = await db.prepare('SELECT page_no, status FROM import_pages WHERE job_id = ? ORDER BY page_no').bind(job.job_id).all();
  if (!pages.length) return bad(c, 422, 'no_pages', '还没传照片或文档');
  // 页序要连着（1、2、3…）：中间缺一页，是上传半路断了，不是"本来就没有"
  const gap = pages.findIndex((p, i) => p.page_no !== i + 1);
  if (gap >= 0) return bad(c, 422, 'page_gap', `第 ${gap + 1} 张照片没传上来，请重新传`);
  const body = await c.req.json().catch(() => ({}));
  // 单词表怎么办（lib/import-words.js）。不传就是不认，和以前一样整份交给 AI
  if (body.words !== undefined && !WORDS_MODES.includes(body.words)) return bad(c, 400, 'invalid_request', `words 只能是 ${WORDS_MODES.join(' / ')}`);
  const budget = await budgetStatus(db);
  const free = body.words === 'only' && pages.every((p) => p.status === '已识别');   // 只要单词、没有照片：一分钱不花，不用管上限
  if (budget.over && !free && body.confirmOverBudget !== true) {
    return bad(c, 409, 'over_budget', `本月 AI 花费已到上限（已花 ${budget.spent} 元 / 上限 ${budget.budget} 元），确认继续才会开始识别`, { budget });
  }
  const est = Number.isFinite(Number(body.estimateYuan)) ? Number(body.estimateYuan) : null;
  // 全是 Word / Excel 的文字（一页都不用识别）：直接进「识别中」，下一次 cron 醒来就拆题
  // （cron 只拆「识别中」、而且所有页都有结果的任务；留在「待识别」的话，没有页可认领，它永远到不了「识别中」）
  const next = pages.some((p) => p.status !== '已识别') ? '待识别' : '识别中';
  const r = await db.batch([
    db.prepare(`UPDATE import_jobs SET status = ?, est_cost_yuan = ?, page_count = ?, updated_at = datetime('now') WHERE job_id = ? AND status = '上传中'`)
      .bind(next, est, pages.length, job.job_id),
    auditStmt(db, { actorId: me.id, action: budget.over ? 'import_job.start_over_budget' : 'import_job.start', subjectId: job.subject_id, target: job.job_id, after: { pages: pages.length, estimateYuan: est, words: body.words } }),
    ...(body.words ? [db.prepare('INSERT OR REPLACE INTO import_job_words (job_id, mode) VALUES (?, ?)').bind(job.job_id, body.words)] : []),
  ]);
  if (!r[0].meta.changes) return bad(c, 409, 'not_uploading', '任务的状态刚变过，刷新再看');
  if (body.words === 'only' && next === '识别中') return c.json({ ok: true, status: await planNow(c.env, job.job_id), pages: pages.length });
  return c.json({ ok: true, status: next, pages: pages.length });
});

importJobsRouter.get('/jobs/:id', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  const subject = await db.prepare('SELECT code, name FROM subjects WHERE subject_id = ?').bind(job.subject_id).first();
  const { results: pages } = await db.prepare(
    `SELECT p.page_no, p.printed_page, p.status, p.text, p.text_alt, p.issues_json, p.reviewed, p.attempts, p.cost_yuan, p.error,
            p.image_key IS NOT NULL AS has_image, ${PAGE_SOURCE_COLS}
       FROM import_pages p ${PAGE_SOURCE_JOIN} WHERE p.job_id = ? ORDER BY p.page_no`
  ).bind(job.job_id).all();
  const types = await subjectTypes(db, job.subject_id);
  const dups = await dupsOf(db, job);
  const issues = issuesOf(job, pages, types, dups);
  const count = (st) => pages.filter((p) => p.status === st).length;
  // 分批拆题的进度：拆题中、失败时页面上列出每一批（拆好了没有、没拆成的原因）
  const { results: chunks } = await db.prepare(
    `SELECT page_from, off_from, off_to, pages_json, status, attempts, rate_hits, error FROM import_split_chunks
      WHERE job_id = ? ORDER BY page_from, off_from`
  ).bind(job.job_id).all();
  const pageMap = new Map(pages.map((p) => [p.page_no, { source: p.src_kind ? { kind: p.src_kind } : null }]));
  const split = chunks.length ? {
    total: chunks.length,
    done: chunks.filter((r) => r.status === '已拆').length,
    failed: chunks.filter((r) => r.status === '失败').length,
    pieces: chunks.map((r) => ({
      label: pieceLabel({ pages: JSON.parse(r.pages_json), offFrom: r.off_from, offTo: r.off_to }, pageMap),
      status: r.status, attempts: r.attempts, error: r.error,
      // 被服务商限流过（往后排着等的）。页面据此说"已经自动放慢，不用点重新拆题"
      busy: Number(r.rate_hits || 0) > 0,
    })),
  } : null;
  return c.json({
    job: {
      id: job.job_id, title: job.title, status: job.status, pageCount: job.page_count, estCostYuan: job.est_cost_yuan,
      costYuan: job.cost_yuan, examId: job.exam_id, error: job.error, createdAt: job.created_at, updatedAt: job.updated_at,
      subjectCode: subject?.code, subjectName: subject?.name,
    },
    progress: { total: pages.length, recognized: count('已识别'), failed: count('失败'), queued: count('待识别') + count('识别中') },
    split,
    pages: pages.map((p) => ({
      pageNo: p.page_no, printedPage: p.printed_page, status: p.status, text: p.text, textAlt: p.text_alt,
      reviewed: Boolean(p.reviewed), attempts: p.attempts, cost: p.cost_yuan, error: p.error, hasImage: Boolean(p.has_image),
      quick: p.issues_json ? JSON.parse(p.issues_json).quick || [] : [],
      source: sourceOf(p),
    })),
    draft: job.draft ? { sections: job.draft.sections, edited: job.draft.edited || {}, deleted: [...markedOf(job.draft)],
      wordsRepeated: job.draft.wordsRepeated || 0 } : null,
    // 题库里已经有的、这份资料里重复的：kept 是人说了还是要加的，其余的入库时不加
    duplicates: dups.duplicates,
    wordsElsewhere: dups.wordsElsewhere,
    types,
    issues,
    pendingIssues: issues.filter((i) => !i.resolved).length,
  });
});

importJobsRouter.patch('/jobs/:id/questions/:qid', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能改题`);
  const hit = findQuestion(job.draft, c.req.param('qid'));
  if (!hit) return bad(c, 404, 'question_not_found', '草稿里没有这道题');
  const body = await c.req.json().catch(() => ({}));
  const types = await subjectTypes(db, job.subject_id);
  const changed = [];
  for (const k of EDITABLE) {
    if (body[k] === undefined) continue;
    let v = body[k];
    if (k === 'stem') v = String(v ?? '');
    if (k === 'options') {
      if (v !== null && (!Array.isArray(v) || v.some((o) => typeof o !== 'string'))) return bad(c, 400, 'invalid_options', 'options 要是字符串数组或 null');
      v = v && v.length ? v.map((o) => o.trim()).filter(Boolean) : null;
    }
    if (k === 'no') {
      if (v !== null && !Number.isInteger(Number(v))) return bad(c, 400, 'invalid_no', '题号要是整数');
      v = v === null ? null : Number(v);
    }
    if (k === 'questionType' && !types.some((t) => t.code === v)) return bad(c, 400, 'invalid_type', `这门课没有题型 ${v}`);
    // 资料上的答案、解析：空就是没有（null），不存空字符串——入库时"有没有资料答案"按它判
    if (k === 'answer' || k === 'explanation') {
      if (v !== null && typeof v !== 'string') return bad(c, 400, `invalid_${k}`, `${k === 'answer' ? '答案' : '解析'}要是文字或 null`);
      v = v === null ? null : (v.trim().slice(0, k === 'answer' ? 2000 : 4000) || null);
      if ((hit.q[k] ?? null) === v) continue;
    }
    if (JSON.stringify(hit.q[k]) !== JSON.stringify(v)) { hit.q[k] = v; changed.push(k); }
  }
  if (changed.length) {
    const ed = job.draft.edited || (job.draft.edited = {});
    ed[hit.q.id] = [...new Set([...(ed[hit.q.id] || []), ...changed])];
    const r = await saveDraft(db, job.job_id, job.draft, '待核对');
    if (!r.meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  }
  return c.json({ ok: true, question: hit.q, changed });
});

// 标记删除 / 撤销：{ ids: [草稿里的题号…], deleted: true | false }。跑几遍结果一样（页面断网重发不会多做什么）
importJobsRouter.post('/jobs/:id/questions/marks', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能改题`);
  const body = await c.req.json().catch(() => ({}));
  // 同样的请求发两遍结果一样（页面断网会自动重发）：已经标了的再标、没标的撤销，都照样 200
  const ok = Array.isArray(body.ids) && body.ids.length > 0 && body.ids.every((id) => typeof id === 'string' && id);
  if (!ok || typeof body.deleted !== 'boolean') return bad(c, 400, 'invalid_request', '要给出题的 ids（字符串），和 deleted: true（标记删除）/ false（撤销）');
  const ids = [...new Set(body.ids)];
  const missing = ids.filter((id) => !findQuestion(job.draft, id));
  if (missing.length) return bad(c, 404, 'question_not_found', `草稿里没有这几道题：${missing.slice(0, 5).join('、')}`, { missing });
  const marked = markedOf(job.draft);
  if (body.deleted) {
    // 查重说和题库里那道差一两个字、答案不一样，人看了说不要的：记下来，题号还按它数。不记的话删一道，
    // 下一道就报"题号从 3 跳到了 5"，等于刚说完不要又问一遍
    const same = new Set((await dupsOf(db, job)).flags.map((f) => f.qid).filter(Boolean));
    job.draft.deletedSame = [...new Set([...(job.draft.deletedSame || []), ...ids.filter((id) => same.has(id))])];
  }
  for (const id of ids) { if (body.deleted) marked.add(id); else marked.delete(id); }
  job.draft.deleted = [...marked];
  const r = await saveDraft(db, job.job_id, job.draft, '待核对');
  if (!r.meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  return c.json({ ok: true, deleted: job.draft.deleted });
});

// 查重排除了的题「还是要加」/ 又不加了：{ ids, keep }。记在草稿的 keepDup 里；跑几遍结果一样
importJobsRouter.post('/jobs/:id/questions/keep', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能改题`);
  const body = await c.req.json().catch(() => ({}));
  const ok = Array.isArray(body.ids) && body.ids.length > 0 && body.ids.every((id) => typeof id === 'string' && id);
  if (!ok || typeof body.keep !== 'boolean') return bad(c, 400, 'invalid_request', '要给出题的 ids（字符串），和 keep: true（还是要加）/ false（不加了）');
  const missing = body.ids.filter((id) => !findQuestion(job.draft, id));
  if (missing.length) return bad(c, 404, 'question_not_found', `草稿里没有这几道题：${missing.slice(0, 5).join('、')}`, { missing });
  const kept = new Set(job.draft.keepDup || []);
  for (const id of body.ids) { if (body.keep) kept.add(id); else kept.delete(id); }
  job.draft.keepDup = [...kept];
  const r = await saveDraft(db, job.job_id, job.draft, '待核对');
  if (!r.meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  return c.json({ ok: true, kept: job.draft.keepDup });
});

// 可疑处处理了没有：逐条点的记在草稿的 resolved 里，整页点「这页没问题」的记在 import_pages.reviewed。
// POST /jobs/:id/issues/resolve { ids, resolved = true }：resolved: false 是撤销（逐题核对的撤销、上一题里重新标成要看）
importJobsRouter.post('/jobs/:id/issues/resolve', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}`);
  const body = await c.req.json().catch(() => ({}));
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
  if (!ids.length) return bad(c, 400, 'invalid_request', '要给出可疑处的 id');
  if ('resolved' in body && typeof body.resolved !== 'boolean') return bad(c, 400, 'invalid_request', 'resolved 只能是 true（处理了）/ false（撤销）');
  if (body.resolved === false) {
    // 撤销「没问题」（逐题核对的撤销条、上一题里的「重新标成要看」）。这一页整页点过「这页没问题」的，
    // 那一页的可疑处是按页算处理了的：把这一页别的可疑处改成逐条记着，再撤掉整页的标记——只撤要撤的这几条
    const { results: pages } = await db.prepare(
      `SELECT p.page_no, p.printed_page, p.status, p.text, p.issues_json, p.reviewed, p.error, ${PAGE_SOURCE_COLS}
         FROM import_pages p ${PAGE_SOURCE_JOIN} WHERE p.job_id = ? ORDER BY p.page_no`
    ).bind(job.job_id).all();
    const all = issuesOf(job, pages, await subjectTypes(db, job.subject_id), await dupsOf(db, job));
    const drop = new Set(ids);
    const okPages = new Set(pages.filter((p) => p.reviewed).map((p) => p.page_no));
    const unpage = new Set(all.filter((i) => drop.has(i.id) && i.pageNo != null && okPages.has(i.pageNo)).map((i) => i.pageNo));
    const keep = all.filter((i) => unpage.has(i.pageNo) && i.resolved && !drop.has(i.id)).map((i) => i.id);
    job.draft.resolved = [...new Set([...(job.draft.resolved || []), ...keep])].filter((id) => !drop.has(id));
    const stmts = [db.prepare(`UPDATE import_jobs SET draft_json = ?, updated_at = datetime('now') WHERE job_id = ? AND status = '待核对'`)
      .bind(JSON.stringify(job.draft), job.job_id)];
    // 页的标记和草稿同一个守卫：任务刚被入库、放弃了的，两样都不动
    for (const no of unpage) {
      stmts.push(db.prepare(`UPDATE import_pages SET reviewed = 0 WHERE job_id = ? AND page_no = ?
          AND EXISTS (SELECT 1 FROM import_jobs WHERE job_id = ? AND status = '待核对')`).bind(job.job_id, no, job.job_id));
    }
    const r = await db.batch(stmts);
    if (!r[0].meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
    return c.json({ ok: true, resolved: job.draft.resolved.length, pagesUnreviewed: [...unpage] });
  }
  job.draft.resolved = [...new Set([...(job.draft.resolved || []), ...ids])];
  await saveDraft(db, job.job_id, job.draft, '待核对');
  return c.json({ ok: true, resolved: job.draft.resolved.length });
});

// 拆题合并时已经自动找过一遍（assembleSplit）；这个给那之前拆好、已经在核对的草稿用，也给改了题型之后再找一次。
// 只动选项不齐的选择题，跑几遍结果一样（页面断网重发也不会多做什么）。不记进 edited：不是人改的
importJobsRouter.post('/jobs/:id/fill-options', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能改题`);
  const { results: pages } = await db.prepare(
    `SELECT page_no, text FROM import_pages WHERE job_id = ? AND status = '已识别' ORDER BY page_no`
  ).bind(job.job_id).all();
  const types = await subjectTypes(db, job.subject_id);
  const { filled, missing } = fillOptionsFromSource(job.draft.sections, pages.map((p) => ({ pageNo: p.page_no, text: p.text || '' })), types);
  if (filled.length) {
    const r = await saveDraft(db, job.job_id, job.draft, '待核对');
    if (!r.meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  }
  return c.json({ ok: true, filled: filled.length, missing });
});

// 选择题是单选还是多选，按大题名、资料答案重新定一遍（settleChoiceTypes）。拆题合并时已经自动定过；这个给加多选题型之前
// 拆好、已经在核对的草稿用：整个「多项选择题」部分都按单选放着，不用一道道改。跑几遍结果一样
importJobsRouter.post('/jobs/:id/settle-choices', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能改题`);
  const types = await subjectTypes(db, job.subject_id);
  const all = job.draft.sections.flatMap((s) => s.questions);
  const before = new Map(all.map((q) => [q.id, q.questionType]));
  settleChoiceTypes(job.draft.sections, types);
  const changed = all.filter((q) => before.get(q.id) !== q.questionType).map((q) => q.id);
  if (changed.length) {
    const r = await saveDraft(db, job.job_id, job.draft, '待核对');
    if (!r.meta.changes) return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  }
  return c.json({ ok: true, changed: changed.length });
});

importJobsRouter.post('/jobs/:id/pages/:no/ok', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对') return bad(c, 409, 'not_reviewing', `任务${job.status}`);
  const r = await db.prepare('UPDATE import_pages SET reviewed = 1 WHERE job_id = ? AND page_no = ?').bind(job.job_id, Number(c.req.param('no'))).run();
  if (!r.meta.changes) return bad(c, 404, 'page_not_found', '没有这一页');
  return c.json({ ok: true });
});

importJobsRouter.put('/jobs/:id/pages/:no/retake', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (!['待核对', '失败'].includes(job.status) || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，现在不能重拍`);
  const no = Number(c.req.param('no'));
  const page = await db.prepare(
    `SELECT p.page_no, ${PAGE_SOURCE_COLS} FROM import_pages p ${PAGE_SOURCE_JOIN} WHERE p.job_id = ? AND p.page_no = ?`
  ).bind(job.job_id, no).first();
  if (!page) return bad(c, 404, 'page_not_found', `没有第 ${no} 页`);
  if (page.src_kind) {
    return bad(c, 409, 'not_a_photo', `这一页是「${page.src_filename}」读出来的文字，不是照片，不能重拍。字不对就直接在题上改；整份要重来就放弃这次导入、重新传`);
  }
  const img = parseImage((await c.req.json().catch(() => ({}))).image);
  if (img.error) return bad(c, 400, 'invalid_image', img.error);
  // 这一页上改过的题会被新识别的结果换掉：回给页面说清楚覆盖了几处
  const edited = job.draft.sections.flatMap((s) => s.questions).filter((q) => q.pageNo === no && (job.draft.edited || {})[q.id]).length;
  const key = imageKey(job.job_id, no, Date.now());
  await c.env.IMPORT_IMAGES.put(key, img.image, { expirationTtl: IMPORT_LIMITS.imageTtl });
  job.draft.resplitPages = [...new Set([...(job.draft.resplitPages || []), no])];
  const r = await db.batch([
    db.prepare(`UPDATE import_jobs SET status = '识别中', draft_json = ?, error = NULL, updated_at = datetime('now') WHERE job_id = ? AND status = ?`)
      .bind(JSON.stringify(job.draft), job.job_id, job.status),
    db.prepare(`UPDATE import_pages SET image_key = ?, status = '待识别', reviewed = 0, attempts = 0, error = NULL, text = NULL, text_alt = NULL,
                       issues_json = NULL, updated_at = datetime('now') WHERE job_id = ? AND page_no = ?`).bind(key, job.job_id, no),
    auditStmt(db, { actorId: me.id, action: 'import_job.retake', subjectId: job.subject_id, target: `${job.job_id}#${no}`, after: { overwrittenEdits: edited } }),
  ]);
  if (!r[0].meta.changes) {
    await c.env.IMPORT_IMAGES.delete(key);
    return bad(c, 409, 'not_reviewing', '任务的状态刚变过，刷新再看');
  }
  return c.json({ ok: true, overwrittenEdits: edited });
});

importJobsRouter.post('/jobs/:id/resplit', async (c) => {
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '失败') return bad(c, 409, 'not_failed', `任务${job.status}，不用重拆`);
  const n = await db.prepare(
    `SELECT COUNT(*) AS total, SUM(status = '已拆') AS done FROM import_split_chunks WHERE job_id = ?`
  ).bind(job.job_id).first();
  if (!Number(n?.total || 0)) {
    // 还没分过批（AI 没配、一页都没识别出来）：回到识别中，下一次醒来重新分批
    await db.prepare(`UPDATE import_jobs SET status = '识别中', error = NULL, updated_at = datetime('now') WHERE job_id = ? AND status = '失败'`).bind(job.job_id).run();
    return c.json({ ok: true, status: '识别中', kept: 0, retry: 0 });
  }
  // 拆好的批留着，没拆成的（和没来得及拆的）放回待拆、次数（含限流的回数和等待）从头算
  const r = await db.batch([
    db.prepare(`UPDATE import_jobs SET status = '拆题中', error = NULL, updated_at = datetime('now') WHERE job_id = ? AND status = '失败'`).bind(job.job_id),
    db.prepare(`UPDATE import_split_chunks SET status = '待拆', attempts = 0, rate_hits = 0, next_try_at = NULL, updated_at = datetime('now')
                 WHERE job_id = ? AND status <> '已拆' AND EXISTS (SELECT 1 FROM import_jobs WHERE job_id = ? AND status = '拆题中')`).bind(job.job_id, job.job_id),
  ]);
  if (!r[0].meta.changes) return bad(c, 409, 'not_failed', '任务的状态刚变过，刷新再看');
  return c.json({ ok: true, status: '拆题中', kept: Number(n.done || 0), retry: r[1].meta.changes });
});

/** 草稿拼成题库文件（data/subjects 下 groups 目录里那种），交给 planGroupImport：编号、校验、考点、整组删除都和题库文件导入一套。 */
export function draftToGroupFile(job, types) {
  const typeMap = Object.fromEntries(types.map((t) => [t.code, t]));
  return {
    groupId: 'ai-import',   // 只给文件校验用：入库时 planGroupImport 按本次导入重新编号
    label: job.title,
    answerState: '缺答案',
    sections: job.draft.sections.filter((s) => s.questions.length).map((s, si) => ({
      type: s.type,
      order: si + 1,
      passageTitle: s.title || null,
      passageText: s.passage || null,
      questions: s.questions.map((q, qi) => {
        const t = typeMap[q.questionType] || {};
        if (isListedWord(s, q)) {
          // 单词表里认出来的：答案就是那个词，不用 AI 出。照样「待核」，核答案页一下全部确认
          return {
            order: q.no ?? qi + 1, questionType: q.questionType, stem: q.stem, answer: q.answer, answerState: '待核', answerSource: 'OFFICIAL',
            items: [{ ord: 1, kind: 'BLANK', answer: q.answer }], knowledgePoints: ['单词拼写'],
          };
        }
        // 选择题答案落在 answer 上；按采分点批的题由出答案那一步拆采分点；其余（拼写、填空）给一个空让出答案那一步填
        const items = t.widget === 'choice' || t.strategy === 'AI_SCORE_POINTS' ? [] : [{ ord: 1, kind: 'BLANK' }];
        return {
          order: Number.isInteger(q.no) ? q.no : qi + 1,
          questionType: q.questionType,
          stem: q.stem || '',
          options: q.options && q.options.length ? q.options : null,
          // 资料上的解析直接落库；资料上的答案不在这里写（要按题型拆成各空、采分点），入库后存进核答案的旗标，出答案那一步以它为准
          ...(q.explanation ? { answerExplanation: q.explanation } : {}),
          ...(items.length ? { items } : {}),
        };
      }),
    })),
  };
}

importJobsRouter.post('/jobs/:id/commit', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (job.status !== '待核对' || !job.draft) return bad(c, 409, 'not_reviewing', `任务${job.status}，不能入库`);
  const { results: pages } = await db.prepare(
    `SELECT p.*, ${PAGE_SOURCE_COLS} FROM import_pages p ${PAGE_SOURCE_JOIN} WHERE p.job_id = ? ORDER BY p.page_no`
  ).bind(job.job_id).all();
  const types = await subjectTypes(db, job.subject_id);
  const dups = await dupsOf(db, job);
  const pending = issuesOf(job, pages, types, dups).filter((i) => !i.resolved);
  if (pending.length) return bad(c, 409, 'issues_pending', `还有 ${pending.length} 处可疑没处理（改了或点"没问题"才算）`, { pending: pending.slice(0, 20) });
  // 标记删除的、题库里已经有的，这时候才去掉（之前随时能撤销）
  const dropped = markedOf(job.draft).size;
  const same = dups.excluded.size;
  job.draft = effectiveDraft(job.draft, dups.excluded);
  const all = job.draft.sections.flatMap((s) => s.questions);
  if (!all.length && same) return bad(c, 422, 'all_duplicates', `这份资料里的题，题库里都已经有了（${same} 道${dropped ? `，另外标记删除了 ${dropped} 道` : ''}），没有要加的`);
  if (!all.length) return bad(c, 422, 'no_questions', dropped ? `题都标记删除了（${dropped} 道），入不了库` : '一道题都没有，入不了库');

  const subject = await db.prepare('SELECT * FROM subjects WHERE subject_id = ?').bind(job.subject_id).first();
  const course = await db.prepare('SELECT course_code FROM courses WHERE subject_id = ? ORDER BY course_code LIMIT 1').bind(job.subject_id).first();
  if (!course) return bad(c, 422, 'no_course_for_subject', `学科「${subject.name}」名下还没有课程`);
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const prefix = `${subject.code}-imp${day}-`;
  const { results: taken } = await db.prepare('SELECT exam_id FROM exams WHERE substr(exam_id, 1, ?) = ?').bind(prefix.length, prefix).all();
  let n = 1;
  while (taken.some((r) => r.exam_id === `${prefix}${n}`)) n++;
  const groupId = `${prefix}${n}`;
  const top = await db.prepare(
    'SELECT MAX(e.order_key) AS m FROM exams e JOIN courses co ON co.course_code = e.course_code WHERE co.subject_id = ?'
  ).bind(job.subject_id).first();
  const fileJson = draftToGroupFile(job, types);
  let plan;
  try {
    plan = await planGroupImport(db, {
      subject, courseCode: course.course_code, bytes: new TextEncoder().encode(JSON.stringify(fileJson)).buffer,
      groupId, label: job.title, orderKey: Number(top?.m || 0) + 10, filename: `${job.title}（AI 拆题导入）`,
      uploadedBy: me?.username || `user:${me?.id ?? '?'}`,
    });
  } catch (e) {
    return bad(c, 422, e.code || 'commit_failed', e.message || String(e));
  }
  // 出自第几页、改过哪些字段：planGroupImport 按出现顺序编号 q001、q002…，这里按同样的顺序对回去
  const printedOf = new Map(pages.map((p) => [p.page_no, p.printed_page]));
  let k = 0;
  const extra = [];
  for (const s of job.draft.sections.filter((x) => x.questions.length)) {
    for (const q of s.questions) {
      k++;
      const qidDb = `${groupId}-q${String(k).padStart(3, '0')}`;
      const edited = (job.draft.edited || {})[q.id];
      extra.push(db.prepare('UPDATE questions SET source_page = ?, edited_fields = ? WHERE question_id = ?')
        .bind(printedOf.get(q.pageNo) ?? null, edited?.length ? JSON.stringify(edited) : null, qidDb));
      // 书上的手写答案：出完 AI 答案后和它比，不一致的排到核答案队列前面（PRD P3-C3 最后一条、P3-D2）。
      // 资料上印的答案（2026-12）记在 book_answer：出答案时以它为准（routes/admin-import.js），核答案时和最后的答案比
      if (q.handwrittenAnswer || q.answer) {
        extra.push(db.prepare('INSERT OR REPLACE INTO answer_review_flags (question_id, handwritten, book_answer) VALUES (?, ?, ?)')
          .bind(qidDb, q.handwrittenAnswer || null, q.answer || null));
      }
    }
  }
  const st = [...plan.statements, ...extra,
    auditStmt(db, { actorId: me.id, action: 'import_job.commit', subjectId: job.subject_id, target: job.job_id, after: { examId: groupId, questions: k, deleted: dropped, duplicates: same } })];
  for (let i = 0; i < st.length; i += BATCH) await db.batch(st.slice(i, i + BATCH));
  // 状态最后改：前面任何一批失败，任务还停在「待核对」，可以再点入库（已写进去的那一章要先在校对页删掉，编号会自动往后挪）
  await db.prepare(`UPDATE import_jobs SET status = '已入库', exam_id = ?, updated_at = datetime('now') WHERE job_id = ? AND status = '待核对'`)
    .bind(groupId, job.job_id).run();
  const withAnswer = all.filter((q) => q.answer).length;
  const words = job.draft.sections.reduce((sum, s) => sum + s.questions.filter((q) => isListedWord(s, q)).length, 0);
  // toAnswer 是还要 AI 出答案的：全是单词就是 0，页面不用再去叫 AI
  return c.json({ ok: true, examId: groupId, questions: k, deleted: dropped, duplicates: same, withMaterialAnswer: withAnswer, words, toAnswer: k - words, summary: plan.summary });
});

importJobsRouter.post('/jobs/:id/abandon', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const job = await loadJob(db, c.req.param('id'));
  if (!job) return bad(c, 404, 'not_found', '没有这个导入任务');
  if (!ABANDONABLE.includes(job.status)) return bad(c, 409, 'cannot_abandon', `任务${job.status}，不能放弃`);
  const { results } = await db.prepare('SELECT image_key FROM import_pages WHERE job_id = ? AND image_key IS NOT NULL').bind(job.job_id).all();
  for (const r of results) await c.env.IMPORT_IMAGES.delete(r.image_key);
  await db.batch([
    db.prepare(`UPDATE import_jobs SET status = '已放弃', updated_at = datetime('now') WHERE job_id = ?`).bind(job.job_id),
    db.prepare(`UPDATE import_pages SET image_key = NULL, status = CASE WHEN status IN ('待识别', '识别中') THEN '失败' ELSE status END WHERE job_id = ?`).bind(job.job_id),
    auditStmt(db, { actorId: me.id, action: 'import_job.abandon', subjectId: job.subject_id, target: job.job_id }),
  ]);
  return c.json({ ok: true, status: '已放弃', imagesDeleted: results.length });
});
