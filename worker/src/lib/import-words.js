// 从资料里直接认出单词表（2026-12-24，用户拿来的 Word：每个 unit 有一串「英文单词  词性  中文」，要拿来背单词）。
//
// 单词表的样子很固定，照规则认就行，不用 AI：一行一个（或几个）「atmosphere  n.  大气；空气」，连着好几行。
// 认出来的直接成题（中文是题面、英文是答案），剩下的文字照旧交给 AI 拆题。
//
// 一行算不算单词：
//   有词性的   word + n./v./a./ad.… + 中文。词性的点常漏（「suburb  n  郊区」），认；词组（两三个词）也认；前面有编号、音标也认
//   没词性的   word + 中文。只认单个英文词，而且要连着 5 行以上都这样——零星几行更像别的东西
// 有词性的也要连着 3 行以上才算单词表：题目、原文注释里偶尔冒出来的一行不算。夹在中间的一两行（重印的 unit 标题、页眉）不打断。
//
// 在浏览器里（选好文件就告诉人认出几个）和服务端（拆题时）跑的是同一个函数。
import { BOLD_MARK } from '../import/doc-text.js';
import { POS_SRC, SPELL_TYPE, posText, sharesSense, wordKey } from './word-sense.js';

const MIN_RUN = 3;
const MIN_RUN_PLAIN = 5;
const MAX_GAP = 2;            // 两段单词行之间隔不超过这么多行别的字，算同一段
const MAX_MEANING = 80;

const CJK = '\\u3400-\\u9fff';
const HAS_CJK = new RegExp(`[${CJK}]`);
const WORD = "[A-Za-z][A-Za-z'’\\-]*";
const PHONETIC = '(?:[\\[/][^\\[\\]/]{1,40}[\\]/]\\s*)?';
const NUMBER = '(?:[(（]?\\d{1,3}\\s*[.、．)）]?\\s*)?';
// 意思多半以中文、括号、省略号开头；「n. X 光」这种只在词性带着点的时候认（不带点的「This is a book 书」不是单词）
const MEANING_START = `(?:[${CJK}(（…·—\\-〈<]|\\.{2,}|(?<=\\.\\s{0,3})[A-Z]{1,3}\\s?(?=[${CJK}]))`;
const WITH_POS = new RegExp(`^${NUMBER}(${WORD}(?:\\s${WORD}){0,2}?)\\s+${PHONETIC}(${POS_SRC})\\s*(${MEANING_START}.*)$`, 'i');
// 一行印了两栏：「advertise v. 做广告   banner n. 旗帜」。第二个词的词性必须带点，免得把意思里的英文切开
const NEXT_ENTRY = new RegExp(`(?<=[${CJK}…][)）]?)\\s+(?=${NUMBER}${WORD}\\s+${PHONETIC}[A-Za-z]{1,6}\\.\\s*${MEANING_START})`, 'gi');
const PLAIN = new RegExp(`^${NUMBER}([A-Za-z][A-Za-z'’\\-]+)\\s+${PHONETIC}([${CJK}(（…][^A-Za-z]*)$`);
const NOT_WORDS = new Set(['unit', 'lesson', 'text', 'word', 'words', 'part', 'passage', 'section', 'exercise', 'exercises', 'book', 'chapter', 'module', 'key', 'phrases', 'vocabulary', 'test', 'notes']);

const NUM = '(?:\\d{1,3}|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]+|[IVX]{1,5}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const UNIT = new RegExp(`^(?:book\\s*\\d+[\\s,，.:：]*)?(?:(?:unit|lesson|module|chapter|topic)\\s*${NUM}(?![A-Za-z0-9])|第\\s*[一二三四五六七八九十百零〇两\\d]+\\s*(?:单元|课|章|讲|模块))`, 'i');
// 「Ⅰ. Words」「New Words and Expressions」「一、单词」「重点词汇」：说明下面是单词表的小标题
const WORDS_HEAD = /^[(（]?(?:[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+|[IVX]{1,4}|[一二三四五六七八九十]+|\d{1,2}|[A-H])?\s*[.、．)）]*\s*(?:(?:new|key|useful|core)\s+)?(?:words?|vocabulary|glossary)(?:\s*(?:and|&|\/)\s*(?:expressions?|phrases?))?\s*[:：]?$/i;
const CN_WORDS_HEAD = /^[^。；;，,？?]{0,14}(?:生词|单词|词汇)[^。；;，,？?]{0,8}$/;
const TITLE = /^(?!(?:Phrases|Text|Exercises?|Notes|Grammar|Reading|Translation|Section|Part)\b)[A-Z][A-Za-z0-9'’,:!?&\-. ]{2,70}$/;

const strip = (line) => (line.includes('【') ? line.replace(/【(?:手写|批注)：[^】]*】/g, '').split(BOLD_MARK).join('') : line).trim();
// 一份资料两千来行，绝大多数一眼就知道不是单词（中文开头、没有中文）：先挡掉，不跑后面那几条长的（免费档一次只有 10 毫秒）
const MAYBE = /^[\s　]*(?:[A-Za-z(（\d]|第\s*\d+\s*行)/;

/** Excel 读出来的一行是「第 3 行　单词：atmosphere；词性：n.；释义：大气；空气」：只留格子里的字。 */
function cellsText(line) {
  const m = line.match(/^第\s*\d+\s*行[\s　]+(.*)$/);
  return m ? m[1].replace(/(^|；)[^：；]{1,20}：/g, ' ').trim() : line;
}

// 「（使） 转变」：中文之间的空格是排版留下的
const INNER_SPACE = new RegExp(`(?<=[${CJK}（）()；;，,、…])\\s+(?=[${CJK}（）()；;，,、…])`, 'g');
// 行尾的页码、点点
const TAIL_JUNK = new RegExp(`(?<=[${CJK}）)…])[\\d\\s·•.]+$`);
const cleanMeaning = (raw) => raw.replace(/[·•]{2,}|\.{3,}|…+/g, '…').replace(INNER_SPACE, '').replace(TAIL_JUNK, '').trim();

/** 一行里的单词：[{ word, stem, pos }]；不是单词行返回 null。 */
export function parseWordLine(line) {
  if (!MAYBE.test(line) || !HAS_CJK.test(line)) return null;
  const s = cellsText(strip(line)).replace(/\s*[|｜]\s*/g, ' ').replace(/[\s\u3000]+/g, ' ').trim();
  if (!/^[(（\d]?[\d.、．)）\s]*[A-Za-z]/.test(s) || !HAS_CJK.test(s)) return null;
  const parts = s.split(NEXT_ENTRY);
  const out = [];
  for (const p of parts) {
    const m = p.match(WITH_POS);
    if (m) {
      const meaning = cleanMeaning(m[3]);
      if (!HAS_CJK.test(meaning) || meaning.length > MAX_MEANING || /[。？?]$|_{2,}/.test(meaning)) return null;
      const pos = posText(m[2]);
      out.push({ word: m[1].replace(/’/g, "'"), pos, stem: `${pos} ${meaning}` });
      continue;
    }
    const k = parts.length === 1 ? p.match(PLAIN) : null;
    const meaning = k ? cleanMeaning(k[2]) : '';
    if (!k || NOT_WORDS.has(k[1].toLowerCase()) || !HAS_CJK.test(meaning) || meaning.length > 30 || /[。？?！!：:]$|_{2,}|[(（]\s*[)）]/.test(meaning)) return null;
    out.push({ word: k[1].replace(/’/g, "'"), pos: '', stem: meaning });
  }
  return out;
}

// 意思换了行：上一行以分号、逗号收尾，这一行接着是中文（拍照认出来的书常这样）
const CONTINUES = new RegExp(`^[${CJK}（(…][^A-Za-z]{0,40}$`);

/**
 * 从这些页里认单词表。pages：[{ pageNo, text, source? }]，按先后。
 * @returns {{ lists: [{ title, words: [{ word, stem, pageNo }] }], total, repeated, gone, rest }}
 *   lists 按 unit 分；repeated 是同一个词抄了两遍、只留了一个的（文档最后常有一份全书汇总）；
 *   gone 是哪一页的哪几行算单词；rest 是去掉这些行之后的页（页数不变，整页都是单词的那页 text 是空的），交给 AI 拆题
 */
export function extractWordLists(pages) {
  // ① 逐行认，标出哪些行是单词
  const solid = [];
  for (const [pi, p] of pages.entries()) {
    for (const [li, raw] of String(p.text ?? '').split('\n').entries()) {
      const text = strip(raw);
      if (text) solid.push({ pi, li, raw, text, entries: parseWordLine(raw) });
    }
  }
  for (const [i, l] of solid.entries()) {
    const prev = solid[i - 1];
    const last = prev?.entries?.at(-1);
    if (!l.entries && last && /[；;，,、（(]$/.test(last.stem) && CONTINUES.test(l.text)) {
      last.stem = cleanMeaning(last.stem + l.text);
      l.entries = [];
    }
  }
  // ② 连成段，够长的才算单词表
  const runs = [];
  let gap = Infinity;
  for (const l of solid) {
    if (!l.entries) { gap++; continue; }
    if (gap > MAX_GAP || !runs.length) runs.push([]);
    runs.at(-1).push(l);
    gap = 0;
  }
  const inList = new Set();
  for (const run of runs) {
    const entries = run.flatMap((l) => l.entries);
    if (entries.filter((e) => e.pos).length >= MIN_RUN || entries.length >= MIN_RUN_PLAIN) for (const l of run) inList.add(l);
  }
  if (!inList.size) return { lists: [], total: 0, repeated: 0, gone: {}, rest: pages };

  // ③ 归到各个 unit
  const lists = new Map();
  const seen = new Map();
  let total = 0;
  let repeated = 0;
  let unit = null;
  let hasUnits = false;
  let wantTitle = false;
  let doc = null;
  const open = (key, title) => {
    if (!lists.has(key)) lists.set(key, { title, words: [], count: 0 });
    return lists.get(key);
  };
  for (const l of solid) {
    const page = pages[l.pi];
    const file = page.source ? `${page.source.kind}:${page.source.filename}` : '';
    if (file !== doc) { doc = file; unit = null; hasUnits = false; wantTitle = false; }
    if (inList.has(l)) {
      wantTitle = false;
      unit ||= open(`${file}|`, null);
      for (const e of l.entries) {
        unit.count++;
        const key = wordKey(e.word);
        const same = seen.get(key) || [];
        if (same.some((o) => sharesSense(o, e.stem))) { repeated++; continue; }
        seen.set(key, [...same, e.stem]);
        unit.words.push({ word: e.word, stem: e.stem, pageNo: page.pageNo });
        total++;
      }
      continue;
    }
    if (l.text.length > 90) { wantTitle = false; continue; }
    if (UNIT.test(l.text) && !/[。？?]$/.test(l.text) && l.text.length <= 70) {
      const title = l.text.replace(/[\s\u3000]+/g, ' ').replace(/\s*[.…·]{2,}\s*\d*$/, '');   // 目录里的点点和页码不要
      unit = open(`${file}|${title.toLowerCase().replace(/\s/g, '')}`, title);
      hasUnits = true;
      wantTitle = !unit.titled;
      continue;
    }
    if (WORDS_HEAD.test(l.text)) { wantTitle = false; continue; }
    if (CN_WORDS_HEAD.test(l.text)) {
      // 「Unit 3 / 重点词汇」是这个 unit 的小标题；前面那个 unit 的单词已经列过了，就是另起一份（全书汇总）
      if (!unit || unit.count) unit = open(`${file}|${l.text.replace(/\s/g, '')}`, l.text);
      wantTitle = false;
      continue;
    }
    if (wantTitle && TITLE.test(l.text)) { unit.title = `${unit.title} ${l.text}`; unit.titled = true; wantTitle = false; continue; }
    wantTitle = false;
    // 没有 Unit / 第几课 这种标题的文档：用最近一行加粗的短行当名字
    if (!hasUnits && l.raw.includes(BOLD_MARK) && l.text.length <= 40) unit = open(`${file}|${l.text}`, l.text);
  }

  const gone = {};
  for (const l of inList) (gone[pages[l.pi].pageNo] ||= []).push(l.li);
  return { lists: [...lists.values()].filter((u) => u.words.length).map(({ title, words }) => ({ title, words })), total, repeated, gone, rest: dropLines(pages, gone) };
}

/** 按 gone（页号 → 第几行）去掉单词行。 */
export function dropLines(pages, gone) {
  return pages.map((p) => {
    const out = gone[p.pageNo] && new Set(gone[p.pageNo]);
    return out ? { ...p, text: String(p.text ?? '').split('\n').filter((_, li) => !out.has(li)).join('\n') } : p;
  });
}

/** 这一页去掉单词之后还有没有东西要 AI 拆：只剩 unit 标题、「Words」这种小标题的不算。 */
export function hasMoreThanHeadings(text) {
  const left = String(text ?? '').split('\n').map(strip).filter(Boolean)
    .filter((t) => !UNIT.test(t) && !WORDS_HEAD.test(t) && !CN_WORDS_HEAD.test(t) && !/^【工作表「/.test(t) && !TITLE.test(t));
  return left.join('').length >= 10;
}

export const WORDS_MODES = ['both', 'only', 'off'];
const WORD_SECTION_TYPE = '拼写单词';

/** 草稿里从单词表认出来的词，而且人没把答案清掉、没改成别的题型：答案现成，不用 AI 出。 */
export const isListedWord = (section, q) => Boolean(section.words && q.questionType === SPELL_TYPE && q.answer);

/** 认出来的单词表变成草稿里的大题（一个 unit 一个），题号从 1 编。编号（id）由调用方给。 */
export function wordSections(lists) {
  return lists.map((l) => ({
    type: WORD_SECTION_TYPE, title: l.title || '', passage: null, printedCount: null, words: true,
    questions: l.words.map((w, i) => ({
      no: i + 1, questionType: SPELL_TYPE, stem: w.stem, options: null, answer: w.word, explanation: null, pageNo: w.pageNo, doubt: null,
    })),
  }));
}
