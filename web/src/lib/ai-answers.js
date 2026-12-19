// 给一章缺答案的题出 AI 候选答案，一批一批调到出完（2026-12）。
//
// 服务端一次请求最多出 20 道（Workers 免费计划一次请求最多发 50 个子请求，见 worker/src/routes/admin-import.js
// 的 ANSWER_GEN_PER_REQUEST），回 next（从哪道接着出）和 remaining（后面还有几道）。这里接着调，
// 把各批的结果合成一份，形状和以前一次出完的一样（BankImport 的 AiReport、导入页的提示照旧用）。
//
// 网络断了自动重发（retry: true）：重发只出还缺答案的题，上一次已经出了的不会再出一遍。
// 第一批就没成：抛出去（调用方说"这一步没跑成"）；后面某批没成：停下，把已经出了的报出来，
// interrupted 写原因——前面几批的答案已经落库了，报"整步失败"是错的。
import { api } from '../api.js';

const MAX_ROUNDS = 60;   // 60 × 20 = 1200 道，一章不会更多；防止服务端回的 next 出错时一直调下去

function merge(acc, r) {
  if (!acc) {
    return {
      ...r,
      failures: [...(r.failures || [])],
      withoutExplanation: [...(r.withoutExplanation || [])],
      withoutKnowledgePoints: [...(r.withoutKnowledgePoints || [])],
      newKnowledgePoints: r.newKnowledgePoints == null ? null : [...r.newKnowledgePoints],
    };
  }
  acc.generated += r.generated || 0;
  acc.attempted += r.attempted || 0;
  acc.withMaterialAnswer = (acc.withMaterialAnswer || 0) + (r.withMaterialAnswer || 0);
  acc.withNewPoints = (acc.withNewPoints || 0) + (r.withNewPoints || 0);
  acc.failures.push(...(r.failures || []));
  acc.withoutExplanation.push(...(r.withoutExplanation || []));
  acc.withoutKnowledgePoints.push(...(r.withoutKnowledgePoints || []));
  // 某一批考点存失败了：几道带上了考点是"不知道"（null），不能加成一个数
  acc.withKnowledgePoints = acc.withKnowledgePoints == null || r.withKnowledgePoints == null
    ? null : acc.withKnowledgePoints + r.withKnowledgePoints;
  acc.newKnowledgePoints = acc.newKnowledgePoints == null || r.newKnowledgePoints == null
    ? null : [...new Set([...acc.newKnowledgePoints, ...r.newKnowledgePoints])];
  acc.knowledgePointsFailed = acc.knowledgePointsFailed || r.knowledgePointsFailed || null;
  acc.remaining = r.remaining;
  acc.next = r.next;
  return acc;
}

/**
 * @param {string} examId
 * @param {{ onProgress?: (acc: object) => void, body?: object }} [opts]
 * @returns 合并后的结果：generated / attempted / failures / … ，中途停下的带 interrupted
 */
export async function generateAllAnswers(examId, { onProgress, body } = {}) {
  let acc = null;
  let next = null;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const qs = next ? `?afterOrd=${encodeURIComponent(next.afterOrd)}&afterId=${encodeURIComponent(next.afterId)}` : '';
    let r;
    try {
      r = await api(`/admin/bank/exams/${encodeURIComponent(examId)}/ai-answers${qs}`, { method: 'POST', body: body ?? {}, retry: true });
    } catch (e) {
      if (!acc) throw e;
      acc.interrupted = e.message;
      return acc;
    }
    acc = merge(acc, r);
    onProgress?.(acc);
    if (!r.next || !r.remaining) return acc;
    next = r.next;
  }
  return acc;
}
