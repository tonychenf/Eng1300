import { Hono } from 'hono';
import { planPaper, examReadiness } from '../lib/paper.js';
import {
  questionGroups, scopeGroups, publicGroups, allocate, drawUnits, resolveUnits, partsOf, checkPaperSize, attemptWrites,
  unusableCounts, parseMinutes, parseScores, parseExamIds, parseWants, paperError, PAPER_LIMITS,
} from '../lib/free-paper.js';
import { planSavedPaper, papersForLearner } from '../lib/papers.js';
import { nextPendingStmt, shapeNextPending } from './admin-answers.js';
import { gradeQuestion } from '../lib/grade.js';
import { sectionMetaMap, examRateSql } from '../lib/section-scores.js';
import { loadItemRows } from '../lib/question-items.js';
import { answerKey } from '../lib/answer-key.js';
import { loadAssetRows } from '../lib/stem-assets.js';
import { loadPackByCourse, settingInt as packSettingInt } from '../lib/subject-pack.js';
import { requireAuth } from '../lib/auth.js';
import { requireCourseAccess, requireAttemptAccess, accessibleCourseFilter, isAdmin } from '../lib/access.js';
import { examRateLimited } from '../lib/rate-limit.js';
import { masteryWrites } from '../lib/mastery.js';
import { wrongbookWrites } from '../lib/wrongbook.js';
import { attemptOpenGuard, lastWriteLanded } from '../lib/write-guard.js';
import { answerInputError } from '../lib/answer-input.js';
import { isManyShape } from '../lib/choice.js';

export const examRouter = new Hono();

// 按具体前缀挂鉴权，不用 '*'：这个路由挂在 /api 下，
// 用 '*' 会把 /api/health 和 /api/auth/login 一起挡住。
examRouter.use('/exams/*', requireAuth);
examRouter.use('/attempts/*', requireAuth);
examRouter.use('/history', requireAuth);

// 学科访问控制挂在鉴权之后、handler 之前（N2，见 lib/access.js 顶部注释）。
// 挂成中间件而不是在每个 handler 里调，是为了让"漏掉校验"变成做不到的事。
// /history 是跨学科聚合，不能用 403，改为在查询里过滤行——见下面那条 SQL。
examRouter.use('/exams/*', requireCourseAccess);
examRouter.use('/attempts/*', requireAttemptAccess);

const DIFFICULTIES = ['随机', '简单', '正常', '困难'];

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

// 参数取值改走能力包（学科覆盖 → 全局默认 → 抛错）。蓝本那个带兜底常量的版本删掉了：
// 兜底常量恰好等于种子里的值，"表是空的"会被伪装成"配置就是这样"。

// 取一次作答，顺带算出服务端口径的剩余时间。
// 倒计时一律按 started_at 到现在的真实流逝算，关页面不暂停。
async function loadAttempt(db, attemptId, userId) {
  const a = await db.prepare(
    `SELECT *, CAST(strftime('%s','now') - strftime('%s', started_at) AS INTEGER) AS elapsed_seconds
       FROM attempts WHERE attempt_id = ?`
  ).bind(attemptId).first();
  if (!a) return { error: 'not_found', status: 404 };
  if (a.user_id !== userId) return { error: 'forbidden', status: 403 };
  // 0 = 不限时：没有剩余时间，也不会到点自动交卷。不单独分出来的话 0 分钟就是"一开考就超时"
  if (!a.time_limit_minutes) return { attempt: a, elapsed: a.elapsed_seconds, remaining: null, expired: false };
  const limit = a.time_limit_minutes * 60;
  return {
    attempt: a,
    elapsed: a.elapsed_seconds,
    remaining: Math.max(0, limit - a.elapsed_seconds),
    expired: a.status === '进行中' && a.elapsed_seconds >= limit,
  };
}

// 整卷内容：按部分分组，附带已保存的答案
// pack 用来带上每道题的作答控件与"要不要 AI"：前端以前按题型名猜控件（不是选择、不是填空就当选择题），
// 生化的名词解释、问答没有选项，一渲染就整页白屏。控件以学科的题型声明为准（input_widget）。
async function loadPaper(db, attemptId, { withAnswers = true, withCorrect = false, pack } = {}) {
  const { results } = await db.prepare(
    `SELECT aq.ord, aq.section_ord, aq.score_per_question,
            q.question_id, q.question_type, q.stem, q.options,
            s.section_id, s.type AS section_type, s.passage_title, s.passage_text, s.writing_prompt,
            ${withCorrect ? 'q.answer AS correct_answer, q.answer_explanation,' : ''}
            r.user_answer, r.is_correct, r.score, r.ai_judged, r.ai_comment,
            r.score_rate, r.item_results
       FROM attempt_questions aq
       JOIN questions q ON q.question_id = aq.question_id
       JOIN sections s ON s.section_id = aq.section_id
       LEFT JOIN answer_records r ON r.attempt_id = aq.attempt_id AND r.question_id = aq.question_id
      WHERE aq.attempt_id = ?
      ORDER BY aq.ord`
  ).bind(attemptId).all();

  // 多单元题要一空一个输入框，所以整卷的得分单元一次读好带给前端。
  // 没有得分单元的题这里拿到空数组，前端照旧渲染一个输入框。
  const itemRows = await loadItemRows(db, results.map((r) => r.question_id));
  // 题干里的图（§6.4.6）。path 自带学科码，前端直接拼 /bank/<path> 取静态资源。
  const assetRows = await loadAssetRows(db, results.map((r) => r.question_id));

  // 部分名称用组卷时存下的模板标签（"阅读理解（一）""阅读理解（二）"），旧卷没有就用大题类别名
  const att = await db.prepare('SELECT section_meta, score_mode FROM attempts WHERE attempt_id = ?').bind(attemptId).first();
  const meta = sectionMetaMap(att?.section_meta);
  const percent = att?.score_mode === 'PERCENT';

  const sections = [];
  for (const row of results) {
    let sec = sections.find((s) => s.sectionOrd === row.section_ord);
    if (!sec) {
      sec = {
        sectionOrd: row.section_ord,
        sectionType: meta.get(row.section_ord)?.label || row.section_type,
        sectionNote: meta.get(row.section_ord)?.note || null,
        passageTitle: row.passage_title,
        passageText: row.passage_text,
        writingPrompt: row.writing_prompt,
        scorePerQuestion: row.score_per_question,
        questions: [],
      };
      sections.push(sec);
    }
    const type = pack.typeOf(row.question_type);
    const q = {
      ord: row.ord,
      questionId: row.question_id,
      questionType: row.question_type,
      typeName: type.name,
      inputWidget: type.widget,
      many: isManyShape(type),   // 多选题：页面给方框、能选几个
      needsAi: type.needsAi,
      // 这道题在本卷值几分（§6.4.7：分值由模板给、记在 attempt_questions 上）。
      // 报告页要按题加总"客观题满分""主观题满分"，不能再写死"作文 30 分"。
      points: row.score_per_question,
      percent,   // 不设分值的卷：每题记 1，页面不写"几分"，只写对错和得分率
      stem: row.stem,
      options: row.options ? JSON.parse(row.options) : null,
      // 题干里的 ![key] 要换成图，所以把资源一并带过去。alt 也要给：
      // 它要落到 <img alt> 上（G1），读屏和图裂时都靠它。
      assets: assetRows.get(row.question_id) || [],
      // 作答控件要知道这道题有几个空、每个空是什么形态。标准答案不在这里给——
      // 那是判分完之后（withCorrect）才能看的东西。
      items: (itemRows.get(row.question_id) || []).map((it) => ({
        ord: it.item_ord, kind: it.item_kind, weight: it.weight,
        groupKey: it.group_key ?? null,
      })),
    };
    if (withAnswers) q.userAnswer = row.user_answer ?? null;
    if (withCorrect) {
      q.correctAnswer = row.correct_answer;
      q.explanation = row.answer_explanation;
      q.isCorrect = row.is_correct;
      q.score = row.score;
      q.scoreRate = row.score_rate;
      q.itemResults = row.item_results ? JSON.parse(row.item_results) : null;
      // 逐项的标准答案只在报告里给
      for (const it of q.items) {
        const src = (itemRows.get(row.question_id) || []).find((x) => x.item_ord === it.ord);
        it.answer = src ? src.answer : null;
        // "本题也接受：……"（P1-X3）
        try { it.altAnswers = src?.alt_answers ? JSON.parse(src.alt_answers) : []; } catch { it.altAnswers = []; }
      }
      // 按组的标准答案：候选池（"从这几个里任填 N 个"）、无序并列的空，各空没有自己的答案，
      // 只看 it.answer 的话答错了什么都不给（2026-10-07）。分组和判分是同一套（answer-key.js）。
      q.answerKey = answerKey({ answer: row.correct_answer }, itemRows.get(row.question_id) || [],
        { defaultStrategy: type.gradingStrategy }).groups;
      q.aiJudged = Boolean(row.ai_judged);
      q.aiComment = row.ai_comment;
    }
    sec.questions.push(q);
  }
  return sections;
}

/**
 * 交卷时把每题的作答和得分写下来。几十道并成一句（json_each）：自己组卷之后一张卷可以有 150 题，一题一句的话
 * 光拼语句就要吃掉免费档大半的 CPU 时间。按字数分批，长作文多的卷也不会撑破一个参数的上限（2 MB）。
 */
function answerWrites(db, attemptId, rows, guard) {
  const chunks = [];
  let size = Infinity;
  for (const row of rows) {
    const n = JSON.stringify(row).length;
    if (size + n > 300000) { chunks.push([]); size = 0; }
    chunks[chunks.length - 1].push(row);
    size += n;
  }
  return chunks.map((chunk) => db.prepare(
    `INSERT INTO answer_records
       (attempt_id, question_id, user_answer, is_correct, score, score_rate, item_results, answered_at)
     SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
            json_extract(value, '$[4]'), json_extract(value, '$[5]'), datetime('now') FROM json_each(?) WHERE ${guard.sql}
     ON CONFLICT(attempt_id, question_id) DO UPDATE SET
       user_answer = excluded.user_answer,
       is_correct = excluded.is_correct, score = excluded.score,
       score_rate = excluded.score_rate, item_results = excluded.item_results`
  ).bind(attemptId, JSON.stringify(chunk), ...guard.binds));
}

// 判分并落库。
// 几个交卷请求同时到时只有一个真正落库（守卫见 lib/write-guard.js），其余的返回 { landed: false }，
// 调用方当"已经交过了"处理。
async function submitAttempt(db, attempt, { auto = false }) {
  const guard = attemptOpenGuard(attempt.attempt_id);
  // 能力包一次读好往下传：这一段要对整卷逐题判分，每题读一次库就是 51 次往返。
  const pack = await loadPackByCourse(db, attempt.course_code);
  const { results: rows } = await db.prepare(
    `SELECT aq.ord, aq.section_ord, aq.score_per_question, q.question_id, q.question_type, q.answer,
            s.type AS section_type, r.user_answer
       FROM attempt_questions aq
       JOIN questions q ON q.question_id = aq.question_id
       JOIN sections s ON s.section_id = aq.section_id
       LEFT JOIN answer_records r ON r.attempt_id = aq.attempt_id AND r.question_id = aq.question_id
      WHERE aq.attempt_id = ? ORDER BY aq.ord`
  ).bind(attempt.attempt_id).all();

  // 得分单元一次读好：一题多空、采分点都在这张表里，逐题读就是 51 次往返。
  const itemRows = await loadItemRows(db, rows.map((r) => r.question_id));

  const meta = sectionMetaMap(attempt.section_meta);
  const bySection = new Map();
  const writes = [];
  const answers = [];
  const graded = new Map();
  let objective = 0;
  let pendingAi = 0;
  let pendingManual = 0;
  let unreviewed = 0;

  for (const row of rows) {
    // 判一次，后面掌握度、错题本都复用这一次的结果。原来这三处各调一次，
    // 同一道题判三遍——多空题以后还要带着得分单元判，那就是三倍的活。
    const g = gradeQuestion(pack, row, row.user_answer, row.score_per_question,
      { items: itemRows.get(row.question_id) || [] });
    graded.set(row.question_id, g);
    if (g.score !== null) objective += g.score;
    // 蓝本这里写死 === 'essay'。改读题型声明：哪些题型要 AI 判分由学科自己说了算，
    // 生化的名词解释和问答都要 AI，而它们不叫 essay。
    if (pack.typeOf(row.question_type).needsAi) pendingAi++;
    else if (g.pendingManual) pendingManual++;
    else if (g.needsAiReview) unreviewed++;

    // 答案连同分数一起写回判分时读到的那份：判分和落库之间要是有一次保存插了进来，
    // 记录里会是新答案、分数却是按旧答案判的——报告上"你的答案"对、分数是错的。
    answers.push([row.question_id, row.user_answer ?? null, g.isCorrect, g.score, g.scoreRate,
      g.itemResults ? JSON.stringify(g.itemResults) : null]);

    let sec = bySection.get(row.section_ord);
    if (!sec) {
      sec = {
        sectionOrd: row.section_ord, sectionType: meta.get(row.section_ord)?.label || row.section_type,
        score: 0, maxScore: 0, correct: 0, total: 0, pendingAi: 0,
      };
      bySection.set(row.section_ord, sec);
    }
    sec.total++;
    sec.maxScore += row.score_per_question;
    if (g.score !== null) sec.score += g.score;
    if (g.isCorrect === 1) sec.correct++;
    if (g.isCorrect === null) sec.pendingAi++;
  }

  writes.push(...answerWrites(db, attempt.attempt_id, answers, guard));

  const sectionScores = [...bySection.values()].sort((a, b) => a.sectionOrd - b.sectionOrd);
  objective = Math.round(objective * 100) / 100;

  // 改状态这一句让守卫失效，必须排在 batch 最后（见 lib/write-guard.js），这里先备好
  const finalize = (
    db.prepare(
      `UPDATE attempts SET status = '已交卷', submitted_at = datetime('now'),
              duration_seconds = CAST(strftime('%s','now') - strftime('%s', started_at) AS INTEGER),
              objective_score = ?, total_score = ?, section_scores = ?, pending_ai = ?,
              pending_manual = ?
        WHERE attempt_id = ? AND status = '进行中'`
    ).bind(objective, objective, JSON.stringify(sectionScores), pendingAi, pendingManual,
           attempt.attempt_id)
  );

  // 掌握度与练习共用一套推进逻辑：按题号顺序逐题推进，连对次数才算得准。
  // 原来那条聚合 SQL 只累计对错次数，连对次数一直留 0，M4 的加权抽题要用它。
  const ruleGraded = rows.filter((r) => !pack.typeOf(r.question_type).needsAi);
  if (ruleGraded.length) {
    // 题号整个当一个参数传：D1 一句最多 100 个参数，自己组的卷可以有 150 题
    const { results: tagRows } = await db.prepare(
      `SELECT question_id, tag_id FROM question_knowledge_points
        WHERE question_id IN (SELECT value FROM json_each(?))`
    ).bind(JSON.stringify(ruleGraded.map((r) => r.question_id))).all();
    const byQuestion = new Map();
    for (const t of tagRows) {
      if (!byQuestion.has(t.question_id)) byQuestion.set(t.question_id, []);
      byQuestion.get(t.question_id).push(t.tag_id);
    }
    const entries = ruleGraded
      .map((r) => ({
        tagIds: byQuestion.get(r.question_id) || [],
        isCorrect: graded.get(r.question_id).isCorrect,
      }))
      .filter((e) => e.tagIds.length && e.isCorrect !== null);
    writes.push(...(await masteryWrites(db, attempt.user_id, attempt.course_code, entries, guard)));

    // 错题本：判分时就落库，不等 AI（PRD §10.3 的主链路不依赖 AI）
    const wbEntries = ruleGraded
      .filter((r) => graded.get(r.question_id).isCorrect !== null)
      .map((r) => ({ questionId: r.question_id, isCorrect: graded.get(r.question_id).isCorrect }));
    writes.push(...(await wrongbookWrites(db, attempt.user_id, attempt.course_code, wbEntries, {
      attemptId: attempt.attempt_id, source: 'EXAM', guard,
    })));
  }

  writes.push(finalize);
  const landed = lastWriteLanded(await db.batch(writes));
  return { landed, objectiveScore: objective, sectionScores, pendingAi, unreviewed, auto };
}

// ---- 组卷 ----
//
// 三种卷子（2026-12-24 改版，用户："直接在题库里面选题……也可以按照卷子来选，也可以不按照卷子来选……分值变成选填"）：
//   TEMPLATE 按真题结构：后台配的组卷模板（lib/paper.js）。不带 mode 就是它——改版之前的页面、线上实测都这么调；
//   FREE     自己组卷：从全部题或挑几份资料里，按题型各抽几道；什么都不填就按比例抽 30 道（lib/free-paper.js）；
//   PAPER    老师出好存下来的卷子（lib/papers.js）。
const PAPER_KINDS = ['TEMPLATE', 'FREE', 'PAPER'];

// 组卷页要的东西一次给全：每类题有多少、在哪几份资料里；老师出的卷子；按真题结构组不组得出来。
examRouter.get('/exams/options', async (c) => {
  const me = c.get('user');
  const db = c.env.DB;
  const courseCode = c.get('courseCode');
  const pack = await loadPackByCourse(db, courseCode);
  const course = await db.prepare('SELECT * FROM courses WHERE course_code = ?').bind(courseCode).first();
  const groups = await questionGroups(db, pack, courseCode);
  const { results: exams } = await db.prepare(
    `SELECT exam_id, COALESCE(label, title) AS label FROM exams WHERE course_code = ? AND status = '已发布' ORDER BY order_key DESC, exam_id`
  ).bind(courseCode).all();
  const inExam = (id) => groups.reduce((n, g) => n + (g.byExam[id]?.questions || 0), 0);
  // 最近一次模考没交卷：页面最上面给「接着考」。只看最近一次——更早没交的在历史记录里，不天天提醒
  const latest = await db.prepare(
    `SELECT attempt_id, status, paper_title, started_at, time_limit_minutes,
            CAST(strftime('%s','now') - strftime('%s', started_at) AS INTEGER) AS elapsed,
            (SELECT COUNT(*) FROM attempt_questions aq WHERE aq.attempt_id = attempts.attempt_id) AS questions,
            (SELECT COUNT(*) FROM answer_records r WHERE r.attempt_id = attempts.attempt_id AND COALESCE(r.user_answer, '') <> '') AS answered
       FROM attempts WHERE user_id = ? AND course_code = ? AND mode = 'EXAM' ORDER BY started_at DESC, rowid DESC LIMIT 1`
  ).bind(me.id, courseCode).first();
  const open = latest?.status === '进行中' && (!latest.time_limit_minutes || latest.elapsed < latest.time_limit_minutes * 60) ? latest : null;
  const ready = (await examReadiness(db, { courseCode }))[0];
  return c.json({
    course: { courseCode, name: course.course_name, timeLimitMinutes: course.time_limit_minutes, totalScore: course.total_score },
    exams: exams.map((e) => ({ examId: e.exam_id, label: e.label, questions: inExam(e.exam_id) })).filter((e) => e.questions > 0),
    groups: publicGroups(groups),
    limits: PAPER_LIMITS,
    papers: await papersForLearner(db, courseCode, me.id),
    open: open ? { attemptId: open.attempt_id, title: open.paper_title, startedAt: open.started_at,
      questions: open.questions, answered: open.answered } : null,
    // 没配模板的课程没有这一项，页面就不出「按真题结构」
    template: ready?.templateItems ? {
      ready: ready.ready, problem: ready.problem, scoreMode: ready.scoreMode, totalScore: ready.templateTotal,
      timeLimitMinutes: course.time_limit_minutes,
      parts: ready.parts.map((p) => ({ label: p.label, required: p.required, ok: p.ok })),
    } : null,
    // 用不上的题（答案没核、没发布）只告诉管理员：学员看了也做不了什么
    unusable: isAdmin(me) ? { ...(await unusableCounts(db, courseCode)), nextPending: shapeNextPending(await nextPendingStmt(db, courseCode).first()) } : null,
  });
});

/** 自己组卷：body 里的条件 → 卷面。条件写错、题不够都抛 paperError，调用方回 422。 */
async function planFree(db, pack, { courseCode, userId, difficulty, recentAvoid, body }) {
  const examIds = parseExamIds(body.examIds);
  const all = await questionGroups(db, pack, courseCode);
  const groups = scopeGroups(all, examIds);
  if (!groups.length) {
    throw paperError('insufficient_questions', examIds ? '选的这几份资料里没有能考的题，换几份试试' : '这门课还没有能考的题');
  }
  const { scoreMode, scores } = parseScores(body.scores);
  let wants;
  if (body.types !== undefined && body.types !== null) wants = parseWants(body.types, groups);
  else {
    const total = body.total === undefined || body.total === null || body.total === '' ? PAPER_LIMITS.defaultTotal : Number(body.total);
    if (!Number.isInteger(total) || total < 1 || total > PAPER_LIMITS.questions) {
      throw paperError('invalid_total', `题数要是 1–${PAPER_LIMITS.questions} 的整数`);
    }
    wants = allocate(groups, total);
  }
  // 人自己定了每种几道的，凑不够就说清差几道；照默认的比例来的（loose，或者只给了总数），题库里重复的题
  // 去掉之后少几道就少几道——人没说过要几道，不该拿这个报错拦他
  const drawn = await drawUnits(db, { courseCode, groups, wants, examIds, userId, recentAvoid, difficulty,
    strict: Array.isArray(body.types) && body.loose !== true });
  const { units } = await resolveUnits(db, pack, { courseCode, units: drawn.units });
  checkPaperSize(units);
  return { parts: partsOf(units, groups, { scoreMode, scores }), scoreMode, timeLimitMinutes: parseMinutes(body.timeLimitMinutes),
    warnings: drawn.warnings, knowledgePointCount: drawn.knowledgePointCount };
}

examRouter.post('/exams/generate', async (c) => {
  const me = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  // 课程码只取授权中间件验过的那个，不自己读 body（CR-H1，见 lib/access.js 的 courseCodeOf）
  const courseCode = c.get('courseCode');
  const difficulty = DIFFICULTIES.includes(body.difficulty) ? body.difficulty : '随机';
  if (!courseCode) return c.json({ error: 'invalid_request', message: '缺少 courseCode' }, 400);
  const kind = body.mode ?? 'TEMPLATE';
  if (!PAPER_KINDS.includes(kind)) return c.json({ error: 'invalid_request', message: 'mode 只认 TEMPLATE / FREE / PAPER' }, 400);

  const course = await c.env.DB.prepare('SELECT * FROM courses WHERE course_code = ?')
    .bind(courseCode).first();
  if (!course) return c.json({ error: 'not_found', message: '课程不存在' }, 404);

  const examPack = await loadPackByCourse(c.env.DB, courseCode);
  // 限流排在组卷之前：超限的请求连读题库都不必（CR-M1，见 lib/rate-limit.js）
  if (!isAdmin(me)) {
    const limited = await examRateLimited(c.env.DB, me.id, examPack.subjectId);
    if (limited) return c.json(limited, 429);
  }
  const recentAvoid = await packSettingInt(c.env.DB, examPack.subjectId, 'exam.recent_passage_avoid');

  let plan;
  try {
    if (kind === 'FREE') {
      plan = await planFree(c.env.DB, examPack, { courseCode, userId: me.id, difficulty, recentAvoid, body });
    } else if (kind === 'PAPER') {
      plan = await planSavedPaper(c.env.DB, examPack, { courseCode, paperId: String(body.paperId || ''), allowDraft: isAdmin(me) });
      plan.timeLimitMinutes = plan.paper.time_limit_minutes;
    } else {
      plan = await planPaper(c.env.DB, { courseCode, userId: me.id, difficulty, recentAvoid });
      plan.timeLimitMinutes = course.time_limit_minutes;
      plan.scoreMode = course.exam_score_mode === 'PERCENT' ? 'PERCENT' : 'SCORE';
    }
  } catch (e) {
    // 题库不够、模板配错，都是"这套卷组不出来"而不是"服务器坏了"。
    // 让它们各自带着错误码回 422：500 只会给管理员一句"服务器错误"，
    // 而这几种情况恰恰是他自己在后台改一下就能解决的。
    if (e.code === 'paper_not_found') return c.json({ error: e.code, message: e.message }, 404);
    if (e.paperError || ['insufficient_questions', 'unsupported_filter', 'bad_filter',
      'bad_template', 'score_mode_not_implemented'].includes(e.code)) {
      return c.json({ error: e.code, message: e.message }, 422);
    }
    throw e;
  }

  const attemptId = newId('att');
  const made = attemptWrites(c.env.DB, {
    attemptId, userId: me.id, courseCode, kind, scoreMode: plan.scoreMode, difficulty,
    paperId: plan.paper?.paper_id ?? null, title: plan.paper?.title ?? null,
    timeLimitMinutes: plan.timeLimitMinutes, parts: plan.parts,
  });
  await c.env.DB.batch(made.writes);

  return c.json({
    attemptId,
    courseCode,
    paperKind: kind,
    scoreMode: plan.scoreMode,
    title: plan.paper?.title ?? null,
    difficulty,
    timeLimitMinutes: plan.timeLimitMinutes,
    questionCount: made.questionCount,
    totalScore: made.totalScore,
    knowledgePointCount: plan.knowledgePointCount ?? null,
    sections: made.sections,
    warnings: plan.warnings,
  }, 201);
});

// ---- 取回作答（断点恢复） ----
examRouter.get('/attempts/:id', async (c) => {
  const me = c.get('user');
  const loaded = await loadAttempt(c.env.DB, c.req.param('id'), me.id);
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status);

  // 时间已到但还没交，先自动交卷再返回
  if (loaded.expired) await submitAttempt(c.env.DB, loaded.attempt, { auto: true });

  const fresh = await loadAttempt(c.env.DB, c.req.param('id'), me.id);
  const submitted = fresh.attempt.status !== '进行中';
  const sections = await loadPaper(c.env.DB, fresh.attempt.attempt_id, {
    withAnswers: true, withCorrect: submitted,
    pack: await loadPackByCourse(c.env.DB, fresh.attempt.course_code),
  });

  return c.json({
    attempt: {
      attemptId: fresh.attempt.attempt_id,
      courseCode: fresh.attempt.course_code,
      status: fresh.attempt.status,
      difficulty: fresh.attempt.difficulty,
      timeLimitMinutes: fresh.attempt.time_limit_minutes,
      elapsedSeconds: fresh.elapsed,
      paperTitle: fresh.attempt.paper_title,
      startedAt: fresh.attempt.started_at,
      submittedAt: fresh.attempt.submitted_at,
      remainingSeconds: fresh.remaining,
      autoSubmitted: loaded.expired,
    },
    sections,
  });
});

// ---- 增量保存 ----
examRouter.put('/attempts/:id/answers', async (c) => {
  const me = c.get('user');
  const loaded = await loadAttempt(c.env.DB, c.req.param('id'), me.id);
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status);

  if (loaded.attempt.status !== '进行中') {
    return c.json({ error: 'already_submitted', message: '本次作答已结束，不能再修改' }, 409);
  }
  if (loaded.expired) {
    await submitAttempt(c.env.DB, loaded.attempt, { auto: true });
    return c.json({ error: 'already_submitted', message: '考试时间已到，已自动交卷' }, 409);
  }

  const body = await c.req.json().catch(() => ({}));
  const { questionId } = body;
  if (!questionId) return c.json({ error: 'invalid_request', message: '缺少 questionId' }, 400);
  const bad = answerInputError(body.answer);
  if (bad) return c.json(bad, 400);

  const belongs = await c.env.DB.prepare(
    'SELECT 1 AS ok FROM attempt_questions WHERE attempt_id = ? AND question_id = ?'
  ).bind(loaded.attempt.attempt_id, questionId).first();
  if (!belongs) return c.json({ error: 'not_found', message: '这道题不在本卷中' }, 404);

  // 上面读到"进行中"之后可能有人交了卷：写入自己再判一次（lib/write-guard.js），没写进去就是交过了
  const guard = attemptOpenGuard(loaded.attempt.attempt_id);
  const res = await c.env.DB.prepare(
    `INSERT INTO answer_records (attempt_id, question_id, user_answer, answered_at)
     SELECT ?, ?, ?, datetime('now') WHERE ${guard.sql}
     ON CONFLICT(attempt_id, question_id) DO UPDATE SET
       user_answer = excluded.user_answer, answered_at = excluded.answered_at`
  ).bind(loaded.attempt.attempt_id, questionId, body.answer ?? null, ...guard.binds).run();
  if (!lastWriteLanded([res])) {
    return c.json({ error: 'already_submitted', message: '本次作答已结束，不能再修改' }, 409);
  }

  return c.json({ ok: true, remainingSeconds: loaded.remaining });
});

// ---- 交卷 ----
examRouter.post('/attempts/:id/submit', async (c) => {
  const me = c.get('user');
  const loaded = await loadAttempt(c.env.DB, c.req.param('id'), me.id);
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status);
  if (loaded.attempt.status !== '进行中') {
    return c.json({ error: 'already_submitted', message: '本次作答已交卷' }, 409);
  }
  const { landed, ...result } = await submitAttempt(c.env.DB, loaded.attempt, { auto: false });
  // 同时到的另一个交卷请求先落了库（lib/write-guard.js）：这一次什么也没写
  if (!landed) return c.json({ error: 'already_submitted', message: '本次作答已交卷' }, 409);
  return c.json({ ok: true, ...result });
});

// ---- 成绩报告 ----
examRouter.get('/attempts/:id/report', async (c) => {
  const me = c.get('user');
  const loaded = await loadAttempt(c.env.DB, c.req.param('id'), me.id);
  if (loaded.error) return c.json({ error: loaded.error }, loaded.status);
  if (loaded.attempt.status === '进行中') {
    if (!loaded.expired) return c.json({ error: 'not_submitted', message: '尚未交卷' }, 409);
    await submitAttempt(c.env.DB, loaded.attempt, { auto: true });
  }

  const a = (await loadAttempt(c.env.DB, c.req.param('id'), me.id)).attempt;
  const sections = await loadPaper(c.env.DB, a.attempt_id, {
    withAnswers: true, withCorrect: true, pack: await loadPackByCourse(c.env.DB, a.course_code),
  });

  // 与历史平均比：只看已交卷的模考。比的是得分率——有按分值的卷、有按百分比的卷，题数也不一样，分数加不到一起
  const hist = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n, AVG(objective_score) AS avg_objective, AVG(${examRateSql('attempts')}) AS avg_rate
       FROM attempts
      WHERE user_id = ? AND course_code = ? AND mode = 'EXAM' AND status = '已交卷'`
  ).bind(me.id, a.course_code).first();

  const { results: byTag } = await c.env.DB.prepare(
    `SELECT k.name,
            SUM(CASE WHEN r.is_correct = 1 THEN 1 ELSE 0 END) AS correct,
            COUNT(*) AS total
       FROM answer_records r
       JOIN question_knowledge_points x ON x.question_id = r.question_id
       JOIN knowledge_points k ON k.tag_id = x.tag_id
      WHERE r.attempt_id = ? AND r.is_correct IS NOT NULL
      GROUP BY k.name ORDER BY (correct * 1.0 / total), k.name`
  ).bind(a.attempt_id).all();

  return c.json({
    attempt: {
      attemptId: a.attempt_id,
      courseCode: a.course_code,
      difficulty: a.difficulty,
      paperKind: a.paper_kind || 'TEMPLATE',
      scoreMode: a.score_mode || 'SCORE',
      paperId: a.paper_id,
      paperTitle: a.paper_title,
      status: a.status,
      startedAt: a.started_at,
      submittedAt: a.submitted_at,
      durationSeconds: a.duration_seconds,
      objectiveScore: a.objective_score,
      totalScore: a.total_score,
      pendingAi: a.pending_ai,
    },
    sectionScores: a.section_scores ? JSON.parse(a.section_scores) : [],
    history: { attempts: hist?.n || 0, avgObjective: hist?.avg_objective ?? null, avgRate: hist?.avg_rate ?? null },
    knowledgePoints: byTag,
    sections,
  });
});

// ---- 历史记录 ----
examRouter.get('/history', async (c) => {
  const me = c.get('user');
  // 跨学科聚合：只能过滤行，不能整个接口 403。
  // 少了这层过滤，学科授权被撤销之后，历史记录里那几次模考照样列出来。
  const acc = accessibleCourseFilter(me, 'attempts');
  // max_score：这张卷的满分，从实际上卷的题现加（§6.4.7）。历史页以前写死"/ 70"（英语客观题满分），
  // 生化一张卷客观题 50 分、总分 100，照那个分母显示全错。
  const { results } = await c.env.DB.prepare(
    `SELECT attempt_id, course_code, mode, status, difficulty, started_at, submitted_at,
            duration_seconds, objective_score, total_score, pending_ai, paper_kind, score_mode, paper_title,
            (SELECT COALESCE(SUM(aq.score_per_question), 0) FROM attempt_questions aq
              WHERE aq.attempt_id = attempts.attempt_id) AS max_score,
            CASE WHEN mode = 'EXAM' THEN ${examRateSql('attempts')} END AS rate
       FROM attempts WHERE user_id = ? AND ${acc.sql} ORDER BY started_at DESC, rowid DESC LIMIT 50`
  ).bind(me.id, ...acc.binds).all();
  return c.json({ attempts: results });
});
