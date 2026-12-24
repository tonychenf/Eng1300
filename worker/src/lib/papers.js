// 老师出的卷子（2026-12-24，迁移 0028）：从整个题库里挑好题存下来，给学员反复考。
//
// 存的是"哪几道题、哪几篇"，不是题的内容：题面改了、答案重新核了，下一次开考用的就是改好的那份。
// 开考那一刻用不了的（停用了、撤回了、答案退回待核）跳过并告诉学员少了几道——不能拿没人核过的答案判分。
import { questionGroups, resolveUnits, partsOf, checkPaperSize, paperError, USABLE } from './free-paper.js';

export const PAPER_STATUSES = ['草稿', '已发布'];

export async function paperUnits(db, paperId) {
  const { results } = await db.prepare(
    'SELECT kind, question_id, section_id FROM paper_units WHERE paper_id = ? ORDER BY ord'
  ).bind(paperId).all();
  return results.map((r) => ({ kind: r.kind, id: r.kind === 'S' ? r.section_id : r.question_id }));
}

const scoresOf = (paper) => (paper.scores ? JSON.parse(paper.scores) : null);

/** 学员点「开始」：按现在能用的题组出这张卷。 */
export async function planSavedPaper(db, pack, { courseCode, paperId, allowDraft = false }) {
  const paper = await db.prepare('SELECT * FROM papers WHERE paper_id = ? AND course_code = ?').bind(paperId, courseCode).first();
  if (!paper || (paper.status !== '已发布' && !allowDraft)) {
    throw paperError('paper_not_found', '这张卷子已经撤回或者删掉了，请回到上一页刷新');
  }
  const { units, gone } = await resolveUnits(db, pack, { courseCode, units: await paperUnits(db, paperId) });
  checkPaperSize(units);
  const parts = partsOf(units, await questionGroups(db, pack, courseCode), { scoreMode: paper.score_mode, scores: scoresOf(paper) });
  return { paper, parts, scoreMode: paper.score_mode,
    warnings: gone.length ? [`这张卷里有 ${gone.length} 道题（篇）现在用不了，这次不考`] : [] };
}

/** 学员能考的卷子，带上他自己上一次考的结果。题数按现在能用的算。 */
export async function papersForLearner(db, courseCode, userId) {
  const [papers, mine] = await db.batch([
    db.prepare(
      `SELECT p.paper_id, p.title, p.time_limit_minutes, p.score_mode, p.updated_at FROM papers p
        WHERE p.course_code = ? AND p.status = '已发布' ORDER BY p.updated_at DESC, p.paper_id LIMIT 50`
    ).bind(courseCode),
    db.prepare(
      `SELECT a.paper_id, a.attempt_id, a.status, a.total_score, a.pending_ai,
              (SELECT SUM(aq.score_per_question) FROM attempt_questions aq WHERE aq.attempt_id = a.attempt_id) AS max_score
         FROM attempts a WHERE a.user_id = ? AND a.course_code = ? AND a.paper_id IS NOT NULL
        ORDER BY a.started_at DESC, a.rowid DESC LIMIT 200`
    ).bind(userId, courseCode),
  ]);
  if (!papers.results.length) return [];
  const counts = await usableCounts(db, papers.results.map((p) => p.paper_id));
  return papers.results.map((p) => {
    const tries = mine.results.filter((a) => a.paper_id === p.paper_id);
    const open = tries.find((a) => a.status === '进行中');
    const done = tries.find((a) => a.status !== '进行中');
    return {
      paperId: p.paper_id, title: p.title, questionCount: counts.get(p.paper_id) || 0,
      timeLimitMinutes: p.time_limit_minutes, scoreMode: p.score_mode,
      times: tries.length - (open ? 1 : 0),
      openAttemptId: open?.attempt_id || null,
      last: done ? { attemptId: done.attempt_id, pendingAi: done.pending_ai,
        rate: done.max_score > 0 && done.total_score !== null ? done.total_score / done.max_score : null } : null,
    };
  }).filter((p) => p.questionCount > 0 || p.openAttemptId);
}

/** 每张卷子现在有几道能考的题 → Map(paper_id → 题数) */
export async function usableCounts(db, paperIds) {
  const { results } = await db.prepare(
    `SELECT u.paper_id, COUNT(*) AS n
       FROM paper_units u
       JOIN questions q ON q.section_id = u.section_id AND (u.kind = 'S' OR q.question_id = u.question_id)
       JOIN exams e ON e.exam_id = q.exam_id
      WHERE u.paper_id IN (SELECT value FROM json_each(?))
        AND ${USABLE}
      GROUP BY u.paper_id`
  ).bind(JSON.stringify(paperIds)).all();
  return new Map(results.map((r) => [r.paper_id, r.n]));
}
