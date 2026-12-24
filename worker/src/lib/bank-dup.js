// 查重（2026-12-22，用户："如果上传相同的试卷，是不是会出现相同的题呀？……如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）。
//
// 要加进题库的题，和同一门学科里没停用的题比、也和同一份资料里前面的题比：
//   题干、选项、答案都一样（资料没写答案的，题干、选项一样就算）→ 排除，不加；
//   题一样、答案不一样 → 不替人决定：照样加，但先让人看一眼（多半是有一边错了）；
//   几乎一样（差一两个字，多半是拍照认错字；也可能是"正确的是 / 错误的是"两道题）→ 同上，让人看一眼。
// 有原文的（阅读、完形、段落填空）按整篇比：同一篇、每道题都有了才整篇排除——少一道题，整篇就凑不满题量、抽不出来。
//
// 三条加题的路，导入资料（routes/admin-import-jobs.js）、上传 Word / 题库文件（routes/admin-import.js）都从这里取，
// 不各写一套；仓库里的种子文件不查（那是人整理好、测过的）。
import { answerLetters, lettersOf } from './choice.js';
import { pointsNotIn } from './answer-points.js';
import { SPELL_TYPE, sharesSense, wordKey } from './word-sense.js';

// ---- 归一化：空白、全半角、大小写、标点写法、选项标号不同，都算一样 ----

const half = (x) => String(x ?? '').replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
// 有意思的标点先换成私用区的字符，躲过下面"标点一律去掉"：1.5 和 15、1/2 和 12、-5 和 5、5% 和 5 不是一回事
const DIGIT_MARK = { '.': '\ue000', '/': '\ue001', ':': '\ue002' };
export function normText(x) {
  return half(x).toLowerCase()
    .replace(/[’‘'`]/g, '')
    .replace(/(?<=\d)[./:](?=\d)/g, (c) => DIGIT_MARK[c])
    .replace(/[-–−](?=\d)/g, '\ue003')
    .replace(/%/g, '\ue005')
    .replace(/[\s\p{P}$]+/gu, ' ')
    // 英文单词之间、数字之间的空格留着（every day / everyday），汉字旁边的去掉
    .replace(/(?<=[a-z]) (?=[a-z])|(?<=\d) (?=\d)/g, '\ue004')
    .replace(/ /g, '');
}
const LABEL = /^\s*[(（]?\s*(?:[A-ZＡ-Ｚ]\s*[)）.．、:：]|[a-zａ-ｚ]\s*[)）.．、:：](?![a-z]))\s*[)）]?\s*/;
const bareOption = (o) => String(o ?? '').replace(LABEL, '');
/** 选项的文字（去掉标号）。归一化之后有空的、有两个一样的（its / it's、标点题），就退回只去空白的原文。 */
function optionTexts(options) {
  if (!options?.length) return [];
  const bare = options.map(bareOption);
  const n = bare.map(normText);
  return n.some((t) => !t) || new Set(n).size < n.length ? bare.map((t) => half(t).replace(/\s+/g, '')) : n;
}

// ---- 去库里找候选：SQL 里算不了上面那一套，先按"去掉常见标点之后开头 8 个字、结尾 8 个字"粗筛 ----
// 同一串字符在 SQL 里去、在这里也去，两边算出来的必须一样（bank-dup.test.mjs 拿真的 SQLite 对过）

const KEY_LEN = 8;
const WINDOW = 60;
const STRIP = [...' \t\n\r\u00a0\u3000,.;:?!()[]{}_"\'`-/\\$*，。、；：？！（）【】《》“”‘’—…·．＿～'];
const STRIP_RE = new RegExp(`[${STRIP.map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}]+`, 'g');
export function coarseKeys(raw) {
  const s = String(raw ?? '');
  // 先按长度切一刀再按字拆：60 个字最多占 120 个编码单位，整段原文不用全拆开
  const t = `${[...s.slice(0, WINDOW * 2)].slice(0, WINDOW).join('')}\n${[...s.slice(-WINDOW * 2)].slice(-WINDOW).join('')}`
    .replace(STRIP_RE, '').replace(/[A-Z]+/g, (c) => c.toLowerCase());
  const chars = [...t];
  return chars.length ? [chars.slice(0, KEY_LEN).join(''), chars.slice(-KEY_LEN).join('')] : null;
}
const cleanSql = (expr) => {
  const at = (c) => `char(${c.codePointAt(0)})`;
  return `lower(${STRIP.reduce((e, c) => `replace(${e}, ${at(c)}, '')`,
    `substr(${expr}, 1, ${WINDOW}) || char(10) || substr(${expr}, -${WINDOW})`)})`;
};
const questionRaw = (q) => `${q.stem ?? ''}${q.options?.length ? JSON.stringify(q.options) : ''}`;
// 候选最多取这么多（一次导入最多 50 页，两百来道题）。两头都对得上的排在前面：真重复的不会被"以上都对"结尾的一大片挤掉
const MAX_CANDIDATES = 1000;
const HEAD = `substr(k.t, 1, ${KEY_LEN}) IN (SELECT value FROM json_each(?2))`;
const TAIL = `substr(k.t, -${KEY_LEN}) IN (SELECT value FROM json_each(?3))`;

/** 候选题（没有原文的那些），带上哪份卷、资料答案。?1 学科，?2 开头的键（JSON 数组），?3 结尾的键。 */
export const QUESTION_CANDIDATES_SQL = `
  WITH k AS MATERIALIZED (
    SELECT question_id, ${cleanSql(`(coalesce(stem, '') || CASE WHEN options IS NULL OR options = '[]' THEN '' ELSE options END)`)} AS t
      FROM questions WHERE subject_id = ?1 AND retired_at IS NULL)
  SELECT q.question_id, q.exam_id, e.label, q.ord, q.question_type, q.stem, q.options, q.answer, f.book_answer, s.writing_prompt
    FROM k JOIN questions q ON q.question_id = k.question_id
    JOIN sections s ON s.section_id = q.section_id
    JOIN exams e ON e.exam_id = q.exam_id
    LEFT JOIN answer_review_flags f ON f.question_id = q.question_id
   WHERE coalesce(s.passage_text, '') = '' AND k.t <> ''
     AND (${HEAD} OR ${TAIL})
   ORDER BY (${HEAD} AND ${TAIL}) DESC, e.order_key, q.exam_id, q.ord, q.question_id LIMIT ${MAX_CANDIDATES}`;
/** 原文像是同一篇的那几部分的题。 */
export const PASSAGE_CANDIDATES_SQL = `
  WITH k AS MATERIALIZED (
    SELECT s.section_id, ${cleanSql('s.passage_text')} AS t
      FROM sections s JOIN exams e ON e.exam_id = s.exam_id JOIN courses c ON c.course_code = e.course_code
     WHERE c.subject_id = ?1 AND coalesce(s.passage_text, '') <> '')
  SELECT q.question_id, q.exam_id, e.label, q.ord, q.question_type, q.stem, q.options, q.answer, f.book_answer, s.writing_prompt,
         s.section_id, s.passage_text
    FROM k JOIN sections s ON s.section_id = k.section_id
    JOIN questions q ON q.section_id = s.section_id AND q.retired_at IS NULL
    JOIN exams e ON e.exam_id = q.exam_id
    LEFT JOIN answer_review_flags f ON f.question_id = q.question_id
   WHERE k.t <> '' AND (${HEAD} OR ${TAIL})
   ORDER BY (${HEAD} AND ${TAIL}) DESC, e.order_key, q.exam_id, s.section_id, q.ord, q.question_id LIMIT ${MAX_CANDIDATES}`;

/** 同样拼写的单词（背单词的题）。?1 学科，?2 拼写（小写，JSON 数组）。 */
export const WORD_CANDIDATES_SQL = `
  SELECT q.question_id, q.exam_id, e.label, q.ord, q.stem, COALESCE(q.answer, i.answer) AS word
    FROM questions q JOIN exams e ON e.exam_id = q.exam_id
    LEFT JOIN question_items i ON i.question_id = q.question_id AND i.item_ord = 1
   WHERE q.subject_id = ?1 AND q.question_type = '${SPELL_TYPE}' AND q.retired_at IS NULL
     AND lower(trim(COALESCE(q.answer, i.answer))) IN (SELECT value FROM json_each(?2))
   ORDER BY e.order_key, q.exam_id, q.ord, q.question_id LIMIT ${MAX_CANDIDATES}`;

// ---- 比 ----

/**
 * 单词（看中文写英文、写着答案的）不按题面逐字比：同一个词几处写法常不一样（有没有词性、「（使）」、意思多写一个），
 * 而意思一样的两个词（depress / frustrate 都是「使沮丧」）题面反而一样。看拼写，再看意思有没有重的。
 */
const isWord = (q) => q.type === SPELL_TYPE && Boolean(String(q.answer ?? '').trim());

/** 两串字差几个（插、删、换各算一个）。超过 max 就不往下算了，回 max + 1。 */
export function distance(a, b, max) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let x = a.length;
  let y = b.length;
  while (x > i && y > i && a[x - 1] === b[y - 1]) { x--; y--; }
  const n = x - i;
  const m = y - i;
  if (Math.abs(n - m) > max) return max + 1;
  if (!n || !m) return Math.max(n, m);
  let prev = Array.from({ length: m + 1 }, (_, j) => (j <= max ? j : max + 1));
  for (let r = 1; r <= n; r++) {
    const row = new Array(m + 1).fill(max + 1);
    if (r <= max) row[0] = r;
    let best = row[0];
    for (let c = Math.max(1, r - max); c <= Math.min(m, r + max); c++) {
      row[c] = Math.min(prev[c - 1] + (a[i + r - 1] === b[i + c - 1] ? 0 : 1), prev[c] + 1, row[c - 1] + 1, max + 1);
      if (row[c] < best) best = row[c];
    }
    if (best > max) return max + 1;
    prev = row;
  }
  return prev[m];
}
const near = (a, b, max) => max > 0 && distance(a, b, max) <= max;

const shown = (x, n = 30) => { const t = String(x ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const INPUT = new Set(['BLANK', 'OPTION']);
const JUDGE = new Set(['SCORE_POINT', 'STEP']);

/**
 * 一道题规整成好比的样子。raw：{ id, no, type, stem, options（数组）, answer, items: [{kind, answer, altAnswers}], book, … }
 * identity 是题面（题干 + 选项，选项不管先后）；written 是它的答案（几处写着的都算，有一个对上就行）。
 */
function prepare(raw) {
  const options = raw.options?.length ? raw.options : null;
  // 作文的题干常是同一句"请根据所提供材料……"，真正的要求在这一部分的写作要求里（英语 20 道作文里有 4 道题干一字不差）
  const stem = normText(raw.prompt ? `${raw.stem ?? ''} ${raw.prompt}` : raw.stem);
  const texts = optionTexts(options);
  const items = raw.items || [];
  const points = items.filter((r) => JUDGE.has(r.kind)).map((r) => String(r.answer ?? '').trim()).filter(Boolean);
  const blanks = items.filter((r) => INPUT.has(r.kind));
  const written = [];      // 答案的原话（给人看、逐字比）
  if (raw.answer != null && String(raw.answer).trim()) written.push(String(raw.answer).trim());
  if (points.length) written.push(points.join('；'));
  if (blanks.length && blanks.every((r) => String(r.answer ?? '').trim())) {
    written.push(blanks.map((r) => String(r.answer).trim()).join('；'));
    if (blanks.length === 1) written.push(...(blanks[0].altAnswers || []).map(String));
  }
  if (raw.book != null && String(raw.book).trim()) written.push(String(raw.book).trim());
  return {
    ...raw, options, texts, points, written,
    text: `${stem}|${texts.join('|')}`,
    identity: stem || texts.length ? `${stem}\u0001${[...texts].sort().join('\u0002')}` : null,
    bare: !stem,
  };
}

/**
 * 答案归一化之后的几种样子：选择题是选项的文字（选项先后不同也对得上），另记字母；别的是答案的字。
 * 用到才算：论述题的参考答案一道上千字，一份资料几十道，全算一遍要几毫秒（免费档一次请求只有 10 毫秒 CPU）。
 */
function answerForms(q) {
  if (q.cached) return q.cached;
  const forms = new Set();
  const letters = new Set();
  for (const w of q.written) {
    if (q.options) {
      const all = lettersOf(q.options);
      const ls = answerLetters(w, q.options);
      if (ls) {
        forms.add(ls.map((l) => q.texts[all.indexOf(l)]).sort().join('\u0002'));
        letters.add(ls.join(''));
        continue;
      }
      // 答案写成「B. 乙」或者就是选项的那句话
      const k = q.texts.indexOf(normText(bareOption(w)));
      if (k >= 0) { forms.add(q.texts[k]); letters.add(all[k]); continue; }
    }
    const t = normText(w);
    if (t) forms.add(t);
  }
  q.cached = { forms, letters };
  return q.cached;
}

/** 答案：'same' 一样；'none' 新的这道没写答案；'old-none' 库里那道没有答案；'diff' 不一样。loose：选项文字差几个字时按字母比。 */
function compareAnswers(n, old, loose = false) {
  if (!n.written.length) return 'none';
  if (!old.written.length) return 'old-none';
  // 同一份资料再传一次，参考答案一字不差：不用归一化就知道
  if (!n.options && n.written.some((w) => old.written.includes(w))) return 'same';
  const [a, b] = [answerForms(n), answerForms(old)];
  if (!a.forms.size) return 'none';
  if (!b.forms.size) return 'old-none';
  for (const f of a.forms) if (b.forms.has(f)) return 'same';
  if (loose && n.options && old.options) for (const l of a.letters) if (b.letters.has(l)) return 'same';
  if (n.options) return 'diff';
  // 按采分点存着的：采分点是从资料那一大段里压短的，不逐字比
  if (old.points.length > 1 && n.written.some((w) => pointsNotIn(old.points, w).length === 0)) return 'same';
  // 大段参考答案：两次拍照、两次抄差几个字不算不一样
  for (const f of a.forms) {
    if (f.length < 40) continue;
    for (const g of b.forms) if (near(f, g, Math.min(20, Math.floor(f.length * 0.05)))) return 'same';
  }
  return 'diff';
}
const sameKind = (a, b) => a.type === b.type || Boolean(a.options && b.options);
const stemRoom = (t) => (t.length < 20 ? 0 : Math.min(6, Math.max(1, Math.floor(t.length * 0.03))));

const placeOf = (m) => (m.where === 'bank' ? `《${m.label}》第 ${m.no} 题` : `这份资料里${m.no != null ? `第 ${m.no} 题` : '前面那道'}`);
const answerShown = (q) => {
  const w = q.written[0];
  if (!w) return '没写';
  if (!q.options) return `「${shown(w)}」`;
  const ls = answerLetters(w, q.options);
  if (!ls) return `「${shown(w)}」`;
  return `「${ls.map((l) => { const o = q.options[lettersOf(q.options).indexOf(l)]; return `${l}. ${shown(bareOption(o), 16)}`; }).join('；')}」`;
};
/** 两段话第一处不一样的地方，各带前后几个字：「…叙述正确的是…」/「…叙述错误的是…」 */
function firstDiff(a, b) {
  const [A, B] = [a, b].map((t) => [...t.replace(/[\ue000-\uf8ff|]/g, ' ')]);
  let i = 0;
  while (i < A.length && i < B.length && A[i] === B[i]) i++;
  const cut = (X) => `${i > 6 ? '…' : ''}${X.slice(Math.max(0, i - 6), i + 8).join('')}${X.length > i + 8 ? '…' : ''}`;
  return [cut(A), cut(B)];
}

/**
 * 核心：要加的题 sections（[{ passage, questions: [raw…] }]，id 在整份里唯一）和候选 bank 比。
 * bank.questions：没有原文的候选题；bank.passages：[{ passage, questions }]。
 * keep：人说了"还是要加"的题 id，照样列出来，只是不排除。
 * @returns {{ duplicates, excluded: Set<id>, flags, wordsElsewhere }}
 *   duplicates：[{ ids, kept, where: 'bank'|'here', examId, questionId, label, no, title, stem, noAnswer }]，整篇的一条里有几个 id
 *   flags：要人看一眼的 [{ id（稳定）, kind, qid?, sectionIdx?, message, advice（核对页上怎么处理）, examId?, questionId? }]
 *   wordsElsewhere：题库里别处也有、为了那一组单词完整照样加的有几个
 */
export function matchDuplicates(sections, bank, { keep = [] } = {}) {
  const keepSet = new Set(keep);
  const duplicates = [];
  const flags = [];
  const excluded = new Set();
  const dup = (ids, m, extra) => {
    const kept = ids.some((id) => keepSet.has(id));
    duplicates.push({ ids, kept, where: m.where, examId: m.examId ?? null, questionId: m.where === 'bank' ? m.id : null, label: m.label ?? null, no: m.no ?? null, ...extra });
    if (!kept) for (const id of ids) excluded.add(id);
    return !kept;
  };

  const olds = (bank.questions || []).map((q) => prepare({ ...q, where: 'bank' }));
  const byIdentity = new Map();
  for (const o of olds) {
    if (!o.identity) continue;
    if (!byIdentity.has(o.identity)) byIdentity.set(o.identity, []);
    byIdentity.get(o.identity).push(o);
  }
  const bankPassages = (bank.passages || []).map((p) => ({ text: normText(p.passage), questions: p.questions.map((q) => prepare({ ...q, where: 'bank' })) }));
  const here = new Map();              // 这份资料里前面要加的题
  const bankWords = new Map();         // 拼写 → 题库里的单词
  const hereWords = new Map();         // 拼写 → 这份资料前面的单词
  const addWord = (map, o) => { const k = wordKey(o.answer); map.set(k, [...(map.get(k) || []), o]); };
  const findWord = (map, n) => (map.get(wordKey(n.answer)) || []).find((o) => sharesSense(o.stem, n.stem));
  for (const w of bank.words || []) addWord(bankWords, { ...w, where: 'bank' });
  let wordsElsewhere = 0;
  const herePassages = [];

  sections.forEach((s, si) => {
    const news = (s.questions || []).map((q) => prepare({ ...q, where: 'here' }));
    const passage = normText(s.passage);
    if (passage) {
      if (!news.length) return;
      const same = (p) => p.text === passage || near(passage, p.text, Math.min(40, Math.floor(passage.length * 0.03)));
      let part = null;
      for (const p of [...bankPassages, ...herePassages]) {
        if (!same(p)) continue;
        // 同一篇里：题面一样、或者差几个字（拍照认错的）都算同一道；完形的题干可能是空的，靠选项认
        const free = [...p.questions];
        const hits = news.map((n) => {
          let k = free.findIndex((o) => n.identity && o.identity === n.identity);
          const exact = k >= 0;
          if (!exact) k = free.findIndex((o) => near(n.text, o.text, Math.max(1, Math.floor(n.text.length * 0.05))));
          if (k < 0) return null;
          const [o] = free.splice(k, 1);
          const ans = compareAnswers(n, o, !exact);
          return { o, ans, ok: ans === 'same' || ans === 'none' };
        });
        if (hits.every((h) => h?.ok)) {
          const first = hits[0].o;
          part = null;
          if (dup(news.map((n) => n.id), first, { title: s.title || null, passage: true, count: news.length, stem: shown(s.passage, 60), noAnswer: hits.every((h) => h.ans === 'none') })) return;
          break;
        }
        const ok = hits.filter((h) => h?.ok).length;
        if (hits.some(Boolean) && (!part || ok > part.ok)) part = { ok, hits, first: hits.find(Boolean).o };
      }
      if (part) {
        const odd = news.map((n, i) => (part.hits[i]?.ok ? null : `第 ${n.no ?? '?'} 题${part.hits[i] ? `答案不一样（这份${answerShown(n)}，那边${answerShown(part.hits[i].o)}）` : '那边没有'}`)).filter(Boolean);
        flags.push({
          id: `dup-passage:${si}`, kind: 'passage', sectionIdx: si, qid: null, pageNo: news[0].pageNo ?? null,
          examId: part.first.examId ?? null, questionId: part.first.where === 'bank' ? part.first.id : null,
          message: `第 ${si + 1} 部分${s.title ? `「${s.title}」` : ''}的原文${part.first.where === 'bank' ? `题库里已经有了（《${part.first.label}》）` : '这份资料前面已经有了'}，${news.length} 道题里 ${part.ok} 道一样，${odd.join('；')}`,
          advice: '整篇不想再加，就把这几道都删掉；要加就点「没问题」',
        });
      }
      herePassages.push({ text: passage, questions: news });
      return;
    }

    // 单词是一组一组背的：这一组多半题库里已经有了（≥ 一半），才把有过的去掉、只加新的；只碰上几个（样卷里考过 Unit 6 的
    // 四个词）就整组照加——不然选 Unit 6 来背，少了四个词，人还不知道
    const ws = news.filter(isWord);
    const mostlyOld = ws.filter((n) => findWord(bankWords, n)).length * 2 >= ws.length;
    for (const n of news) {
      if (isWord(n)) {
        const inBank = findWord(bankWords, n);
        const old = findWord(hereWords, n) || (mostlyOld ? inBank : null);
        if (old && dup([n.id], old, { stem: shown(`${n.answer}　${n.stem}`, 60), noAnswer: false })) continue;
        if (inBank && !mostlyOld) wordsElsewhere++;
        addWord(hereWords, n);
        continue;
      }
      if (!n.identity) continue;
      const old = [...(byIdentity.get(n.identity) || []), ...(here.get(n.identity) || [])];
      const scored = old.map((o) => ({ o, ans: compareAnswers(n, o) }));
      const hit = n.bare ? null : scored.find((x) => x.ans === 'same') || scored.find((x) => x.ans === 'none' && sameKind(n, x.o));
      if (hit) {
        if (dup([n.id], hit.o, { stem: shown(n.stem || n.options?.join(' '), 60), noAnswer: hit.ans === 'none' })) continue;
      } else if (scored.length) {
        const { o, ans } = scored[0];
        // 同一份里前面那道没写答案、这一道写了：留这一道
        if (o.where === 'here' && ans === 'old-none' && !n.bare && sameKind(n, o) && !keepSet.has(o.id)) {
          duplicates.push({ ids: [o.id], kept: false, where: 'here', examId: null, questionId: null, label: null, no: n.no ?? null, stem: shown(o.stem, 60), noAnswer: true });
          excluded.add(o.id);
          here.set(n.identity, here.get(n.identity).filter((x) => x !== o));
        } else {
          const what = n.bare ? '两道都只有选项、没有题干，看不出是不是同一道'
            : ans === 'none' ? '题型不一样'
              : ans === 'old-none' ? `那道还没有答案，这份写的是${answerShown(n)}`
                : `答案不一样：这份是${answerShown(n)}，${o.where === 'bank' ? '题库里' : '那道'}是${answerShown(o)}`;
          flags.push({
            id: `dup-answer:${n.id}`, kind: 'answer', qid: n.id, pageNo: n.pageNo ?? null, examId: o.examId ?? null, questionId: o.where === 'bank' ? o.id : null,
            message: `第 ${n.no ?? '?'} 题和${o.where === 'bank' ? '题库里' : ''}${placeOf(o)}${n.bare ? '的选项' : '是同一道题'}，${what}`,
            advice: '不想再加一道就删掉，要加就点「没问题」',
          });
        }
      } else {
        const room = stemRoom(n.text);
        const o = room ? olds.find((x) => Math.abs(x.text.length - n.text.length) <= room && near(n.text, x.text, room)) : null;
        if (o) {
          const [a, b] = firstDiff(n.text, o.text);
          const ans = compareAnswers(n, o, true);
          flags.push({
            id: `dup-near:${n.id}`, kind: 'near', qid: n.id, pageNo: n.pageNo ?? null, sameAnswer: ans !== 'diff', examId: o.examId ?? null, questionId: o.id,
            message: `第 ${n.no ?? '?'} 题和题库里${placeOf(o)}几乎一样：这份「${a}」，题库里「${b}」${ans === 'same' ? '，答案一样' : ans === 'diff' ? `；这份答案${answerShown(n)}，题库里${answerShown(o)}` : ''}`,
            advice: '是同一道就删掉，不是就点「没问题」',
          });
        }
      }
      if (!here.has(n.identity)) here.set(n.identity, []);
      here.get(n.identity).push(n);
    }
  });
  return { duplicates, excluded, flags, wordsElsewhere };
}

// ---- 从库里取候选 ----

const parse = (x) => { try { const v = JSON.parse(x); return Array.isArray(v) ? v : null; } catch { return null; } };

/** 要加的题和库里的比（最多 4 条查询）。sections 的形状见 matchDuplicates。 */
export async function findDuplicates(db, subjectId, sections, { keep = [] } = {}) {
  const probe = (raws) => {
    const heads = new Set();
    const tails = new Set();
    for (const raw of raws) { const k = coarseKeys(raw); if (k) { heads.add(k[0]); tails.add(k[1]); } }
    return heads.size ? [JSON.stringify([...heads]), JSON.stringify([...tails])] : null;
  };
  const loose = sections.filter((s) => !s.passage).flatMap((s) => s.questions || []);
  const plainQs = loose.filter((q) => !isWord(q));
  const spellings = [...new Set(loose.filter(isWord).map((q) => wordKey(q.answer)))];
  const qKeys = probe(plainQs.map(questionRaw));
  const pKeys = probe(sections.filter((s) => s.passage).map((s) => s.passage));
  const [qRows, pRows, wRows] = await Promise.all([
    qKeys ? db.prepare(QUESTION_CANDIDATES_SQL).bind(subjectId, ...qKeys).all().then((r) => r.results) : [],
    pKeys ? db.prepare(PASSAGE_CANDIDATES_SQL).bind(subjectId, ...pKeys).all().then((r) => r.results) : [],
    spellings.length ? db.prepare(WORD_CANDIDATES_SQL).bind(subjectId, JSON.stringify(spellings)).all().then((r) => r.results) : [],
  ]);
  const rows = [...qRows, ...pRows];
  const items = new Map();
  if (rows.length) {
    const { results } = await db.prepare(
      `SELECT question_id, item_kind, answer, alt_answers FROM question_items
        WHERE question_id IN (SELECT value FROM json_each(?)) ORDER BY question_id, item_ord`
    ).bind(JSON.stringify(rows.map((r) => r.question_id))).all();
    for (const r of results) {
      if (!items.has(r.question_id)) items.set(r.question_id, []);
      items.get(r.question_id).push({ kind: r.item_kind, answer: r.answer, altAnswers: r.alt_answers ? parse(r.alt_answers) : null });
    }
  }
  const shape = (r) => ({
    id: r.question_id, examId: r.exam_id, label: r.label, no: r.ord, type: r.question_type, stem: r.stem,
    options: r.options ? parse(r.options) : null, answer: r.answer, book: r.book_answer, prompt: r.writing_prompt,
    items: items.get(r.question_id) || [],
  });
  const passages = new Map();
  for (const r of pRows) {
    if (!passages.has(r.section_id)) passages.set(r.section_id, { passage: r.passage_text, questions: [] });
    passages.get(r.section_id).questions.push(shape(r));
  }
  const words = wRows.map((r) => ({ id: r.question_id, examId: r.exam_id, label: r.label, no: r.ord, stem: r.stem, answer: r.word }));
  return matchDuplicates(sections, { questions: qRows.map(shape), passages: [...passages.values()], words }, { keep });
}

/** 题库文件、Word 解析出来的那种形状（sections[].questions[]，order / questionType / passageText）去掉重复的题。 */
export async function dropDuplicates(db, subjectId, sections) {
  const input = sections.map((s, si) => ({
    title: s.passageTitle || s.type || null,
    passage: s.passageText || '',
    questions: (s.questions || []).map((q, qi) => ({
      id: `${si}.${qi}`, no: q.order ?? null, type: q.questionType, stem: q.stem, options: q.options, answer: q.answer, prompt: s.writingPrompt,
      items: (q.items || []).map((it) => ({ kind: it.kind, answer: it.answer, altAnswers: it.altAnswers })),
    })),
  }));
  const r = await findDuplicates(db, subjectId, input);
  return {
    duplicates: r.duplicates,
    similar: r.flags,
    droppedOrders: new Set(input.flatMap((s) => s.questions.filter((q) => r.excluded.has(q.id)).map((q) => q.no))),
    sections: sections.map((s, si) => ({ ...s, questions: (s.questions || []).filter((_, qi) => !r.excluded.has(`${si}.${qi}`)) }))
      .filter((s, si) => s.questions.length || !(sections[si].questions || []).length),
  };
}
