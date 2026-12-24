// 背单词（2026-12-24，用户："给定中文，让我输入英文"）。纯 node，不起服务。
//   ① 一轮的排法（web/src/lib/word-round.js）：写错的过几个词再考、写对才算完、小结
//   ② 词性和意思（lib/word-sense.js）：几种写法都认、意思有没有重的、意思一样的两个词给提示
//   ③ 接口（app.request + node:sqlite 上的真迁移、真种子）：分组和名字、只考能考的、对错、进度、断网重发只记一遍、
//      权限、停用掉的跳过、额度用完、背过的内容组删不掉
import app from '../src/index.js';
import { signToken } from '../src/lib/auth.js';
import { senses, sharesSense, splitPos, wordHints } from '../src/lib/word-sense.js';
import { buildRound } from '../src/lib/words.js';
import {
  WRONG_GAP, afterRight, afterWrong, answerKeyOf, currentWord, dropCurrent, isFinished, isFirstTry, isRound, newRound, roundSummary, spellDiff,
} from '../../web/src/lib/word-round.js';
import { makeDb } from './lib/d1-sqlite.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  const [g, w] = [got, want].map((x) => JSON.stringify(x));
  if (g === w) { pass++; console.log(`  OK   ${desc}`); } else { fail++; console.log(`  FAIL ${desc} (期望 ${w}, 实际 ${g})`); }
};

console.log('== 一轮怎么走 ==');
const W = (n) => Array.from({ length: n }, (_, i) => ({ questionId: `q${i}`, pos: 'n.', meaning: `词${i}`, hint: null }));
{
  let r = newRound({ id: 'R', courseCode: 'c', words: W(8) });
  check('头一个词、头一次考', [currentWord(r).questionId, isFirstTry(r)], ['q0', true]);
  const k0 = answerKeyOf(r);
  r = afterWrong(r, 'zero');
  check('写错的隔几个词再考，不是马上', r.queue.indexOf(0), WRONG_GAP);
  check('每次作答的编号不一样', k0 === answerKeyOf(r), false);
  const order = [];
  while (currentWord(r).questionId !== 'q0') { order.push(currentWord(r).questionId); r = afterRight(r); }
  check('中间考的是后面那几个词', order, ['q1', 'q2', 'q3', 'q4']);
  check('再考到它不算头一次', isFirstTry(r), false);
  r = afterWrong(r, 'zero');
  check('再写错接着往后挪，剩下不够就排最后', r.queue, [5, 6, 7, 0]);
  r = afterRight(r); r = afterRight(r); r = afterRight(r);
  check('没写对之前这一轮完不了', isFinished(r), false);
  check('只剩它一个，写错了还是它', afterWrong(r, 'zero').queue, [0]);
  r = afterRight(r);
  const s = roundSummary(r);
  check('写对了才完；小结：一共、一次写对、写错过的和次数、正确写法',
    [isFinished(r), s.total, s.firstTry, s.missed.map((m) => [m.questionId, m.times, m.answer])], [true, 8, 7, [['q0', 2, 'zero']]]);
}
{
  let r = newRound({ id: 'R', courseCode: 'c', words: W(4) });
  r = afterRight(afterWrong(r, 'a'));
  const s = roundSummary(r);
  check('背到一半：还剩几个、写对几个', [s.left, s.done, s.firstTry], [3, 1, 1]);
  const d = dropCurrent(r);
  const t = roundSummary(d);
  check('刚被撤下的词拿掉，不算背过也不算写错', [t.total, t.left, t.firstTry, t.missed.length], [3, 2, 1, 1]);
  check('存着的一轮读得回来', isRound(JSON.parse(JSON.stringify(d))), true);
  check('不是这种形状的不认', [null, {}, { ...d, queue: [99] }, { ...d, v: 0 }].map(isRound), [false, false, false, false]);
}
const diff = (a, b) => spellDiff(a, b).map((x) => (x.ok ? x.ch : `[${x.ch}]`)).join('');
check('漏了字母：标出漏的', diff('atmosphere', 'atmospere'), 'atmosp[h]ere');
check('写错字母：标出那一个', diff('suburb', 'suberb'), 'sub[u]rb');
check('多写了字母：正确写法里没有要标的', diff('argument', 'arguement'), 'argument');
check('大小写不算错', diff('Monday', 'monday'), 'Monday');
check('全写错的全标', diff('sky', 'bow'), '[s][k][y]');

console.log('== 词性和意思 ==');
check('词性：带点、不带点、挨着中文、几个连着、没有', ['n. 大气', 'n 郊区', 'ad.明显地', 'a. & n. 选择', 'vt./vi 转变', '宪法'].map((x) => splitPos(x)), [
  { pos: 'n.', meaning: '大气' }, { pos: 'n.', meaning: '郊区' }, { pos: 'ad.', meaning: '明显地' }, { pos: 'a. & n.', meaning: '选择' },
  { pos: 'vt. & vi.', meaning: '转变' }, { pos: '', meaning: '宪法' }]);
check('意思拆开；括号里的提示、省略号不算', [senses('n. （处理问题的）方式，方法'), senses('v. 为…做广告；登广告')], [['方式', '方法'], ['为做广告', '登广告']]);
check('意思有没有重的：不看词性、不看括号', [sharesSense('v. （使）转变；改造', '转变'), sharesSense('n. 大气', 'n. 空气')], [true, false]);
{
  const h = wordHints([{ id: 1, word: 'depress', stem: 'v. 使沮丧' }, { id: 2, word: 'frustrate', stem: 'v. 使沮丧；挫败' }, { id: 3, word: 'banner', stem: 'n. 旗' }, { id: 4, word: 'Banner', stem: 'n. 旗；旗帜' }]);
  check('意思一样的两个词给开头字母和长度；同一个词抄了两遍的不给', [...h], [[1, 'd 开头，7 个字母'], [2, 'f 开头，9 个字母']]);
}
{
  const words = [['a', 'known'], ['b', 'new'], ['c', 'missed'], ['d', 'new']].map(([word, state], i) => ({ id: i, word, stem: `n. 意思${i}`, state }));
  const first = () => 0;
  check('先考没记住的，再是没背过的；记住了的不考', buildRound(words, { scope: 'todo', rand: first }).map((w) => w.state), ['missed', 'new', 'new']);
  check('全部重背：记住了的排最后', buildRound(words, { scope: 'all', rand: first }).map((w) => w.state), ['missed', 'new', 'new', 'known']);
  const orders = new Set(Array.from({ length: 60 }, () => buildRound(words, { scope: 'todo' }).map((w) => w.word).join('')));
  check('同一档里打乱', [...orders].sort(), ['cbd', 'cdb']);
  const twice = [{ id: 1, word: 'vital', stem: 'a. 必不可少的', state: 'new' }, { id: 2, word: 'Vital', stem: '必不可少的；极其重要的', state: 'new' }, { id: 3, word: 'vital', stem: 'n. 要害', state: 'new' }];
  check('两组里同一个词、同一个意思只考一遍；意思不同的都考', buildRound(twice).length, 2);
}

console.log('== 接口 ==');
// 公共英语的种子现生成（worker/seed 里只有英语的）
const dir = mkdtempSync(join(tmpdir(), 'words-'));
execFileSync(process.execPath, [new URL('../../scripts/build-seed-sql.mjs', import.meta.url).pathname, dir],
  { env: { ...process.env, SEED_SUBJECT_DIR: new URL('../../data/subjects/pubeng', import.meta.url).pathname }, stdio: 'pipe' });
const { sqlite, DB, one } = makeDb();
for (const f of readdirSync(dir).sort()) sqlite.exec(readFileSync(join(dir, f), 'utf8'));
rmSync(dir, { recursive: true, force: true });
sqlite.exec("UPDATE questions SET status = '已发布' WHERE answer_state = '已确认'; UPDATE exams SET status = '已发布';");
sqlite.exec("INSERT INTO users (id, username, password_hash, role) VALUES (11, 'WD01', 'x', 'USER'), (12, 'WD02', 'x', 'USER'), (13, 'WDADMIN', 'x', 'SUPER_ADMIN')");
const pubeng = one("SELECT subject_id FROM subjects WHERE code = 'pubeng'").subject_id;
sqlite.prepare("INSERT INTO user_subject_grants (user_id, subject_id, status) VALUES (11, ?, 'ACTIVE')").run(pubeng);
const env = { DB, JWT_SECRET: 'words-test-secret' };
const tokens = {};
for (const [id, username, role] of [[11, 'WD01', 'USER'], [12, 'WD02', 'USER'], [13, 'WDADMIN', 'SUPER_ADMIN']]) {
  tokens[id] = await signToken(env, { id, username, role, token_version: 0 });
}
const call = async (method, path, body, who = 11) => {
  const res = await app.request(`http://x/api${path}`, {
    method, headers: { Authorization: `Bearer ${tokens[who]}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  }, env);
  return { status: res.status, body: await res.json().catch(() => null) };
};
const C = 'pubeng-main';
const units = async (who) => { const r = await call('GET', `/words/units?courseCode=${C}`, null, who); if (!r.body?.units) throw new Error(`units: ${r.status} ${JSON.stringify(r.body)}`); return r.body.units; };
const SPELL = "question_type = 'spell_word' AND status = '已发布' AND answer_state = '已确认' AND retired_at IS NULL";

const u0 = await units();
check('几组单词 = 有拼写单词的大题数，每组几个对得上题库', [u0.length, u0.reduce((s, u) => s + u.total, 0)],
  [one(`SELECT COUNT(DISTINCT section_id) n FROM questions WHERE ${SPELL}`).n, one(`SELECT COUNT(*) n FROM questions WHERE ${SPELL}`).n]);
check('一份里只有一组：用那一份的名字', u0.map((u) => u.name), u0.map((u) => one('SELECT e.label FROM sections s JOIN exams e ON e.exam_id = s.exam_id WHERE s.section_id = ?', u.unitId).label));
check('一开始都没背过', u0.every((u) => u.known === 0 && u.missed === 0), true);
check('课程列表里带上单词数，页面据此决定有没有「背单词」', (await call('GET', '/s/pubeng/courses')).body.courses[0].word_count, u0.reduce((s, u) => s + u.total, 0));

// 一份里几组、大题没写名字：用这一组独有的考点当名字（给用户做的那种题库文件）
const [ua, ub] = u0;
const examA = one('SELECT exam_id FROM sections WHERE section_id = ?', ua.unitId).exam_id;
const examB = one('SELECT exam_id FROM sections WHERE section_id = ?', ub.unitId).exam_id;
const before = one('SELECT ord FROM sections WHERE section_id = ?', ub.unitId).ord;
sqlite.prepare('UPDATE sections SET exam_id = ?, ord = 99 WHERE section_id = ?').run(examA, ub.unitId);
sqlite.prepare('UPDATE questions SET exam_id = ? WHERE section_id = ?').run(examA, ub.unitId);
const own = (unitId) => one(`SELECT k.name FROM knowledge_points k WHERE k.name <> '单词拼写' AND k.tag_id IN (SELECT qk.tag_id FROM question_knowledge_points qk JOIN questions q ON q.question_id = qk.question_id WHERE q.section_id = ?)`, unitId).name;
const two = (await units()).filter((u) => [ua.unitId, ub.unitId].includes(u.unitId));
check('一份里两组：用各组独有的考点当名字，上面写是哪一份', two.map((u) => [u.name, u.group]), [ua, ub].map((u) => [own(u.unitId), ua.name]));
sqlite.prepare("UPDATE sections SET passage_title = 'Unit 10' WHERE section_id = ?").run(ub.unitId);
check('大题写了名字就用它', (await units()).find((u) => u.unitId === ub.unitId).name, 'Unit 10');
sqlite.prepare('UPDATE sections SET exam_id = ?, ord = ?, passage_title = NULL WHERE section_id = ?').run(examB, before, ub.unitId);
sqlite.prepare('UPDATE questions SET exam_id = ? WHERE section_id = ?').run(examB, ub.unitId);

const start = (body, who) => call('POST', '/words/start', { courseCode: C, ...body }, who);
const r1 = await start({ unitIds: [ua.unitId] });
check('开一轮：这一组的词全在，一个不多', [r1.status, r1.body.words.length, r1.body.words.every((w) => w.unitId === ua.unitId)], [200, ua.total, true]);
const answerOf = (id) => one('SELECT answer FROM question_items WHERE question_id = ?', id).answer;
check('题面里不带答案', r1.body.words.some((w) => JSON.stringify(w).toLowerCase().includes(answerOf(w.questionId).toLowerCase())), false);
check('题面分成词性和意思', r1.body.words.every((w) => `${w.pos} ${w.meaning}`.trim() === one('SELECT stem FROM questions WHERE question_id = ?', w.questionId).stem.trim()), true);

let n = 0;
const say = (questionId, answer, first = true, extra = {}) => call('POST', '/words/answer', { courseCode: C, questionId, answer, first, key: `k${n++}`, ...extra });
const prog = (id) => one('SELECT seen, wrong, streak FROM word_progress WHERE user_id = 11 AND question_id = ?', id);
const [w1, w2, w3] = r1.body.words;
const a1 = await say(w1.questionId, ` ${answerOf(w1.questionId).toUpperCase()} `);
check('写对（大小写、前后空格不计）', [a1.status, a1.body], [200, { correct: true, answer: answerOf(w1.questionId), saved: true }]);
check('一次写对：连对 1', prog(w1.questionId), { seen: 1, wrong: 0, streak: 1 });
const a2 = await say(w2.questionId, 'zzz');
check('写错：给正确写法', [a2.body.correct, a2.body.answer], [false, answerOf(w2.questionId)]);
await say(w2.questionId, answerOf(w2.questionId), false);
check('看过答案再写对的不算记住', prog(w2.questionId), { seen: 2, wrong: 1, streak: 0 });
check('「不会」（空答案）算写错', [(await say(w3.questionId, '')).body.correct, prog(w3.questionId).wrong], [false, 1]);
await say(w1.questionId, answerOf(w1.questionId), true, { key: 'same' });
await say(w1.questionId, answerOf(w1.questionId), true, { key: 'same' });
check('断网重发：同一个编号到两遍只记一遍', prog(w1.questionId), { seen: 2, wrong: 0, streak: 2 });
const u1 = (await units()).find((u) => u.unitId === ua.unitId);
check('分组进度：记住几个、写错过几个', [u1.known, u1.missed], [1, 2]);
const r2 = await start({ unitIds: [ua.unitId] });
check('下一轮只考没记住的，写错过的排最前', [r2.body.words.length, new Set(r2.body.words.slice(0, 2).map((w) => w.questionId)), r2.body.words.some((w) => w.questionId === w1.questionId)].map((x) => (x instanceof Set ? [...x].sort() : x)),
  [ua.total - 1, [w2.questionId, w3.questionId].sort(), false]);
check('全部重背：记住了的也考', (await start({ unitIds: [ua.unitId], scope: 'all' })).body.words.length, ua.total);
await say(w1.questionId, 'zzz', true);
check('记住了的又写错：连对归零，重新算没记住', prog(w1.questionId).streak, 0);
check('背单词不动掌握度、错题本、作答记录', ['user_knowledge_mastery', 'wrong_items', 'answer_records', 'attempts'].map((t) => one(`SELECT COUNT(*) n FROM ${t}`).n), [0, 0, 0, 0]);
check('别人的进度不串', (await units(13)).every((u) => u.known + u.missed === 0), true);

console.log('== 不该考的、不该让进的 ==');
sqlite.prepare("UPDATE questions SET retired_at = datetime('now'), status = '草稿' WHERE question_id = ?").run(w2.questionId);
check('背到一半被停用：说撤下了（页面跳过），不记进度', [(await say(w2.questionId, 'x')).body.error, prog(w2.questionId).seen], ['word_gone', 2]);
check('停用的不进新的一轮、不计数', [(await start({ unitIds: [ua.unitId], scope: 'all' })).body.words.length, (await units()).find((u) => u.unitId === ua.unitId).total], [ua.total - 1, ua.total - 1]);
const choice = one("SELECT question_id FROM questions WHERE course_code = ? AND question_type = 'single_choice' AND status = '已发布' LIMIT 1", C).question_id;
check('别的题型不从这里判', (await say(choice, 'A')).body.error, 'word_gone');
check('没开通这门课的人：三个接口都进不来', [
  (await call('GET', `/words/units?courseCode=${C}`, null, 12)).status, (await start({ unitIds: [ua.unitId] }, 12)).status,
  (await call('POST', '/words/answer', { courseCode: C, questionId: w1.questionId, answer: 'x', first: true, key: 'z' }, 12)).status], [403, 403, 403]);
check('网址和请求体写两门课：拒', (await call('POST', '/words/start?courseCode=english-13000', { courseCode: C, unitIds: [ua.unitId] })).status, 400);
check('参数不对的 400', [(await start({ unitIds: [] })).status, (await start({ unitIds: 'x' })).status, (await start({ unitIds: [ua.unitId], scope: 'x' })).status,
  (await say(w1.questionId, 'x', 'yes')).status, (await say(w1.questionId, 'x', true, { key: '' })).status, (await say(w1.questionId, { a: 1 })).status], [400, 400, 400, 400, 400, 400]);
check('选的组不在这门课里：说没有单词', (await start({ unitIds: ['nope'] })).body.error, 'no_words');
{
  const real = DB.prepare;
  DB.prepare = (sql) => (/INSERT INTO word_progress/.test(sql) ? { bind: () => ({ run: async () => { throw new Error('D1_ERROR: Exceeded daily row write limit'); } }) } : real(sql));
  const r = await say(w3.questionId, answerOf(w3.questionId));
  DB.prepare = real;
  check('今天的写入额度用完：照样判对错，说进度没记上', [r.status, r.body.correct, r.body.saved], [200, true, false]);
}
sqlite.prepare("UPDATE exams SET origin = 'UPLOAD', status = '待校对' WHERE exam_id = ?").run(examA);
const del = await call('DELETE', `/admin/bank/exams/${examA}`, null, 13);
check('有人背过的内容组删不掉，说清楚是背单词的进度', [del.status, del.body.error, /背单词的进度/.test(del.body.message)], [409, 'in_use', true]);
sqlite.exec('DELETE FROM word_progress');
check('没人背过就能删', (await call('DELETE', `/admin/bank/exams/${examA}`, null, 13)).status, 200);

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
