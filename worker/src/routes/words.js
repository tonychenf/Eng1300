// 背单词的三个接口（规则在 lib/words.js）：
//   GET  /words/units?courseCode=            有哪几组单词、各背到哪了
//   POST /words/start  { courseCode, unitIds, scope: 'todo'|'all' }   开一轮（题面，不带答案）
//   POST /words/answer { courseCode, questionId, answer, first, key } 判一个词、记进度
// 课程码一律取中间件验过的 c.get('courseCode')，不自己读请求体（CR-H1）。
import { Hono } from 'hono';
import { requireAuth, isQuotaError } from '../lib/auth.js';
import { requireCourseAccess } from '../lib/access.js';
import { answerInputError } from '../lib/answer-input.js';
import { loadPack } from '../lib/subject-pack.js';
import { pickableSql } from '../lib/pickable.js';
import { judgeWord, progressWrite, startRound, wordUnits } from '../lib/words.js';
import { SPELL_TYPE } from '../lib/word-sense.js';

export const wordsRouter = new Hono();
wordsRouter.use('/words/*', requireAuth, requireCourseAccess);

const MAX_UNITS = 500;
const bad = (c, message) => c.json({ error: 'invalid_request', message }, 400);

wordsRouter.get('/words/units', async (c) => c.json({
  units: await wordUnits(c.env.DB, c.get('courseCode'), c.get('user').id),
}));

wordsRouter.post('/words/start', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { unitIds, scope = 'todo' } = body;
  if (!Array.isArray(unitIds) || !unitIds.length || unitIds.length > MAX_UNITS || unitIds.some((x) => typeof x !== 'string')) {
    return bad(c, '先选要背哪几组单词');
  }
  if (!['todo', 'all'].includes(scope)) return bad(c, 'scope 只能是 todo 或 all');
  const r = await startRound(c.env.DB, c.get('courseCode'), c.get('user').id, { unitIds, scope });
  if (!r.total) return c.json({ error: 'no_words', message: '选的这几组里没有单词了（可能刚被撤回）。刷新一下再选。' }, 404);
  return c.json(r);
});

wordsRouter.post('/words/answer', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { questionId, answer, first, key } = body;
  if (typeof questionId !== 'string' || !questionId) return bad(c, '缺少 questionId');
  if (typeof key !== 'string' || !key || key.length > 80) return bad(c, '缺少 key');
  if (typeof first !== 'boolean') return bad(c, 'first 要写 true 或 false');
  const wrongShape = answerInputError(answer);
  if (wrongShape) return c.json(wrongShape, 400);

  const db = c.env.DB;
  const [qRes, itemRes] = await db.batch([
    db.prepare(`SELECT * FROM questions q WHERE q.question_id = ? AND q.course_code = ?
                   AND q.question_type = '${SPELL_TYPE}' AND ${pickableSql('q')}`).bind(questionId, c.get('courseCode')),
    db.prepare('SELECT * FROM question_items WHERE question_id = ? ORDER BY item_ord').bind(questionId),
  ]);
  const q = qRes.results[0];
  // 背到一半被停用、撤回：页面据此跳过这个词，不卡在这里
  if (!q) return c.json({ error: 'word_gone', message: '这个词刚被撤下了，跳过' }, 404);

  const pack = await loadPack(db, c.get('subject').subject_id);
  const r = judgeWord(pack, q, itemRes.results, answer ?? '');
  let saved = true;
  try {
    await progressWrite(db, { userId: c.get('user').id, questionId, correct: r.correct, first, key }).run();
  } catch (e) {
    // 今天的写入额度用完了：对错照样告诉人，只是进度记不上，页面说一声
    if (!isQuotaError(e)) throw e;
    saved = false;
  }
  return c.json({ ...r, saved });
});
