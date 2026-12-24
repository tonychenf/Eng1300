// 从资料里认单词表（2026-12-24）。纯 node，不起服务。
//   ① 认法（lib/import-words.js，纯函数）：一行怎么认、成串才算、分到各个 unit、剩下的交给 AI
//   ② 接口走一遍（app.request + node:sqlite 上的真迁移、真种子；AI 用假的 fetch）：只要单词（当场做完、一次 AI 都不调）、
//      单词和题目都要（交给 AI 的文字里没有单词）、不认（和以前一样）、入库、核答案、背得到、题库里有的不重复加、这门课没有单词题型
// 用户拿来的 Word 里每个 unit 有一串「英文单词  词性  中文」。单词、标题这里都是另编的，不抄那份资料。
import app from '../src/index.js';
import { BOLD_MARK } from '../src/import/doc-text.js';
import { signToken } from '../src/lib/auth.js';
import { processImportTick } from '../src/lib/import-queue.js';
import { makeDb } from './lib/d1-sqlite.mjs';
import { dropLines, extractWordLists, hasMoreThanHeadings, isListedWord, parseWordLine, wordSections } from '../src/lib/import-words.js';

let pass = 0; let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${ok ? '' : `（期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}）`}`);
};
const page = (pageNo, lines, source = { kind: 'docx', filename: 'a.docx' }) => ({ pageNo, text: lines.join('\n'), source });
const one = (line) => (parseWordLine(line) || []).map((w) => `${w.word}=${w.stem}`);
const shape = (r) => r.lists.map((l) => [l.title, l.words.map((w) => w.word)]);

console.log('== 一行怎么认 ==');
check('单词、词性、中文', one('lantern   n.  灯笼；提灯'), ['lantern=n. 灯笼；提灯']);
check('词性漏了点', one('harbor  n  港口'), ['harbor=n. 港口']);
check('词性连着两个、写成 ad.', [one('whistle v. & n. 吹口哨'), one('calmly ad. 平静地')], [['whistle=v. & n. 吹口哨'], ['calmly=ad. 平静地']]);
check('前面有编号、音标', [one('12. lantern n. 灯笼'), one('(3) lantern [ˈlæntən] n. 灯笼')], [['lantern=n. 灯笼'], ['lantern=n. 灯笼']]);
check('大小写、连字符、撇号照抄', [one('X-ray n. X 光；X 光片'), one("o’clock ad. 点钟")], [['X-ray=n. X 光；X 光片'], ["o'clock=ad. 点钟"]]);
check('意思里排版留下的空格、点点去掉', [one('bend v. （使） 弯曲；（使）变弯0 ·'), one('mistake v. 把····弄错')], [['bend=v. （使）弯曲；（使）变弯'], ['mistake=v. 把…弄错']]);
check('Word 表格读出来是竖线隔开的', one('lantern | n. | 灯笼；提灯'), ['lantern=n. 灯笼；提灯']);
check('Excel 读出来一行带着列名', one('第 3 行　单词：lantern；词性：n.；释义：灯笼；提灯'), ['lantern=n. 灯笼；提灯']);
check('一行印了两栏', one('lantern n. 灯笼    harbor n. 港口；海港'), ['lantern=n. 灯笼', 'harbor=n. 港口；海港']);
check('没写词性的', one('lantern  灯笼'), ['lantern=灯笼']);
check('加粗记号、手写标记不进意思', one(`lantern n. 灯笼 【批注：重点】 ${BOLD_MARK}`), ['lantern=n. 灯笼']);
for (const [why, line] of [
  ['选择题的题干', '1. The lantern ______ on the wall. (hang)'], ['选项', 'A. 灯笼  B. 港口'], ['中文句子里夹着英文', '他说 lantern 是灯笼的意思。'],
  ['一整句中文解释', 'lantern n. 在这篇课文里指的是船上挂的灯。'], ['小标题', 'Unit 3 第三单元'], ['英文句子', 'He is a man of few words.'], ['中文开头', '灯笼 lantern n.'],
  ['填空', 'lantern n. ____ 灯'],
]) check(`不是单词：${why}`, one(line), []);

console.log('== 成串的才算单词表 ==');
const W = (names) => names.map((n) => `${n}  n.  ${{ lantern: '灯笼', harbor: '港口', meadow: '草地', kettle: '水壶', pebble: '鹅卵石', orchard: '果园', candle: '蜡烛', ladder: '梯子' }[n]}`);
check('有词性的连着 3 行', extractWordLists([page(1, W(['lantern', 'harbor', 'meadow']))]).total, 3);
check('只有 2 行：不算（题目注释里常有）', extractWordLists([page(1, W(['lantern', 'harbor']))]).total, 0);
check('没词性的 4 行不算、5 行算', [4, 5].map((n) => extractWordLists([page(1, ['lantern 灯笼', 'harbor 港口', 'meadow 草地', 'kettle 水壶', 'pebble 鹅卵石'].slice(0, n))]).total), [0, 5]);
check('一个都没有：原样交回去', (() => { const p = [page(1, ['1. 简述灯笼的来历。'])]; const r = extractWordLists(p); return [r.total, r.lists, r.rest === p]; })(), [0, [], true]);

console.log('== 分到各个 unit ==');
const DOC = [
  page(1, [`Unit 1 (Book 3) ${BOLD_MARK}`, 'The Old Lighthouse', 'Ⅰ. Words', ...W(['lantern', 'harbor', 'meadow']), 'Ⅱ. Phrases and Expressions', 'look after 照顾', `Unit 2 (Book 3) ${BOLD_MARK}`, 'A Walk in the Hills']),
  page(2, ['Words', ...W(['kettle', 'pebble']), 'Unit 2 (Book 3)', 'orchard  n.  果园', '1. He looked ____ the child.', 'A. after  B. for  C. at  D. up']),
  page(3, ['重点词汇', 'lantern  n.  灯笼', 'harbor  n.  海港；港口', 'candle  n.  蜡烛', 'kettle  n.  水壶']),
];
const doc = extractWordLists(DOC);
check('标题带上下一行的课文名；跨页接着算同一个 unit；中间重印的标题不打断', shape(doc),
  [['Unit 1 (Book 3) The Old Lighthouse', ['lantern', 'harbor', 'meadow']], ['Unit 2 (Book 3) A Walk in the Hills', ['kettle', 'pebble', 'orchard']], ['重点词汇', ['candle']]]);
check('最后那份全书汇总里抄过的只留一份', [doc.total, doc.repeated], [7, 3]);
check('每个词记着出自第几页', doc.lists[1].words.map((w) => w.pageNo), [2, 2, 2]);
check('意思不沾边的同一个拼写：两个都留', extractWordLists([page(1, ['content n. 内容', 'content a. 满足的', 'kettle n. 水壶'])]).total, 3);
check('「第 3 课」这种中文标题', shape(extractWordLists([page(1, ['第 3 课　老灯塔', ...W(['lantern', 'harbor', 'meadow'])])])), [['第 3 课 老灯塔', ['lantern', 'harbor', 'meadow']]]);
check('没有 unit 标题：用上面加粗的那行', shape(extractWordLists([page(1, [`交通工具 ${BOLD_MARK}`, ...W(['lantern', 'harbor', 'meadow']), `厨房 ${BOLD_MARK}`, ...W(['kettle', 'candle', 'ladder'])])])), [['交通工具', ['lantern', 'harbor', 'meadow']], ['厨房', ['kettle', 'candle', 'ladder']]]);
check('换了一个文件：不接着上一份的 unit', shape(extractWordLists([page(1, ['Unit 1', ...W(['lantern', 'harbor', 'meadow'])]), page(2, W(['kettle', 'candle', 'ladder']), { kind: 'docx', filename: 'b.docx' })])).map((x) => x[0]), ['Unit 1', null]);
check('意思换了行：接回去', extractWordLists([page(1, ['lantern n. 灯笼；', '提灯', ...W(['harbor', 'meadow'])])]).lists[0].words[0].stem, 'n. 灯笼；提灯');

console.log('== 剩下的交给 AI ==');
check('单词行拿走了，题、词组、标题都还在', doc.rest.map((p) => p.text.split('\n').length), [5 + 2, 3 + 1, 1]);
check('题一个字没动', doc.rest[1].text.includes('1. He looked ____ the child.\nA. after  B. for  C. at  D. up'), true);
check('按记下来的行号再去一遍，一样', dropLines(DOC, doc.gone), doc.rest);
check('只剩标题的页不用拆，有题的要拆', doc.rest.map((p) => hasMoreThanHeadings(p.text)), [true, true, false]);

console.log('== 变成草稿 ==');
const secs = wordSections(doc.lists);
check('一个 unit 一个大题，题号从 1 编', secs.map((s) => s.questions.map((q) => q.no)), [[1, 2, 3], [1, 2, 3], [1]]);
check('中文是题面、英文是答案', [secs[0].questions[0].stem, secs[0].questions[0].answer, secs[0].questions[0].questionType], ['n. 灯笼', 'lantern', 'spell_word']);
check('答案清掉了、改成别的题型了，就不算现成的单词', [secs[0].questions[0], { ...secs[0].questions[0], answer: null }, { ...secs[0].questions[0], questionType: 'fill' }].map((q) => isListedWord(secs[0], q)), [true, false, false]);

console.log('== 接口：只要单词 ==');
const { DB, one: row, sqlite } = makeDb({ seeds: [] });
sqlite.exec("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'adm', 'x', 'SUPER_ADMIN')");
const subjectId = (code) => row('SELECT subject_id FROM subjects WHERE code = ?', code).subject_id;
const env = { DB, JWT_SECRET: 'test-secret', ENCRYPTION_KEY: 'test-key', IMPORT_IMAGES: { put: async () => {}, get: async () => null, delete: async () => {} } };
const auth = { Authorization: `Bearer ${await signToken(env, { id: 1, username: 'adm', role: 'SUPER_ADMIN', token_version: 0 })}`, 'Content-Type': 'application/json' };
const call = async (method, path, body) => {
  const r = await app.request(`/api${path}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  return { status: r.status, body: await r.json() };
};
// 假的 AI：记下每次发出去的话，拆题回一道单选
const asked = [];
globalThis.fetch = async (url, init) => {
  const text = JSON.parse(init.body).messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  asked.push(text);
  const out = { sections: [{ type: '选择题', title: '一、选择题', passage: null, printedCount: null, questions: [{ no: 1, questionType: 'single_choice', stem: 'He looked ____ the child.', options: ['A. after', 'B. for', 'C. at', 'D. up'], answer: null, explanation: null, page: 1, doubt: null }] }] };
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const importDoc = async (subjectCode, pages, body) => {
  const id = (await call('POST', '/admin/import/jobs', { subjectCode, title: '单词' })).body.id;
  for (const [i, p] of pages.entries()) await call('PUT', `/admin/import/jobs/${id}/pages/${i + 1}`, { text: p.text, source: { ...p.source, part: i + 1, parts: pages.length } });
  return { id, start: await call('POST', `/admin/import/jobs/${id}/start`, body) };
};
const job = async (id) => (await call('GET', `/admin/import/jobs/${id}`)).body;
const words = (d) => d.draft.sections.map((s) => [s.title, s.questions.map((q) => q.answer)]);
const WANT = doc.lists.map((l) => [l.title, l.words.map((w) => w.word)]);

check('words 写错 → 400', (await importDoc('pubeng', DOC, { words: 'yes' })).start.status, 400);
const A = await importDoc('pubeng', DOC, { words: 'only' });
check('点了开始当场就好，不等下一分钟；没配 AI 也行', [A.start.status, A.start.body.status], [200, '待核对']);
let d = await job(A.id);
check('草稿里一个 unit 一组', words(d), WANT);
check('没有可疑处要看；重复的几个报给人', [d.pendingIssues, d.draft.wordsRepeated], [0, doc.repeated]);
check('原文照旧看得到（单词行没从页上删掉）', d.pages[0].text, DOC[0].text);
const drop = d.draft.sections[0].questions[1];
await call('POST', `/admin/import/jobs/${A.id}/questions/marks`, { ids: [drop.id], deleted: true });
let r = await call('POST', `/admin/import/jobs/${A.id}/commit`, {});
check('标了不要的那个不入库；全是单词，没有要 AI 出答案的', [r.status, r.body.questions, r.body.words, r.body.toAnswer], [200, doc.total - 1, doc.total - 1, 0]);
const exam = r.body.examId;
const db1 = (sql, ...a) => sqlite.prepare(sql).all(...a).map((x) => Object.values(x));
check('库里：中文是题面、英文是答案、来源是资料、待核', db1('SELECT q.stem, q.answer, i.answer AS item_answer, q.answer_state, q.answer_source, q.question_type FROM questions q JOIN question_items i ON i.question_id = q.question_id WHERE q.exam_id = ? ORDER BY q.question_id LIMIT 1', exam),
  [['n. 灯笼', 'lantern', 'lantern', '待核', 'OFFICIAL', 'spell_word']]);
check('考点挂「单词拼写」', db1('SELECT DISTINCT k.name FROM question_knowledge_points x JOIN knowledge_points k ON k.tag_id = x.tag_id JOIN questions q ON q.question_id = x.question_id WHERE q.exam_id = ?', exam), [['单词拼写']]);
r = await call('GET', `/admin/bank/exams/${exam}/answer-queue`);
check('核答案：一个都不用单独看，全在「其余」里', [r.body.flagged.length, r.body.rest.length, r.body.words], [0, doc.total - 1, doc.total - 1]);
r = await call('POST', `/admin/bank/exams/${exam}/confirm-rest`, { ids: r.body.rest.map((q) => q.questionId) });
check('一下全部确认（过得了标准答案自检）', [r.body.confirmed, r.body.kept], [doc.total - 1, []]);
r = await call('POST', `/admin/bank/exams/${exam}/publish`, {});
const units = await call('GET', '/words/units?courseCode=pubeng-main');
check('发布之后「背单词」里就有这几组，名字是 unit 的标题', units.body.units.map((u) => [u.name, u.total]), [[WANT[0][0], 2], [WANT[1][0], 3], [WANT[2][0], 1]]);
check('从头到尾一次 AI 都没调', asked.length, 0);

console.log('== 再导一次：题库里有的不重复加 ==');
const B = await importDoc('pubeng', [DOC[0], page(2, ['Unit 9', 'kettle n. 烧水的壶；水壶', 'candle n. 蜡烛', 'ladder n. 梯子', 'lamp n. 灯笼'])], { words: 'only' });
d = await job(B.id);
check('有过的（写法不一样也认得）标着已经有了，只剩新的', d.duplicates.flatMap((x) => x.ids).length, 4);
r = await call('POST', `/admin/import/jobs/${B.id}/commit`, {});
check('入库只加新的', [r.body.questions, db1('SELECT answer FROM questions WHERE exam_id = ? ORDER BY question_id', r.body.examId).flat()], [3, ['harbor', 'ladder', 'lamp']]);
const examB = r.body.examId;
r = await call('GET', `/admin/bank/exams/${examB}/answer-queue`);
await call('POST', `/admin/bank/exams/${examB}/confirm-rest`, { ids: r.body.rest.map((q) => q.questionId) });
await call('POST', `/admin/bank/exams/${examB}/publish`, {});
r = await call('GET', '/words/units?courseCode=pubeng-main');
r = await call('POST', '/words/start', { courseCode: 'pubeng-main', unitIds: r.body.units.filter((u) => u.name === 'Unit 9').map((u) => u.unitId), scope: 'all' });
check('意思一样的词（lantern / lamp 都是「灯笼」）背的时候给开头字母；没撞上的不给',
  r.body.words.map((x) => `${x.meaning}=${x.hint}`).sort(), ['梯子=null', '灯笼=l 开头，4 个字母'].sort());
check('  发给页面的词里没有英文答案', /ladder|lamp/.test(JSON.stringify(r.body)), false);
const few = await importDoc('pubeng', [page(1, ['Unit 12', 'lantern n. 灯笼', 'anchor n. 锚', 'saddle n. 马鞍'])], { words: 'only' });
d = await job(few.id);
check('一组里只碰上一个别处有的：整组照加，页面上说一声', [d.duplicates.length, d.wordsElsewhere], [0, 1]);

console.log('== 单词和题目都要 ==');
await call('PUT', '/admin/ai/settings/TEXT_PARSING', { baseUrl: 'https://ai.example/v1', apiKey: 'k', model: 'm' });
const DOC_C = DOC.map((p, i) => (i ? p : { ...p, text: p.text.replace('Ⅱ. Phrases', 'bridge  n.  桥\nⅡ. Phrases') }));
const C = await importDoc('pubeng', DOC_C, { words: 'both' });
check('要等 AI 拆题：在排队', C.start.body.status, '识别中');
await processImportTick(env);
d = await job(C.id);
check('单词排在前面，题接在后面', [d.job.status, words(d).slice(0, 3), d.draft.sections[3].title], ['待核对', [[WANT[0][0], [...WANT[0][1], 'bridge']], ...WANT.slice(1)], '一、选择题']);
const sent = asked.join('\n');
check('交给 AI 的文字里没有单词行，题、词组都在；只有标题的第 3 页没发', [/lantern|orchard|candle/.test(sent), sent.includes('He looked ____ the child'), sent.includes('look after 照顾'), sent.includes('重点词汇')], [false, true, true, false]);
r = await call('POST', `/admin/import/jobs/${C.id}/issues/resolve`, { ids: d.issues.map((i) => i.id) });
r = await call('POST', `/admin/import/jobs/${C.id}/commit`, {});
check('入库：题库里没有的那个单词不用出答案，题要', [r.body.words, r.body.toAnswer], [1, 1]);

console.log('== 不说单词怎么办（以前的页面）：和以前一样整份交给 AI ==');
asked.length = 0;
const D = await importDoc('pubeng', DOC, {});
await processImportTick(env);
check('单词行也发给 AI 了，草稿里没有单词表', [asked.join('\n').includes('lantern'), (await job(D.id)).draft.sections.some((s) => s.words)], [true, false]);

console.log('== 认不出来、这门课没有单词题型 ==');
const E = await importDoc('pubeng', [page(1, ['1. 简述灯塔的来历。'])], { words: 'only' });
d = await job(E.id);
check('只要单词却一个都没有：说清楚，不留一份空草稿', [E.start.body.status, /没有认出单词表/.test(d.job.error)], ['失败', true]);
const spell = () => row("SELECT name, answer_shape, grading_strategy, input_widget, in_practice FROM subject_question_types WHERE subject_id = ? AND type_code = 'spell_word'", subjectId('biochem'));
const before = spell();
const F = await importDoc('biochem', DOC, { words: 'only' });
check('生化没有「拼写单词」：导进来时补上，和公共英语那一行一样', [before ?? null, spell()],
  [null, row("SELECT name, answer_shape, grading_strategy, input_widget, in_practice FROM subject_question_types WHERE subject_id = ? AND type_code = 'spell_word'", subjectId('pubeng'))]);
r = await call('POST', `/admin/import/jobs/${F.id}/commit`, {});
r = await call('GET', `/admin/bank/exams/${r.body.examId}/answer-queue`);
r = await call('POST', `/admin/bank/exams/${r.body.exam.examId}/confirm-rest`, { ids: r.body.rest.map((q) => q.questionId) });
check('补上之后判得了：一下全部确认', [r.body.confirmed, r.body.kept], [doc.total, []]);

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
