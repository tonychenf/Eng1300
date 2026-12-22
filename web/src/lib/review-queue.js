// 逐题核对的队列（2026-12-21，用户："现在的这个校对过程太繁琐了……最好是一键校对。然后在校对完了这个题之后，
// 立即进入下一个题需要校对的页面"）。
//
// 导入核对页把可疑处排成一个队列，一屏一处：
//   整份资料的（页序不对、答案表里对不上题的）——一条一屏；
//   某一页本身的（识别失败、乱码那一行、两遍识别不一致）——这一页的合成一屏；
//   某一道题的（跳号、选项不齐、模型拿不准……）——这道题的几条合成一屏。
// 只排有可疑处的，没可疑处的题不用人看。排法：整份的在最前；然后逐页——这一页本身的，再是这一页的题（按草稿里的顺序）；
// 页号对不上任何一页的题排在最后。每一条可疑处恰好落在一屏上（入库前要全部处理完，漏排一条就永远入不了库）。
// 看过的（可疑处都点了没问题）留在队列里、位置不变，只是不再算"要看"：「上一题」能回去、能撤销。
// 纯函数，node 单测（worker/test/review-queue.test.mjs）和页面共用。

/** 可疑处 → 队列。issues 是 GET /admin/import/jobs/:id 回的（带 resolved），draft、pages 同一份回应里的。 */
export function buildQueue({ issues = [], draft, pages = [] }) {
  const qs = [];
  for (const [si, s] of (draft?.sections || []).entries()) for (const q of s.questions) qs.push({ q, si });
  const qById = new Map(qs.map((x) => [x.q.id, x]));
  const pageByNo = new Map(pages.map((p) => [p.pageNo, p]));
  const byKey = new Map();
  const add = (key, base, issue) => {
    if (!byKey.has(key)) byKey.set(key, { key, ...base, issues: [] });
    byKey.get(key).issues.push(issue);
  };
  for (const i of issues) {
    if (i.qid && qById.has(i.qid)) {
      const { q, si } = qById.get(i.qid);
      add(`q:${q.id}`, { kind: 'q', q, si }, i);
    } else if (i.scope !== 'job' && i.pageNo != null && pageByNo.has(i.pageNo)) {
      add(`page:${i.pageNo}`, { kind: 'page', page: pageByNo.get(i.pageNo) }, i);
    } else {
      add(`job:${i.id}`, { kind: 'job' }, i);
    }
  }
  const out = [];
  const take = (key) => {
    const it = byKey.get(key);
    if (it) { out.push(it); byKey.delete(key); }
  };
  for (const key of [...byKey.keys()]) if (key.startsWith('job:')) take(key);
  for (const p of [...pages].sort((a, b) => a.pageNo - b.pageNo)) {
    take(`page:${p.pageNo}`);
    for (const { q } of qs) if (q.pageNo === p.pageNo) take(`q:${q.id}`);
  }
  for (const { q } of qs) take(`q:${q.id}`);
  return out.map((it) => ({ ...it, pending: it.issues.some((i) => !i.resolved) }));
}

/** 处理完 key 这一屏之后按什么顺序找下一处：它后面的，再绕回开头（不含它自己）。处理之前算好——处理完它可能就不在队列里了。 */
export function keysAfter(queue, key) {
  const i = queue.findIndex((it) => it.key === key);
  if (i < 0) return queue.map((it) => it.key);
  return [...queue.slice(i + 1), ...queue.slice(0, i)].map((it) => it.key);
}

/**
 * 刷新完数据之后停在哪：candidates 里第一个还要看的；一个都没有就是队列里任何一个还要看的
 * （改了题号、题型可能冒出新的可疑处，不在原来的名单里）；全看完了回 null。
 */
export function pickPending(queue, candidates = []) {
  const byKey = new Map(queue.map((it) => [it.key, it]));
  for (const k of candidates) if (byKey.get(k)?.pending) return k;
  return queue.find((it) => it.pending)?.key ?? null;
}

export function progressOf(queue) {
  const left = queue.filter((it) => it.pending).length;
  return { left, done: queue.length - left, total: queue.length };
}

/** 这一屏要点掉的可疑处：没处理的、不是"题型不对"的（题型不对点没问题消不掉，要改）。 */
export const openIds = (it) => it.issues.filter((i) => !i.resolved && i.rule !== 'type').map((i) => i.id);
/** 这一屏已经点掉的（撤销、重新标成要看时撤这些）。 */
export const resolvedIds = (it) => it.issues.filter((i) => i.resolved && i.rule !== 'type').map((i) => i.id);

/** 选项的字母：「A. …」「(B) …」「C、…」取标号，认不出标号的按位置（第 1 个是 A）。 */
export function optionLetter(o, k) {
  const m = String(o ?? '').trim().match(/^[（(]?([A-Ha-h])(?![A-Za-z])/);
  return m ? m[1].toUpperCase() : 'ABCDEFGH'[k] || '?';
}

/**
 * 每道题在原文里是哪几行：从这道题开头那一行，到同一页下一道（按位置）题开头的前一行；后面没有题的到页尾、最多 12 行。
 * loc 是 worker/src/lib/import-options.js 的 sourceLocator(pages)——它按草稿顺序往下找（有游标），所以这里一次按顺序找完。
 * @returns Map(题 id → { pageNo, from, to })，from、to 是行号（从 0 数，含 to）；原文里找不到的题不在里面
 */
export function sourceLines(loc, draft) {
  const hits = [];
  for (const s of draft?.sections || []) {
    for (const q of s.questions) {
      const h = loc.find(q);
      if (h) hits.push({ id: q.id, i: h.i, pos: h.pos });
    }
  }
  const lineAt = (text, pos) => text.slice(0, pos).split('\n').length - 1;
  const out = new Map();
  for (const h of hits) {
    const page = loc.ordered[h.i];
    const lines = page.text.split('\n');
    const from = lineAt(page.text, h.pos);
    const next = hits.filter((x) => x.i === h.i && x.pos > h.pos).reduce((m, x) => Math.min(m, x.pos), Infinity);
    let to = next === Infinity ? Math.min(lines.length - 1, from + 11) : lineAt(page.text, next) - 1;
    if (to < from) to = from;   // 下一道题和它在同一行（选择题挤在一行）
    while (to > from && !lines[to].trim()) to--;
    out.set(h.id, { pageNo: page.pageNo, from, to });
  }
  return out;
}
