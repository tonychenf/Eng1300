// 单词的词性和中文意思（背单词、认单词表、查重共用）。纯函数，前后端都用。
//
// 题面是「n. 大气；空气」这样一行。同一个词几处抄来写法常不一样：词性带不带点、有没有词性、
// 括号里的提示写不写、省略号写成 … 还是 ···。比两处是不是同一个词，看拼写加"意思有没有重的"，不逐字比。

/** 背单词的题型码（「拼写单词」：看中文写英文）。 */
export const SPELL_TYPE = 'spell_word';

// 词性写法。长的排在前面：先认 ad 再认 a，不然「ad. 明显地」会读成 a + 「d. 明显地」
export const POS_LIST = ['interj', 'modal', 'pron', 'prep', 'conj', 'pref', 'suff', 'abbr', 'link', 'phr', 'num', 'art', 'int', 'aux', 'adj', 'adv',
  'det', 'ad', 'vt', 'vi', 'pl', 'n', 'v', 'a'];
// 一个词性，或者「n. & v.」「n./v.」「v. aux」连着的几个。后面必须是点、空白或中文，不能还接着英文字母
export const POS_SRC = `(?:${POS_LIST.join('|')})(?:\\s*\\.)?(?:\\s*(?:[&/,，、]|and)?\\s*(?:${POS_LIST.join('|')})(?:\\s*\\.|(?![A-Za-z])))*(?![A-Za-z])`;
const POS_HEAD = new RegExp(`^\\s*(${POS_SRC})\\s*`, 'i');
const CJK = /[\u3400-\u9fff]/;

/** 「n. 大气；空气」→ { pos: 'n.', meaning: '大气；空气' }；没有词性的 pos 是空串。 */
export function splitPos(stem) {
  const s = String(stem ?? '').normalize('NFKC').trim();
  const m = s.match(POS_HEAD);
  if (!m || !CJK.test(s.slice(m[0].length))) return { pos: '', meaning: String(stem ?? '').trim() };
  // 原文照抄（全角标点不动），只按长度切：NFKC 可能改变长度，所以在原文上再认一次
  const raw = String(stem ?? '').trim();
  const r = raw.match(POS_HEAD);
  return { pos: posText(m[1]), meaning: (r ? raw.slice(r[0].length) : s.slice(m[0].length)).trim() };
}

/** 词性统一写成带点的：「n」「N.」→「n.」；「n&v.」→「n. & v.」 */
export function posText(raw) {
  const parts = String(raw).toLowerCase().match(/[a-z]+/g)?.filter((x) => x !== 'and') || [];
  return parts.map((p) => `${p}.`).join(' & ');
}

/** 一个词的几个意思，归一化之后的：括号里的提示、省略号、空白、标点都去掉。 */
export function senses(stem) {
  const { meaning } = splitPos(stem);
  const t = meaning.normalize('NFKC').replace(/\([^()]*\)/g, '');
  const whole = t.replace(/[^\u3400-\u9fffA-Za-z0-9;,、]/g, '');
  const list = whole.split(/[;,、]+/).filter(Boolean);
  // 括号外什么都没有（「（用于否定句）」）：括号里的也算
  return list.length ? list : [meaning.normalize('NFKC').replace(/[^\u3400-\u9fffA-Za-z0-9]/g, '')].filter(Boolean);
}

/** 两个题面有没有一个意思是重的。 */
export function sharesSense(a, b) {
  const B = new Set(senses(b));
  return senses(a).some((x) => B.has(x));
}

/** 拼写比较用：小写、去空白；连字符和各种撇号留着（well-known 和 wellknown 不是一个写法）。 */
export const wordKey = (w) => String(w ?? '').normalize('NFKC').replace(/[\u2018\u2019\u02bc`]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * 同一门课里意思一样的两个词（depress / frustrate 都是「使沮丧」）：光看中文不知道要写哪个，给个提示。
 * words：[{ id, word, stem }]。返回 Map(id → 「f 开头，9 个字母」)，没有撞上的不给。
 */
export function wordHints(words) {
  const bySense = new Map();
  for (const w of words) {
    for (const s of senses(w.stem)) {
      if (!bySense.has(s)) bySense.set(s, []);
      bySense.get(s).push(w);
    }
  }
  const out = new Map();
  for (const w of words) {
    const key = wordKey(w.word);
    if (!key) continue;
    if (senses(w.stem).some((s) => bySense.get(s).some((o) => wordKey(o.word) !== key))) {
      out.set(w.id, `${key[0]} 开头，${key.replace(/[^a-z]/g, '').length} 个字母`);
    }
  }
  return out;
}
