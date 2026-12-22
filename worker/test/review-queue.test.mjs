// 逐题核对的队列（web/src/lib/review-queue.js，2026-12-21）。纯 node。
// 可疑处、草稿、页照 GET /admin/import/jobs/:id 的形状手写；期望按"每条可疑处落在哪一屏、按什么顺序"的规矩现写，
// 不从被测的函数里取。原文行号用真正的定位（worker/src/lib/import-options.js 的 sourceLocator），期望按原文手数。
import { buildQueue, keysAfter, pickPending, progressOf, openIds, resolvedIds, optionLetter, sourceLines } from '../../web/src/lib/review-queue.js';
import { sourceLocator } from '../src/lib/import-options.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};

const q = (id, no, pageNo, extra = {}) => ({ id, no, pageNo, questionType: 'single_choice', stem: `第 ${no} 题题干`, options: null, answer: null, ...extra });
// 第 2 页的题在草稿里排在第 1 页的前面（两个大题：第二大题在第 1 页）——队列按页排，同一页里按草稿顺序
const draft = { sections: [
  { type: 'A', questions: [q('q3', 3, 2), q('q4', 4, 2), q('q9', 9, 7)] },
  { type: 'B', questions: [q('q1', 1, 1), q('q2', 2, 1)] },
] };
const pages = [{ pageNo: 2, text: 'p2' }, { pageNo: 1, text: 'p1' }];
const I = (id, extra) => ({ id, rule: 'x', scope: 'question', level: 'yellow', message: id, resolved: false, ...extra });
const issues = [
  I('doubt:q4', { rule: 'doubt', qid: 'q4', pageNo: 2 }),
  I('no-gap:q2', { rule: 'no-gap', qid: 'q2', pageNo: 1, resolved: true }),
  I('garbled:2:3', { rule: 'garbled', scope: 'page', pageNo: 2, line: 3 }),
  I('akey:0', { rule: 'answerKey', scope: 'job' }),
  I('doubt:q2', { rule: 'doubt', qid: 'q2', pageNo: 1 }),
  I('page-order:2', { rule: 'page-order', scope: 'job', pageNo: 2 }),
  I('alt:1:0', { rule: 'double', scope: 'page', pageNo: 1, resolved: true }),
  I('type:q9', { rule: 'type', qid: 'q9', pageNo: 7 }),
  I('short:5', { rule: 'short', scope: 'page', pageNo: 5 }),   // 页号对不上任何一页
  I('doubt:gone', { rule: 'doubt', qid: 'q-gone', pageNo: 9 }), // 题不在草稿里、页号也对不上（防万一）：算整份的
  I('doubt:q-gone2', { rule: 'doubt', qid: 'q-gone2', pageNo: 2 }), // 题不在草稿里、页还在：算那一页的
];
const queue = buildQueue({ issues, draft, pages });

console.log('== 排法：整份的在前；逐页（这一页本身的、再是这一页的题按草稿顺序）；对不上页的题最后 ==');
check('顺序', queue.map((it) => it.key),
  ['job:akey:0', 'job:page-order:2', 'job:short:5', 'job:doubt:gone', 'page:1', 'q:q2', 'page:2', 'q:q4', 'q:q9']);
check('每条可疑处恰好落在一屏上（一条不漏、一条不重）',
  queue.flatMap((it) => it.issues.map((i) => i.id)).sort(), issues.map((i) => i.id).sort());
check('题不在草稿里、页还在的那条落在那一页', queue.find((it) => it.key === 'page:2').issues.map((i) => i.id), ['garbled:2:3', 'doubt:q-gone2']);
check('同一道题的几条合成一屏', queue.find((it) => it.key === 'q:q2').issues.map((i) => i.id), ['no-gap:q2', 'doubt:q2']);
check('题那一屏带着题本身', queue.find((it) => it.key === 'q:q4').q.no, 4);
check('页那一屏带着页本身', queue.find((it) => it.key === 'page:2').page.text, 'p2');
check('要看 = 还有没点掉的；第 1 页本身的点掉了就不用看', queue.map((it) => it.pending), [true, true, true, true, false, true, true, true, true]);
check('没有可疑处的题（q1、q3）不进队列', ['q:q1', 'q:q3'].map((k) => queue.some((it) => it.key === k)), [false, false]);
check('进度', progressOf(queue), { left: 8, done: 1, total: 9 });

console.log('== 下一处 ==');
check('处理完 q:q2：从它后面找，绕回开头，不含它自己', keysAfter(queue, 'q:q2'),
  ['page:2', 'q:q4', 'q:q9', 'job:akey:0', 'job:page-order:2', 'job:short:5', 'job:doubt:gone', 'page:1']);
check('队列里没有的键（处理完不在了）：从头找', keysAfter(queue, 'q:nope').length, queue.length);
check('挑第一个还要看的，跳过看过的', pickPending(queue, ['page:1', 'page:2', 'q:q4']), 'page:2');
check('名单里的都看完了、队列里还有：挑队列里第一个（改题目冒出来的新可疑处）', pickPending(queue, ['page:1']), 'job:akey:0');
const allDone = buildQueue({ issues: issues.map((i) => ({ ...i, resolved: true })), draft, pages });
check('全看完了 → null（到「入库并出答案」那一屏）', pickPending(allDone, ['q:q2']), null);
check('（全看完了的进度）', progressOf(allDone), { left: 0, done: 9, total: 9 });

console.log('== 点掉 / 撤销哪几条 ==');
const q2 = queue.find((it) => it.key === 'q:q2');
check('没问题点掉没处理的；撤销撤处理过的', [openIds(q2), resolvedIds(q2)], [['doubt:q2'], ['no-gap:q2']]);
check('题型不对的点不掉，也不算处理过的', [openIds(queue.find((it) => it.key === 'q:q9')), resolvedIds({ issues: [I('t', { rule: 'type', resolved: true })] })], [[], []]);

console.log('== 选项字母 ==');
check('「A. …」「(b) …」「C、…」「D)…」「（E）…」取标号；「Apple」「 」按位置',
  ['A. one', '(b) two', 'C、三', 'D)four', '（E）五', 'Apple', ' '].map((o, k) => optionLetter(o, k)), ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
check('标号不按顺序（两栏竖排读出来是 A、C、B、D）：按标号，不按位置', ['A) 甲', 'C) 丙', 'B) 乙', 'D) 丁'].map((o, k) => optionLetter(o, k)), ['A', 'C', 'B', 'D']);

console.log('== 原文里这道题是哪几行 ==');
// 第 1 页：说明一行、第 1 题（题干 + 两行选项）、空行、第 2、3 题挤在同一行、第 4 题（题干 + 14 行）
const P1 = ['一、单项选择题', '1. Photosynthesis takes place in the ____.', 'A. nucleus  B. chloroplast', 'C. ribosome  D. vacuole', '',
  '2. Water boils at ____ degrees.   3. The largest planet in our system is ____.',
  '4. Which organ pumps blood through the body?', ...Array.from({ length: 14 }, (_, k) => `第 4 题后面的第 ${k + 1} 行`)].join('\n');
// 第 2 页：第 5 题；第 6 题原文里没有
const P2 = ['5. Mitochondria are known as the powerhouse of the cell.', 'A. true  B. false'].join('\n');
const D = { sections: [{ type: 'A', questions: [
  q('a1', 1, 1, { stem: 'Photosynthesis takes place in the ____.' }),
  q('a2', 2, 1, { stem: 'Water boils at ____ degrees.' }),
  q('a3', 3, 1, { stem: 'The largest planet in our system is ____.' }),
  q('a4', 4, 1, { stem: 'Which organ pumps blood through the body?' }),
  q('a5', 5, 2, { stem: 'Mitochondria are known as the powerhouse of the cell.' }),
  q('a6', 6, 2, { stem: 'This sentence never appears in the source text.' }),
] }] };
const lines = sourceLines(sourceLocator([{ pageNo: 2, text: P2 }, { pageNo: 1, text: P1 }]), D);
const at = (id) => (lines.get(id) ? [lines.get(id).pageNo, lines.get(id).from, lines.get(id).to] : null);
check('第 1 题：题干那一行到选项完（下一道题前面的空行不算）', at('a1'), [1, 1, 3]);
check('第 2、3 题挤在同一行：都是那一行', [at('a2'), at('a3')], [[1, 5, 5], [1, 5, 5]]);
check('第 4 题后面没有题了：到页尾，最多 12 行', at('a4'), [1, 6, 17]);
check('第 2 页的第 5 题：到页尾', at('a5'), [2, 0, 1]);
check('原文里找不到的题不给（页面上整页显示）', at('a6'), null);

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
