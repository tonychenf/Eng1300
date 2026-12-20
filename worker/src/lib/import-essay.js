// 问答题的答案被拆成了题，按原文并回去（2026-12-20，用户的教育心理学复习资料）。
//
// 「2. 简述奥苏贝尔提出的意义学习及其条件。」是题，后面直到下一题之前都是它的答案——答案里的「1.外部条件：……」「2.内部条件」
// 长得和题号一样，拆题的模型常把它们拆成单独的题（题干「外部条件……」、没有选项），分点后面那几行还常丢掉。
// 用户："只有提要求的那一句才是问题，后面都是答案"；哪句是题要几样一起看：在提问还是在陈述、加粗、空行。
//
// 拆题提示里写了这些（import-split.js），这里按原文再兜一次，**只在原文有格式可依时动手**：
//   这道题那一行整行加粗（【加粗】，从 Word 读出来的）：同一页后面没加粗的，除非题号接着往下数、又在提问，都是它的答案；
//   或者这一页题和题之间空行隔开、这道题前面是空行：后面紧挨着（前面没空行）、没加粗、不在提问、题号也不接着往下数的，是它的答案。
// 两样都没有（照片识别的字、没格式的文档）不动。并回去的那截答案按原文抄，题上记一笔疑点，核对时看一眼。
import { sourceLocator, lineEndOf, squashMap } from './import-options.js';
import { isBoldLine } from '../import/doc-text.js';
import { stripMarks } from './import-hand.js';

const LEADING_NO = /^\s*(?:\d{1,3}\s*[.．、)）]|[(（]\s*\d{1,3}\s*[)）]|[一二三四五六七八九十]{1,3}\s*[、.．]|[①-⑳])\s*/;
// 提要求的开头。「说明」「分析」「比较」「解释」不算：答案里的分点也常这样开头（「(2) 说明新旧知识之间的本质区别」）
const ASK_START = /^(?:简述|简要|简析|试述|试论|试析|试比较|论述|阐述|阐明|请|谈谈|举例说明|述评|评述|概述|列举)/;
const ASK_END = /(?:有哪些|是什么|有何\S{0,4}|为什么|为何)[。.]?$/;

/** 这一句是在提问、提要求吗（只看第一行）。 */
export function asksSomething(stem) {
  const t = String(stripMarks(String(stem || '')).text).split('\n')[0].replace(LEADING_NO, '').trim();
  return ASK_START.test(t) || /[？?]/.test(t) || ASK_END.test(t);
}

/** pos 所在那一行：起止、是不是整行加粗、前面是不是空行（一页的开头也算）。 */
function lineInfo(text, pos) {
  const start = text.lastIndexOf('\n', pos - 1) + 1;
  const end = lineEndOf(text, pos);
  let blankBefore = start === 0;
  if (!blankBefore) {
    const prevStart = text.lastIndexOf('\n', start - 2) + 1;
    blankBefore = !text.slice(prevStart, start - 1).trim();
  }
  return { start, end, bold: isBoldLine(text.slice(start, end)), blankBefore };
}

const HAS_BLANK = /\n[ \t]*\n/;
// 大题名称里的序号（「二、评价」→「评价」），比对用
const SEC_NO = /^\s*(?:第\s*[一二三四五六七八九十\d]+\s*(?:部分|大题)|[一二三四五六七八九十]{1,3}|\d{1,3}|[(（]\s*[一二三四五六七八九十\d]{1,3}\s*[)）])\s*[、.．:：]?\s*/;
const sq = (x) => squashMap(stripMarks(String(x || '')).text).s;
const clean = (x) => stripMarks(x).text.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).join('\n');

/**
 * 就地改 sections：被拆出来的答案片段从题目里拿掉，那道题的答案按原文重写（题干那几行之后，到这截答案完）。
 * 答案可能写过了页（下一页开头接着写），所以片段可以在下一页。
 * 答案里的小标题（「一、理论观点」「二、评价」）被模型当成新的大题的，那一行在原文里不像大题标题（没加粗；
 * 只靠空行分题的文档里前面没空行），这个"大题"里的片段同样并回去，并完空了的大题去掉。
 * @param pages [{ pageNo, text }]
 * @param types 本学科题型 [{ code, widget }]
 * @returns 并回去的片段数
 */
export function essayFromSource(sections, pages, types) {
  const choice = new Set(types.filter((t) => t.widget === 'choice').map((t) => t.code));
  const noOptions = (q) => !(Array.isArray(q.options) && q.options.length);
  const loc = sourceLocator(pages);
  // 各页接成一份（页和页之间一个换行），位置都按这份算
  const offs = [];
  let doc = '';
  for (const [i, p] of loc.ordered.entries()) { if (i) doc += '\n'; offs.push(doc.length); doc += p.text; }
  const pageStarts = new Set(offs);
  const pageEnd = (i) => offs[i] + loc.ordered[i].text.length;
  // 按顺序把每道题在原文里找一遍（找的游标按页往后走，要按顺序找）。行的"前面是空行"按页算：一页的开头也算
  const all = [];
  for (const s of sections) {
    for (const q of s.questions) {
      const hit = loc.find(q);
      let info = null;
      if (hit) {
        const li = lineInfo(loc.ordered[hit.i].text, hit.pos);
        info = { ...li, i: hit.i, start: li.start + offs[hit.i], end: li.end + offs[hit.i] };
      }
      all.push({ s, q, info });
    }
  }
  let docMap = null;
  // 一段字（模型抄的）的末尾在原文里 from 之后、limit 之前的哪一行结束；找不到回 -1
  const endOf = (own, from, limit) => {
    const tail = sq(own).slice(-10);
    if (tail.length < 4) return -1;
    docMap ||= squashMap(doc);
    let lo = 0; let hi = docMap.at.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (docMap.at[mid] < from) lo = mid + 1; else hi = mid; }
    const k = docMap.s.indexOf(tail, lo);
    if (k < 0) return -1;
    const g = docMap.at[k + tail.length - 1];
    return g < limit ? lineEndOf(doc, g) : -1;
  };
  const drop = new Set();
  const absorbed = new Set();
  let merged = 0;

  // 一道题和它后面的片段：答案按原文重写——题干那几行之后，到这截答案完
  const finish = (h, kNext) => {
    if (!h.frags.length) return;
    const lastE = all[h.frags[h.frags.length - 1]];
    const last = lastE.info;
    // 上限：后面那道题那一行的开头；最远到最后一个片段的下一页页尾
    let cap = last.i + 1 < offs.length ? pageEnd(last.i + 1) : doc.length;
    const next = all.slice(kNext).find((x) => x.info);
    if (next && next.info.start > last.start) cap = Math.min(cap, next.info.start);
    // 这截答案到哪完：最后一个片段那一行往后（不过页），碰到空行（这页有空行时）或者加粗的行为止
    const blanks = HAS_BLANK.test(loc.ordered[last.i].text);
    const scanTo = Math.min(cap, pageEnd(last.i));
    let to = last.end;
    while (to < scanTo) {
      const eol = lineEndOf(doc, to + 1);
      const line = doc.slice(to + 1, eol);
      if ((blanks && !line.trim()) || isBoldLine(line)) break;
      to = eol;
    }
    // 模型给最后那个片段写的字（答案，没有答案就是题干）在原文里更远的话用它（答案里本来就隔着空行、写过了页的）
    const far = endOf(lastE.q.answer || lastE.q.explanation || lastE.q.stem, last.start, cap);
    if (far > to) to = far;
    to = Math.min(to, cap);
    // 从哪起：题干那几行之后（题干占不止一行时按模型抄的题干找它在原文里的末尾）
    const stemEnd = Math.max(h.e.info.end, endOf(h.e.q.stem, h.e.info.start, all[h.frags[0]].info.start));
    if (stemEnd >= to) return;
    const rebuilt = clean(doc.slice(stemEnd + 1, to));
    if (!rebuilt) return;
    // 模型写进答案、这一截原文里却没有的行（答案写过了批，从下一批接过来的）留着，接在后面
    const region = sq(rebuilt);
    const extra = [h.e.q, ...h.frags.map((k) => all[k].q)]
      .flatMap((q) => String(q.answer || '').split('\n'))
      .filter((l) => { const k = sq(l).slice(0, 12); return k.length >= 6 && !region.includes(k); });
    const q = h.e.q;
    q.answer = [rebuilt, ...extra].join('\n');
    const heads = h.frags.map((k) => clean(doc.slice(all[k].info.start, all[k].info.end)).slice(0, 12));
    const shown = heads.slice(0, 3).map((x) => `「${x}」`).join('');
    const note = `答案里的${shown}${heads.length > 3 ? `等 ${heads.length} 处` : ''}被拆成了单独的题，已按原文并回这道题的答案，核对一下`;
    q.doubt = q.doubt ? `${q.doubt}；${note}` : note;
    for (const k of h.frags) drop.add(all[k].q);
    merged += h.frags.length;
  };

  // 新的一部分开头在一道题的答案中间时，是不是答案里的小标题：原文里找到它那一行，不像大题标题
  const weakSection = (sec, head, e, byBold) => {
    const keys = [sec.title, sec.type].map((t) => sq(String(t || '').replace(SEC_NO, ''))).filter((k) => k.length >= 2);
    if (!keys.length) return false;
    for (let at = lineEndOf(doc, head.lastStart) + 1; at < e.info.start; at = lineEndOf(doc, at) + 1) {
      const line = doc.slice(at, lineEndOf(doc, at));
      const k = sq(line.replace(SEC_NO, ''));
      if (!k || !keys.some((x) => k.includes(x))) continue;
      if (isBoldLine(line)) return false;
      return byBold || !(pageStarts.has(at) || lineInfo(doc, at).blankBefore);
    }
    return false;
  };

  // 题干太短、按题干找不到的（「2.学习观」只有 3 个字）：在这道题后面、下一道找到的题之前，找以它开头的那一行
  const findShort = (e, head, k) => {
    const key = sq(String(e.q.stem || '').replace(LEADING_NO, ''));
    if (key.length < 2) return null;
    const next = all.slice(k + 1).find((x) => x.info);
    const limit = Math.min(next ? next.info.start : doc.length, head.lastPage + 1 < offs.length ? pageEnd(head.lastPage + 1) : doc.length);
    for (let at = lineEndOf(doc, head.lastStart) + 1; at < limit; at = lineEndOf(doc, at) + 1) {
      const line = doc.slice(at, lineEndOf(doc, at));
      if (!sq(line.replace(LEADING_NO, '')).startsWith(key)) continue;
      let i = 0;
      while (i + 1 < offs.length && offs[i + 1] <= at) i++;
      const li = lineInfo(loc.ordered[i].text, at - offs[i]);
      return { ...li, i, start: li.start + offs[i], end: li.end + offs[i] };
    }
    return null;
  };

  let head = null;   // { e, frags: [all 的下标…], lastNo, lastStart, lastPage }
  for (let k = 0; k < all.length; k++) {
    const e = all[k];
    if (!e.info && head) e.info = findShort(e, head, k);
    if (head && e.info && noOptions(e.q) && e.info.start > head.lastStart && e.info.i <= head.lastPage + 1) {
      const H = head.e.info;
      const byBold = H.bold;
      const byBlank = !byBold && H.blankBefore && HAS_BLANK.test(loc.ordered[H.i].text);
      const sameSection = e.s === head.e.s || absorbed.has(e.s)
        || ((byBold || byBlank) && all[k - 1].s !== e.s && weakSection(e.s, head, e, byBold) && (absorbed.add(e.s), true));
      if ((byBold || byBlank) && sameSection) {
        // 题号接着这道题往下数（答案里的分点「1. 2. 3.」数到和下一题一样的不算：它是接着上一个分点数的）
        const seq = Number.isInteger(e.q.no) && Number.isInteger(head.e.q.no) && e.q.no === head.e.q.no + 1
          && !(head.lastNo != null && e.q.no === head.lastNo + 1);
        const isQuestion = byBold
          ? e.info.bold || (seq && asksSomething(e.q.stem))
          : e.info.blankBefore || e.info.bold || seq || asksSomething(e.q.stem);
        if (!isQuestion) {
          head.frags.push(k);
          if (Number.isInteger(e.q.no)) head.lastNo = e.q.no;
          head.lastStart = e.info.start;
          head.lastPage = e.info.i;
          continue;
        }
      }
    }
    if (head) finish(head, k);
    head = e.info && !choice.has(e.q.questionType) && noOptions(e.q)
      ? { e, frags: [], lastNo: null, lastStart: e.info.start, lastPage: e.info.i } : null;
  }
  if (head) finish(head, all.length);
  if (drop.size) {
    for (const s of sections) s.questions = s.questions.filter((q) => !drop.has(q));
    // 当成新大题的小标题，题都并回去了：这一部分去掉
    for (let i = sections.length - 1; i >= 0; i--) if (absorbed.has(sections[i]) && !sections[i].questions.length) sections.splice(i, 1);
  }
  return merged;
}
