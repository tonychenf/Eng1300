// 成绩怎么写（2026-12-24，用户："分值变成选填，然后用答对的百分比来计算就好了"）。
// 不设分值的卷（score_mode = PERCENT）每题记 1，写"答对 34 / 40 题，85%"；设了分值的照旧写分数。

/** 得分率 → "85%"。没全对的不写 100%、有对的不写 0%：四舍五入凑出来的这两个数会让人以为全对 / 全错。 */
export function pct(rate) {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return '—';
  const p = Math.round(rate * 100);
  return `${p >= 100 && rate < 1 ? 99 : p <= 0 && rate > 0 ? 1 : p}%`;
}

const num = (x) => Math.round(Number(x) * 100) / 100;

/** 历史记录、首页的一行记录：{ rate, big, text }；没考完的是 null。a 是 /history 的一行。 */
export function attemptResult(a) {
  if (a.status === '进行中' || a.objective_score === null) return null;
  const pending = a.pending_ai > 0;
  if (a.score_mode === 'PERCENT') {
    // rate：已经批完的那几部分的得分率（服务端算的，主观题没批的部分不算进去）
    const rate = pending ? a.rate : (a.max_score > 0 ? a.total_score / a.max_score : null);
    return { rate, big: pct(rate), pending,
      text: pending ? `${rate === null ? '' : `已批的部分 ${pct(rate)}，`}还有主观题待批改` : `答对 ${num(a.total_score)} / ${num(a.max_score)} 题，${pct(rate)}` };
  }
  if (pending) return { rate: a.max_score > 0 ? a.objective_score / a.max_score : null, big: `${a.objective_score}+`, pending, text: `客观题 ${a.objective_score} 分，主观题待批改` };
  const got = a.total_score ?? a.objective_score;
  return { rate: a.max_score > 0 ? got / a.max_score : null, big: `${got}`, pending, text: `${got} / ${a.max_score}` };
}

/** 这次考的是什么：老师出的卷子写卷名，其余写组卷方式。 */
export const attemptName = (a) => a.paper_title || ({ FREE: '自己组卷', PAPER: '老师出的卷子' }[a.paper_kind] || '按真题结构');
export const minutesText = (m) => (m ? `${m} 分钟` : '不限时');
