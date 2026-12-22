// 选择题的选项从原文里找回来（2026-12，用户的教育心理学复习资料）。
//
// 拆题的模型时常把选项整个丢掉：原文「A. 学生与教师  B. 教育行政部门  C. 教学内容  D. 教学媒体和教学环境」明明在，
// 题干、资料答案都读到了，options 却是空的（核对页 62 处「选项不齐，认出 0 个」）。选项照原文抄就行，
// 不需要模型理解什么，所以这一步不靠模型：按题干在那一页原文里找到这道题，把后面带 A–H 标号的选项按原文抄回来。
//
// 只补**选择题**里选项不齐的（缺、重、不从 A 起），从原文找到的比现在的多才换；找不到就不动，
// 「选项不齐」照样报出来让人看。拆题合并时自动跑一遍（assembleSplit），已经在核对的草稿由核对页的按钮再跑一遍。
import { QUESTION_START } from '../import/doc-text.js';
import { optionLetters } from './import-checks.js';
import { readHandwriting } from './import-hand.js';
import { answerLetters, isManyShape } from './choice.js';

const LETTERS = 'ABCDEFGH';
const FULL = 'ＡＢＣＤＥＦＧＨ';
// 选项标号（下面的 LABEL）：行首、空白或右括号后面的「A.」「A．」「A、」「A:」「A)」「(A)」「（A）」（全角字母也算）。
// 前面是汉字、字母的不算（「维生素A.」「TypeA:」不是选项）
// 答案、解析另起一行：这道题的选项到这里为止
const ANSWER_LINE = /^\s*(?:【\s*(?:参考)?(?:答案|解析|分析)\s*】|(?:参考答案|正确答案|答案?|解析|分析)\s*[:：])/;
// 选项后面同一行跟着的答案（「D. 桑代克  答：D」）
const INLINE_ANSWER = /\s+(?:【\s*(?:参考)?(?:答案|解析)\s*】|(?:参考答案|正确答案|答案?|解析)\s*[:：]).*$/;
// 题干里的题号（模型有时把「1.」也抄进 stem）
const LEADING_NO = /^\s*(?:\d{1,3}\s*[.．、)）]|[(（]\s*\d{1,3}\s*[)）])\s*/;
// 题干第一个选项最远在题干后多少字（防止题干没有选项时把后面别的题的选项认过来）
const MAX_GAP = 600;
const KEY_LEN = 10;

/**
 * 去掉空白、全角字母数字标点换成半角、弯引号换成直引号后的串，和每个字在原文里的位置。
 * 不用 NFKC：一页两三千字逐字 normalize 太费 CPU（Worker 免费档一次 10ms），要统一的只有全角 ASCII 这一段
 */
export function squashMap(text) {
  let s = '';
  const at = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13) || c === 0x3000 || c === 0xa0) continue;
    if (c >= 0xff01 && c <= 0xff5e) c -= 0xfee0;
    else if (c === 0x201c || c === 0x201d) c = 0x22;   // 弯引号：模型常换成直引号
    else if (c === 0x2018 || c === 0x2019) c = 0x27;
    s += String.fromCharCode(c);
    at.push(i);
  }
  return { s, at };
}
const squash = (x) => squashMap(String(x || '')).s;

/**
 * 题干在这一页原文里从哪开始（原文的下标）。拿题干的几截（开头、往后 8 字、往后 16 字）去找：
 * 模型会改动题干里的个别地方（把填好的答案从括号里去掉、换引号），一截对不上换一截。
 * from：这一页上一道题的位置，先往后找（同样的题干出现两次时按顺序认）；找不到再从头找。
 */
export function locateStem(stem, page, from = 0) {
  const key = squash(String(stem || '').replace(LEADING_NO, ''));
  if (key.length < 4) return -1;
  // 开头那截先找，找不到才用后面的：后面那截常是「正确的是（）」这种好几道题都有的话，拿它找会认到前一道题上。
  // 后面的截取满 KEY_LEN 个字才用（太短的到处都有）
  const offsets = [0, 8, 16].filter((o) => o === 0 || o + KEY_LEN <= key.length);
  const sqFrom = page.at.findIndex((p) => p >= from);
  for (const start of sqFrom >= 0 ? [sqFrom, 0] : [0]) {
    for (const o of offsets) {
      const k = page.s.indexOf(key.slice(o, o + KEY_LEN), start);
      if (k >= 0) return page.at[Math.max(start, k - o)];
    }
  }
  return -1;
}

/**
 * 从 pos（题干开头）往后读这道题的选项。到下一道题、答案行、大题标题为止；每个选项不跨行。
 * 选项的排法不一定是 A、B、C、D 挨着往下（2026-12，用户拍的英语题书）：
 *   两栏竖着排的「A) …  C) …」「B) …  D) …」、C 印在 A 上面一行的，都按字母排回去。
 * 所以两种读法都试，取读出选项最多的（一样多的取按字母找的）：
 *   按字母找——从 A 起往后找 B、再往后找 C…（选项文字里有「Vitamin C:」这种像标号的字也不会被切开）；
 *   按位置走——从某个标号起，把后面的标号按出现的先后收进来，字母凑成 A 起连着的一串就算（两栏、错位的排法）。
 * 两个选项之间除了空白不能夹别的字；读不到两个返回 null。
 * @returns ["A. …", "B. …", …]（按字母排好）| null
 */
export function optionsAfter(text, pos) {
  // 这道题的范围：题干所在行之后，第一行题号开头 / 答案开头的行之前
  const lineEnd = text.indexOf('\n', pos);
  let end = text.length;
  if (lineEnd >= 0) {
    let at = lineEnd + 1;
    while (at < text.length) {
      const eol = text.indexOf('\n', at);
      const line = text.slice(at, eol < 0 ? text.length : eol);
      if (QUESTION_START.test(line) || ANSWER_LINE.test(line)) { end = at; break; }
      if (eol < 0) break;
      at = eol + 1;
    }
  }
  // 手写的答案、批注（识别时标成【手写：…】【批注：…】）不是选项的字：换成等长的空白，位置不变
  const region = text.slice(pos, end).replace(MARK, (m) => ' '.repeat(m.length));
  const labels = labelsIn(region);
  let best = null;
  const consider = (segs) => {
    const got = render(region, segs);
    if (!got) return;
    // 一样多的不换：先试的（按字母找、靠前的）优先
    if (!best || got.length > best.length) best = got;
  };
  // 题干里也可能有个像标号的「A、」（「把 A、B 两组……」）：从它起读不出来，就换下一个再试
  for (let i = 0; i < labels.length && labels[i].index <= MAX_GAP; i++) {
    if (labels[i].letter === 'A') consider(byLetter(region, labels, i));
  }
  for (let i = 0; i < labels.length && labels[i].index <= MAX_GAP; i++) consider(byPosition(region, labels, i));
  return best;
}

// 识别时标出来的手写、批注（IMPORT_OCR_PROMPT），以前替身写的「【手写】2=B」也算；Word 里整段加粗标的【加粗】
const MARK = /【\s*(?:手写|批注)[^】\n]*】(?:\s*\d+\s*=\s*\S+)?|【\s*加粗\s*】/g;
const LABEL = new RegExp(`(?<=^|[\\s)）])[(（]?([${LETTERS}${FULL}])\\s*[.．、:：)）]`, 'gmu');

/** 区域里所有像选项标号的地方，按出现先后 */
function labelsIn(region) {
  const out = [];
  for (const m of region.matchAll(LABEL)) {
    const k = LETTERS.indexOf(m[1]);
    out.push({ letter: LETTERS[k >= 0 ? k : FULL.indexOf(m[1])], index: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** 按字母找：从第 i 个标号（A）起，往后找 B，再往后找 C… */
function byLetter(region, labels, i) {
  const segs = [{ ...labels[i], textEnd: lineEndOf(region, labels[i].end) }];
  let j = i;
  for (let n = 1; n < LETTERS.length; n++) {
    const prev = segs[segs.length - 1];
    let k = j + 1;
    while (k < labels.length && labels[k].letter !== LETTERS[n]) k++;
    if (k >= labels.length) break;
    const m = labels[k];
    // 上一个选项所在行读完、到这个标号之间只能是空白（选项不跨行；夹着别的字说明不是挨着的选项）
    if (region.slice(prev.textEnd, m.index).trim()) break;
    prev.textEnd = Math.min(m.index, prev.textEnd);
    segs.push({ ...m, textEnd: lineEndOf(region, m.end) });
    j = k;
  }
  return segs;
}

/**
 * 按位置走：从第 i 个标号起，后面的标号按先后收进来；碰到收过的字母（下一题的选项）、或者换行时两行之间夹着别的字，就到头了。
 * 最后只留从头起、字母凑成 A 起连着的最长一段（后面跟着一行别的「F) …」不连累前面的）
 */
function byPosition(region, labels, i) {
  const segs = [{ ...labels[i], textEnd: lineEndOf(region, labels[i].end) }];
  const used = new Set([labels[i].letter]);
  for (let k = i + 1; k < labels.length; k++) {
    const m = labels[k];
    const cur = segs[segs.length - 1];
    if (used.has(m.letter)) break;
    if (m.index < cur.textEnd) cur.textEnd = m.index;
    else if (region.slice(cur.textEnd, m.index).trim()) break;
    used.add(m.letter);
    segs.push({ ...m, textEnd: lineEndOf(region, m.end) });
  }
  let keep = 0;
  const seen = new Set();
  segs.forEach((sg, n) => {
    seen.add(sg.letter);
    if ([...seen].every((l) => LETTERS.indexOf(l) < seen.size)) keep = n + 1;
  });
  return segs.slice(0, keep);
}

/** 几段拼成选项（按字母排好）：至少两个、A 起连着、没有空选项，不然 null */
function render(region, segs) {
  if (segs.length < 2) return null;
  const sorted = [...segs].sort((a, b) => LETTERS.indexOf(a.letter) - LETTERS.indexOf(b.letter));
  if (!sorted.every((sg, n) => sg.letter === LETTERS[n])) return null;
  const options = [];
  for (const sg of sorted) {
    const body = region.slice(sg.end, sg.textEnd).replace(INLINE_ANSWER, '').trim();
    if (!body) return null;
    options.push(`${sg.letter}. ${body}`);
  }
  return options;
}
export const lineEndOf = (s, from) => { const n = s.indexOf('\n', from); return n < 0 ? s.length : n; };

/** 选项是不是齐的：至少两个，标号从 A 起挨着、不缺不重 */
export function optionsComplete(options) {
  const letters = optionLetters(options);
  return letters.length >= 2 && letters.every((l, i) => l === LETTERS[i]);
}

const DROPPED_DOUBT = '选项没读出来（模型给的格式不对），请对照原文补上';

/**
 * 草稿里选项不齐的选择题，从原文找回选项（就地改）。
 * @param sections 草稿的 sections（题上有 pageNo、stem、options、questionType）
 * @param pages    [{ pageNo, text }]，按页序；题在一页末尾、选项在下一页开头时接着往下一页找
 * @param types    本学科题型 [{ code, widget }]
 * @returns { filled: [题的 id 或题号…], missing: 还是不齐的选择题数 }
 */
export function fillOptionsFromSource(sections, pages, types) {
  const choice = new Set(types.filter((t) => t.widget === 'choice').map((t) => t.code));
  const many = new Set(types.filter((t) => t.widget === 'choice' && isManyShape(t)).map((t) => t.code));
  const loc = sourceLocator(pages);
  const filled = [];
  let missing = 0;
  for (const s of sections) {
    for (const q of s.questions) {
      if (!choice.has(q.questionType)) continue;
      // 四个齐了就不找了。多选题常有五个（A–E），模型只写出前四个也看不出缺，照样去原文找；
      // 答案里有选项之外的字母（答案 ABE、只有 A–D）说明还少，也找
      const beyond = (answerLetters(q.answer) || []).some((l) => LETTERS.indexOf(l) >= (q.options || []).length);
      const done = optionsComplete(q.options) && q.options.length >= 4 && !many.has(q.questionType) && !beyond;
      const hit = loc.find(q);
      if (!hit) { if (!done) missing++; continue; }
      if (done) continue;
      // 这一页剩下的字，接上下一页（选项可能翻到了下一页开头）
      const next = loc.ordered[hit.i + 1];
      const text = loc.ordered[hit.i].text + (next ? `\n${next.text}` : '');
      const got = optionsAfter(text, hit.pos);
      const better = got && (!optionsComplete(q.options) || got.length > q.options.length);
      if (better) {
        q.options = got;
        if (q.doubt) {
          const rest = q.doubt.split('；').filter((d) => d !== DROPPED_DOUBT).join('；');
          q.doubt = rest || null;
        }
        filled.push(q.id ?? q.no);
      } else if (!optionsComplete(q.options)) missing++;
    }
  }
  return { filled, missing };
}

/**
 * 按题干在原文里找题：先在模型说的那一页找（同一页从上一道找到的地方往后，重复的题干按顺序认），
 * 找不到再看前后一页（一批几页时模型偶尔写错页号）。
 * @returns { ordered: 按页序的页, find(q) → { i: 第几页, pos: 题干在那页原文里的下标 } | null }
 */
export function sourceLocator(pages) {
  const ordered = [...pages].filter((p) => p && typeof p.text === 'string').sort((a, b) => a.pageNo - b.pageNo);
  const idx = new Map(ordered.map((p, i) => [p.pageNo, i]));
  const maps = new Map();
  const mapOf = (no) => {
    if (!maps.has(no)) maps.set(no, squashMap(ordered[idx.get(no)].text));
    return maps.get(no);
  };
  const cursor = new Map();   // 每页找到哪了
  return {
    ordered,
    find(q) {
      const at = idx.get(q.pageNo);
      for (const j of at == null ? [] : [at, at + 1, at - 1]) {
        if (!ordered[j]) continue;
        const no = ordered[j].pageNo;
        const pos = locateStem(q.stem, mapOf(no), j === at ? cursor.get(no) || 0 : 0);
        if (pos >= 0) { cursor.set(no, pos + 1); return { i: j, pos }; }
      }
      return null;
    },
  };
}

const HAND_MARK = /【\s*手写\s*[:：]?\s*([^】\n]*)】/g;

/**
 * 书上手写的答案按原文读（2026-12-19）。识别时手写的一处一个「【手写：…】」写在题号那一行末尾（有时写在选项那几行后面），
 * 划掉的注「（划掉）」。拆题的模型转述时常只抄一处、把「（划掉）」丢掉，甚至整个不写——
 * 而没划掉的那个要当资料答案采用（adoptHandAnswers），哪个划掉了不能丢。所以按题干在原文里找到这道题，
 * 读它到下一题之前的全部【手写：…】（readHandwriting）：有就以原文为准（模型写的不一样也按原文）；没有就不动。
 * @returns 按原文改了的题数
 */
export function handFromSource(sections, pages) {
  const loc = sourceLocator(pages);
  let changed = 0;
  for (const s of sections) {
    for (const q of s.questions) {
      const hit = loc.find(q);
      if (!hit) continue;
      const text = loc.ordered[hit.i].text;
      // 这道题的范围：题干所在行，到下一行题号开头的为止
      let end = lineEndOf(text, hit.pos);
      while (end < text.length) {
        const eol = lineEndOf(text, end + 1);
        if (QUESTION_START.test(text.slice(end + 1, eol))) break;
        end = eol;
      }
      const bodies = [...text.slice(hit.pos, end).matchAll(HAND_MARK)].map((m) => m[1]).filter((b) => b.trim());
      if (!bodies.length) continue;
      const h = readHandwriting(bodies);
      q.handwrittenAnswer = h.answer;
      q.handwrittenStruck = h.struck;
      q.handwrittenUnclear = h.unclear;
      changed++;
    }
  }
  return changed;
}
