import { Hono } from 'hono';
import { requireAuth } from '../lib/auth.js';
import { requireCourseAccess, optionalCourseAccess, requireAttemptAccess, accessibleCourseFilter } from '../lib/access.js';
import { masteryTier } from '../lib/mastery.js';
import { gradeEssay, gradeScorePoints, withPointReasons, analyzeWrong, assessAbility } from '../lib/tutor.js';
import { gradeQuestion } from '../lib/grade.js';
import { loadItemRows } from '../lib/question-items.js';
import { answerKey, answerText } from '../lib/answer-key.js';
import { sectionScoresFromDb, examRateSql, rateOfSections } from '../lib/section-scores.js';
import { budgetStatus } from '../lib/ai-budget.js';
import { loadAssetRows } from '../lib/stem-assets.js';
import { mapLimit } from '../lib/ai.js';
import { wrongItemVisibleSql } from '../lib/pickable.js';
import { loadPackByCourse, loadPacksForCourses, aiGradedTypes, typeInClause } from '../lib/subject-pack.js';

// 错题分析的并发上限。20 条分四批约 15 秒，既压住总时长，
// 也不至于把供应商的速率限制打爆。
const WRONG_ANALYZE_CONCURRENCY = 5;

// 采分点式主观题批改的并发上限。一张生化卷 9 道，3 路约 3 轮、十几秒；
// 和错题分析是先后跑的，同时在外的请求不超过 5 个（Workers 同时只开 6 个连接）。
const SUBJECTIVE_CONCURRENCY = 3;
// 一次调用最多批几道主观题（作文 + 名词解释、问答），剩下的页面接着调
const SUBJECTIVE_PER_RUN = 12;
const WRONG_PER_RUN = 20;

export const studyRouter = new Hono();
studyRouter.use('/wrongbook/*', requireAuth);
studyRouter.use('/wrongbook', requireAuth);
studyRouter.use('/assessment', requireAuth);
studyRouter.use('/ai/*', requireAuth);

// 学科访问控制（N2，见 lib/access.js 顶部注释）。
// /wrongbook/filters 是跨学科聚合，不挂 403 类中间件，在 handler 里过滤行。
// 错题本列表是唯一允许不带课程码的 A 类接口：不带时跨学科聚合、在 handler 里按授权滤行
studyRouter.use('/wrongbook', optionalCourseAccess);
studyRouter.use('/assessment', requireCourseAccess);
studyRouter.use('/ai/assessment', requireCourseAccess);
studyRouter.use('/ai/attempts/:id/*', requireAttemptAccess);

// 近期权重：越靠后的一次占比越高（PRD §7.5）
const DECAY = [0.35, 0.25, 0.20, 0.12, 0.08];

// ---------------- 错题本 ----------------

studyRouter.get('/wrongbook', async (c) => {
  const me = c.get('user');
  const courseCode = c.req.query('courseCode') || null;
  const sectionType = c.req.query('sectionType') || null;
  const tagName = c.req.query('knowledgePoint') || null;
  const includeCorrected = c.req.query('includeCorrected') === '1';
  const limit = Math.min(Number(c.req.query('limit')) || 50, 200);
  const offset = Number(c.req.query('offset')) || 0;

  // 不带 courseCode 时这是跨学科聚合（C 类），要和 /wrongbook/filters 一样按授权滤行。
  // 第一版漏了这一处：撤销授权后，带课程码请求是 403，不带课程码却把那个学科的错题
  // 连同题干、答案、解析原样列出来（CR-H1 评估时本地复现）。带课程码时中间件已经拦过，
  // 这条过滤恒真，所以不分支——两套 SQL 分支是"其中一套悄悄写错了也没人知道"的温床。
  const acc = accessibleCourseFilter(me, 'w');
  // 停用的题不再显示、不计入错题数（CR-H4）
  const conds = ['w.user_id = ?', acc.sql, wrongItemVisibleSql('w')];
  const binds = [me.id, ...acc.binds];
  if (courseCode) { conds.push('w.course_code = ?'); binds.push(courseCode); }
  if (sectionType) { conds.push('q.section_type = ?'); binds.push(sectionType); }
  if (!includeCorrected) conds.push('w.corrected = 0');
  if (tagName) {
    conds.push(`EXISTS (SELECT 1 FROM question_knowledge_points x
                        JOIN knowledge_points k ON k.tag_id = x.tag_id
                        WHERE x.question_id = w.question_id AND k.name = ?)`);
    binds.push(tagName);
  }

  const where = conds.join(' AND ');
  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM wrong_items w JOIN questions q ON q.question_id = w.question_id
      WHERE ${where}`
  ).bind(...binds).first();

  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.question_id, w.course_code, w.source, w.wrong_count, w.streak_correct,
            w.error_analysis, w.memory_point, w.ai_status, w.corrected, w.updated_at,
            q.section_type, q.question_type, q.stem, q.options, q.answer, q.answer_explanation,
            (SELECT group_concat(k.name, '||') FROM question_knowledge_points x
               JOIN knowledge_points k ON k.tag_id = x.tag_id
              WHERE x.question_id = w.question_id) AS tag_names,
            (SELECT r.user_answer FROM answer_records r
              WHERE r.question_id = w.question_id AND r.attempt_id = w.last_attempt_id) AS last_answer,
            (SELECT r.item_results FROM answer_records r
              WHERE r.question_id = w.question_id AND r.attempt_id = w.last_attempt_id) AS last_item_results
       FROM wrong_items w JOIN questions q ON q.question_id = w.question_id
      WHERE ${where}
      ORDER BY w.updated_at DESC
      LIMIT ? OFFSET ?`
  ).bind(...binds, limit, offset).all();

  // 多空题的答案逐空存在得分单元里（questions.answer 是空的），作答是 {"序号":"答案"}。
  // 以前原样给前端：「正确答案」一栏空着，「你的答案」是一串代码（2026-10-07）。
  // 归组要用题型的默认判分策略，跟判分走同一套（answer-key.js 顶部注释），能力包按课程读、每门课读一次。
  const itemsBy = await loadItemRows(c.env.DB, results.map((r) => r.question_id));
  // 能力包读不出来只影响"候选池、无序并列的空怎么合成一组"这一点显示，不该让整个错题本打不开
  let packs = new Map();
  try { packs = await loadPacksForCourses(c.env.DB, results.map((r) => r.course_code)); } catch { /* 见上 */ }
  const strategyOf = (r) => {
    try { return packs.get(r.course_code).typeOf(r.question_type).gradingStrategy; } catch { return null; }
  };

  return c.json({
    total: total?.n || 0,
    items: results.map((r) => ({
      id: r.id,
      questionId: r.question_id,
      courseCode: r.course_code,
      source: r.source === 'PRACTICE' ? '练习' : '模考',
      sectionType: r.section_type,
      questionType: r.question_type,
      stem: r.stem,
      options: r.options ? JSON.parse(r.options) : null,
      correctAnswer: r.answer,
      lastAnswer: r.last_answer,
      // 人话版本：多空题逐空写、候选池写明可填哪几个；单答案题就是原文
      answerKeyText: answerKey(r, itemsBy.get(r.question_id) || [], { defaultStrategy: strategyOf(r) }).text,
      lastAnswerText: answerText(r.last_answer, itemsBy.get(r.question_id) || [], r.last_item_results),
      explanation: r.answer_explanation,
      knowledgePoints: r.tag_names ? r.tag_names.split('||') : [],
      wrongCount: r.wrong_count,
      streakCorrect: r.streak_correct,
      corrected: Boolean(r.corrected),
      errorAnalysis: r.error_analysis,
      memoryPoint: r.memory_point,
      aiStatus: r.ai_status,
      updatedAt: r.updated_at,
    })),
  });
});

// 错题本的筛选项：只列出真正有错题的题型与考点，避免选了个空条件
studyRouter.get('/wrongbook/filters', async (c) => {
  const me = c.get('user');
  // 跨学科聚合：筛选项是从错题里汇总出来的，不过滤的话，
  // 学科被撤销之后它的题型和考点仍然出现在筛选下拉里——等于告诉学员那边还有东西。
  const acc = accessibleCourseFilter(me, 'w');
  const { results: types } = await c.env.DB.prepare(
    `SELECT q.section_type, COUNT(*) AS n
       FROM wrong_items w JOIN questions q ON q.question_id = w.question_id
      WHERE w.user_id = ? AND w.corrected = 0 AND ${acc.sql} AND ${wrongItemVisibleSql('w')}
      GROUP BY q.section_type ORDER BY n DESC`
  ).bind(me.id, ...acc.binds).all();
  const { results: tags } = await c.env.DB.prepare(
    `SELECT k.name, COUNT(*) AS n
       FROM wrong_items w
       JOIN question_knowledge_points x ON x.question_id = w.question_id
       JOIN knowledge_points k ON k.tag_id = x.tag_id
      WHERE w.user_id = ? AND w.corrected = 0 AND ${acc.sql} AND ${wrongItemVisibleSql('w')}
      GROUP BY k.name ORDER BY n DESC`
  ).bind(me.id, ...acc.binds).all();
  return c.json({ sectionTypes: types, knowledgePoints: tags });
});

// ---------------- AI 任务 ----------------

// ---------------- 错题分析（共用） ----------------
//
// 模考报告页、练习小结页、错题本里单独一道，三处都走这一段（学-1，2026-10-07；以前只在模考的 run 里）。
// 跑哪几条由调用方给 WHERE（where / binds）；只跑还没分析过的（已生成的跳过，不花钱）。
// 作答取这道题最后一次做错的那一份（last_attempt_id）——和错题本显示的「你的答案」是同一份；
// 同一道题再错时 wrongbookWrites 把状态标回「待生成」（学-2），这里就会按新的作答重写。
async function analyzeWrongRows(c, pack, where, binds) {
  const out = { done: 0, failed: 0 };
  // 每月 AI 花费到上限只暂停错题分析，批改不停（用户 2026-11-07 定，lib/ai-budget.js）
  const budget = await budgetStatus(c.env.DB);
  if (budget.over) {
    return { ...out, paused: true, message: `本月 AI 花费已到上限（${budget.budget} 元），错题分析暂停，等管理员提高上限后再生成` };
  }
  const { results: pending } = await c.env.DB.prepare(
    `SELECT w.id, w.question_id, q.question_type, q.stem, q.options, q.answer, s.passage_text,
            r.user_answer, r.item_results,
            (SELECT group_concat(k.name, '||') FROM question_knowledge_points x
               JOIN knowledge_points k ON k.tag_id = x.tag_id
              WHERE x.question_id = w.question_id) AS tag_names
       FROM wrong_items w
       JOIN questions q ON q.question_id = w.question_id
       JOIN sections s ON s.section_id = q.section_id
       LEFT JOIN answer_records r ON r.question_id = w.question_id AND r.attempt_id = w.last_attempt_id
      WHERE ${where} AND w.ai_status != '已生成'
        AND ${wrongItemVisibleSql('w')}
      LIMIT ${WRONG_PER_RUN + 1}`
  ).bind(...binds).all();
  // 多取一条只为知道后面还有没有：没有这一句，错了三十道的卷只分析前 20 道，剩下的没有人说
  if (pending.length > WRONG_PER_RUN) { pending.length = WRONG_PER_RUN; out.remaining = 1; }

  // 题目资源一次读好：喂 AI 前要把 ![key] 换成 [图：alt]，逐题读库就是 20 次往返。
  const assetsByQuestion = await loadAssetRows(c.env.DB, pending.map((w) => w.question_id));
  // 得分单元同理一次读好：多空题的正确答案在这里，questions.answer 是空的。以前喂给模型的
  // 「正确答案：」是空的、「学生答案：」是 {"1":…}——模型只能自己猜答案再写分析（2026-10-07）。
  const itemsByQuestion = await loadItemRows(c.env.DB, pending.map((w) => w.question_id));

  // 并发跑，不要串行。真实服务商一次调用 3-4 秒，20 条串下来 80 秒以上，
  // 客户端早就超时了——线上实测就是这么失败的，而本地替身瞬间返回，看不出来。
  await mapLimit(pending, WRONG_ANALYZE_CONCURRENCY, async (w) => {
    try {
      const res = await analyzeWrong(c.env, pack, {
        assets: assetsByQuestion.get(w.question_id) || [],
        stem: w.stem,
        options: w.options ? JSON.parse(w.options) : null,
        // 逐空写、标出错的是哪一空（判分结果是现成的，省得模型自己重判——它不认得"C"就是"碳"那条别名）
        userAnswer: answerText(w.user_answer, itemsByQuestion.get(w.question_id) || [], w.item_results),
        correctAnswer: answerKey(w, itemsByQuestion.get(w.question_id) || [], {
          defaultStrategy: (() => { try { return pack.typeOf(w.question_type).gradingStrategy; } catch { return null; } })(),
        }).text,
        knowledgePoints: w.tag_names ? w.tag_names.split('||') : [],
        passage: w.passage_text,
      });
      await c.env.DB.prepare(
        `UPDATE wrong_items SET error_analysis = ?, memory_point = ?, ai_status = '已生成',
                updated_at = datetime('now') WHERE id = ?`
      ).bind(res.errorReason, res.memoryPoint, w.id).run();
      out.done++;
    } catch {
      await c.env.DB.prepare(
        `UPDATE wrong_items SET ai_status = '待重试' WHERE id = ?`
      ).bind(w.id).run();
      out.failed++;
    }
  });

  return out;
}

// 错题本里单独一道（学-1）：练习没结束就离开、上次分析失败（待重试）、再错之后旧分析待更新，都从这里补。
// 学科授权和错题本列表同一个判据（accessibleCourseFilter）：授权撤了、过期了，这道题就"不存在"。
studyRouter.post('/wrongbook/:id/analyze', async (c) => {
  const me = c.get('user');
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'invalid_id' }, 400);
  const acc = accessibleCourseFilter(me, 'w');
  const row = await c.env.DB.prepare(
    `SELECT w.id, w.course_code, w.ai_status FROM wrong_items w
      WHERE w.id = ? AND w.user_id = ? AND ${acc.sql} AND ${wrongItemVisibleSql('w')}`
  ).bind(id, me.id, ...acc.binds).first();
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (row.ai_status === '已生成') return c.json({ ok: true, status: 'already', done: 0, failed: 0 });
  const pack = await loadPackByCourse(c.env.DB, row.course_code);
  const r = await analyzeWrongRows(c, pack, 'w.id = ? AND w.user_id = ?', [id, me.id]);
  if (r.paused) return c.json({ error: 'budget_paused', message: r.message }, 409);
  const after = await c.env.DB.prepare(
    'SELECT error_analysis, memory_point, ai_status FROM wrong_items WHERE id = ?'
  ).bind(id).first();
  const item = { errorAnalysis: after?.error_analysis ?? null, memoryPoint: after?.memory_point ?? null, aiStatus: after?.ai_status };
  if (r.failed) {
    return c.json({ error: 'ai_failed', message: 'AI 这次没生成出来，稍后再点一次', ...r, item }, 502);
  }
  return c.json({ ok: true, status: 'generated', ...r, item });
});

// 给一次模考补上 AI 结果：作文评分 + 错题分析；练习只做错题分析（学-1）。
// 交卷时不做这件事，是为了让客观题成绩先出来（PRD §5.5.3）。
studyRouter.post('/ai/attempts/:id/run', async (c) => {
  const me = c.get('user');
  const attemptId = c.req.param('id');
  const a = await c.env.DB.prepare('SELECT * FROM attempts WHERE attempt_id = ?')
    .bind(attemptId).first();
  if (!a) return c.json({ error: 'not_found' }, 404);
  if (a.user_id !== me.id) return c.json({ error: 'forbidden' }, 403);
  if (a.status === '进行中') return c.json({ error: 'not_submitted', message: '尚未交卷' }, 409);

  const result = { essay: null, subjective: null, wrongItems: { done: 0, failed: 0 } };
  // 哪些题型要 AI 判分由学科声明。蓝本写死 = 'essay'，生化的名词解释和问答也要
  // AI 判，而它们不叫 essay——写死的话那些题永远等不到批改，状态一直停在"待判"，
  // 不报错，只是分数少了一块。
  const pack = await loadPackByCourse(c.env.DB, a.course_code);
  // 练习（学-1，2026-10-07）：只做错题分析。练习里不调 AI 判分（主观题"练习不判分"），也没有总分、
  // 各部分得分可补——下面那些对练习都不成立，跑了只会往练习记录上写一份模考口径的分数。
  // 以前这个接口只有模考报告页会调，练习里做错的题永远没有分析，而生化学员主要做的就是练习。
  if (a.mode === 'PRACTICE') {
    const wrongItems = await analyzeWrongRows(c, pack, 'w.user_id = ? AND w.last_attempt_id = ?', [me.id, attemptId]);
    return c.json({ ok: true, mode: 'PRACTICE', essay: null, subjective: null, wrongItems });
  }
  const aiTypes = typeInClause(aiGradedTypes(pack), 'q');

  const { results: aiRows } = await c.env.DB.prepare(
    `SELECT aq.question_id, aq.score_per_question, q.question_type, q.answer, q.stem,
            s.writing_prompt, r.user_answer, r.ai_judged
       FROM attempt_questions aq
       JOIN questions q ON q.question_id = aq.question_id
       JOIN sections s ON s.section_id = aq.section_id
       LEFT JOIN answer_records r ON r.attempt_id = aq.attempt_id AND r.question_id = aq.question_id
      WHERE aq.attempt_id = ? AND ${aiTypes.sql}
      ORDER BY aq.ord`
  ).bind(attemptId, ...aiTypes.binds).all();

  // 按题型声明的判分策略分派。以前不分：要 AI 的题一律当英语作文按维度打分，生化的
  // 名词解释、问答（采分点式）当场抛 rubric_not_implemented，永远停在"待批改"。
  const strategyOf = (row) => pack.typeOf(row.question_type).gradingStrategy;
  const essays = aiRows.filter((row) => strategyOf(row) === 'AI_DIMENSION');
  const pointRows = aiRows.filter((row) => strategyOf(row) === 'AI_SCORE_POINTS');
  const unwired = aiRows.filter((row) => !['AI_DIMENSION', 'AI_SCORE_POINTS'].includes(strategyOf(row)));

  // 一次调用最多批 SUBJECTIVE_PER_RUN 道，剩下的在 remaining 里说清楚，页面接着调到批完：自己组卷之后一张卷
  // 可以有 30 道主观题，一口气批会撞上免费档一次调用的子请求上限，后面的全报错。真题结构的卷 9 道，一次就完。
  let quota = SUBJECTIVE_PER_RUN;
  let left = 0;

  // 1) 作文（维度加权）
  const essayTodo = essays.filter((e) => !e.ai_judged);
  if (essays.length && !essayTodo.length) result.essay = { status: 'already' };
  if (essayTodo.length) {
    const mine = essayTodo.slice(0, quota);
    quota -= mine.length;
    left += essayTodo.length - mine.length;
    // 作文的评分标准有自己的满分（英语 30 分）；这道题在本卷值几分由卷子说了算（§6.4.7）。
    // 真题结构的卷正好也是 30 分，原样落库；自己组的卷不设分值（每题 1）或者填了别的分值，要按比例折过去
    const full = Number(pack.rubric.essay.totalScore);
    const scoreOf = (e, total) => (Number(e.score_per_question) === full ? total
      : Math.round((total / full) * Number(e.score_per_question) * 100) / 100);
    const out = [];
    await mapLimit(mine, SUBJECTIVE_CONCURRENCY, async (e) => {
      if (!String(e.user_answer || '').trim()) {
        // 没写就是 0 分，不必花 AI 的钱
        await c.env.DB.prepare(
          `UPDATE answer_records SET is_correct = 0, score = 0, ai_judged = 1,
                  ai_score = 0, ai_comment = '未作答'
            WHERE attempt_id = ? AND question_id = ?`
        ).bind(attemptId, e.question_id).run();
        out.push({ status: 'blank', total: 0 });
        return;
      }
      try {
        const graded = await gradeEssay(c.env, pack, {
          prompt: e.writing_prompt || e.stem,
          essay: e.user_answer,
        });
        const score = scoreOf(e, graded.total);
        await c.env.DB.prepare(
          `UPDATE answer_records SET score = ?, ai_score = ?, ai_judged = 1, ai_comment = ?,
                  is_correct = NULL
            WHERE attempt_id = ? AND question_id = ?`
        ).bind(score, graded.total, JSON.stringify(graded), attemptId, e.question_id).run();
        out.push({ status: 'graded', total: score });
      } catch (err) {
        // 带上错误原文：ai_bad_shape 的信息里有模型实际返回的顶层键，
        // 是把"没读懂模型回复"这类问题查清楚的唯一线索。
        out.push({
          status: 'failed',
          error: err.code || String(err),
          detail: String(err.message || err).slice(0, 300),
        });
      }
    });
    // 几篇合成一个结果：有一篇没批出来就算没批完（下次点按钮只重试没批的那几篇）
    const failed = out.find((x) => x.status === 'failed');
    const graded = out.filter((x) => x.status === 'graded');
    result.essay = failed ? { ...failed, failedCount: out.filter((x) => x.status === 'failed').length }
      : graded.length ? { status: 'graded', total: Math.round(graded.reduce((n, x) => n + x.total, 0) * 100) / 100 }
        : { status: 'blank', total: 0 };
  }

  // 2) 采分点式主观题（名词解释、问答……）：逐题调模型判命中，再走唯一的判分循环算分
  if (pointRows.length || unwired.length) {
    const sub = {
      total: pointRows.length + unwired.length, graded: 0, blank: 0, already: 0, failed: 0, score: 0,
      failures: [],
    };
    // 别的 AI 策略（如 AI_LEVEL_BANDED）还没接批改：说出来，不让它悄悄停在"待批改"
    for (const row of unwired) {
      if (row.ai_judged) { sub.already++; continue; }
      sub.failed++;
      sub.failures.push({ questionId: row.question_id, error: 'grading_not_wired',
        detail: `判分策略 ${strategyOf(row)} 还没有接上 AI 批改` });
    }
    const all = pointRows.filter((row) => {
      if (row.ai_judged) { sub.already++; return false; }
      return true;
    });
    const todo = all.slice(0, quota);
    left += all.length - todo.length;
    const itemsBy = await loadItemRows(c.env.DB, todo.map((row) => row.question_id));
    const assetsBy = await loadAssetRows(c.env.DB, todo.map((row) => row.question_id));
    const writes = [];
    const markGraded = (row, g, aiComment) => c.env.DB.prepare(
      `UPDATE answer_records SET is_correct = ?, score = ?, score_rate = ?, item_results = ?,
              ai_judged = 1, ai_score = ?, ai_comment = ?
        WHERE attempt_id = ? AND question_id = ?`
    ).bind(g.isCorrect, g.score, g.scoreRate, g.itemResults ? JSON.stringify(g.itemResults) : null,
           g.score, aiComment, attemptId, row.question_id);

    // 并发跑，有上限：一张生化卷 9 道主观题，真实服务商一次 3-4 秒，串行要 30 秒以上。
    await mapLimit(todo, SUBJECTIVE_CONCURRENCY, async (row) => {
      // 没写就是 0 分，不必花 AI 的钱（同作文）
      if (!String(row.user_answer || '').trim()) {
        writes.push(markGraded(row, { isCorrect: 0, score: 0, scoreRate: 0, itemResults: null }, '未作答'));
        sub.blank++;
        return;
      }
      try {
        const items = itemsBy.get(row.question_id) || [];
        const ai = await gradeScorePoints(c.env, pack, {
          stem: row.stem, assets: assetsBy.get(row.question_id) || [], answer: row.user_answer,
          items, where: `题目 ${row.question_id}`,
        });
        const g = gradeQuestion(pack, row, row.user_answer, row.score_per_question, { items, aiResult: ai });
        const graded = { ...g, itemResults: withPointReasons(g.itemResults, ai.points) };
        writes.push(markGraded(row, graded, JSON.stringify({
          strategy: 'AI_SCORE_POINTS', points: ai.points, rubricVersion: pack.rubricVersion,
        })));
        sub.graded++;
        sub.score += g.score;
      } catch (err) {
        // 带上错误原文：ai_bad_shape 的信息里有模型实际回了什么，是查"没读懂"的唯一线索。
        // 不落分、不标已批改：下次点按钮会重试这一道。
        sub.failed++;
        sub.failures.push({
          questionId: row.question_id,
          error: err.code || String(err),
          detail: String(err.message || err).slice(0, 300),
        });
      }
    });
    // 一个 batch 写完：逐题 .run() 的话一张卷就是 9 次往返
    if (writes.length) await c.env.DB.batch(writes);
    sub.score = Math.round(sub.score * 100) / 100;
    result.subjective = sub;
  }

  // 3) 错题分析（这张卷里做错、还没分析过的）。主观题还没批完时先不做，留给最后一轮——两样挤在一次调用里会超上限
  if (!left) result.wrongItems = await analyzeWrongRows(c, pack, 'w.user_id = ? AND w.last_attempt_id = ?', [me.id, attemptId]);
  result.remaining = { subjective: left, wrongItems: result.wrongItems.remaining || 0 };

  // 批改完把总分、待批改数和各部分得分补上。各部分得分以前不重算，批完了报告上还写着"待批改"。
  const sectionScores = await sectionScoresFromDb(c.env.DB, attemptId, pack);
  await c.env.DB.prepare(
    `UPDATE attempts SET
       total_score = (SELECT COALESCE(SUM(score), 0) FROM answer_records WHERE attempt_id = ?),
       pending_ai = (SELECT COUNT(*) FROM attempt_questions aq
                       JOIN questions q ON q.question_id = aq.question_id
                       LEFT JOIN answer_records r ON r.attempt_id = aq.attempt_id
                                                 AND r.question_id = aq.question_id
                      WHERE aq.attempt_id = ? AND ${aiTypes.sql}
                        AND COALESCE(r.ai_judged, 0) = 0),
       section_scores = ?
     WHERE attempt_id = ?`
  ).bind(attemptId, attemptId, ...aiTypes.binds, JSON.stringify(sectionScores), attemptId).run();

  return c.json({ ok: true, ...result });
});

// ---------------- 能力评估 ----------------

/** 点估计加上下浮动：浮动取历次成绩的标准差，至少 3。 */
function bandOf(point, values, max = 100) {
  const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length || 1));
  const band = Math.max(3, Math.round(sd * 10) / 10);
  const r1 = (x) => Math.round(x * 10) / 10;
  return { predicted: r1(point), low: Math.max(0, r1(point - band)), high: Math.min(max, r1(point + band)) };
}

/** 自己组的卷每张构成都不一样：按最近几次的得分率给百分比；各部分按名字合（「阅读理解（二）」算进「阅读理解」）。 */
function rateForecast(exams) {
  const rated = exams.map((e, i) => ({ rate: e.rate, w: DECAY[i] ?? 0 })).filter((x) => x.rate !== null);
  const den = rated.reduce((n, x) => n + x.w, 0);
  const point = den ? (rated.reduce((n, x) => n + x.rate * x.w, 0) / den) * 100 : 0;
  const by = new Map();
  exams.forEach((e, i) => {
    for (const s of e.sections) {
      if (s.pendingAi || !s.maxScore) continue;
      const name = String(s.sectionType).replace(/（[一二三四五六七八九十]+）$/, '');
      if (!by.has(name)) by.set(name, { sectionOrd: by.size + 1, sectionType: name, num: 0, den: 0 });
      const acc = by.get(name);
      acc.num += (s.score / s.maxScore) * (DECAY[i] ?? 0);
      acc.den += DECAY[i] ?? 0;
    }
  });
  return { ...bandOf(point, rated.map((x) => x.rate * 100)), unit: 'percent',
    sections: [...by.values()].map(({ num, den: d, ...s }) => ({ ...s, maxScore: null, predicted: null, rate: d ? num / d : null })) };
}

studyRouter.get('/assessment', async (c) => {
  const me = c.get('user');
  const courseCode = c.req.query('courseCode');
  if (!courseCode) return c.json({ error: 'invalid_request', message: '缺少 courseCode' }, 400);

  const { results: recent } = await c.env.DB.prepare(
    `SELECT attempt_id, total_score, objective_score, section_scores, submitted_at, paper_kind, score_mode
       FROM attempts
      WHERE user_id = ? AND course_code = ? AND mode = 'EXAM' AND status = '已交卷'
      ORDER BY submitted_at DESC, rowid DESC LIMIT 20`
  ).bind(me.id, courseCode).all();
  for (const e of recent) {
    e.sections = e.section_scores ? JSON.parse(e.section_scores) : [];
    e.rate = rateOfSections(e.sections);
  }
  const exams = recent.slice(0, 5);
  // 历次成绩画的是得分率：有按分值的卷、有按百分比的卷，满分也不一样，分数画在一条线上没有意义
  const trendOf = (list) => list.map((e) => ({ score: e.total_score, rate: e.rate, at: e.submitted_at })).reverse();

  const { results: masteryRows } = await c.env.DB.prepare(
    `SELECT m.tag_id, k.name, m.correct_count, m.wrong_count, m.consecutive_correct, m.last_result
       FROM user_knowledge_mastery m JOIN knowledge_points k ON k.tag_id = m.tag_id
      WHERE m.user_id = ? AND m.course_code = ?`
  ).bind(me.id, courseCode).all();

  const assessPack = await loadPackByCourse(c.env.DB, courseCode);
  const masteryCfg = assessPack.rubric.mastery;
  const mastery = masteryRows.map((r) => ({
    tagId: r.tag_id,
    name: r.name,
    correct: r.correct_count,
    total: r.correct_count + r.wrong_count,
    tier: masteryTier(r, masteryCfg),
  })).sort((a, b) => a.correct / (a.total || 1) - b.correct / (b.total || 1));

  const tierCount = mastery.reduce((acc, m) => {
    acc[m.tier] = (acc[m.tier] || 0) + 1;
    return acc;
  }, {});

  // 样本不足 2 次时不给预测——一次考试的预测没有意义（PRD §5.8）
  if (exams.length < 2) {
    return c.json({
      enoughData: false,
      message: `再完成 ${2 - exams.length} 次模考即可生成预测`,
      examCount: exams.length,
      mastery, tierCount,
      trend: trendOf(exams),
    });
  }

  // 预测分数只拿按真题结构考的那几次：那几张卷各部分一样、满分一样，按部分加权才有意义。
  // 不够两次（主要是自己组卷、老师出的卷），就按最近几次的得分率给一个百分比。
  const structured = recent.filter((e) => (e.paper_kind || 'TEMPLATE') === 'TEMPLATE');
  const sameMode = structured.filter((e) => (e.score_mode || 'SCORE') === (structured[0].score_mode || 'SCORE')).slice(0, 5);
  if (sameMode.length < 2) {
    return c.json({
      enoughData: true, examCount: exams.length, statistical: rateForecast(exams), mastery, tierCount, trend: trendOf(exams),
    });
  }

  // 统计层：按部分算近期得分率，时间衰减加权
  const bySection = new Map();
  sameMode.forEach((e, i) => {
    const w = DECAY[i] ?? 0;
    for (const s of e.sections) {
      if (!bySection.has(s.sectionOrd)) {
        bySection.set(s.sectionOrd, { sectionType: s.sectionType, maxScore: s.maxScore, num: 0, den: 0 });
      }
      const acc = bySection.get(s.sectionOrd);
      // 作文未批改时该次不计入，避免把"待批改"当成 0 分拉低预测
      if (s.pendingAi) continue;
      acc.num += (s.maxScore ? s.score / s.maxScore : 0) * w;
      acc.den += w;
    }
  });

  const sectionPrediction = [...bySection.entries()].map(([ord, v]) => ({
    sectionOrd: Number(ord),
    sectionType: v.sectionType,
    maxScore: v.maxScore,
    rate: v.den ? v.num / v.den : null,
    predicted: v.den ? Math.round(v.maxScore * (v.num / v.den) * 10) / 10 : null,
  })).sort((a, b) => a.sectionOrd - b.sectionOrd);

  const predicted = Math.round(
    sectionPrediction.reduce((n, s) => n + (s.predicted || 0), 0) * 10
  ) / 10;

  // 真题结构的模板也可以不设分值：那样"满分"是题数，折成百分比再给
  if (sameMode[0].score_mode === 'PERCENT') {
    const max = sectionPrediction.reduce((n, s) => n + s.maxScore, 0);
    const point = max ? (predicted / max) * 100 : 0;
    return c.json({
      enoughData: true, examCount: sameMode.length, mastery, tierCount, trend: trendOf(exams),
      statistical: { ...bandOf(point, sameMode.map((e) => (e.rate ?? 0) * 100)), unit: 'percent', sections: sectionPrediction },
    });
  }
  const totals = sameMode.map((e) => e.total_score).filter((v) => typeof v === 'number');

  return c.json({
    enoughData: true,
    examCount: sameMode.length,
    statistical: { ...bandOf(predicted, totals, sectionPrediction.reduce((n, s) => n + s.maxScore, 0)), unit: 'score', sections: sectionPrediction },
    mastery,
    tierCount,
    trend: trendOf(exams),
  });
});

// AI 定性层单独一个接口：统计层要立刻出，AI 慢就慢在这里，互不阻塞
studyRouter.post('/ai/assessment', async (c) => {
  const me = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  // 课程码只取授权中间件验过的那个，不自己读 body（CR-H1，见 lib/access.js 的 courseCodeOf）
  const courseCode = c.get('courseCode');
  if (!courseCode) return c.json({ error: 'invalid_request', message: '缺少 courseCode' }, 400);

  const { results: masteryRows } = await c.env.DB.prepare(
    `SELECT m.tag_id, k.name, m.correct_count, m.wrong_count, m.consecutive_correct, m.last_result
       FROM user_knowledge_mastery m JOIN knowledge_points k ON k.tag_id = m.tag_id
      WHERE m.user_id = ? AND m.course_code = ?`
  ).bind(me.id, courseCode).all();

  const { results: wrongTags } = await c.env.DB.prepare(
    `SELECT k.name, COUNT(*) AS n
       FROM wrong_items w
       JOIN question_knowledge_points x ON x.question_id = w.question_id
       JOIN knowledge_points k ON k.tag_id = x.tag_id
      WHERE w.user_id = ? AND w.course_code = ? AND w.corrected = 0 AND ${wrongItemVisibleSql('w')}
      GROUP BY k.name ORDER BY n DESC LIMIT 5`
  ).bind(me.id, courseCode).all();

  const { results: trend } = await c.env.DB.prepare(
    `SELECT ${examRateSql('attempts')} AS rate FROM attempts
      WHERE user_id = ? AND course_code = ? AND mode = 'EXAM' AND status = '已交卷'
      ORDER BY submitted_at DESC, rowid DESC LIMIT 10`
  ).bind(me.id, courseCode).all();

  try {
    // 这里要自己读一次：assessPack / masteryCfg 是上面 /assessment 那个 handler 里的
    // 局部变量，跨 handler 用不到。node --check 查不出这种引用错误，只有真跑一次才会响。
    const aiPack = await loadPackByCourse(c.env.DB, courseCode);
    const outOf = (rate) => Math.round(rate * Number(aiPack.rubric.fullScore) * 10) / 10;
    const out = await assessAbility(c.env, aiPack, {
      mastery: masteryRows.map((r) => ({
        name: r.name, correct: r.correct_count,
        total: r.correct_count + r.wrong_count, tier: masteryTier(r, aiPack.rubric.mastery),
      })),
      recentWrongTags: wrongTags.map((w) => w.name),
      // 得分率折成满分制，由早到晚：提示词里写的是"总分"，而自己组的卷满分各不相同。
      // 以前取的是最早的 10 次：考过十几次之后，AI 看到的一直是最开始那段
      scoreTrend: trend.filter((t) => t.rate !== null).map((t) => outOf(t.rate)).reverse(),
      totalScore: typeof body.statPredicted === 'number'
        ? (body.statUnit === 'percent' ? outOf(body.statPredicted / 100) : body.statPredicted) : null,
    });
    await c.env.DB.prepare(
      `INSERT INTO assessments (user_id, course_code, stat_predicted_score, ai_predicted_low,
                                ai_predicted_high, ai_level_desc, weak_points, suggestions, ai_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '已生成')`
    ).bind(me.id, courseCode, body.statPredicted ?? null, out.predictedLow, out.predictedHigh,
           out.levelDesc, JSON.stringify(out.weakPoints), JSON.stringify(out.suggestions)).run();
    return c.json({ ok: true, ai: out });
  } catch (err) {
    return c.json({
      ok: false,
      error: err.code || 'ai_unavailable',
      message: 'AI 评估暂时不可用，统计预测不受影响',
    }, 503);
  }
});
