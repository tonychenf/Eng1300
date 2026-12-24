import { requireGuard } from './write-guard.js';

// 错题本的记账逻辑（PRD §5.7）。
//
// 关键点：错题在判分时就落库，不等 AI。AI 之后只往 error_analysis 和
// memory_point 两个字段里补内容。这样 AI 不可用时错题本照样能用。
//
// 订正规则：同一题再次做错则累计次数并把连对清零；后续连续答对 2 次
// 自动标记为已订正。已订正的题再错会重新变回未订正。

const CORRECT_STREAK_TO_CLEAR = 2;

/**
 * @param entries [{ questionId, isCorrect }]，只传客观题（作文没有对错）
 * @param guard   { sql, binds }，见 lib/write-guard.js。语句只在它成立时写，调用方必须给。
 * @returns 待执行的语句数组
 */
export async function wrongbookWrites(db, userId, courseCode, entries, { attemptId, source, guard }) {
  requireGuard(guard, 'wrongbookWrites');
  const wrong = entries.filter((e) => e.isCorrect === 0).map((e) => e.questionId);
  const right = entries.filter((e) => e.isCorrect === 1).map((e) => e.questionId);
  if (!wrong.length && !right.length) return [];

  const writes = [];

  // 再错一次：错因分析标回「待生成」（学-2，2026-10-07）。以前只累计次数，旧分析一直留着——
  // 第二次错法不一样（上次错第 1 空、这次错第 2 空），学员看到的还是上一次的分析。
  // 旧的分析文字不清掉：新分析生成之前照旧显示（错题本标"这次又错了，下面还是上一次的分析"），失败了也不至于一片空白。
  for (const questionId of wrong) {
    writes.push(
      db.prepare(
        `INSERT INTO wrong_items
           (user_id, course_code, question_id, last_attempt_id, source, wrong_count,
            streak_correct, corrected, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 1, 0, 0, datetime('now'), datetime('now') WHERE ${guard.sql}
         ON CONFLICT(user_id, question_id) DO UPDATE SET
           wrong_count = wrong_count + 1,
           streak_correct = 0,
           corrected = 0,
           last_attempt_id = excluded.last_attempt_id,
           source = excluded.source,
           ai_status = '待生成',
           updated_at = datetime('now')`
      ).bind(userId, courseCode, questionId, attemptId || null, source || 'EXAM', ...guard.binds)
    );
  }

  // 答对只影响已经在错题本里的题：连对够次数就标记订正。答对的合成一句：一张卷可以有 150 题
  if (right.length) {
    writes.push(
      db.prepare(
        `UPDATE wrong_items
            SET streak_correct = streak_correct + 1,
                corrected = CASE WHEN streak_correct + 1 >= ? THEN 1 ELSE corrected END,
                updated_at = datetime('now')
          WHERE user_id = ? AND question_id IN (SELECT value FROM json_each(?)) AND ${guard.sql}`
      ).bind(CORRECT_STREAK_TO_CLEAR, userId, JSON.stringify(right), ...guard.binds)
    );
  }

  return writes;
}
