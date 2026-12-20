// 书上手写的字（2026-12，用户拍的英语题书）。识别提示词（IMPORT_OCR_PROMPT）让模型这样标：
//   手写的答案「【手写：A】」写在题号那一行末尾，一处手写一个标记；
//   写了又划掉、涂掉、打了叉、擦掉的也写出来，后面注「（划掉）」：原来写 B、划掉、又写了 A →「【手写：B（划掉）】【手写：A】」；
//   手写的注释「【批注：…】」跟在它注的词后面。
// **哪个算数看写的人有没有把它划掉、涂掉，不看笔的颜色**（用户 2026-12-20："不应该被颜色来区分，而是根据编辑者的意图，
//   看他是不是把这个答案划掉了或者是把这个答案给涂涂掉了，来确认是否要去掉这个答案"；前一天那一版按红笔认）。
//   没划掉的只有一个：那就是写的人认定的答案，当资料答案用（import-split.js 的 adoptHandAnswers）；
//   没划掉的有两个以上、又不一样：看不出哪个算数，不替人挑。
// 前一版的写法（「B→A（红笔改）」「A（红笔）」「B / A（看不出先后）」）照样认：已经识别过的页还是那样写的。
// 拆题（import-split.js）和从原文找回（import-options.js）都要读这套写法，放在这里免得两边互相引用。

// 识别时手写的字标成【手写：…】、批注标成【批注：…】（IMPORT_OCR_PROMPT）。模型拆题时常把它们原样抄进题干、选项、答案：
// 去掉。题干、答案里标着的手写（写在空格、括号、题号旁的答案），模型没写 handwrittenAnswer 时就拿它当手写答案。
// Word 里整段加粗的行末尾标的【加粗】（import/doc-text.js）也一样去掉
export const MARK = /[ \t]*【\s*(?:(手写|批注)\s*[:：]?\s*([^】\n]*)|加粗\s*)】/g;
export function stripMarks(text) {
  if (typeof text !== 'string') return { text, hands: [] };
  const hands = [];
  const out = text.replace(MARK, (_, kind, body) => {
    if (kind === '手写' && body.trim()) hands.push(body.trim());
    return '';
  });
  return { text: out, hands };
}

const ARROW = /\s*(?:→|->|=>|⟶|➔|➝)\s*/;
const NOTE = /\s*[（(]([^（()）]*)[)）]\s*$/;
// 括号里说它被划掉了：划掉、涂掉、打了叉、擦掉……；「没划掉」「不是涂的」不算
// （「涂改」不算：那是说这个字是改出来的，改掉的那个另写一处）
const STRUCK = /划掉|划去|划了|划线|涂掉|涂黑|涂去|涂抹|擦掉|擦去|删掉|删去|打叉|打了叉|叉掉|画叉|作废/;
const NOT_STRUCK = /(?:没有?|未|不是|并没)\s*(?:被)?\s*(?:划|涂|擦|删|打|作废)/;
const key = (s) => s.replace(/\s+/g, '').toUpperCase();

/** 一处手写：去掉末尾括号里的说明，说明里讲它被划掉了的记 struck（颜色之类的说明不管）。 */
function entry(raw, struck = false) {
  let s = raw.trim();
  const del = s.match(/^~~(.*)~~$/);
  if (del) { s = del[1].trim(); struck = true; }
  const note = s.match(NOTE);
  if (note) {
    s = s.slice(0, note.index).trim();
    if (STRUCK.test(note[1]) && !NOT_STRUCK.test(note[1])) struck = true;
  }
  return { value: s, struck };
}

/**
 * 一道题上的几处手写（【手写：…】里的字，或者拆题的模型写的 handwrittenAnswer）读成：算数的那个、划掉的那些。
 * 一处里写了几个的（模型把几处并成一句「B（划掉）；A」「B（划掉） A」）拆开；
 * 前一版的「B→A」箭头前的算改掉了，「B / A」两个都没划。
 * @returns { answer, struck, unclear }
 *   answer：没划掉的那个；没划掉的有几个又不一样时是「B / C」，unclear 为 true（看不出哪个算数，不当资料答案用）；全划掉了是 null
 *   struck：划掉的那些，用「、」连起来给人看；没有是 null
 */
export function readHandwriting(bodies) {
  const entries = [];
  for (const body of bodies) {
    // 只在「；」和这类说明的括号后面拆：答案本身带括号的（f(x) dx）不拆
    for (const piece of String(body ?? '').split(/\s*[；;]\s*|(?<=[（(][^（()）]*(?:划|涂|擦|删|叉|作废|笔)[^（()）]*[)）])\s+(?=\S)/)) {
      if (!piece.trim()) continue;
      const chain = piece.split(ARROW);
      chain.forEach((part, i) => {
        if (i < chain.length - 1) { entries.push(entry(part, true)); return; }
        for (const alt of part.split(/\s+\/\s+|／/)) entries.push(entry(alt));
      });
    }
  }
  const uniq = (list) => list.filter((v, i) => v && list.findIndex((w) => key(w) === key(v)) === i);
  const kept = uniq(entries.filter((e) => !e.struck).map((e) => e.value));
  // 划掉又照样写了一遍的（写 B、划掉、又写 B）：算数的就是它，不再列成"划掉的"
  const struck = uniq(entries.filter((e) => e.struck).map((e) => e.value)).filter((v) => !kept.some((k) => key(k) === key(v)));
  return {
    answer: kept.length ? kept.join(' / ') : null,
    struck: struck.length ? struck.join('、') : null,
    unclear: kept.length > 1,
  };
}
