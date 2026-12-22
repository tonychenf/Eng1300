// 选择题的字母：选项有哪几个字母、答案是哪几个字母、这道题是单选还是多选（2026-12-22，用户："选择的时候现在只能单选，
// 但是可能有多选"）。判分、出答案、拆题、核答案、学员作答都从这里取，不各写一套——以前每处各认各的，
// 资料答案「ABD」在拆题那里"不是一个字母"、出答案那里当没有、页面上只点得了一个，学员永远答不对。
//
// 多选题的作答和答案都存成按字母排好的一串："ABD"。读的时候宽一点："B、A、D""a,b,d""（A）（B）（D）"都是它。
// 前后端共用（web 直接引这个文件），不要在这里引别的模块。

const SEP = /[\s、,，;；/|.．。:：()（）[\]【】和与及]/g;
const half = (x) => String(x ?? '').replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/**
 * 一个选项的字母：「A. …」「(B) …」「C、…」取标号，没有标号的按位置（第 1 个是 A）。
 * 小写标号后面紧跟着小写字母的不算（选项文字自己就是 "e.g. …" 开头的，不能当成标号 E）。
 */
export function letterOf(option, index) {
  const m = half(option).match(/^\s*\(?(?:([A-Z])\s*[).、:]|([a-z])\s*[).、:](?![a-z]))/);
  return m ? (m[1] || m[2]).toUpperCase() : String.fromCharCode(65 + index);
}
export const lettersOf = (options) => (options || []).map(letterOf);

/**
 * 答案里的字母，去重、按字母排好；认不出来（空的、夹着别的字、同一个字母写了两遍）回 null。
 * 带上 options 时，有一个字母不在选项里也回 null——"BE""TRUE" 这种不会被当成几个选项。
 */
export function answerLetters(raw, options = null) {
  const t = half(raw).toUpperCase().replace(SEP, '');
  if (!/^[A-Z]{1,26}$/.test(t)) return null;
  const letters = [...t];
  if (new Set(letters).size !== letters.length) return null;
  if (options?.length) {
    const have = new Set(lettersOf(options));
    if (letters.some((l) => !have.has(l))) return null;
  }
  return letters.sort();
}

/** 答案是几个选项字母（两个以上）：这道题只能是多选。不是就回 null。 */
export function severalLetters(raw, options = null) {
  const ls = answerLetters(raw, options);
  return ls && ls.length > 1 ? ls : null;
}

/** 点一下选项：选上 / 取消，回按字母排好的一串（"AB" 点 D → "ABD"，再点 A → "BD"）。 */
export function toggleLetter(value, letter) {
  const now = new Set(answerLetters(value) || []);
  if (now.has(letter)) now.delete(letter); else now.add(letter);
  return [...now].sort().join('');
}

/** 作答形态是"多选若干项"的选择题。t 是题型：能力包里的、拆题用的、接口回给页面的都有 answerShape。 */
export const isManyShape = (t) => t?.answerShape === 'CHOICE_MANY';

/** 本学科的单选、多选题型（没有就是 undefined）。选择题 = 控件是 choice；多选靠作答形态分。 */
export function choiceTypes(types) {
  const choice = (types || []).filter((t) => t.widget === 'choice');
  return { one: choice.find((t) => !isManyShape(t)), many: choice.find(isManyShape) };
}

/** 名字里说了是多选（「多选题」「二、多项选择题」「不定项选择」）/ 单选。两个都写着的由调用方看着办。 */
export const saysMany = (name) => /多选|多项|不定项/.test(String(name ?? ''));
export const saysOne = (name) => /单选|单项/.test(String(name ?? ''));
