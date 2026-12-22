// 采分点和一段资料答案对不对得上。核答案页（routes/admin-answers.js）和查重（lib/bank-dup.js）共用。
//
// 采分点是 AI 从资料那一大段里拆、压短了的，逐字比永远"不一致"——那样每道论述题都要人点一遍。
// 改成看这一点的用字有多少出自资料：汉字按相邻两个字、英文按词，一半以上对不上就是 AI 自己加的。
//
// CPU：免费档一次请求只有 10 毫秒，一章几十道论述、每道上千字。所以资料那一段只把全角字母、标点换掉、不逐字 NFKC
// （同 import-options.js），每一点够一半或者肯定不够一半就停。造 60 道 × 1500 字 × 5 点，本机 3–4 毫秒。
const plain = (x) => String(x ?? '').replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .toLowerCase();

/** 几个采分点里哪几个在资料答案里找不到（返回第几个，从 1 数）。 */
export function pointsNotIn(points, ref) {
  const hay = plain(ref).replace(/\s+/g, '');
  const out = [];
  points.forEach((p, i) => {
    const pieces = plain(p).match(/[a-z0-9]+/g) || [];
    for (const run of plain(p).replace(/\s+/g, '').match(/\p{Script=Han}+/gu) || []) {
      if (run.length === 1) pieces.push(run);
      for (let k = 0; k + 2 <= run.length; k++) pieces.push(run.slice(k, k + 2));
    }
    let need = Math.ceil(pieces.length / 2);          // 还要找到几块才够一半
    let spare = pieces.length - need;                 // 还能找不到几块
    for (const x of pieces) {
      if (need <= 0 || spare < 0) break;
      if (hay.includes(x)) need--; else spare--;
    }
    if (need > 0) out.push(i + 1);
  });
  return out;
}
