// AI 拆题（改进阶段 2 第三期，PRD P3-C2）：把识别出来的整份文字拆成大题和题目。
//
// 文字按页序拼起来、几页一段交给文本模型（「文字解析 AI」那一档，没配就回落到「图片解析 AI」），
// 一段一次调用。模型只能填固定的几个字段；形状校验不过整段重试一次，再不过整份记"拆题失败"、保留文字，
// 管理员可以点重试——**不拿半份拆题结果去核对**：缺了的那几页在核对页上看起来就像"这几页没有题"。
//
// 跨段的大题：后一段的第一部分如果是接着前一段最后一部分往下写的（同一篇阅读、同一组选择题），
// 模型在那一部分上标 continues: true，这里把它并回去。
//
// 资料里的答案（2026-12，用户："我手上的材料里面可能就包含答案了，这块你要解析出来"）：
//   题后印着的（「答案：B」、题干括号里已经填好的）写进这道题的 answer，解析写进 explanation；
//   集中列在一处的（章末「参考答案」、答案表、「1-5 BCADB」）写进 answerKey，这里按题号对回题上（applyAnswerKey）。
//   手写在题旁的仍是 handwrittenAnswer——那是做题的人写的，可能是错的，只拿来比、不采用。
import { chatJSON, costOf, mapLimit } from './ai.js';
import { kindName, QUESTION_START } from '../import/doc-text.js';

export const SPLIT_PAGES_PER_CALL = 4;
export const SPLIT_CHARS_PER_CALL = 9000;
export const SPLIT_CONCURRENCY = 3;
// 一次调用最多让模型写多少（估算的 token）。调用给的上限是 8000，留一倍余量：模型爱缩进、估算有误差。
// 只按输入字数切不够（2026-12，用户的教育心理学复习资料）：选择题一道题的 JSON 外壳（键名、四个选项的引号）
// 比题目本身还长，4 段 6000 字的选择题要写出 82 道、估计 6300–7400 token，贴着上限，超了 JSON 被截断、整份拆题失败。
export const SPLIT_TOKENS_PER_CALL = 4000;
// 后一次调用给它看前一次最后这么多字，好认出开头是不是接着上一题写的（答案、解析写到下一段去了）
export const SPLIT_TAIL_CHARS = 600;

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
  const typeList = types.map((t) => `${t.code}（${t.name}${t.widget === 'choice' ? '，有 A–D 选项' : ''}）`).join('；');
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
    '- 选择题的 options 写成 ["A. …","B. …","C. …","D. …"]；不是选择题 options 写 null。',
    '- 阅读、段落填空的原文写进 passage；书上写了本部分题数（如"(1×25)"）就写进 printedCount，没写就 null。',
    '- 资料里印着这道题的答案就照抄进 answer：题后的「答案：B」「【答案】B」、表格里的答案列、题干括号里已经填好的选项都算'
      + '（题干里把填好的答案去掉、留空括号）；选择题只写字母，填空题几个空的答案按顺序用「；」隔开；没有写 null。',
    '- 资料里有这道题的解析、讲解就照抄进 explanation，没有写 null。答案和解析都不要混进题干。',
    '- 名词解释写成「1. 术语：解释」「1. 术语」下一行接解释的，术语写进 stem，解释照抄进 answer。',
    '- 名词解释、简答、论述这类题，题目后面紧跟着、到下一题开始之前的整段文字就是资料给的参考答案（前面没写「答」「答案」也是），'
      + '整段照抄进 answer、保留换行，不要拆成题，也不要混进题干。',
    '- 参考答案里常有自己的分点和小标题（「一、」「1.」「（1）」「①」），它们是答案的一部分，不是新的题。'
      + '判断是不是下一题：题号接着上一题往下数（上一题是 3，下一题就是 4），而且是在提问或提要求（「简述……」「……有哪些？」「请论述……」）。',
    '- 题目旁边有手写的答案（不是印的）写进 handwrittenAnswer，没有写 null；印的答案写 answer，不写这里。',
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
      '"questions":[{"no":1,"questionType":"…","stem":"…","options":null,"answer":null,"explanation":null,"handwrittenAnswer":null,"pageNo":1,"doubt":null}]}],' +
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

/**
 * 校验模型回来的形状。题型不认识、页号不在这一段、字段类型不对都算不合格（抛错、整段重试）。
 * @returns { sections, answerKey }
 */
export function validateSplit(data, { typeCodes, pageNos }) {
  if (!data || !Array.isArray(data.sections)) {
    throw bad('split_bad_shape', `拆题结果没有 sections 数组（顶层键：${Object.keys(data || {}).join(',') || '空'}）`);
  }
  const out = [];
  for (const [si, s] of data.sections.entries()) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.questions)) throw bad('split_bad_shape', `第 ${si + 1} 部分没有 questions 数组`);
    const qs = [];
    for (const [qi, q] of s.questions.entries()) {
      const where = `第 ${si + 1} 部分第 ${qi + 1} 题`;
      if (!q || typeof q !== 'object') throw bad('split_bad_shape', `${where}不是对象`);
      if (!typeCodes.includes(q.questionType)) throw bad('split_bad_type', `${where}的题型 ${JSON.stringify(q.questionType)} 不在本学科的题型里`);
      if (q.options != null && (!Array.isArray(q.options) || q.options.some((o) => typeof o !== 'string'))) {
        throw bad('split_bad_shape', `${where}的 options 不是字符串数组`);
      }
      const pageNo = Number(q.pageNo);
      if (!pageNos.includes(pageNo)) throw bad('split_bad_page', `${where}的 pageNo=${JSON.stringify(q.pageNo)} 不在这一段（${pageNos.join('、')}）`);
      qs.push({
        no: Number.isInteger(Number(q.no)) && q.no !== null && q.no !== '' ? Number(q.no) : null,
        questionType: q.questionType,
        stem: typeof q.stem === 'string' ? q.stem : '',
        options: q.options && q.options.length ? q.options : null,
        answer: textOrNull(q.answer),
        explanation: textOrNull(q.explanation),
        handwrittenAnswer: typeof q.handwrittenAnswer === 'string' && q.handwrittenAnswer.trim() ? q.handwrittenAnswer.trim() : null,
        pageNo,
        doubt: typeof q.doubt === 'string' && q.doubt.trim() ? q.doubt.trim() : null,
      });
    }
    out.push({
      type: String(s.type || '').trim() || '未分类',
      title: typeof s.title === 'string' ? s.title.trim() : '',
      passage: typeof s.passage === 'string' && s.passage.trim() ? s.passage : null,
      printedCount: Number.isInteger(Number(s.printedCount)) && s.printedCount !== null && s.printedCount !== '' ? Number(s.printedCount) : null,
      continues: s.continues === true,
      questions: qs,
    });
  }
  // 答案表：没给、不是数组都当没有（它是可缺的，题还在）；一条里题号、答案缺一样就不收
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

/** 接着上一段最后那道题写的部分：null，或者 { stem, options, answer, explanation } 里至少一项（其余 null）。形状不对抛错（整段重试）。 */
function validateContinuation(c) {
  if (c == null) return null;
  if (typeof c !== 'object' || Array.isArray(c)) throw bad('split_bad_shape', `continuation 不是对象（收到 ${typeof c}：${String(JSON.stringify(c)).slice(0, 40)}）`);
  if (c.options != null && (!Array.isArray(c.options) || c.options.some((o) => typeof o !== 'string'))) {
    throw bad('split_bad_shape', 'continuation 的 options 不是字符串数组');
  }
  const out = { stem: textOrNull(c.stem), options: c.options?.length ? c.options : null, answer: textOrNull(c.answer), explanation: textOrNull(c.explanation) };
  return Object.values(out).some((v) => v != null) ? out : null;
}

// 大题名称比对：去掉"一、""第二部分"这类序号和空白，一边包含另一边就算同一部分
const secName = (x) => String(x || '').normalize('NFKC').replace(/^\s*(?:第\s*[一二三四五六七八九十\d]+\s*(?:部分|大题)|[一二三四五六七八九十]+|[IVX]+|\d+)\s*[、.．:：]?/i, '').replace(/[\s()（）]/g, '');
function sectionMatches(s, name) {
  const want = secName(name);
  if (!want) return false;
  return [s.title, s.type].some((x) => { const n = secName(x); return n && (n.includes(want) || want.includes(n)); });
}
// 两个答案算不算一样（宽一点：空白、全半角、大小写、分隔符不算）
export const looseSame = (a, b) => {
  const n = (x) => String(x ?? '').normalize('NFKC').toLowerCase().replace(/[\s/;；,，、|。.]+/g, '');
  return n(a) !== '' && n(a) === n(b);
};
const addDoubt = (q, text) => { q.doubt = q.doubt ? `${q.doubt}；${text}` : text; };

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

/** 选择题的资料答案规整成字母（"（B）""b.""Ｂ" → "B"）；规整不出来的原样留着，由体检报出来。 */
export function normalizeAnswers(sections, choiceCodes) {
  for (const s of sections) {
    for (const q of s.questions) {
      if (!q.answer || !choiceCodes.has(q.questionType)) continue;
      const t = q.answer.normalize('NFKC').toUpperCase().replace(/[\s()（）.．、。:：【】\[\]]/g, '');
      if (/^[A-Z]$/.test(t)) q.answer = t;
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

/**
 * 拆一份（或几页）文字。
 * @returns { sections, cost, calls }
 */
export async function splitPages(env, { subjectId, subjectName, types, sectionTypes, pages, settings, prevSection = null }) {
  const chunks = chunkPages(pages);
  const typeCodes = types.map((t) => t.code);
  let cost = 0;
  let calls = 0;
  // 段与段之间有先后（后一段要知道前一段最后一部分是什么），但"知道"只是给模型一个提示，
  // 不等前一段拆完：提示里给的是前一段最后一页的页号，续写由合并那一步按 continues 处理。
  const results = await mapLimit(chunks, SPLIT_CONCURRENCY, async (chunk, ci) => {
    const pageNos = chunk.map((p) => p.pageNo);
    const prev = ci === 0 ? prevSection : { title: '', type: `第 ${chunks[ci - 1].at(-1).pageNo} 页的最后一部分`, lastNo: null };
    const tail = ci === 0 ? null : tailOf(chunks[ci - 1].at(-1).text);
    const prompt = splitPrompt({ subjectName, types, sectionTypes, chunk, prev, tail });
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      calls++;
      try {
        const r = await chatJSON(env, {
          purpose: 'TEXT_PARSING', feature: 'import_split', subjectId, settings, maxTokens: 8000, timeoutMs: 120000,
          messages: [{ role: 'user', content: prompt }],
        });
        const c1 = costOf(settings, r.usage);
        if (c1 != null) cost += c1;
        return validateSplit(r.data, { typeCodes, pageNos });
      } catch (e) {
        lastErr = e;
      }
    }
    throw bad(lastErr?.code === 'split_bad_type' || lastErr?.code?.startsWith?.('split_') ? lastErr.code : 'split_failed',
      `第 ${pageNos.join('、')} 页拆题失败：${lastErr?.message || lastErr}`);
  });
  const sections = mergeChunks(results.map((r) => r.sections), results.map((r) => r.continuation));
  const docOfPage = new Map(pages.map((p) => [p.pageNo, p.source ? `${p.source.kind}:${p.source.filename}` : '照片']));
  const answerKeyUnmatched = applyAnswerKey(sections, results.flatMap((r) => r.answerKey), { docOf: (n) => docOfPage.get(n) ?? null });
  normalizeAnswers(sections, new Set(types.filter((t) => t.widget === 'choice').map((t) => t.code)));
  return { sections, answerKeyUnmatched, cost, calls };
}
