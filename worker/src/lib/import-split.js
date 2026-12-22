// AI 拆题（改进阶段 2 第三期，PRD P3-C2）：把识别出来的整份文字拆成大题和题目。
//
// 文字按页序拼起来、几页一批交给文本模型（「文字解析 AI」那一档，没配就回落到「图片解析 AI」），
// 一批一次调用。**一批拆好就存一批**（import_split_chunks，排队和重试在 import-queue.js）：
//   以前整份在一次醒来里拆完、全有或全无，一批两次没拆成，整份记失败、拆好的几批一起扔掉，重拆又从头来
//   （2026-12 用户："把已经拆过的题保留，只重新拆那些拆题失败的"）。
//   超时、写到上限被截断、回的不是 JSON 的那批切成两半再拆（halvePiece）；服务商临时出错的下一分钟再试；
//   同一批试了 SPLIT_MAX_ATTEMPTS 次还不行才记失败，拆好的批留着，「重新拆题」只拆没拆成的。
//   限流、过载（429、503）不算次数，往后排着等（busyBackoffSec），见 import-queue.js 的 runPiece。
// **不拿半份拆题结果去核对**：所有批都拆好才合并成草稿——缺了的那几页在核对页上看起来就像"这几页没有题"。
// 模型写得不规矩但意思明白的（题型写成中文名、页号写错、选项写成对象），按规则纠正、写进 doubt 让人核对，
// 不再整批作废重来（validateSplit）。
//
// 跨段的大题：后一段的第一部分如果是接着前一段最后一部分往下写的（同一篇阅读、同一组选择题），
// 模型在那一部分上标 continues: true，这里把它并回去。
//
// 资料里的答案（2026-12，用户："我手上的材料里面可能就包含答案了，这块你要解析出来"）：
//   题后印着的（「答案：B」、题干括号里已经填好的）写进这道题的 answer，解析写进 explanation；
//   集中列在一处的（章末「参考答案」、答案表、「1-5 BCADB」）写进 answerKey，这里按题号对回题上（applyAnswerKey）。
//   手写在题旁的是 handwrittenAnswer。**哪个算数看写的人有没有把它划掉、涂掉，不看笔的颜色**
//   （用户 2026-12-20；前一天那一版按红笔认，见 lib/import-hand.js）：识别时写成「【手写：B（划掉）】【手写：A】」，
//   没划掉的 A 是手写答案，划掉的 B 记在 handwrittenStruck 给人看（2026-12，用户拍的英语题书第 177 题）。
//   没划掉的只有一个：资料上没印答案时 answer 就用它（adoptHandAnswers）；印了、又和它不一样的，记疑点、先按印的。
//   没划掉的有两个以上又不一样（handwrittenUnclear）：看不出哪个算数，不采用、记疑点。
import { AI_BUSY_STATUS, chat, costOf } from './ai.js';
import { kindName, QUESTION_START } from '../import/doc-text.js';
import { fillOptionsFromSource, handFromSource } from './import-options.js';
import { stripMarks, readHandwriting } from './import-hand.js';
import { essayFromSource } from './import-essay.js';
import { answerLetters, choiceTypes, isManyShape, saysMany, saysOne } from './choice.js';
import { addDoubt, settleChoiceTypes } from './import-choice.js';

export { stripMarks, readHandwriting };
import { optionLetters } from './import-checks.js';

export const SPLIT_PAGES_PER_CALL = 4;
export const SPLIT_CHARS_PER_CALL = 9000;
// 一次调用最多让模型写多少（估算的 token）。调用给的上限是 8000，留一倍余量：模型爱缩进、估算有误差。
// 只按输入字数切不够（2026-12，用户的教育心理学复习资料）：选择题一道题的 JSON 外壳（键名、四个选项的引号）
// 比题目本身还长，4 段 6000 字的选择题要写出 82 道、估计 6300–7400 token，贴着上限，超了 JSON 被截断、整份拆题失败。
export const SPLIT_TOKENS_PER_CALL = 4000;
// 后一次调用给它看前一次最后这么多字，好认出开头是不是接着上一题写的（答案、解析写到下一段去了）
export const SPLIT_TAIL_CHARS = 600;
// 一次拆题调用最多等多久。超时的那批切成两半再拆，所以不用把它放得很长
export const SPLIT_TIMEOUT_MS = 120000;
// 同一批（切不动了的）最多试几次，到了才记失败
export const SPLIT_MAX_ATTEMPTS = 3;
// 服务商限流、过载（429、503）的批不算在上面那 3 次里：限流是整个账号一分钟里用多了，
// 换一批、再试一次都一样，等一会儿就好。按 1、2、4、8、15 分钟往后排，被拒满这么多次（约半小时）才记失败。
export const SPLIT_MAX_BUSY = 6;
export const SPLIT_BUSY_BACKOFF_MIN = [1, 2, 4, 8, 15];
/** 第 n 次（从 1 起）被限流以后隔多少秒再试；服务商说了 Retry-After 的，不早于它 */
export function busyBackoffSec(n, retryAfterMs = null) {
  const min = SPLIT_BUSY_BACKOFF_MIN[Math.min(Math.max(n, 1), SPLIT_BUSY_BACKOFF_MIN.length) - 1];
  return Math.max(min * 60, Math.ceil((retryAfterMs || 0) / 1000));
}
// 一页里的一截至少这么多字才再切：再短切了也快不了多少，还把题拆散
export const SPLIT_MIN_PIECE_CHARS = 300;

function bad(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;
const OPTION_A = /^\s*[AＡ]\s*[.．、)）]/;
/**
 * 拆这段文字，模型大概要写多少 token：题面照抄（中文约 1.4 字一个 token、其余约 3.5 个字符一个），
 * 再加每道题的 JSON 外壳：选择题（有一行以「A.」开头）键名、引号、四个选项的外壳约 45 个；
 * 像题号开头的行另算 10 个——简答、论述的参考答案里满是「1.」「一、」分点，它们不产生外壳，
 * 按 45 算的话一页答案估成两倍多，切出一堆调用，页与页之间接着写的答案也跟着变多。
 */
export function estimateSplitTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(CJK) || []).length;
  const lines = s.split('\n');
  const choices = lines.filter((l) => OPTION_A.test(l)).length;
  const starts = lines.filter((l) => QUESTION_START.test(l)).length;
  return Math.ceil(cjk / 1.4 + (s.length - cjk) / 3.5 + 35 * choices + 10 * starts);
}

/** 按页分段：每段不超过 4 页、不超过 9000 字、估计模型要写的不超过 4000 token（一页就超了的单独一段）。 */
export function chunkPages(pages) {
  const out = [];
  let cur = [];
  let chars = 0;
  let tokens = 0;
  for (const p of pages) {
    const n = String(p.text || '').length;
    const t = estimateSplitTokens(p.text);
    if (cur.length && (cur.length >= SPLIT_PAGES_PER_CALL || chars + n > SPLIT_CHARS_PER_CALL || tokens + t > SPLIT_TOKENS_PER_CALL)) {
      out.push(cur);
      cur = [];
      chars = 0;
      tokens = 0;
    }
    cur.push(p);
    chars += n;
    tokens += t;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** 前一段最后 SPLIT_TAIL_CHARS 字左右，从整行开始（给后一次调用看上下文） */
export function tailOf(text, max = SPLIT_TAIL_CHARS) {
  const s = String(text || '').trimEnd();
  if (s.length <= max) return s;
  const cut = s.slice(-max);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

/** 拆题提示里、核对页上一页叫什么：照片是"第 N 张照片"，文档是"第 N 段，来自 Word 文档「x.docx」第 k 段"。 */
export function pageHeader(p) {
  if (p.source) return `第 ${p.pageNo} 段，来自${kindName(p.source.kind)}「${p.source.filename}」第 ${p.source.part}/${p.source.parts} 段`;
  return `第 ${p.pageNo} 张照片${Number.isInteger(p.printedPage) ? `，书上第 ${p.printedPage} 页` : ''}`;
}

export function splitPrompt({ subjectName, types, sectionTypes, chunk, prev, tail = null }) {
  const { many } = choiceTypes(types);
  const about = (t) => (t.widget !== 'choice' ? '' : isManyShape(t) ? '，有选项，正确答案有两个或更多'
    : many ? '，有 A–D 选项，正确答案只有一个' : '，有 A–D 选项');
  const typeList = types.map((t) => `${t.code}（${t.name}${about(t)}）`).join('；');
  const pagesText = chunk.map((p) => `【${pageHeader(p)}】\n${p.text}`).join('\n\n');
  const hasSheet = chunk.some((p) => p.source?.kind === 'xlsx');
  return [
    `下面是「${subjectName}」资料的文字（照片识别出来的，或者从 Word / Excel 里读出来的），请拆成大题和题目，只输出 JSON。`,
    `本学科的题型（questionType 只能从这里选，写编号）：${typeList}。`,
    sectionTypes.length ? `大题类别（type 尽量用这些名字之一）：${sectionTypes.join('、')}。` : '',
    prev ? `上一段最后一部分是「${prev.title || prev.type}」（最后一题题号 ${prev.lastNo ?? '无'}）。如果这一段开头是接着它往下写的，第一部分写 "continues": true。` : '',
    tail ? `上一段最后几行是（只给你看上下文，不要拆成题，也不要写进结果）：\n<<<\n${tail}\n>>>\n`
      + '如果这一段开头的文字是在接着写上一段最后那道题（它的题干、选项、答案或解析没写完），这些文字不要拆成题，'
      + '按它是什么照抄进顶层的 continuation：{"stem":null,"options":null,"answer":"…","explanation":null}（只填接着写的那几项）；不是接着写的，continuation 写 null。' : '',
    '规则：',
    '- 题干、选项照原文抄，不要改字、不要补全、不要翻译；看不清的保留原样。',
    '- 选择题一定要写 options，写成 ["A. …","B. …","C. …","D. …"]，一个选项一项、照原文抄全：'
      + '原文几个选项挤在同一行（「A. 甲  B. 乙  C. 丙  D. 丁」）也要拆开，不要因为省字省掉选项；不是选择题 options 写 null。',
    '- 阅读、段落填空的原文写进 passage；书上写了本部分题数（如"(1×25)"）就写进 printedCount，没写就 null。',
    '- 资料里印着这道题的答案就照抄进 answer：题后的「答案：B」「【答案】B」、表格里的答案列、题干括号里已经填好的选项都算'
      + `（题干里把填好的答案去掉、留空括号）；选择题只写字母${many ? '（多选题几个字母连着写，如 ABD）' : ''}，`
      + '填空题几个空的答案按顺序用「；」隔开；没有写 null。',
    many ? `- 大题名称、题目旁边写着「多选」「多项选择」「不定项」的，或者资料上给的答案是几个字母的，题型写 ${many.code}；别的选择题都是单选。` : '',
    '- 资料里有这道题的解析、讲解就照抄进 explanation，没有写 null。答案和解析都不要混进题干。',
    '- 名词解释写成「1. 术语：解释」「1. 术语」下一行接解释的，术语写进 stem，解释照抄进 answer。',
    '- 名词解释、简答、论述这类题，题目后面紧跟着、到下一题开始之前的整段文字就是资料给的参考答案（前面没写「答」「答案」也是），'
      + '整段照抄进 answer、保留换行，不要拆成题，也不要混进题干。',
    '- 参考答案里常有自己的分点和小标题（「一、」「1.」「（1）」「①」），哪怕和题号长得一样'
      + '（题是「2. 简述……及其条件。」，答案里又有「1.外部条件：……」「2.内部条件」），它们也是答案的一部分，不是新的题。'
      + '判断是不是下一题，几样一起看：题目在提问或提要求（「简述……」「……有哪些？」「请论述……」「举例说明……」），答案是在陈述；'
      + '题号接着上一题往下数（上一题是 3，下一题就是 4）；行末标着【加粗】（Word 里整行加粗，题目常加粗、答案不加粗）；'
      + '前面隔着空行（题和题之间常空一行，题目和它的答案之间不空行；选择题的选项和后面的「答：B」之间空一行，那还是这道题的答案）。'
      + '先看清这一段哪部分是题、哪部分是答案、题和题在哪分开，再拆。',
    '- 【加粗】只是格式记号，题干、答案里都不要带上它。',
    '- 题目旁边、空格里、括号里手写的答案（不是印的；识别出的文字里标成【手写：…】）写进 handwrittenAnswer，没有写 null；'
      + '一道题有几处手写的，一处一处照原样写、用「；」隔开，标着「（划掉）」的也照写，例如「B（划掉）；A」——哪个算数由划没划掉定，不要替写的人挑。'
      + 'answer 只写印在资料上的答案，手写的不写进 answer。',
    '- 【批注：…】是做题人写的笔记（生词意思之类），不是题目、不是答案，题干、选项里都不要带上它。',
    '- 资料里集中列出的答案（章末、文末的「参考答案」「答案」部分、答案表）不要拆成题，逐题写进顶层的 answerKey：'
      + 'section 写它对应的大题名称（看不出就写 null），no 写题号，answer 写答案，explanation 写解析（没有写 null），'
      + 'pageNo 写这张答案表在哪一页或哪一段；'
      + '「1-5 BCADB」这种要拆开，一题一条。这一段里没有就写 []。',
    hasSheet ? '- 从 Excel 读出来的部分每一行写成「第 N 行　表头：内容；表头：内容」：一行一般就是一道题，题号列写进 no，选项列拼成 options，'
      + '表头叫答案、正确答案、参考答案的那一格写进 answer，叫解析的写进 explanation；表头那一行不是题。' : '',
    '- [图] 表示原文这里有一张图，导入不了；题目要看图才能做的，在 doubt 里写「要看图」。',
    '- pageNo 写这道题出自哪一页或哪一段（就是上面【第 N …】的 N）。',
    '- 拿不准的地方写进 doubt，一句话说清楚；没有就 null。',
    '- 页眉、页脚、说明文字（「复习提示」「注意」之类）不是题，不要拆成题。',
    '- 输出紧凑的 JSON，不要缩进、不要换行（字段里的换行写 \\n）；值是 null 的键可以不写，pageNo 一定要写。',
    '只输出这个形状：{"sections":[{"type":"…","title":"…","passage":null,"printedCount":null,"continues":false,' +
      '"questions":[{"no":1,"questionType":"…","stem":"…","options":["A. …","B. …","C. …","D. …"],"answer":null,"explanation":null,"handwrittenAnswer":null,"pageNo":1,"doubt":null}]}],' +
      `"answerKey":[]${tail ? ',"continuation":null' : ''}}`,
    '',
    pagesText,
  ].filter(Boolean).join('\n');
}

// 模型照抄示例里的 "…" 就是没给（CLAUDE.md "模型会照抄提示里的 JSON 示例"）
const textOrNull = (v) => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const t = String(v).trim();
  return t && !/^(?:…+|\.{3,}|null|无|没有|none|n\/a)$/i.test(t) ? t : null;
};

// 题型比对：全半角、空白、括号、大小写、末尾的"题"都不算
const typeKey = (x) => String(x ?? '').normalize('NFKC').toLowerCase().replace(/[\s()（）]/g, '').replace(/题$/, '');

/**
 * 模型写的题型 → 本学科的题型编号。写的是编号、或者正好是某个题型的名字（"单项选择题"），就是它；
 * 认不出来（本学科没有"论述题"、没写）的不整批作废：有选项的按选择题放、没有的按整段写答案的题型放，
 * 写进 doubt——核对时一眼看得到、在题上改题型就行。
 * @returns { code, doubt? } 或 null（本学科一个题型都没有）
 */
export function resolveQuestionType(raw, hasOptions, types) {
  if (types.some((t) => t.code === raw)) return { code: raw };
  const k = typeKey(raw);
  if (k) {
    const exact = types.filter((t) => typeKey(t.code) === k || typeKey(t.name) === k);
    if (exact.length === 1) return { code: exact[0].code };
    // "多选题""单选"这种简称；只写"选择题"的先按单选（答案是几个字母、大题名写着多选的，settleChoiceTypes 再改过来）
    const { one, many } = choiceTypes(types);
    if (many && saysMany(k)) return { code: many.code };
    if (one && saysOne(k)) return { code: one.code };
    const near = types.filter((t) => { const n = typeKey(t.name); return n && (n.includes(k) || k.includes(n)); });
    if (near.length === 1) return { code: near[0].code };
    if (one && near.length > 1 && near.every((t) => t.widget === 'choice')) return { code: one.code };
  }
  const choice = types.find((t) => t.widget === 'choice');
  const prose = types.find((t) => t.strategy === 'AI_SCORE_POINTS') || types.find((t) => t.widget !== 'choice');
  const pick = (hasOptions ? choice || prose : prose || choice) || types[0];
  if (!pick) return null;
  const name = pick.name || pick.code;
  return {
    code: pick.code,
    doubt: k ? `模型写的题型是「${String(raw).slice(0, 20)}」，本学科没有这个题型，先按「${name}」放，请核对`
      : `模型没写题型，先按「${name}」放，请核对`,
  };
}

const optionFromObject = (o) => {
  const label = [o.label, o.key, o.letter, o.option].find((v) => typeof v === 'string' && v.trim());
  const text = [o.text, o.content, o.value].find((v) => typeof v === 'string' || typeof v === 'number');
  return label && text != null ? `${label.trim()}. ${text}` : null;
};
const PACKED_SPLIT = /\s+(?=[(（]?[A-HＡ-Ｈ]\s*[.．、:：)）])/;
/** 一项里挤着几个选项（"A. 甲  B. 乙"，照原文一行抄进一项）：拆开。拆出来的标号得是挨着往下的，不然原样留着 */
function splitPacked(x) {
  const parts = x.split(PACKED_SPLIT).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return [x];
  const letters = optionLetters(parts);
  const first = 'ABCDEFGH'.indexOf(letters[0]);
  return first >= 0 && letters.every((l, i) => l === 'ABCDEFGH'[first + i]) ? parts : [x];
}
// 照抄示例的占位（"A. …"）：标号后面什么都没有
const placeholderOption = (x) => textOrNull(x.replace(/^\s*[(（]?[A-Za-zＡ-Ｈ]\s*[.．、:：)）]?\s*/, '')) === null;

/**
 * 选项规整成字符串数组："A. …" 的数组原样（一项里挤着几个的拆开）；{"A":"…"}、[{label,text}]、"A. … B. …" 这几种写法换成数组；
 * 照抄示例的占位项去掉，全是占位就是没有选项；换不出来的返回 { bad: true }（选项丢了，调用方记 doubt）。
 */
export function normalizeOptions(o) {
  if (o == null) return { options: null };
  if (Array.isArray(o)) {
    if (!o.length) return { options: null };
    if (o.every((x) => typeof x === 'string' || typeof x === 'number')) {
      const opts = o.map(String).flatMap(splitPacked).filter((x) => !placeholderOption(x));
      return { options: opts.length ? opts : null };
    }
    const conv = o.map((x) => (x && typeof x === 'object' ? optionFromObject(x) : null));
    return conv.every(Boolean) ? { options: conv } : { options: null, bad: true };
  }
  if (typeof o === 'object') {
    const ents = Object.entries(o).filter(([, v]) => typeof v === 'string' || typeof v === 'number');
    return ents.length ? { options: ents.map(([k, v]) => `${k}. ${v}`) } : { options: null, bad: true };
  }
  if (typeof o === 'string') {
    const parts = o.split(/\s+(?=[A-HＡ-Ｈ]\s*[.．、)）])/).map((x) => x.trim()).filter(Boolean);
    return parts.length >= 2 ? { options: parts } : { options: null, bad: true };
  }
  return { options: null, bad: true };
}

const squash = (x) => String(x || '').normalize('NFKC').replace(/\s+/g, '');

/**
 * 校验、规整模型回来的形状。
 *   整体不对（没有 sections、某部分没有 questions、答案表不是数组）→ 抛错，这一批重试；
 *   单道题写得不规矩但意思明白的 → 纠正、写进 doubt，不连累整批：
 *     题型写成名字 / 本学科没有（resolveQuestionType）；页号写错（这批只有一页就是它，
 *     否则拿题干开头去各页原文里找，找不到才放在前一题那页、记 doubt）；选项写法不对（normalizeOptions）。
 * @param types     本学科题型 [{ code, name, widget, strategy }]（只给 typeCodes 时按编号认）
 * @param pageTexts 这批每页的原文 Map(pageNo → text)，页号写错时拿来找题
 * @returns { sections, answerKey, continuation }
 */
export function validateSplit(data, { typeCodes, pageNos, types = null, pageTexts = null }) {
  if (!data || !Array.isArray(data.sections)) {
    throw bad('split_bad_shape', `拆题结果没有 sections 数组（顶层键：${Object.keys(data || {}).join(',') || '空'}）`);
  }
  const typeList = types || typeCodes.map((code) => ({ code, name: code }));
  const squashed = pageTexts ? new Map([...pageTexts].map(([no, t]) => [no, squash(t)])) : null;
  const locate = (stem) => {
    const k = squash(stem).slice(0, 12);
    if (!squashed || k.length < 4) return [];
    return [...squashed].filter(([, t]) => t.includes(k)).map(([no]) => no);
  };
  const out = [];
  let prevPage = null;
  for (const [si, s] of data.sections.entries()) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.questions)) throw bad('split_bad_shape', `第 ${si + 1} 部分没有 questions 数组`);
    const qs = [];
    for (const [qi, q] of s.questions.entries()) {
      const where = `第 ${si + 1} 部分第 ${qi + 1} 题`;
      if (!q || typeof q !== 'object') throw bad('split_bad_shape', `${where}不是对象`);
      const doubts = [];
      const opt = normalizeOptions(q.options);
      if (opt.bad) doubts.push('选项没读出来（模型给的格式不对），请对照原文补上');
      // 选项里抄进来的手写、批注去掉（「A. lose heart 【批注：失去信心】」）
      if (opt.options) opt.options = opt.options.map((o) => stripMarks(o).text.trim());
      const type = resolveQuestionType(q.questionType, Boolean(opt.options), typeList);
      if (!type) throw bad('split_bad_type', `${where}的题型 ${JSON.stringify(q.questionType)} 不在本学科的题型里（本学科没有配题型）`);
      if (type.doubt) doubts.push(type.doubt);
      const stemMarks = stripMarks(typeof q.stem === 'string' ? q.stem : '');
      const stem = stemMarks.text;
      // 印的答案里混进了手写：手写的不当资料答案（资料答案出答案时为准，手写的可能是错的）
      const ansMarks = stripMarks(textOrNull(q.answer));
      // 模型写了 handwrittenAnswer 就按它（它把【手写：…】原样抄进来的也认），没写就用题干、答案里抄进来的那几处
      const own = stripMarks(typeof q.handwrittenAnswer === 'string' ? q.handwrittenAnswer : '');
      const ownHands = own.hands.length ? own.hands : own.text.trim() ? [own.text] : [];
      const hand = readHandwriting(ownHands.length ? ownHands : [...stemMarks.hands, ...ansMarks.hands]);
      let pageNo = Number(q.pageNo);
      if (!pageNos.includes(pageNo)) {
        const found = pageNos.length === 1 ? pageNos : locate(stem);
        if (found.length === 1) pageNo = found[0];
        else {
          pageNo = prevPage ?? pageNos[0];
          doubts.push(`模型没写对这道题在哪一页（写的是 ${JSON.stringify(q.pageNo ?? null)}），先放在第 ${pageNo} 页，请核对`);
        }
      }
      prevPage = pageNo;
      const said = typeof q.doubt === 'string' && q.doubt.trim() ? [q.doubt.trim()] : [];
      qs.push({
        no: Number.isInteger(Number(q.no)) && q.no !== null && q.no !== '' ? Number(q.no) : null,
        questionType: type.code,
        stem,
        options: opt.options,
        answer: textOrNull(ansMarks.text),
        explanation: textOrNull(stripMarks(textOrNull(q.explanation)).text),
        handwrittenAnswer: hand.answer,
        handwrittenStruck: hand.struck,
        handwrittenUnclear: hand.unclear,
        pageNo,
        doubt: [...said, ...doubts].join('；') || null,
      });
    }
    out.push({
      type: String(s.type || '').trim() || '未分类',
      title: typeof s.title === 'string' ? stripMarks(s.title).text.trim() : '',
      passage: textOrNull(stripMarks(typeof s.passage === 'string' ? s.passage : null).text) ? stripMarks(s.passage).text : null,
      printedCount: Number.isInteger(Number(s.printedCount)) && s.printedCount !== null && s.printedCount !== '' ? Number(s.printedCount) : null,
      continues: s.continues === true,
      questions: qs,
    });
  }
  // 答案表：没给当没有（它是可缺的，题还在）；不是数组算形状不对（重试）；一条里题号、答案缺一样就不收
  const continuation = validateContinuation(data.continuation);
  const answerKey = [];
  if (data.answerKey != null && !Array.isArray(data.answerKey)) throw bad('split_bad_shape', `answerKey 不是数组（收到 ${typeof data.answerKey}）`);
  for (const e of data.answerKey || []) {
    const no = Number(e?.no);
    const answer = textOrNull(e?.answer);
    if (!Number.isInteger(no) || no < 1 || !answer) continue;
    // 答案表在哪一页：用来先在同一个文件里找题（Word 和 Excel 一起导、两边都有第 2 题时）；给错了就当没给
    const pageNo = pageNos.includes(Number(e.pageNo)) ? Number(e.pageNo) : null;
    answerKey.push({ section: textOrNull(e.section), no, answer, explanation: textOrNull(e.explanation), pageNo });
  }
  return { sections: out, answerKey, continuation };
}

/**
 * 接着上一批最后那道题写的部分：null，或者 { stem, options, answer, explanation } 里至少一项（其余 null）。
 * 直接写成一段字的（小模型常这样）当答案收下、标 loose（并回去时在那道题上记一笔让人看接得对不对）；
 * 别的形状抛错（这批重试）。
 */
function validateContinuation(c) {
  if (c == null) return null;
  if (typeof c === 'string') {
    const answer = textOrNull(stripMarks(textOrNull(c)).text);
    return answer ? { stem: null, options: null, answer, explanation: null, loose: true } : null;
  }
  if (typeof c !== 'object' || Array.isArray(c)) throw bad('split_bad_shape', `continuation 不是对象（收到 ${Array.isArray(c) ? '数组' : typeof c}）`);
  const opt = normalizeOptions(c.options);
  if (opt.bad) throw bad('split_bad_shape', 'continuation 的 options 写法认不出来');
  const clean = (v) => textOrNull(stripMarks(textOrNull(v)).text);
  const out = { stem: clean(c.stem), options: opt.options, answer: clean(c.answer), explanation: clean(c.explanation) };
  return Object.values(out).some((v) => v != null) ? out : null;
}

// 大题名称比对：去掉"一、""第二部分"这类序号和空白，一边包含另一边就算同一部分
const secName = (x) => String(x || '').normalize('NFKC').replace(/^\s*(?:第\s*[一二三四五六七八九十\d]+\s*(?:部分|大题)|[一二三四五六七八九十]+|[IVX]+|\d+)\s*[、.．:：]?/i, '').replace(/[\s()（）]/g, '');
function sectionMatches(s, name) {
  const want = secName(name);
  if (!want) return false;
  return [s.title, s.type].some((x) => { const n = secName(x); return n && (n.includes(want) || want.includes(n)); });
}
// 两个答案算不算一样（宽一点：空白、全半角、大小写、分隔符不算；多选题的几个选项字母不分先后）
export const looseSame = (a, b) => {
  const [la, lb] = [a, b].map((x) => (/^[^a-z]*$/.test(String(x ?? '')) ? answerLetters(x) : null));
  if (la && lb) return la.join('') === lb.join('');
  const n = (x) => String(x ?? '').normalize('NFKC').toLowerCase().replace(/[\s/;；,，、|。.]+/g, '');
  return n(a) !== '' && n(a) === n(b);
};

/**
 * 资料的答案表按题号对回题上。返回对不上的条目（由核对页列出来、人看过点"没问题"）。
 * 一个题号只有一道题就是它；几部分都有这个题号时按 section 名称挑，挑不出唯一一道就不填、报出来——
 * 猜错了比没填糟：答案会被当成资料给的，整组确认一点就过去了。
 */
export function applyAnswerKey(sections, entries, { docOf = () => null } = {}) {
  const unmatched = [];
  for (const e of entries) {
    let cands = sections.flatMap((s) => s.questions.filter((q) => q.no === e.no).map((q) => ({ s, q })));
    // 先在答案表所在的那个文件里找（一份 Word 的答案表只管这份 Word 里的题；照片算一份）
    const doc = e.pageNo != null ? docOf(e.pageNo) : null;
    if (cands.length > 1 && doc != null) {
      const same = cands.filter(({ q }) => docOf(q.pageNo) === doc);
      if (same.length) cands = same;
    }
    if (cands.length > 1 && e.section) {
      const hit = cands.filter(({ s }) => sectionMatches(s, e.section));
      if (hit.length) cands = hit;
    }
    if (cands.length !== 1) {
      unmatched.push({ section: e.section, no: e.no, answer: e.answer,
        reason: cands.length ? `几部分都有第 ${e.no} 题，分不清是哪一道` : `拆出来的题里没有第 ${e.no} 题` });
      continue;
    }
    const { q } = cands[0];
    if (q.answer && !looseSame(q.answer, e.answer)) {
      addDoubt(q, `题后写的答案是「${q.answer}」，答案表里是「${e.answer}」，不一样`);
      continue;
    }
    q.answer = q.answer || e.answer;
    if (!q.explanation && e.explanation) q.explanation = e.explanation;
  }
  return unmatched;
}

/**
 * 书上手写的、没划掉的答案当资料答案（用户 2026-12-19 先说"红笔改正的答案直接采用"，
 * 2026-12-20 改成"不按颜色，按有没有划掉、涂掉"：没划掉的就是写的人认定的答案）。
 * 资料上没印答案的题：answer 用手写的，answerFromHand 标出来给核对页看；
 * 印了答案、又和手写的不一样：先按印的，记疑点让人看（不替人选）；
 * 没划掉的有两个以上又不一样（handwrittenUnclear）：不采用，记疑点。
 * 入库后和别的资料答案一样：出答案时以它为准、照样「待核」，AI 做出来不一样的进核答案。
 */
export function adoptHandAnswers(sections, manyCode = null) {
  for (const s of sections) {
    for (const q of s.questions) {
      if (!q.handwrittenAnswer) continue;
      // 多选题在几处各写了一个字母（A、B、D 分开写）：几个都算数，合起来就是答案
      if (q.handwrittenUnclear && manyCode && q.questionType === manyCode) {
        const letters = answerLetters(q.handwrittenAnswer);
        if (letters) { q.handwrittenAnswer = letters.join(''); q.handwrittenUnclear = false; }
      }
      if (q.handwrittenUnclear) {
        addDoubt(q, `书上手写了${q.handwrittenAnswer.split(' / ').map((x) => `「${x}」`).join('和')}，都没划掉，看不出哪个算数（没当资料答案用）`);
      } else if (!q.answer) {
        q.answer = q.handwrittenAnswer;
        q.answerFromHand = true;
      } else if (!looseSame(q.answer, q.handwrittenAnswer)) {
        addDoubt(q, `资料上印的答案是「${q.answer}」，书上手写（没划掉）的是「${q.handwrittenAnswer}」，不一样（先按印的）`);
      }
    }
  }
}

/**
 * 各段拼起来：标了 continues 的接到上一段最后一部分后面（题和原文都接上）；
 * continuations[k] 是第 k 段开头接着上一段最后那道题写的部分（答案、解析写过了页），接到那道题上。
 */
export function mergeChunks(chunkSections, continuations = []) {
  const out = [];
  for (const [k, secs] of chunkSections.entries()) {
    const c = continuations[k];
    if (c) {
      const lastQ = out[out.length - 1]?.questions.at(-1);
      if (lastQ) {
        for (const f of ['stem', 'answer', 'explanation']) if (c[f]) lastQ[f] = lastQ[f] ? `${lastQ[f]}\n${c[f]}` : c[f];
        if (c.options) lastQ.options = [...(lastQ.options || []), ...c.options];
        if (c.loose) addDoubt(lastQ, `答案后半截是从下一批开头接过来的（模型没按格式给，接的是「${c.answer.slice(0, 20)}…」），核对一下接得对不对`);
      } else {
        // 前面一道题都没有：接不上，记在这一段第一道题上让人看，不悄悄丢掉
        const first = secs.find((s) => s.questions.length)?.questions[0];
        const text = [c.stem, c.answer, c.explanation, ...(c.options || [])].filter(Boolean).join(' ');
        if (first) addDoubt(first, `这一段开头有接着上一段写的文字，前面没有题可接：「${text.slice(0, 60)}」`);
      }
    }
    for (const [i, s] of secs.entries()) {
      const last = out[out.length - 1];
      if (i === 0 && s.continues && last) {
        last.questions.push(...s.questions);
        if (s.passage) last.passage = last.passage ? `${last.passage}\n${s.passage}` : s.passage;
        if (!last.printedCount && s.printedCount) last.printedCount = s.printedCount;
        continue;
      }
      const { continues, ...rest } = s;
      out.push({ ...rest, questions: [...s.questions] });
    }
  }
  return out;
}

/** 给每道题一个草稿里的编号（核对时改题、点"没问题"都按它找）。 */
export function assignIds(sections, start = 1) {
  let n = start;
  for (const s of sections) for (const q of s.questions) q.id = q.id || `q${n++}`;
  return n;
}

// ---- 一批一批地拆（排队、落库在 import-queue.js）----------------------------------------------
// 一批（piece）= { pages: [页号…], offFrom, offTo }：几整页，或者一页里的一截（第 offFrom 到 offTo 个字，offTo 为 null 是到页尾）。

/** 交给模型的页：切过的那一页只给那一截字。pageMap: Map(页号 → { pageNo, printedPage, text, source }) */
export function piecePages(piece, pageMap) {
  return piece.pages.map((no) => {
    const p = pageMap.get(no);
    if (!p) throw bad('split_page_missing', `第 ${no} 页的文字找不到了`);
    if (piece.pages.length === 1 && (piece.offFrom || piece.offTo != null)) {
      return { ...p, text: String(p.text || '').slice(piece.offFrom || 0, piece.offTo ?? undefined) };
    }
    return p;
  });
}

/**
 * 这一批前面紧挨着的那段字（给模型看尾巴、认出开头是不是接着上一题写的）：同一页前面那截，或者按页序的上一页。
 * order 是这一轮要拆的页号（按页序）；第一批前面没有，返回 null。
 * @returns { text, pageNo, samePage } | null
 */
export function textBefore(piece, order, pageMap) {
  const first = piece.pages[0];
  if (piece.offFrom > 0) return { text: String(pageMap.get(first)?.text || '').slice(0, piece.offFrom), pageNo: first, samePage: true };
  const i = order.indexOf(first);
  if (i <= 0) return null;
  return { text: String(pageMap.get(order[i - 1])?.text || ''), pageNo: order[i - 1], samePage: false };
}

/**
 * 切成两半：几页的按页对半分；一页（或一截）的在中间附近的行首切，题号开头的行优先（不把一道题切成两半），
 * 两边都至少 SPLIT_MIN_PIECE_CHARS 字。切不动返回 null。
 * 前一半的 pages[0]、offFrom 和原来一样（库里那一行就地改），后一半是新的一行。
 */
export function halvePiece(piece, pageMap) {
  if (piece.pages.length > 1) {
    const mid = Math.ceil(piece.pages.length / 2);
    return [{ pages: piece.pages.slice(0, mid), offFrom: 0, offTo: null }, { pages: piece.pages.slice(mid), offFrom: 0, offTo: null }];
  }
  const text = String(pageMap.get(piece.pages[0])?.text || '');
  const from = piece.offFrom || 0;
  const to = piece.offTo ?? text.length;
  if (to - from < 2 * SPLIT_MIN_PIECE_CHARS) return null;
  const mid = (from + to) / 2;
  let best = null;
  for (let i = from + SPLIT_MIN_PIECE_CHARS; i <= to - SPLIT_MIN_PIECE_CHARS; i++) {
    if (text[i - 1] !== '\n') continue;
    const eol = text.indexOf('\n', i);
    const rank = QUESTION_START.test(text.slice(i, eol < 0 || eol > to ? to : eol)) ? 0 : 1;
    const d = Math.abs(i - mid);
    if (!best || rank < best.rank || (rank === best.rank && d < best.d)) best = { i, rank, d };
  }
  if (!best) return null;
  return [{ pages: piece.pages, offFrom: from, offTo: best.i }, { pages: piece.pages, offFrom: best.i, offTo: piece.offTo ?? null }];
}

/** 模型的回复里取 JSON：去掉思考段；不是纯 JSON 的（```json 围栏、前后有话）取第一个 { 到最后一个 } 之间。取不出来返回 null。 */
export function parseModelJSON(content) {
  const t = String(content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  for (const cand of [t, t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)]) {
    try {
      const v = JSON.parse(cand);
      if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) return v;
    } catch { /* 下一个 */ }
  }
  return null;
}

/**
 * 拆一批：一次调用。失败抛错（e.code 见 splitFailure；e.cost 是这次已经花掉的钱）。
 * @returns { sections, answerKey, continuation, cost }
 */
export async function splitPiece(env, { subjectId, subjectName, types, sectionTypes, pages, before = null, settings }) {
  const prev = before ? { title: '', type: before.samePage ? `第 ${before.pageNo} 页前面那部分` : `第 ${before.pageNo} 页的最后一部分`, lastNo: null } : null;
  const tail = before ? tailOf(before.text) || null : null;
  const prompt = splitPrompt({ subjectName, types, sectionTypes, chunk: pages, prev, tail });
  const r = await chat(env, {
    purpose: 'TEXT_PARSING', feature: 'import_split', subjectId, settings, json: true, maxTokens: 8000, timeoutMs: SPLIT_TIMEOUT_MS,
    messages: [{ role: 'user', content: prompt }],
  });
  const cost = costOf(settings, r.usage) ?? 0;
  const data = parseModelJSON(r.content);
  if (!data) {
    const e = r.finishReason === 'length'
      ? bad('ai_truncated', `写到长度上限被截断（写了 ${r.usage?.completion_tokens ?? '?'} token）`)
      : bad('ai_bad_json', String(r.content || '').trim() ? '回的不是完整的 JSON' : '回的是空的');
    e.cost = cost;
    throw e;
  }
  try {
    const pageNos = pages.map((p) => p.pageNo);
    return { ...validateSplit(data, { typeCodes: types.map((t) => t.code), pageNos, types, pageTexts: new Map(pages.map((p) => [p.pageNo, p.text])) }), cost };
  } catch (e) {
    e.cost = cost;
    throw e;
  }
}

/**
 * 没拆成的原因，给人看（不带资料原文）。shrink：切小了可能就好（太长、太慢、写坏了 JSON）。
 */
export function splitFailure(e) {
  const code = e?.code || 'split_failed';
  const providerMsg = e?.detail ? String(e.detail?.error?.message || e.detail?.message || '').slice(0, 80) : '';
  const reasons = {
    ai_timeout: `模型 ${SPLIT_TIMEOUT_MS / 1000} 秒还没写完`,
    ai_truncated: `模型${e?.message || '写到长度上限被截断'}`,
    ai_bad_json: `模型${e?.message || '回的不是完整的 JSON'}`,
    ai_unavailable: '连不上 AI 服务',
    ai_not_configured: '「文字解析 AI」和「图片解析 AI」都没配',
    split_page_missing: e?.message,
    ai_error: e?.status === 429 ? 'AI 服务商限流（这个账号一分钟内用得太多）'
      : e?.status === 503 ? `AI 服务商那边忙不过来（HTTP 503${providerMsg ? `：${providerMsg}` : ''}）`
      : `AI 服务报错（HTTP ${e?.status ?? '?'}${providerMsg ? `：${providerMsg}` : ''}）`,
  };
  return {
    code,
    reason: reasons[code] || `模型回的格式不对：${String(e?.message || e).slice(0, 120)}`,
    shrink: ['ai_timeout', 'ai_truncated', 'ai_bad_json'].includes(code),
    // 等一会儿就好的：不算重试次数、往后排、这次醒来不再领新的批
    busy: code === 'ai_error' && AI_BUSY_STATUS.has(e?.status),
  };
}

/**
 * 各批的结果（按页序）合成整份：跨批的部分并回、接着写的答案接回、答案表对回题上、选择题答案规整成字母。
 * @returns { sections, answerKeyUnmatched }
 */
export function assembleSplit(results, pages, types) {
  const sections = mergeChunks(results.map((r) => r.sections), results.map((r) => r.continuation));
  // 问答题答案里的分点被拆成了题的，按原文并回那道题的答案（lib/import-essay.js）。排在对答案表之前：片段的题号会撞上真题号
  essayFromSource(sections, pages, types);
  const docOfPage = new Map(pages.map((p) => [p.pageNo, p.source ? `${p.source.kind}:${p.source.filename}` : '照片']));
  // 书上手写的按原文那几处读（拆题的模型常只抄一处、把「（划掉）」丢掉）
  handFromSource(sections, pages);
  const answerKeyUnmatched = applyAnswerKey(sections, results.flatMap((r) => r.answerKey || []), { docOf: (n) => docOfPage.get(n) ?? null });
  settleChoiceTypes(sections, types);
  // 印的答案（题后的、答案表里的）都对回去之后，再用手写的（没划掉的）补没有答案的题
  adoptHandAnswers(sections, choiceTypes(types).many?.code);
  // 模型丢了的选项从原文抄回来（lib/import-options.js）
  fillOptionsFromSource(sections, pages, types);
  // 选项补齐了、手写的答案也用上了，再定一遍（答案 ABE 的 E 可能刚从原文抄回来）
  settleChoiceTypes(sections, types);
  return { sections, answerKeyUnmatched };
}
