// 书上手写的字（2026-12-19，用户拍的英语题书）。识别提示词（IMPORT_OCR_PROMPT）让模型这样标：
//   手写的答案「【手写：A】」写在题号那一行末尾；改过的「【手写：B→A（红笔改）】」；只用红笔写的「【手写：A（红笔）】」；
//   手写的注释「【批注：…】」跟在它注的词后面。
// 拆题（import-split.js）和从原文找回（import-options.js）都要读这套写法，放在这里免得两边互相引用。

// 识别时手写的字标成【手写：…】、批注标成【批注：…】（IMPORT_OCR_PROMPT）。模型拆题时常把它们原样抄进题干、选项、答案：
// 去掉。题干、答案里标着的手写（写在空格、括号、题号旁的答案），模型没写 handwrittenAnswer 时就拿它当手写答案
export const MARK = /[ \t]*【\s*(手写|批注)\s*[:：]?\s*([^】\n]*)】/g;
export function stripMarks(text) {
  if (typeof text !== 'string') return { text, hands: [] };
  const hands = [];
  const out = text.replace(MARK, (_, kind, body) => {
    if (kind === '手写' && body.trim()) hands.push(body.trim());
    return '';
  });
  return { text: out, hands };
}

/**
 * 手写答案写了又改的（「B→A（红笔改）」「B -> A」）：箭头连着的是先后，取最后改成的那个；
 * 改之前的另外记下来给人看。末尾括号里的颜色、说明去掉，括号里说是红笔的记 red。没改过的原样
 * @returns { answer, from, red }（from：改之前写的，没改过是 null；red：最后那个是红笔写的）
 */
export function finalHandwriting(raw) {
  const str = String(raw ?? '');
  const note = str.match(/\s*[（(]([^（()）]*)[)）]\s*$/);
  const s = (note ? str.slice(0, note.index) : str).trim();
  const parts = s.split(/\s*(?:→|->|=>|⟶|➔|➝)\s*/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return { answer: null, from: null, red: false };
  // 颜色只认括号里的说明：答案本身带「红」字（填空题写的「红细胞」）不算
  const red = Boolean(note && /红/.test(note[1]));
  return { answer: parts[parts.length - 1], from: parts.length > 1 ? parts.slice(0, -1).join('→') : null, red };
}
