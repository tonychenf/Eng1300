// 背单词的一轮（2026-12-24，用户要的："给定中文，让我输入英文"）。纯函数，node 单测直接测。
//
// 一轮 = 一串排好的词。写对的这一轮不再考；写错的往后挪几个再考，直到写对。
// 整轮存在这台设备的浏览器里：刷新、切出去再回来，接着背。
//   words   [{ questionId, pos, meaning, hint }]（开一轮时服务端给的，不带答案）
//   queue   还要考的词（words 的下标），排在最前面的就是现在这个
//   wrong   { 下标: { times, answer } } 这一轮写错过的，answer 是判的时候告诉的正确写法
//   n       一共答过几次，拿来编每次作答的编号（断网重发同一次，服务端只记一遍）

export const WRONG_GAP = 4;   // 写错的隔几个词再考

export function newRound({ id, courseCode, words }) {
  return { v: 1, id, courseCode, words, queue: words.map((_, i) => i), wrong: {}, n: 0 };
}

/** 浏览器里读出来的东西不一定是这一版存的：形状不对就当没有。 */
export function isRound(r) {
  return Boolean(r && r.v === 1 && r.id && r.courseCode && Array.isArray(r.words) && Array.isArray(r.queue)
    && r.wrong && typeof r.wrong === 'object' && Number.isInteger(r.n)
    && r.queue.every((i) => r.words[i]?.questionId));
}

export const currentWord = (r) => r.words[r.queue[0]] || null;
export const isFinished = (r) => r.queue.length === 0;
/** 这个词这一轮是不是头一次考（写错过的再考就不是了）：只有头一次就写对才算"记住了" */
export const isFirstTry = (r) => !r.wrong[r.queue[0]];
/** 这一次作答的编号。没判出来（断网）再点一次还是同一个编号 */
export const answerKeyOf = (r) => `${r.id}-${r.n}`;

export function afterRight(r) {
  return { ...r, queue: r.queue.slice(1), n: r.n + 1 };
}

export function afterWrong(r, answer) {
  const [i, ...rest] = r.queue;
  const at = Math.min(WRONG_GAP, rest.length);
  return {
    ...r,
    queue: [...rest.slice(0, at), i, ...rest.slice(at)],
    wrong: { ...r.wrong, [i]: { times: (r.wrong[i]?.times || 0) + 1, answer } },
    n: r.n + 1,
  };
}

/** 这个词刚被撤下了：从这一轮里拿掉，不算背过也不算写错。 */
export function dropCurrent(r) {
  const [i, ...queue] = r.queue;
  const { [i]: _gone, ...wrong } = r.wrong;
  return { ...r, queue, wrong, dropped: [...(r.dropped || []), i], n: r.n + 1 };
}

/** 小结：一共几个、一次写对几个、写错过的（错得多的排前面）。 */
export function roundSummary(r) {
  const total = r.words.length - (r.dropped || []).length;
  const missed = Object.entries(r.wrong)
    .map(([i, w]) => ({ ...r.words[i], index: Number(i), times: w.times, answer: w.answer }))
    .sort((a, b) => b.times - a.times || a.index - b.index);
  const left = r.queue.length;
  return { total, left, done: total - left, firstTry: total - missed.length - r.queue.filter((i) => !r.wrong[i]).length, missed };
}

/**
 * 正确写法里哪几个字母是写漏、写错的，标出来给人看：[{ ch, ok }]。
 * 按"两边都有、先后不乱的最长一串"对齐，没对上的就是错的。
 */
export function spellDiff(answer, typed) {
  const a = [...String(answer)];
  const b = [...String(typed ?? '').trim()];
  const low = (x) => x.toLowerCase();
  const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      L[i][j] = low(a[i]) === low(b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length) {
    if (j < b.length && low(a[i]) === low(b[j]) && L[i][j] === L[i + 1][j + 1] + 1) { out.push({ ch: a[i], ok: true }); i++; j++; }
    else if (j < b.length && L[i][j + 1] >= L[i + 1][j]) j++;
    else { out.push({ ch: a[i], ok: false }); i++; }
  }
  return out;
}
