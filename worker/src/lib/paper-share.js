// 组卷时"每一类几道"怎么分（2026-12-24）。纯函数，前后端共用一份：学员的组卷页照它把每种几道先填好，
// 人看到的就是真会考的；什么都没带的请求，服务端照它自己分。
import { SPELL_TYPE } from './word-sense.js';

/** 一张卷最多几道题、其中要 AI 批改的最多几道（一道一次调用，防止一张卷花掉太多）、不填题数时抽几道。 */
export const PAPER_LIMITS = { questions: 150, aiQuestions: 30, defaultTotal: 30, minutes: 600 };

/** 「一、阅读理解（共 10 题）」「第三部分 阅读理解」→「阅读理解」。名字开头本来就是数字的（一般过去时）不动：序号后面要有分隔。 */
export function plainSectionName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const out = name
    .replace(/^(?:第\s*[一二三四五六七八九十\d]+\s*(?:部分|大题)|part\s+[ivx\d]+\b|[（(][一二三四五六七八九十\d]+[)）]|[一二三四五六七八九十]+(?=[、.．:：\s])|\d+(?=[、.．:：\s]))[、.．:：\s]*/i, '')
    .replace(/\s*[（(][^（()）]*[)）]$/, '')
    .trim();
  return out || name;
}

/** 只算挑中的那几份资料。examIds 为空 = 全部；一道都没有的类别去掉。 */
export function scopeGroups(groups, examIds) {
  if (!examIds?.length) return groups;
  return groups.map((g) => {
    const hit = examIds.map((id) => g.byExam[id]).filter(Boolean);
    return { ...g, units: hit.reduce((n, x) => n + x.units, 0), questions: hit.reduce((n, x) => n + x.questions, 0) };
  }).filter((g) => g.units > 0);
}

/** 按比例把 total 分给几份（最大余数法），每份不超过 cap；total 够分时每份至少 1。返回和 items 对齐的数组。 */
export function share(total, items) {
  const out = items.map(() => 0);
  let left = Math.min(total, items.reduce((n, x) => n + x.cap, 0));
  let active = items.map((x, i) => ({ ...x, i })).filter((x) => x.cap > 0);
  for (;;) {
    const sum = active.reduce((n, x) => n + x.weight, 0);
    const over = active.filter((x) => (left * x.weight) / sum >= x.cap);
    if (!over.length) break;
    for (const x of over) { out[x.i] = x.cap; left -= x.cap; }
    active = active.filter((x) => !over.includes(x));
  }
  if (!active.length || left <= 0) return out;
  const sum = active.reduce((n, x) => n + x.weight, 0);
  const exact = active.map((x) => ({ ...x, v: (left * x.weight) / sum }));
  for (const x of exact) { out[x.i] = Math.floor(x.v); left -= out[x.i]; }
  for (const x of [...exact].sort((a, b) => (b.v % 1) - (a.v % 1) || a.i - b.i).slice(0, left)) out[x.i] += 1;
  // 题少的那几类按比例会分到 0：从分得最多的那类匀一道过来，每类都考到
  for (const x of exact) {
    if (out[x.i]) continue;
    const most = exact.reduce((m, y) => (out[y.i] > out[m.i] ? y : m), exact[0]);
    if (out[most.i] < 2) break;
    out[most.i] -= 1;
    out[x.i] = 1;
  }
  return out;
}

/**
 * 什么都没指定时，每一类抽几份：按各类题数的比例分 total 道。返回 [{ key, count }]（count 是道数 / 篇数）。
 * 两处不按比例：要 AI 批改的合起来不超过上限；单词最多占四分之一——导入一份单词表就有上百个，
 * 照比例分的话整张卷都在考单词，而背单词另有专门的一页。
 */
export function allocate(groups, total, { limits = PAPER_LIMITS, rng = Math.random } = {}) {
  const want = Math.min(total, limits.questions);
  const all = groups.filter((g) => g.units > 0);
  const ai = all.filter((g) => g.needsAi);
  const aiCaps = share(limits.aiQuestions, ai.map((g) => ({ weight: g.questions, cap: g.questions })));
  const capOf = (g) => (g.needsAi ? aiCaps[ai.indexOf(g)] : g.questions);
  const spell = all.find((g) => g.key === `t:${SPELL_TYPE}`);
  const others = all.filter((g) => g !== spell).reduce((n, g) => n + capOf(g), 0);
  const spellCap = spell ? Math.min(spell.questions, Math.max(1, Math.floor(want / 4), want - others)) : 0;
  const caps = (list) => list.map((g) => ({ weight: g.questions, cap: g === spell ? spellCap : capOf(g) }));

  // 先按题数的比例分，再把带文章的换算成几篇：一篇好几道题，零头凑不出半篇。挑篇的时候总数盯着这一类文章
  // 该占的题数，每次给"还差得最多"的那一类添一篇，添了反而更偏就停；差得一样多的随机挑，免得每次都是同样几类。
  const first = share(want, caps(all));
  const passages = all.map((g, i) => ({ g, want: first[i], size: g.questions / g.units, n: 0 })).filter((x) => x.g.passage);
  const target = passages.reduce((n, x) => n + x.want, 0);
  let used = 0;
  for (;;) {
    const open = passages.filter((x) => x.n < x.g.units && x.want > x.n * x.size && used + x.size / 2 <= target);
    if (!open.length) break;
    const fits = open.filter((x) => used + x.size <= target);
    const list = (fits.length ? fits : open).map((x) => ({ x, gap: (x.want - x.n * x.size) * (0.75 + rng() / 2) }));
    const { x } = list.reduce((m, y) => (y.gap > m.gap ? y : m));
    x.n += 1;
    used += x.size;
  }
  const counts = new Map(passages.map((x) => [x.g.key, x.n]));
  const singles = all.filter((g) => !g.passage);
  const rest = share(Math.max(0, Math.round(want - used)), caps(singles));
  singles.forEach((g, i) => counts.set(g.key, rest[i]));
  // 只有带文章的题、而要的题数还不到半篇：给最短的那一篇
  if (passages.length && ![...counts.values()].some((n) => n > 0)) {
    counts.set(passages.reduce((m, x) => (x.size < m.size ? x : m)).g.key, 1);
  }
  return all.map((g) => ({ key: g.key, count: counts.get(g.key) || 0 })).filter((x) => x.count > 0);
}

/** 一份卷的题数和要 AI 批改的题数。picked：Map(key → 几道 / 几篇)；带文章的按这一类的平均题数估。 */
export function countPicked(groups, picked) {
  let total = 0;
  let ai = 0;
  for (const g of groups) {
    const n = (picked.get(g.key) || 0) * (g.passage ? g.questions / g.units : 1);
    total += n;
    if (g.needsAi) ai += n;
  }
  return { total: Math.round(total), ai: Math.round(ai) };
}
