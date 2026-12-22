// AI 拆题导入的纯函数（改进阶段 2 第三期）：体检规则逐条、拆题结果校验与跨段并回、读页码、草稿拼题库文件。纯 node。
// 每条体检规则一个故意做坏的样本；好样本（转写稿原样拆出来的）一条都不该报——不报假警。
import { checkDraft, pageQuickIssues, optionLetters, blankNumbers, altDiffs } from '../src/lib/import-checks.js';
import { validateSplit, mergeChunks, chunkPages, assignIds, SPLIT_PAGES_PER_CALL, applyAnswerKey, pageHeader, splitPrompt,
  estimateSplitTokens, SPLIT_TOKENS_PER_CALL, tailOf, SPLIT_TAIL_CHARS, splitPiece, piecePages, textBefore, halvePiece, assembleSplit,
  parseModelJSON, splitFailure, normalizeOptions, resolveQuestionType, SPLIT_MIN_PIECE_CHARS, SPLIT_TIMEOUT_MS,
  stripMarks, readHandwriting } from '../src/lib/import-split.js';
import { settleChoiceTypes } from '../src/lib/import-choice.js';
import { QUESTION_START } from '../src/import/doc-text.js';
import { takePrintedPage, IMPORT_OCR_PROMPT, IMPORT_OCR_PROMPT_ALT } from '../src/lib/import-queue.js';
import { draftToGroupFile } from '../src/routes/admin-import-jobs.js';
import { TRUTH_PAGES } from '../src/ocr-bench/truth-data.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};
const clone = (x) => JSON.parse(JSON.stringify(x));
const TYPES = { single_choice: { widget: 'choice' }, spell_word: { widget: 'text' } };

// 好样本：转写稿第 121、122 页的选择题照原样拆（和替身拆出来的一个样）
function goodDraft() {
  const qs = [];
  for (const [pageNo, page] of [[1, 121], [2, 122]]) {
    const t = TRUTH_PAGES.find((p) => p.page === page);
    for (const block of t.text.split(/\n(?=\d+\. )/)) {
      const [first, ...rest] = block.split('\n');
      const m = first.match(/^(\d+)\.\s+(.*)$/);
      const options = [...rest.join('  ').matchAll(/([A-D])\)\s*(.+?)(?=\s{2,}[A-D]\)|$)/g)].map((o) => `${o[1]}. ${o[2].trim()}`);
      qs.push({ no: Number(m[1]), questionType: 'single_choice', stem: m[2], options, pageNo });
    }
  }
  const d = { sections: [{ type: '选择填空', title: '选择题', passage: null, printedCount: null, questions: qs }] };
  assignIds(d.sections);
  return d;
}
const goodPages = () => [121, 122].map((page, i) => ({ pageNo: i + 1, printedPage: page, status: '已识别', text: TRUTH_PAGES.find((p) => p.page === page).text, altDiffs: [] }));
const rulesOf = (issues) => [...new Set(issues.map((i) => i.rule))].sort().join(',');

console.log('== 好样本：转写稿原样拆出来，一处都不报 ==');
{
  const d = goodDraft();
  const n = TRUTH_PAGES.find((p) => p.page === 121).questions.length + TRUTH_PAGES.find((p) => p.page === 122).questions.length;
  check(`拆出 ${n} 题`, d.sections[0].questions.length, n);
  check('体检一处都不报', checkDraft(d, goodPages(), TYPES).map((i) => i.id), []);
}

console.log('== 体检规则逐条（每条一个做坏的样本） ==');
{
  const at = (d, pages = goodPages()) => checkDraft(d, pages, TYPES);
  // 页码：第 2 张印的和第 1 张一样、比它小、跳了几页
  const p = goodPages();
  check('页码重复', rulesOf(at(goodDraft(), [p[0], { ...p[1], printedPage: 121 }])), 'page');
  check('页码倒了', at(goodDraft(), [p[0], { ...p[1], printedPage: 120 }])[0]?.id, 'page-order:2');
  const gap = at(goodDraft(), [p[0], { ...p[1], printedPage: 124 }]).find((i) => i.rule === 'page');
  check('缺页：说出缺第 122、123 页', `${gap?.scope}/${/122、123/.test(gap?.message)}`, 'job/true');
  // 题号：跳号、重号、第一题不是 1
  let d = goodDraft(); d.sections[0].questions.splice(4, 1);
  check('题号跳了（删掉第 5 题）', at(d).map((i) => i.id), [`no-gap:${d.sections[0].questions[4].id}`]);
  d = goodDraft(); d.sections[0].questions[5].no = 5;
  check('题号重了', at(d).filter((i) => i.rule === 'number').map((i) => i.id.split(':')[0]), ['no-dup', 'no-gap']);
  d = goodDraft(); d.sections[0].questions.shift();
  check('第一题不是 1', at(d).map((i) => i.id.split(':')[0]), ['no-start']);
  d = goodDraft(); d.sections[0].questions[2].no = null;
  check('没认出题号', at(d).map((i) => i.rule), ['number']);
  // 新的一部分接着上一部分往下编（同一套题跨了大题）不算错
  d = goodDraft(); const tail = d.sections[0].questions.splice(10);
  d.sections.push({ type: '选择填空', title: '续', passage: null, printedCount: null, questions: tail });
  check('接着上一部分往下编号：不报', at(d).length, 0);
  // 选项：少一个、重一个、不是 4 个
  d = goodDraft(); d.sections[0].questions[3].options.pop();
  check('少一个选项（缺 D）', /缺 D/.test(at(d)[0]?.message), true);
  d = goodDraft(); d.sections[0].questions[3].options[3] = 'C. again';
  check('选项字母重了（两个 C）', /C 重复/.test(at(d)[0]?.message), true);
  // 题量：书上写 20 题、认出 36 题
  d = goodDraft(); d.sections[0].printedCount = 20;
  check('题量对不上', at(d).map((i) => i.id), ['count:0']);
  // 段落填空：原文空号和题号对不上
  d = goodDraft(); d.sections[0].passage = 'He (1) went (2) to (3) the (99) shop.';
  check('原文有第 99 空、题里没有；第 4 题起在原文里找不到空', /第 99 空/.test(at(d).find((i) => i.rule === 'blanks')?.message), true);
  // 乱码、字数偏少、第二遍不一致、失败的页
  const pp = goodPages(); pp[1].text = pp[1].text.replace('\n', '\n□');
  check('乱码那一行', at(goodDraft(), pp).map((i) => i.id), ['garbled:2:1']);
  const p3 = [...goodPages(), { pageNo: 3, printedPage: 123, status: '已识别', text: 'x'.repeat(50), altDiffs: [] }, { pageNo: 4, printedPage: 124, status: '已识别', text: TRUTH_PAGES.find((q) => q.page === 124).text, altDiffs: [] }];
  check('字数不到别的页一半（不是最后一页）', at(goodDraft(), p3).filter((i) => i.rule === 'short').map((i) => i.pageNo), [3]);
  const pd = goodPages(); pd[0].altDiffs = [{ a: 'abc', b: 'abd' }];
  check('两次识别不一致', at(goodDraft(), pd).map((i) => i.id), ['alt:1:0']);
  const pf = [...goodPages(), { pageNo: 3, printedPage: null, status: '失败', text: null, error: 'ai_timeout' }];
  check('识别失败的页（红）', at(goodDraft(), pf).map((i) => `${i.id}/${i.level}`), ['page-failed:3/red']);
  d = goodDraft(); d.sections[0].questions[0].questionType = 'nope';
  check('题型这门课没有（红）', at(d).map((i) => `${i.rule}/${i.level}`), ['type/red']);
}

console.log('== 小工具 ==');
{
  check('选项字母：A. / (B) / C) / D、', optionLetters(['A. x', '(B) y', 'C) z', 'D、w']), ['A', 'B', 'C', 'D']);
  check('空号：(21)、__22__、23. ____', blankNumbers('a (21) b __22__ c 23. ____ d'), [21, 22, 23]);
  check('当场能查的：乱码、几乎没字', pageQuickIssues('ab\nc□d').map((i) => i.rule), ['garbled', 'empty']);
  check('当场能查的：比别的页少很多', pageQuickIssues('x'.repeat(40), { minChars: 100 }).map((i) => i.rule), ['short']);
  check('两次识别只挑不一样的行', altDiffs('一行\n二行\n三行', '一行\n二杭\n三行'), [{ a: '二行', b: '二杭' }]);
  check('读页码：【页码】121', takePrintedPage('【页码】121\n1. abc'), { printedPage: 121, body: '1. abc' });
  check('读页码：【页码】无', takePrintedPage('【页码】无\nabc').printedPage, null);
  check('没写页码那一行：正文原样', takePrintedPage('abc\ndef'), { printedPage: null, body: 'abc\ndef' });
}

console.log('== 拆题结果校验、分段、并回 ==');
{
  const ok = { sections: [{ type: '选择填空', title: 't', questions: [{ no: 1, questionType: 'single_choice', stem: 's', options: ['A. a', 'B. b', 'C. c', 'D. d'], pageNo: 3 }] }] };
  check('合格的收下', validateSplit(ok, { typeCodes: ['single_choice'], pageNos: [3] }).sections[0].questions[0].no, 1);
  const err = (data) => { try { validateSplit(data, { typeCodes: ['single_choice'], pageNos: [3] }); return 'no error'; } catch (e) { return e.code; } };
  check('没有 sections → split_bad_shape（整批重试）', err({ foo: 1 }), 'split_bad_shape');
  check('某部分没有 questions 数组 → split_bad_shape', err({ sections: [{ type: 't' }] }), 'split_bad_shape');
  check('本学科一个题型都没有 → split_bad_type', (() => { try { validateSplit(ok, { typeCodes: [], pageNos: [3] }); return 'no error'; } catch (e) { return e.code; } })(), 'split_bad_type');
  // 一道题写得不规矩：不再整批作废（2026-12：小模型常把题型写成名字、页号写错，一道题拖垮一批、整份失败）
  const one = (q, opts = {}) => validateSplit({ sections: [{ questions: [{ ...ok.sections[0].questions[0], ...q }] }] },
    { typeCodes: ['single_choice'], pageNos: [3], ...opts }).sections[0].questions[0];
  const T3 = [{ code: 'single_choice', name: '单项选择题', widget: 'choice' }, { code: 'term', name: '名词解释', widget: 'text', strategy: 'AI_SCORE_POINTS' },
    { code: 'short_answer', name: '简答题', widget: 'text', strategy: 'AI_SCORE_POINTS' }];
  check('题型写成了名字（单项选择题、简答）→ 认成编号、不记疑点',
    [one({ questionType: '单项选择题' }, { types: T3 }), one({ questionType: '简答', options: null }, { types: T3 })].map((q) => `${q.questionType}/${q.doubt}`),
    ['single_choice/null', 'short_answer/null']);
  const odd = [one({ questionType: '论述题', options: null }, { types: T3 }), one({ questionType: 'x' }, { types: T3 }), one({ questionType: null, options: null }, { types: T3 })];
  check('本学科没有的题型、没写题型：没选项的按整段写答案的放、有选项的按选择题放，记疑点说清模型写的是什么',
    odd.map((q) => `${q.questionType}/${/论述题|「x」|没写题型/.test(q.doubt || '')}`), ['term/true', 'single_choice/true', 'term/true']);
  check('这批只有一页、页号写错：就是这一页，不记疑点', [one({ pageNo: 9 }).pageNo, one({ pageNo: 9 }).doubt], [3, null]);
  const multi = (qs) => validateSplit({ sections: [{ questions: qs }] }, { typeCodes: ['single_choice'], pageNos: [3, 4],
    pageTexts: new Map([[3, '1. 第一页上的题干甲乙丙丁\nA. a'], [4, '2. 第二页上的题干戊己庚辛\nA. a']]) }).sections[0].questions;
  const base4 = { questionType: 'single_choice', options: ['A. a'] };
  const mq = multi([{ ...base4, no: 1, stem: '第一页上的题干甲乙丙丁', pageNo: 3 }, { ...base4, no: 2, stem: '第二页上的 题干戊己庚辛', pageNo: '第2页' },
    { ...base4, no: 3, stem: '原文里找不到的题干', pageNo: null }]);
  check('几页的批、页号写错：拿题干去原文里找（空白不算）；找不到放在前一题那页、记疑点',
    mq.map((q) => `${q.pageNo}/${q.doubt ? /没写对这道题在哪一页/.test(q.doubt) : null}`), ['3/null', '4/null', '4/true']);
  check('选项：字符串数组原样；对象、[{label,text}]、一行写完的、数字的换成数组；认不出的丢掉并说明',
    [normalizeOptions(['A. a', 'B. b']).options, normalizeOptions({ A: 'a', B: 'b' }).options, normalizeOptions([{ label: 'A', text: 'a' }, { key: 'B', content: 'b' }]).options,
      normalizeOptions('A. a B. b C. c').options, normalizeOptions([1, 2]).options, normalizeOptions([{}]).bad, normalizeOptions(true).bad],
    [['A. a', 'B. b'], ['A. a', 'B. b'], ['A. a', 'B. b'], ['A. a', 'B. b', 'C. c'], ['1', '2'], true, true]);
  check('选项认不出：这道题照样收下，选项空着、记疑点', [one({ options: [{}] }).options, /选项没读出来/.test(one({ options: [{}] }).doubt)], [null, true]);
  check('模型自己写的疑点和纠正的疑点都留着', one({ questionType: 'x', doubt: '看不清' }, { types: T3 }).doubt.startsWith('看不清；'), true);
  check('resolveQuestionType：编号原样；编号大小写写错、名字只差一个"题"字也认（"简答"两个题型名里都有，按名字全等挑出唯一的）',
    [resolveQuestionType('term', false, T3), resolveQuestionType('Single_Choice', true, T3),
      resolveQuestionType('简答', false, [...T3, { code: 'long_answer', name: '简答题（论述）', widget: 'text' }])],
    [{ code: 'term' }, { code: 'single_choice' }, { code: 'short_answer' }]);
  const a = [{ type: 'A', title: '一', passage: 'p1', questions: [{ no: 1 }] }];
  const b = [{ type: 'A', title: '一', passage: 'p2', continues: true, questions: [{ no: 2 }] }, { type: 'B', title: '二', questions: [{ no: 1 }] }];
  const m = mergeChunks([a, b]);
  check('标了 continues 的并回上一部分（题、原文都接上）', `${m.length}/${m[0].questions.map((q) => q.no)}/${m[0].passage}`, '2/1,2/p1\np2');
  const pages = Array.from({ length: 10 }, (_, i) => ({ pageNo: i + 1, text: 'x'.repeat(1000) }));
  check(`每段不超过 ${SPLIT_PAGES_PER_CALL} 页`, chunkPages(pages).map((c) => c.length), [4, 4, 2]);
  check('一页太长就单独一段', chunkPages([{ text: 'x'.repeat(8000) }, { text: 'x'.repeat(8000) }]).length, 2);
}

console.log('== 草稿拼成题库文件 ==');
{
  const job = { title: 'T', draft: { sections: [{ type: '选择填空', title: '选择', passage: null, questions: [
    { no: 1, questionType: 'single_choice', stem: 'a', options: ['A. x', 'B. y', 'C. z', 'D. w'] },
    { no: 2, questionType: 'spell_word', stem: 'b', options: null },
    { no: 3, questionType: 'pt', stem: 'c', options: null }] }, { type: '空的', questions: [] }] } };
  const f = draftToGroupFile(job, [{ code: 'single_choice', widget: 'choice' }, { code: 'spell_word', widget: 'text', strategy: 'EXACT' }, { code: 'pt', widget: 'text', strategy: 'AI_SCORE_POINTS' }]);
  check('没有题的部分不进题库文件', f.sections.length, 1);
  check('答案状态缺答案（等出答案那一步）', f.answerState, '缺答案');
  check('选择题、按采分点批的不带空；拼写给一个空', f.sections[0].questions.map((q) => (q.items || []).length), [0, 1, 0]);
}

console.log('== 资料上的答案：拆题读出来、答案表对回题上（2026-12）==');
{
  const base = { no: 1, questionType: 'single_choice', stem: 's', options: ['A. a', 'B. b', 'C. c', 'D. d'], pageNo: 3 };
  const v = validateSplit({ sections: [{ type: 't', questions: [{ ...base, answer: ' B ', explanation: '因为…' }, { ...base, no: 2, answer: '…', explanation: 'null' }] }],
    answerKey: [{ section: '一、选择题', no: 5, answer: 'C' }, { no: 'x', answer: 'D' }, { no: 6, answer: '' }] }, { typeCodes: ['single_choice'], pageNos: [3] });
  check('题上的答案、解析收下（去掉前后空白）', [v.sections[0].questions[0].answer, v.sections[0].questions[0].explanation], ['B', '因为…']);
  check('照抄示例的"…"、写成 null 的当没给', [v.sections[0].questions[1].answer, v.sections[0].questions[1].explanation], [null, null]);
  check('答案表：题号、答案缺一样的不收', v.answerKey, [{ section: '一、选择题', no: 5, answer: 'C', explanation: null, pageNo: null }]);
  const err = (() => { try { validateSplit({ sections: [], answerKey: 'B' }, { typeCodes: [], pageNos: [] }); return 'no error'; } catch (e) { return e.code; } })();
  check('answerKey 不是数组 → split_bad_shape（整段重试）', err, 'split_bad_shape');
  check('没给 answerKey 也行（照片拆题的老回复）', validateSplit({ sections: [] }, { typeCodes: [], pageNos: [] }).answerKey, []);

  const mk = () => [
    { type: '单项选择', title: '一、单项选择题', questions: [{ no: 1 }, { no: 2 }, { no: 3, answer: 'A' }] },
    { type: '完形填空', title: '二、完形填空', questions: [{ no: 1 }, { no: 4 }] },
  ];
  let secs = mk();
  let un = applyAnswerKey(secs, [{ no: 2, answer: 'C' }, { no: 4, answer: 'D', explanation: '解' }]);
  check('题号只有一道：直接填上（解析一起）', [secs[0].questions[1].answer, secs[1].questions[1].answer, secs[1].questions[1].explanation, un.length], ['C', 'D', '解', 0]);
  secs = mk();
  un = applyAnswerKey(secs, [{ no: 1, answer: 'B' }]);
  check('几部分都有第 1 题、没写哪一部分：不猜，报出来', [secs[0].questions[0].answer ?? null, secs[1].questions[0].answer ?? null, un[0]?.reason], [null, null, '几部分都有第 1 题，分不清是哪一道']);
  secs = mk();
  un = applyAnswerKey(secs, [{ section: '第二部分 完形填空', no: 1, answer: 'B' }]);
  check('写了哪一部分：按名称挑出唯一的那道', [secs[0].questions[0].answer ?? null, secs[1].questions[0].answer, un.length], [null, 'B', 0]);
  secs = mk();
  un = applyAnswerKey(secs, [{ no: 9, answer: 'B' }]);
  check('没有这道题：报出来', un[0]?.reason, '拆出来的题里没有第 9 题');
  secs = mk();
  applyAnswerKey(secs, [{ no: 3, answer: 'C' }, { no: 2, answer: 'a' }]);
  check('题后写的和答案表不一样：不改，写进可疑', [secs[0].questions[2].answer, /题后写的答案是「A」，答案表里是「C」/.test(secs[0].questions[2].doubt)], ['A', true]);
  // Word 和 Excel 一起导：两份里都有第 2 题、大题名也一样，Word 末尾的答案表只管 Word 里的题
  const two = () => [{ title: '单项选择题', questions: [{ no: 2, pageNo: 1 }, { no: 2, pageNo: 2 }, { no: 2, pageNo: 3 }] }];
  const docOf = (n) => ({ 1: 'docx:a.docx', 2: 'xlsx:b.xlsx', 3: 'docx:a.docx' })[n] ?? null;
  secs = two();
  un = applyAnswerKey(secs, [{ section: '单项选择题', no: 2, answer: 'B', pageNo: 2 }], { docOf });
  check('答案表在 Excel 那段：只在 Excel 里找，填进那道', [...secs[0].questions.map((q) => q.answer ?? null), un.length], [null, 'B', null, 0]);
  secs = two();
  un = applyAnswerKey(secs, [{ section: '单项选择题', no: 2, answer: 'B', pageNo: 1 }], { docOf });
  check('同一份 Word 的两段里都有第 2 题：照样分不清、不猜', [...secs[0].questions.map((q) => q.answer ?? null), un.length], [null, null, null, 1]);
  secs = two();
  un = applyAnswerKey(secs, [{ section: '单项选择题', no: 2, answer: 'B' }], { docOf });
  check('答案表没说在哪页：不按文件挑，分不清就报', un.length, 1);
  check('answerKey 的 pageNo 不在这一段就当没给', validateSplit({ sections: [], answerKey: [{ no: 1, answer: 'B', pageNo: 9 }, { no: 2, answer: 'C', pageNo: 1 }] },
    { typeCodes: [], pageNos: [1] }).answerKey.map((e) => e.pageNo), [null, 1]);
  secs = [{ questions: [{ no: 1, answer: 'b' }] }];
  applyAnswerKey(secs, [{ no: 1, answer: 'B' }]);
  check('一样的（大小写不算）不算冲突', secs[0].questions[0].doubt ?? null, null);

  const ns = [{ questions: [{ questionType: 'sc', answer: '（b）' }, { questionType: 'sc', answer: 'Ｃ.' }, { questionType: 'sc', answer: 'AB' }, { questionType: 'fill', answer: 'b' }] }];
  settleChoiceTypes(ns, [{ code: 'sc', widget: 'choice', answerShape: 'CHOICE_ONE' }]);
  check('选择题答案规整成字母；不是选择题的原样（这门课没有多选题型，几个字母的也留着、体检会报）', ns[0].questions.map((q) => q.answer), ['B', 'C', 'AB', 'b']);

  const types = { single_choice: { widget: 'choice' } };
  const q = { id: 'q1', no: 1, questionType: 'single_choice', stem: 's', options: ['A. a', 'B. b', 'C. c', 'D. d'], pageNo: 1 };
  const rules = (ans) => checkDraft({ sections: [{ type: 't', questions: [{ ...q, answer: ans }] }] }, [], types).filter((i) => i.rule === 'answer').length;
  check('体检：选择题资料答案是选项里的字母 → 不报；E、AB → 报', [rules('B'), rules('E'), rules('AB'), rules(null)], [0, 1, 1, 0]);

  check('页名：照片', pageHeader({ pageNo: 2, printedPage: 121 }), '第 2 张照片，书上第 121 页');
  check('页名：文档', pageHeader({ pageNo: 3, source: { kind: 'xlsx', filename: '题.xlsx', part: 1, parts: 2 } }), '第 3 段，来自Excel 表格「题.xlsx」第 1/2 段');
  const pr = (pages) => splitPrompt({ subjectName: 'S', types: [], sectionTypes: [], chunk: pages, prev: null });
  check('有 Excel 的段：提示里讲表头怎么用；只有照片的不讲',
    [pr([{ pageNo: 1, text: 'x', source: { kind: 'xlsx', filename: 'a.xlsx', part: 1, parts: 1 } }]).includes('从 Excel 读出来的部分'), pr([{ pageNo: 1, text: 'x' }]).includes('从 Excel 读出来的部分')], [true, false]);
  check('提示要了答案、解析、答案表', ['"answer":null', '"explanation":null', '"answerKey":[]'].every((k) => pr([{ pageNo: 1, text: 'x' }]).includes(k)), true);

  // 文档的段不比字数（字数是切段切出来的），照片照比
  const pages = [{ pageNo: 1, text: 'x'.repeat(1000), status: '已识别' }, { pageNo: 2, text: 'x'.repeat(100), status: '已识别', source: { filename: 'a.docx' } },
    { pageNo: 3, text: 'x'.repeat(100), status: '已识别' }, { pageNo: 4, text: 'x'.repeat(1000), status: '已识别' }];
  check('字数偏少：只报照片那页', checkDraft({ sections: [] }, pages, {}).filter((i) => i.rule === 'short').map((i) => i.pageNo), [3]);

  // 题号：换了一个文件重新从 1 编不算跳号；同一个文件里从 3 跳回 1 照报
  const twoDocs = [{ pageNo: 1, text: 'x', status: '已识别', source: { kind: 'docx', filename: 'a.docx' } },
    { pageNo: 2, text: 'x', status: '已识别', source: { kind: 'xlsx', filename: 'b.xlsx' } }];
  const nums = (pg) => ({ sections: [{ type: 't', title: '单项选择题', questions: [1, 2, 3, 1, 2].map((no, i) => ({ id: `q${i}`, no, pageNo: pg(i), questionType: 'x', options: null })) }] });
  const numRules = (d) => checkDraft(d, twoDocs, {}).filter((i) => i.rule === 'number').map((i) => i.id.split(':')[0]);
  check('Word 的 1–3 接着 Excel 的 1–2（同一部分）：不报', numRules(nums((i) => (i < 3 ? 1 : 2))), []);
  check('同一份 Word 里从 3 跳回 1：照报', numRules(nums(() => 1)), ['no-gap']);
}

console.log('== 拆题的输出量、跨段接着写的答案（2026-12，用户的复习资料：87 道选择题 + 名词解释、简答、论述带参考答案） ==');
{
  // 选择题密的一页：一题一行题干、一行选项、一行答案，18 道约 1500 字——拆出来的 JSON 外壳比题目本身还长
  const choicePage = (from) => Array.from({ length: 18 }, (_, i) =>
    `${from + i}. 根据某理论的观点，下面哪一种说法最能说明第${from + i}种情况下学生的表现？（ ）\nA. 学生与教师的关系  B. 教学内容的安排  C. 教学媒体和环境  D. 评价的方式\n答：B`).join('\n');
  const dense = [1, 19, 37, 55].map((from, i) => ({ pageNo: i + 1, text: choicePage(from) }));
  const est = (c) => c.reduce((a, p) => a + estimateSplitTokens(p.text), 0);
  const dc = chunkPages(dense);
  check(`选择题密的 4 段：不再一次调用（每次估计不超过 ${SPLIT_TOKENS_PER_CALL} token）`,
    `${dc.length > 1}/${dc.every((c) => est(c) <= SPLIT_TOKENS_PER_CALL)}`, 'true/true');
  // 简答、论述的参考答案：满篇「1.」「一、」分点，它们不产生 JSON 外壳，不该把估计撑大、切出一堆调用
  const answerPage = (k) => [`${k}. 简述某一理论的主要观点及其对教学的启示。`, '一、理论观点',
    ...Array.from({ length: 10 }, (_, i) => `${i + 1}. 第${i + 1}个要点：学习者在已有经验的基础上主动建构对新知识的理解，教师提供支架并逐步撤去。`),
    '二、教学启示', ...Array.from({ length: 6 }, (_, i) => `（${i + 1}）尊重学生原有经验，创设真实情境，组织合作学习，正视学生的错误观念。`)].join('\n');
  const prose = [1, 2, 3, 4].map((k) => ({ pageNo: k, text: answerPage(k) }));
  check('参考答案的 4 段：一次调用拆完（答案里的分点不按题算外壳）', chunkPages(prose).length, 1);

  const longText = Array.from({ length: 40 }, (_, i) => `第${i + 1}行：这里是一段比较长的参考答案文字，用来看截尾巴从哪一行开始。`).join('\n');
  const t = tailOf(longText);
  check(`截给下一次调用看的尾巴：不超过 ${SPLIT_TAIL_CHARS} 字、从整行开始、是原文的结尾`,
    `${t.length <= SPLIT_TAIL_CHARS}/${longText.includes(`\n${t}`)}/${longText.endsWith(t)}`, 'true/true/true');

  const pr = (tail) => splitPrompt({ subjectName: 'S', types: [{ code: 'short_answer', name: '简答', widget: 'text' }], sectionTypes: [],
    chunk: [{ pageNo: 2, text: 'x' }], prev: tail ? { title: '', type: 'x', lastNo: null } : null, tail });
  check('后一次调用的提示带着前一段的尾巴，要 continuation；第一次调用不提',
    [pr('上一段最后一行XYZ').includes('上一段最后一行XYZ'), pr('上一段最后一行XYZ').includes('"continuation":null'), pr(null).includes('continuation')], [true, true, false]);
  check('提示讲了：题后没写「答案」的参考答案也是答案；答案里的分点不是新题；名词解释冒号后是答案',
    ['前面没写「答」「答案」也是', '它们也是答案的一部分，不是新的题', '解释照抄进 answer'].map((k) => pr(null).includes(k)), [true, true, true]);
  // 2026-12-20 用户："只有提要求的那一句才是问题，后面都是答案"——哪句是题几样一起看：提问、加粗、空行
  check('提示讲了：哪句是题要几样一起看（提问还是陈述、【加粗】、前面隔着空行），【加粗】不抄进题干',
    ['答案是在陈述', '行末标着【加粗】', '前面隔着空行', '先看清这一段哪部分是题、哪部分是答案', '【加粗】只是格式记号'].map((k) => pr(null).includes(k)), [true, true, true, true, true]);

  const vq = { no: 1, questionType: 'short_answer', stem: 's', pageNo: 2 };
  {
    const r = validateSplit({ sections: [{ type: '简答题', title: '三、简答题 【加粗】', questions: [{ ...vq, stem: '简述甲。 【加粗】', answer: '答甲 【加粗】' }] }],
      continuation: { answer: '接着写的 【加粗】' } }, { typeCodes: ['short_answer'], pageNos: [2] });
    const x = r.sections[0].questions[0];
    check('模型抄进题干、答案、大题标题、接续里的【加粗】都去掉，不当手写', [x.stem, x.answer, r.sections[0].title, r.continuation.answer, x.handwrittenAnswer],
      ['简述甲。', '答甲', '三、简答题', '接着写的', null]);
  }
  const cont = (c) => { try { return validateSplit({ sections: [{ questions: [vq] }], continuation: c }, { typeCodes: ['short_answer'], pageNos: [2] }).continuation; } catch (e) { return e.code; } };
  check('continuation：null、全空 → 没有；答案 → 收下；直接写成一段字的当答案收下（标 loose）；数组、选项认不出 → 形状不对（整批重试）',
    [cont(null), cont({ answer: null, stem: '…' }), cont({ answer: '乙' }), cont('乙'), cont(['乙']), cont({ options: 'C' })],
    [null, null, { stem: null, options: null, answer: '乙', explanation: null }, { stem: null, options: null, answer: '乙', explanation: null, loose: true },
      'split_bad_shape', 'split_bad_shape']);
  const ml = mergeChunks([[{ type: '简答', questions: [{ no: 1, stem: 's1', answer: '前半' }] }], [{ type: '简答', continues: true, questions: [] }]],
    [null, { stem: null, options: null, answer: '后半', explanation: null, loose: true }]);
  check('不按格式给的接续：照样接上，但在那道题上记一笔让人看接得对不对', [ml[0].questions[0].answer, /接得对不对/.test(ml[0].questions[0].doubt || '')], ['前半\n后半', true]);

  const a1 = [{ type: '简答', title: '三', questions: [{ no: 1, stem: 's1', answer: '甲' }, { no: 2, stem: 's2', options: ['A. a', 'B. b'] }] }];
  const b1 = [{ type: '简答', title: '三', continues: true, questions: [{ no: 3, stem: 's3', answer: '丙' }] }];
  const m1 = mergeChunks([a1, b1], [null, { stem: null, options: ['C. c', 'D. d'], answer: 'B', explanation: '解析续' }]);
  check('接着写的部分接到上一段最后那道题上（选项接上、答案和解析补上），不成新题',
    [m1.length, m1[0].questions.length, m1[0].questions[1].options.join(','), m1[0].questions[1].answer, m1[0].questions[1].explanation, m1[0].questions[0].answer],
    [1, 3, 'A. a,B. b,C. c,D. d', 'B', '解析续', '甲']);
  const m2 = mergeChunks([[{ type: '简答', questions: [{ no: 1, stem: 's1', answer: '前半' }] }], [{ type: '简答', continues: true, questions: [] }]],
    [null, { stem: null, options: null, answer: '后半', explanation: null }]);
  check('答案写过了段：前半和后半按行接起来', m2[0].questions[0].answer, '前半\n后半');
  const m3 = mergeChunks([[], [{ type: '简答', questions: [{ no: 1, stem: 's1' }] }]], [null, { stem: null, options: null, answer: '无处可接', explanation: null }]);
  check('前面没有题可接：记在这一段第一道题的疑点上，不悄悄丢掉', /前面没有题可接.*无处可接/.test(m3[0].questions[0].doubt || ''), true);
}

console.log('== 一批一批地拆（2026-12：拆好的批留着、只重拆没拆成的；太长的切两半）==');
{
  const pg = (no, text, source = null) => ({ pageNo: no, printedPage: null, text, source });
  const pageMap = new Map([[1, pg(1, 'aaaa\nbbbb')], [2, pg(2, 'cccc\ndddd')], [3, pg(3, 'eeee')]]);
  check('一批是几整页：原文照给', piecePages({ pages: [1, 2], offFrom: 0, offTo: null }, pageMap).map((p) => p.text), ['aaaa\nbbbb', 'cccc\ndddd']);
  check('一页里的一截：只给那一截字', piecePages({ pages: [1], offFrom: 5, offTo: null }, pageMap).map((p) => p.text), ['bbbb']);
  check('页的文字找不到了 → split_page_missing', (() => { try { piecePages({ pages: [9], offFrom: 0, offTo: null }, pageMap); return 'no error'; } catch (e) { return e.code; } })(), 'split_page_missing');
  const order = [1, 2, 3];
  check('前面那段字：第一批没有；整页的批是上一页；一截是同一页前面那截',
    [textBefore({ pages: [1], offFrom: 0 }, order, pageMap), textBefore({ pages: [2, 3], offFrom: 0 }, order, pageMap)?.text,
      textBefore({ pages: [1], offFrom: 5 }, order, pageMap)], [null, 'aaaa\nbbbb', { text: 'aaaa\n', pageNo: 1, samePage: true }]);

  check('几页的批：按页对半分', halvePiece({ pages: [1, 2, 3], offFrom: 0, offTo: null }, pageMap),
    [{ pages: [1, 2], offFrom: 0, offTo: null }, { pages: [3], offFrom: 0, offTo: null }]);
  // 一页 16 道题、每道一样长：在题号开头、离中间最近的那一行切，两边各 8 道
  const qText = Array.from({ length: 16 }, (_, i) => `${i + 1}. 这是第${i + 1}题的题干，讲一个教育心理学的概念：学生在已有经验的基础上主动建构对新知识的理解，教师应当怎样组织教学？请选出最合适的一项。\nA. 甲  B. 乙  C. 丙  D. 丁`).join('\n');
  const one = new Map([[5, pg(5, qText)]]);
  check('前提：16 道题的一页够切两次（半页也不少于两截的下限）', qText.length / 2 >= 2 * SPLIT_MIN_PIECE_CHARS, true);
  const h = halvePiece({ pages: [5], offFrom: 0, offTo: null }, one);
  const firstLine = (p) => qText.slice(p.offFrom, p.offTo ?? undefined).split('\n')[0];
  check('一页的批：在题号开头的行切、两边题数一样、两截首尾相接盖满整页',
    [QUESTION_START.test(firstLine(h[1])), qText.slice(h[0].offFrom, h[0].offTo).split('\n').filter((l) => /^\d+\. /.test(l)).length,
      qText.slice(h[1].offFrom).split('\n').filter((l) => /^\d+\. /.test(l)).length, h[0].offTo === h[1].offFrom, h[0].offFrom, h[1].offTo],
    [true, 8, 8, true, 0, null]);
  const hh = halvePiece(h[1], one);
  check('切过的一截还能再切，切出来的都在那一截里', [hh[0].offFrom === h[1].offFrom, hh[0].offTo === hh[1].offFrom, hh[1].offTo, firstLine(hh[1]).startsWith('13.')], [true, true, null, true]);
  // 第 1 题的参考答案很长：离中间最近的是答案里的一行，但切在第 2 题开头（不把一道题切成两半）
  const longAns = ['1. 简述建构主义学习观。', ...Array.from({ length: 24 }, (_, i) => `答案第${i + 1}行：学习是学习者主动建构意义的过程，不是被动接受。`),
    '2. 简述有意义学习的条件。', ...Array.from({ length: 16 }, (_, i) => `答案第${i + 1}行：材料有逻辑意义，学习者有相应的知识基础。`)].join('\n');
  const la = new Map([[6, pg(6, longAns)]]);
  const nearest = (() => { const mid = longAns.length / 2; let b = null; for (let i = 1; i < longAns.length; i++) if (longAns[i - 1] === '\n' && (!b || Math.abs(i - mid) < Math.abs(b - mid))) b = i; return longAns.slice(b).split('\n')[0]; })();
  const lh = halvePiece({ pages: [6], offFrom: 0, offTo: null }, la);
  check('前提：离中间最近的那一行是答案、不是题号', QUESTION_START.test(nearest), false);
  check('有题号开头的行就切在那里（第 2 题开头），不切在答案中间', longAns.slice(lh[1].offFrom).split('\n')[0], '2. 简述有意义学习的条件。');
  check(`太短（不到 ${2 * SPLIT_MIN_PIECE_CHARS} 字）切不动 → null`, halvePiece({ pages: [1], offFrom: 0, offTo: null }, pageMap), null);
  const noBreak = new Map([[7, pg(7, 'x'.repeat(2000))]]);
  check('一整段没有换行：切不动 → null', halvePiece({ pages: [7], offFrom: 0, offTo: null }, noBreak), null);

  check('取 JSON：原样、带 ```json 围栏、带思考段（里面也有花括号）、前后有废话；空的、半截的取不出',
    [parseModelJSON('{"a":1}'), parseModelJSON('```json\n{"a":1}\n```'), parseModelJSON('<think>先写个草稿 {"a":0}</think>{"a":1}'), parseModelJSON('好的：{"a":1} 以上'),
      parseModelJSON(''), parseModelJSON('{"sections":[{"type":"x"'), parseModelJSON('{}')], [{ a: 1 }, { a: 1 }, { a: 1 }, { a: 1 }, null, null, null]);

  const sf = (e) => splitFailure(e);
  check('原因：超时、截断、写坏了 JSON 要切小；服务商报错、连不上不切（原样再试）',
    ['ai_timeout', 'ai_truncated', 'ai_bad_json', 'ai_error', 'ai_unavailable', 'split_bad_shape'].map((code) => sf({ code }).shrink), [true, true, true, false, false, false]);
  check('原因写给人看：超时说几秒、限流说限流、服务商的话带上、格式不对说哪里不对',
    [sf({ code: 'ai_timeout' }).reason, sf({ code: 'ai_error', status: 429 }).reason, sf({ code: 'ai_error', status: 400, detail: { code: 30001, message: 'Sorry, your account balance is insufficient' } }).reason,
      sf({ code: 'split_bad_shape', message: '第 1 部分没有 questions 数组' }).reason],
    [`模型 ${SPLIT_TIMEOUT_MS / 1000} 秒还没写完`, 'AI 服务商限流（这个账号一分钟内用得太多）', 'AI 服务报错（HTTP 400：Sorry, your account balance is insufficient）', '模型回的格式不对：第 1 部分没有 questions 数组']);

  // splitPiece：真的发一次请求（假的 fetch），看截断、写坏、正常三种
  const realFetch = globalThis.fetch;
  const reply = (content, finish = 'stop') => async () => new Response(
    JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 1000, completion_tokens: 8000 } }), { status: 200 });
  const fakeDb = { prepare: () => ({ bind: () => ({}) }), batch: async () => [] };
  const settings = { base_url: 'http://fake', model: 'm', apiKey: 'k', price_in_per_m: 1, price_out_per_m: 2 };
  const args = { subjectId: 's', subjectName: 'S', types: [{ code: 'single_choice', name: '单项选择题', widget: 'choice' }], sectionTypes: [],
    pages: [pg(5, '1. 题\nA. a')], settings };
  const code = async (fetchImpl) => { globalThis.fetch = fetchImpl; try { await splitPiece({ DB: fakeDb }, args); return 'no error'; } catch (e) { return `${e.code}/${e.cost}`; } finally { globalThis.fetch = realFetch; } };
  check('写到上限（finish_reason=length）→ ai_truncated，带上这次花的钱', await code(reply('{"sections":[{"type":"x","questions":[', 'length')), `ai_truncated/${(1000 * 1 + 8000 * 2) / 1e6}`);
  check('没到上限也取不出 JSON → ai_bad_json', (await code(reply('这不是 JSON'))).split('/')[0], 'ai_bad_json');
  globalThis.fetch = reply(JSON.stringify({ sections: [{ type: '选择', questions: [{ no: 1, questionType: '单项选择题', stem: '题', options: ['A. a'], pageNo: 1 }] }] }));
  try {
    const r = await splitPiece({ DB: fakeDb }, args);
    check('正常：题型名字认成编号、页号纠正成这一页、带上花费', [r.sections[0].questions[0].questionType, r.sections[0].questions[0].pageNo, r.cost > 0], ['single_choice', 5, true]);
  } finally { globalThis.fetch = realFetch; }
}

console.log('== 后一批看得到前一批结尾，接着写的答案并回上一题 ==');
{
  // 两段各约 3000 字，估计加起来超过一次调用的量，分两批拆；第 1 题的答案写到了第 2 段开头
  const pad = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}第${i + 1}点：这是一段参考答案，讲清楚理论的观点、评价和教学启示，不是新的题目。`).join('\n');
  const part1 = pad('甲', 90);
  const part2 = pad('乙', 30);
  const pages = [
    { pageNo: 1, text: `三、简答题\n1. 简述甲理论的主要观点。\n${part1}` },
    { pageNo: 2, text: `${part2}\n2. 简述乙理论的主要观点。\n乙理论的答案。\n${pad('丙', 35)}` },
  ].map((p) => ({ ...p, printedPage: null, source: { kind: 'docx', filename: 'a.docx', part: p.pageNo, parts: 2 } }));
  check('前提：两段的估计加起来超过一次调用的量', estimateSplitTokens(pages[0].text) + estimateSplitTokens(pages[1].text) > SPLIT_TOKENS_PER_CALL, true);
  const chunks = chunkPages(pages);
  check('前提：分成两批', chunks.map((c) => c.map((p) => p.pageNo).join('+')), ['1', '2']);
  const calls = [];
  const realFetch = globalThis.fetch;
  // 假模型：按提示里有哪几段回话。第 2 批只有在提示里看得见第 1 段的结尾，才知道开头那些分点是第 1 题答案的后半
  globalThis.fetch = async (url, init) => {
    const prompt = JSON.parse(init.body).messages[0].content;
    const nos = [...prompt.matchAll(/【第 (\d+) 段/g)].map((m) => Number(m[1]));
    calls.push(nos.join('+'));
    const sees = prompt.includes(part1.split('\n').at(-1));
    const data = nos[0] === 1
      ? { sections: [{ type: '简答题', title: '三、简答题', questions: [{ no: 1, questionType: 'short_answer', stem: '简述甲理论的主要观点。', answer: part1, pageNo: 1 }] }], answerKey: [] }
      : { sections: [{ type: '简答题', title: '三、简答题', continues: true, questions: [
          ...(sees ? [] : [{ no: 1, questionType: 'short_answer', stem: part2.split('\n')[0], pageNo: 2 }]),
          { no: 2, questionType: 'short_answer', stem: '简述乙理论的主要观点。', answer: `乙理论的答案。\n${pad('丙', 35)}`, pageNo: 2 }] }],
        answerKey: [], continuation: sees ? { answer: part2 } : null };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }), { status: 200 });
  };
  const fakeDb = { prepare: () => ({ bind: () => ({}) }), batch: async () => [] };
  const types = [{ code: 'short_answer', name: '简答', widget: 'text' }];
  const pageMap = new Map(pages.map((p) => [p.pageNo, p]));
  const order = pages.map((p) => p.pageNo);
  try {
    // 后一批先拆完也一样（各批独立存、按页序合并）
    const results = [];
    for (const ci of [1, 0]) {
      const piece = { pages: chunks[ci].map((p) => p.pageNo), offFrom: 0, offTo: null };
      results[ci] = await splitPiece({ DB: fakeDb }, { subjectId: 's', subjectName: 'S', types, sectionTypes: [], pages: piecePages(piece, pageMap),
        before: textBefore(piece, order, pageMap), settings: { base_url: 'http://fake', model: 'm', apiKey: 'k' } });
    }
    const { sections } = assembleSplit(results, pages, types);
    const qs = sections.flatMap((s) => s.questions);
    check('两批各一次调用', calls.slice().sort().join(' | '), '1 | 2');
    check('拆完 2 道题，第 1 题的答案前后两半都在，第 2 题照旧', [qs.map((q) => q.no).join(','), qs[0]?.answer === `${part1}\n${part2}`, Boolean(qs[1]?.answer?.startsWith('乙理论的答案'))], ['1,2', true, true]);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log('\n== 手写的答案：按划没划掉认、不按颜色；批注（2026-12，用户拍的英语题书：177 题写了 B 划掉、改成 A，A 旁边注「失去信心」） ==');
{
  // 用户 2026-12-20："不应该被颜色来区分，而是根据编辑者的意图，看他是不是把这个答案划掉了或者是把这个答案给涂涂掉了"
  const hw = (...b) => readHandwriting(b);
  check('一处手写、没划掉：就是它', hw('A'), { answer: 'A', struck: null, unclear: false });
  check('写了 B 划掉、又写 A：A 算数，划掉的 B 另记', hw('B（划掉）', 'A'), { answer: 'A', struck: 'B', unclear: false });
  check('涂掉、打了叉、擦掉的也算划掉', [hw('B（涂掉）', 'A'), hw('B（打了叉）', 'A'), hw('B（擦掉了，还看得出）', 'A')].map((h) => `${h.answer}/${h.struck}`), ['A/B', 'A/B', 'A/B']);
  check('不看颜色：红笔写的被划掉了，没划掉的黑笔 D 算数', hw('B（红笔，划掉）', 'D（黑笔）'), { answer: 'D', struck: 'B', unclear: false });
  check('不看颜色：红笔、黑笔各写一个、都没划：看不出哪个算数', hw('B（红笔）', 'A（黑笔）'), { answer: 'B / A', struck: null, unclear: true });
  check('只用红笔写的一个：颜色的说明去掉，照样算数', hw('A（红笔）'), { answer: 'A', struck: null, unclear: false });
  check('两个都没划：不替人挑', hw('B', 'C'), { answer: 'B / C', struck: null, unclear: true });
  check('全划掉了：没有算数的', hw('B（划掉）'), { answer: null, struck: 'B', unclear: false });
  check('涂得看不出的：□ 记成划掉的', hw('□（涂掉，看不清）', 'C'), { answer: 'C', struck: '□', unclear: false });
  check('括号里说「没划掉」的不算划掉', hw('B（没划掉）', 'A'), { answer: 'B / A', struck: null, unclear: true });
  check('「涂改」是说这个字改出来的，不算划掉', hw('A（涂改）'), { answer: 'A', struck: null, unclear: false });
  check('划掉又照样写了一遍：就是它，不再列成划掉的', hw('B（划掉）', 'B'), { answer: 'B', struck: null, unclear: false });
  check('模型把几处并成一句（「；」或说明的括号后面空一格）', [hw('B（划掉）；A'), hw('B（划掉） A')].map((h) => `${h.answer}/${h.struck}`), ['A/B', 'A/B']);
  check('答案本身带括号的不拆', hw('f(x) dx'), { answer: 'f(x) dx', struck: null, unclear: false });
  check('Markdown 删除线也算划掉', hw('~~B~~', 'A'), { answer: 'A', struck: 'B', unclear: false });
  check('前一版写法：「B→A（红笔改）」箭头前的算改掉了', hw('B→A（红笔改）'), { answer: 'A', struck: 'B', unclear: false });
  check('前一版写法：改了两回、箭头写成 ->', hw('B -> C -> A'), { answer: 'A', struck: 'B、C', unclear: false });
  check('前一版写法：「B / A（看不出先后）」两个都没划', hw('B / A（看不出先后）'), { answer: 'B / A', struck: null, unclear: true });
  check('答案本身带「红」「划」字的（填空写的红细胞）原样', hw('红细胞'), { answer: '红细胞', struck: null, unclear: false });
  check('题干末尾的手写标记去掉、几处手写的内容都取出来',
    stripMarks('We never ____ when we meet with difficulties in our work.  【手写：B（划掉）】【手写：A】'),
    { text: 'We never ____ when we meet with difficulties in our work.', hands: ['B（划掉）', 'A'] });
  check('选项后面的批注去掉，不当手写答案', stripMarks('lose heart 【批注：失去信心】'), { text: 'lose heart', hands: [] });
  check('写在空格里的手写', stripMarks('nearly twice 【手写：A】 it is now.'), { text: 'nearly twice it is now.', hands: ['A'] });

  const v = validateSplit({ sections: [{ type: '单项选择', passage: 'Passage text 【批注：生词】 goes on.', questions: [
    // 模型把识别时的标记原样抄进了题干、选项，handwrittenAnswer 没写
    { no: 177, questionType: 'single_choice', stem: 'We never ____ when we meet with difficulties.  【手写：B（划掉）】【手写：A】',
      options: ['A. lose heart 【批注：失去信心】', 'B. lose our heart', 'C. lose our hearts', 'D. lose hearts'], pageNo: 1 },
    // 模型照规则写了 handwrittenAnswer「A（划掉）；D」
    { no: 169, questionType: 'single_choice', stem: 'The secretary spoke ____.', options: ['A. at first', 'B. firstly', 'C. first of all', 'D. first'],
      handwrittenAnswer: 'A（划掉）；D', pageNo: 1 },
    // 模型把【手写：…】原样抄进了 handwrittenAnswer
    { no: 171, questionType: 'single_choice', stem: 'He traveled ____.', options: ['A. as were', 'B. as was', 'C. as did', 'D. did as'],
      handwrittenAnswer: '【手写：B（划掉）】【手写：C】', pageNo: 1 },
    { no: 172, questionType: 'single_choice', stem: 'Believe it ____.', options: ['A. a', 'B. b', 'C. c', 'D. d'], handwrittenAnswer: 'B；C', pageNo: 1 },
    // 模型把手写的写进了 answer（资料答案出答案时为准，手写的不能混进去）
    { no: 184, questionType: 'single_choice', stem: 'Popular ____ her pupils.', options: ['A. by', 'B. at', 'C. with', 'D. for'], answer: '【手写：D（划掉）】【手写：C】', pageNo: 1 },
    { no: 185, questionType: 'single_choice', stem: 'The doctor who ____ the surgery.', options: ['A. managed', 'B. made', 'C. produced', 'D. performed'],
      answer: 'D 【手写：B】', pageNo: 1 },
    { no: 170, questionType: 'single_choice', stem: 'Nearly twice ____ it is now.', options: ['A. what', 'B. that', 'C. as', 'D. which'], pageNo: 1 },
  ] }] }, { typeCodes: ['single_choice'], pageNos: [1] });
  const by = Object.fromEntries(v.sections[0].questions.map((x) => [x.no, x]));
  const pick = (x) => [x.stem, x.answer, x.handwrittenAnswer, x.handwrittenStruck, x.handwrittenUnclear];
  check('177：题干里的标记去掉，手写答案是没划掉的 A、划掉的 B 另记（采用在合并时做，这里 answer 还空着）',
    pick(by[177]), ['We never ____ when we meet with difficulties.', null, 'A', 'B', false]);
  check('177：选项 A 后面的批注去掉', by[177].options[0], 'A. lose heart');
  check('169：模型写的「A（划掉）；D」→ D，划掉的 A', [by[169].handwrittenAnswer, by[169].handwrittenStruck], ['D', 'A']);
  check('171：模型原样抄进来的【手写：…】也认', [by[171].handwrittenAnswer, by[171].handwrittenStruck], ['C', 'B']);
  check('172：两处都没划：看不出哪个算数', [by[172].handwrittenAnswer, by[172].handwrittenUnclear], ['B / C', true]);
  check('184：手写的不当印的答案，挪到手写答案', [by[184].answer, by[184].handwrittenAnswer, by[184].handwrittenStruck], [null, 'C', 'D']);
  check('185：印的答案 D 留着，混进去的手写 B 挪走', [by[185].answer, by[185].handwrittenAnswer], ['D', 'B']);
  check('170：没有手写的不动', pick(by[170]), ['Nearly twice ____ it is now.', null, null, null, false]);
  check('阅读原文里的批注去掉', v.sections[0].passage, 'Passage text goes on.');

  check('识别提示词：一处手写一个【手写：…】、划掉的注（划掉）、批注标【批注：…】',
    ['【手写：A】', '【手写：B（划掉）】【手写：A】', '【批注：…】'].every((x) => IMPORT_OCR_PROMPT.includes(x)), true);
  check('识别提示词：哪个算数看划没划掉、不看颜色（前一版的"红笔黑笔要分清"拿掉了）',
    /不看是什么颜色/.test(IMPORT_OCR_PROMPT) && /涂掉、打了叉/.test(IMPORT_OCR_PROMPT) && !/红笔/.test(IMPORT_OCR_PROMPT), true);
  check('识别提示词：两栏排的选项一行一行写、旁边一页和背面透过来的字不写',
    [/两栏/, /旁边一页/, /背面透过来/].every((r) => r.test(IMPORT_OCR_PROMPT)), true);
  check('第二遍识别的提示词用同一套标记、同样不看颜色、不抄旁边一页和背面透过来的字（两遍比对时不因为写法不同报不一致）',
    ['【手写：A】', '【手写：B（划掉）】【手写：A】', '【批注：…】'].every((x) => IMPORT_OCR_PROMPT_ALT.includes(x))
      && /不管是什么颜色/.test(IMPORT_OCR_PROMPT_ALT) && !/红笔/.test(IMPORT_OCR_PROMPT_ALT)
      && /旁边一页/.test(IMPORT_OCR_PROMPT_ALT) && /背面透过来/.test(IMPORT_OCR_PROMPT_ALT), true);
  const sp = splitPrompt({ subjectName: '公共英语', types: [{ code: 'single_choice', name: '单项选择', widget: 'choice' }], sectionTypes: [],
    chunk: [{ pageNo: 1, text: '177. We never ____.  【手写：B（划掉）】【手写：A】\nA) lose heart  B) lose our heart' }], prev: null });
  check('拆题提示：手写的写 handwrittenAnswer、几处的连（划掉）照写、不替人挑、不写进 answer；批注不进题干选项',
    [/【手写：…】.*handwrittenAnswer/, /「B（划掉）；A」/, /不要替写的人挑/, /手写的不写进 answer/, /【批注：…】.*不是答案/].every((r) => r.test(sp)), true);
}

console.log('\n== 没划掉的手写答案当资料答案（用户 2026-12-20：按划没划掉认、不按颜色） ==');
{
  // 识别出的原文（照识别提示词的写法标手写）。模型拆题时丢了（划掉）、有的只抄一处、有的干脆没写手写答案
  const page = [
    '1. We never ____ when we meet with difficulties.  【手写：B（划掉）】【手写：A】',
    'A) lose heart  B) lose our heart',
    'C) lose our hearts  D) lose hearts',
    '2. He traveled a great deal ____ most of his friends.  【手写：C】',
    'A) as were  B) as was',
    'C) as did  D) did as',
    '3. Her only purpose in saying all that is to help you.',
    'A) To believe it or not to      C) To believe it or not',
    'B) Believe it or not      D) Believe it or not to   【手写：B】',
    '4. Miss Nobel must be very popular ____ her pupils.  【手写：D（划掉）】【手写：C】',
    'A) by  B) at',
    'C) with  D) for',
    '5. The doctor who ____ the surgery gave Bob a chance.  【手写：B（划掉）】【手写：D】',
    'A) managed  B) made',
    'C) produced  D) performed',
    '6. The defeated army had to ____ hastily.  【手写：C】【手写：A】',
    'A) retreat  B) respond',
    'C) remove  D) retire',
    '7. It is no use ____ over spilt milk.  【手写：B（划掉）】',
    'A) cry  B) to cry',
    'C) crying  D) cried',
    '8. Not until midnight ____ home.  【手写：C→A（红笔改）】',
    'A) did he come  B) he came',
    'C) came he  D) he did come',
    '9. Hardly had I arrived ____ it began to rain.  【手写：B（红笔，划掉）】【手写：D（黑笔）】',
    'A) than  B) then',
    'C) as  D) when',
  ].join('\n');
  const mk = (no, stem, extra = {}) => ({ no, questionType: 'single_choice', stem, options: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'],
    answer: null, explanation: null, handwrittenAnswer: null, handwrittenStruck: null, handwrittenUnclear: false, pageNo: 1, doubt: null, ...extra });
  const results = [{ sections: [{ type: '单项选择', title: '', passage: null, printedCount: null, continues: false, questions: [
    mk(1, 'We never ____ when we meet with difficulties.', { handwrittenAnswer: 'B / A', handwrittenUnclear: true }),  // （划掉）丢了
    mk(2, 'He traveled a great deal ____ most of his friends.', { handwrittenAnswer: 'C' }),
    mk(3, 'Her only purpose in saying all that is to help you.'),                                              // 手写没写
    mk(4, 'Miss Nobel must be very popular ____ her pupils.', { answer: 'C' }),                                // 印着答案、和手写的一样
    mk(5, 'The doctor who ____ the surgery gave Bob a chance.'),                                               // 答案表里是 B
    mk(6, 'The defeated army had to ____ hastily.', { handwrittenAnswer: 'A' }),                               // 只抄了一处
    mk(7, 'It is no use ____ over spilt milk.', { handwrittenAnswer: 'B' }),                                   // （划掉）丢了
    mk(8, 'Not until midnight ____ home.'),
    mk(9, 'Hardly had I arrived ____ it began to rain.', { handwrittenAnswer: 'B' }),
  ] }], answerKey: [{ section: null, no: 5, answer: 'B', explanation: null, pageNo: 1 }], continuation: null }];
  const { sections } = assembleSplit(results, [{ pageNo: 1, text: page }], [{ code: 'single_choice', widget: 'choice' }]);
  const by = Object.fromEntries(sections[0].questions.map((x) => [x.no, x]));
  const row = (x) => [x.answer, x.answerFromHand ?? false, x.handwrittenAnswer, x.handwrittenStruck, x.handwrittenUnclear];
  check('1：模型丢了「（划掉）」，按原文认出 B 划掉了 → 资料答案用 A', row(by[1]), ['A', true, 'A', 'B', false]);
  check('2：只写了一个、没划掉（不管什么颜色）→ 采用', row(by[2]), ['C', true, 'C', null, false]);
  check('3：模型没写手写答案，按原文找到选项后面那行的 B → 采用', row(by[3]), ['B', true, 'B', null, false]);
  check('4：印的答案和手写的一样：照旧、不记疑点', [...row(by[4]), by[4].doubt], ['C', false, 'C', 'D', false, null]);
  check('5：答案表（印的）是 B、手写没划掉的是 D：先按印的，记疑点说清两样',
    [by[5].answer, by[5].answerFromHand ?? false, /印的答案是「B」.*手写（没划掉）的是「D」/.test(by[5].doubt || '')], ['B', false, true]);
  check('6：两个都没划掉：不采用，记疑点说清是哪两个', [...row(by[6]), /手写了「C」和「A」，都没划掉/.test(by[6].doubt || '')], [null, false, 'C / A', null, true, true]);
  check('7：唯一写的那个划掉了：没有手写答案，不采用（模型写的 B 不算）', row(by[7]), [null, false, null, 'B', false]);
  check('8：前一版识别的页（「C→A（红笔改）」）照样认', row(by[8]), ['A', true, 'A', 'C', false]);
  check('9：红笔写的划掉了、黑笔的没划：用黑笔的 D', row(by[9]), ['D', true, 'D', 'B', false]);

  // 原文里这道题没有手写标记（Word 文档、模型自己读出来的）：模型写的手写答案照旧，没划掉也采用
  const plain = assembleSplit([{ sections: [{ type: '单项选择', questions: [mk(1, 'We never ____ when we meet with difficulties.', { handwrittenAnswer: 'B' })] }],
    answerKey: [], continuation: null }], [{ pageNo: 1, text: '1. We never ____ when we meet with difficulties.\nA) x  B) y' }], [{ code: 'single_choice', widget: 'choice' }]);
  check('原文没有手写标记的：模型写的手写答案照旧、采用', [plain.sections[0].questions[0].handwrittenAnswer, plain.sections[0].questions[0].answer], ['B', 'B']);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
