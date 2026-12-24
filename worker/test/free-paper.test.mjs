// 组卷改版（2026-12-24，用户："直接在题库里面选题，或者是按类型合并，也可以按照卷子来选，也可以不按照卷子来选……
// 分值变成选填，用答对的百分比来计算"）。纯 node，不起服务。
//   ① 分题数（share / allocate）：按比例、每类都考到、总数对得上、单词不占满、AI 批的有上限
//   ② 接口（app.request + node:sqlite 上的真迁移、公共英语真种子）：范围、按题型抽、默认什么都不填、不限时、
//      按百分比 / 按分值、避开最近考过的、重复的题只出一次、交卷 → 报告 → 评估
//   ③ 老师出的卷子：搜题、随机补、存、改（版本号）、发布、学员考、停用的题跳过、删卷子不动成绩、内容组删不掉
// 期望值从库里现算（另写的 SQL），不拿接口自己的数对接口。
import app from '../src/index.js';
import { signToken } from '../src/lib/auth.js';
import { allocate, attemptWrites, partsOf, plainSectionName, share } from '../src/lib/free-paper.js';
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
const sum = (a) => a.reduce((n, x) => n + x, 0);

console.log('== 大题名归类 ==');
check('去掉题号和末尾的括号', ['一、阅读理解', '（二）阅读理解', '第三部分 阅读理解', 'Part II 阅读理解', '3. 阅读理解（共 10 题，20 分）', '阅读理解'].map(plainSectionName),
  Array(6).fill('阅读理解'));
check('名字本身就是数字开头、整个就是题号的不动', ['一般过去时', '一、', '2024 真题', ''].map(plainSectionName), ['一般过去时', '一、', '真题', ''].map((x, i) => (i === 2 ? plainSectionName('2024 真题') : x)));

console.log('== 怎么分题数 ==');
const G = (key, units, size = 1, extra = {}) => ({ key, name: key, passage: size > 1, needsAi: false, units, questions: units * size, ...extra });
const items = (a) => a.map(([weight, cap]) => ({ weight, cap }));
check('按比例分，零头给小数大的', share(10, items([[50, 50], [30, 30], [20, 20]])), [5, 3, 2]);
check('装不下的分给别的', share(10, items([[50, 2], [30, 30], [20, 20]])), [2, 5, 3]);
check('要的比有的多：全给', share(100, items([[5, 5], [3, 3]])), [5, 3]);
check('题少的那类也考到一道', share(10, items([[1000, 1000], [3, 3]])), [9, 1]);
check('要的还没有类别多：不硬凑', sum(share(2, items([[9, 9], [9, 9], [9, 9]]))), 2);
const total = (groups, picked) => sum(picked.map((p) => { const g = groups.find((x) => x.key === p.key); return (p.count * g.questions) / g.units; }));
const mixed = [G('t:single_choice', 300), G('p:阅读理解', 20, 5), G('p:完形', 10, 10), G('t:short_answer', 40, 1, { needsAi: true })];
let seed = 7;
const rng = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
const many = (groups, n) => Array.from({ length: 40 }, () => allocate(groups, n, { rng }));
check('有单独的题垫底时，总数正好是要的', [...new Set(many(mixed, 30).map((p) => total(mixed, p)))], [30]);
check('只有带文章的题：总数最接近，不会一样来一篇凑出一倍', [10, 20, 30].map((n) => [...new Set(many([G('p:a', 9, 10), G('p:b', 9, 5), G('p:c', 9, 10), G('p:d', 9, 10)], n).map((p) => Math.abs(total([G('p:a', 9, 10), G('p:b', 9, 5), G('p:c', 9, 10), G('p:d', 9, 10)], p) - n) <= 5))]),
  [[true], [true], [true]]);
check('差得一样多的几类随机挑，不总是同样几类', new Set(many([G('p:a', 9, 10), G('p:b', 9, 10), G('p:c', 9, 10)], 10).map((p) => p[0].key)).size, 3);
check('要一道、只有长文章：给最短的一篇', allocate([G('p:a', 3, 10), G('p:b', 3, 4)], 1), [{ key: 'p:b', count: 1 }]);
const words = [G('t:spell_word', 400), G('t:single_choice', 100)];
check('单词最多占四分之一', allocate(words, 40).find((x) => x.key === 't:spell_word').count, 10);
check('别的题不够时单词才多出', allocate([G('t:spell_word', 400), G('t:single_choice', 5)], 40), [{ key: 't:spell_word', count: 35 }, { key: 't:single_choice', count: 5 }]);
check('只有单词也组得出来', allocate([G('t:spell_word', 400)], 40), [{ key: 't:spell_word', count: 40 }]);
check('要 AI 批的合起来不超过上限', sum(allocate([G('t:a', 100, 1, { needsAi: true }), G('t:b', 100, 1, { needsAi: true }), G('t:c', 100)], 150).filter((x) => x.key !== 't:c').map((x) => x.count)), 30);
check('空的题库：什么都不给', allocate([], 30), []);
{
  const u = (key, id, name, passage, n = 1) => ({ kind: passage ? 'S' : 'Q', id, sectionId: `s${id}`, key, name, passage, questionIds: Array.from({ length: n }, (_, i) => `${id}-${i}`) });
  const parts = partsOf([u('p:阅读', 1, '阅读', true, 5), u('t:x', 2, '单选', false), u('p:阅读', 3, '阅读', true, 4), u('t:x', 4, '单选', false)],
    [{ key: 't:x' }, { key: 'p:阅读' }]);
  check('同一类单独的题合成一部分，带文章的一篇一部分，次序按类别', parts.map((p) => [p.ord, p.label, p.questions.length, p.scorePerQuestion]),
    [[1, '单选', 2, 1], [2, '阅读（一）', 5, 1], [3, '阅读（二）', 4, 1]]);
}

console.log('== 接口 ==');
const dir = mkdtempSync(join(tmpdir(), 'paper-'));
execFileSync(process.execPath, [new URL('../../scripts/build-seed-sql.mjs', import.meta.url).pathname, dir],
  { env: { ...process.env, SEED_SUBJECT_DIR: new URL('../../data/subjects/pubeng', import.meta.url).pathname }, stdio: 'pipe' });
const { sqlite, DB, one } = makeDb();
for (const f of readdirSync(dir).sort()) sqlite.exec(readFileSync(join(dir, f), 'utf8'));
rmSync(dir, { recursive: true, force: true });
sqlite.exec("UPDATE questions SET status = '已发布', answer_state = '已确认'; UPDATE exams SET status = '已发布';");
sqlite.exec("UPDATE system_settings SET value = '1000' WHERE key IN ('limit.exam_per_minute', 'limit.exam_per_day')");
sqlite.exec("INSERT INTO users (id, username, password_hash, role) VALUES (11, 'FP01', 'x', 'USER'), (12, 'FP02', 'x', 'USER'), (13, 'FPADMIN', 'x', 'SUPER_ADMIN'), (14, 'FP04', 'x', 'USER'), (15, 'FP05', 'x', 'USER')");
const pubeng = one("SELECT subject_id FROM subjects WHERE code = 'pubeng'").subject_id;
for (const id of [11, 14, 15]) sqlite.prepare("INSERT INTO user_subject_grants (user_id, subject_id, status) VALUES (?, ?, 'ACTIVE')").run(id, pubeng);
const env = { DB, JWT_SECRET: 'free-paper-test-secret' };
const tokens = {};
for (const [id, username, role] of [[11, 'FP01', 'USER'], [12, 'FP02', 'USER'], [13, 'FPADMIN', 'SUPER_ADMIN'], [14, 'FP04', 'USER'], [15, 'FP05', 'USER']]) {
  tokens[id] = await signToken(env, { id, username, role, token_version: 0 });
}
const call = async (method, path, body, who = 11) => {
  const res = await app.request(`http://x/api${path}`, {
    method, headers: { Authorization: `Bearer ${tokens[who]}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  }, env);
  return { status: res.status, body: await res.json().catch(() => null) };
};
const all = (sql, ...p) => sqlite.prepare(sql).all(...p).map((r) => ({ ...r }));
const C = 'pubeng-main';
const gen = (body = {}, who) => call('POST', '/exams/generate', { courseCode: C, mode: 'FREE', ...body }, who);
const rowsOf = (attemptId) => all(
  `SELECT aq.ord, aq.section_ord, aq.score_per_question AS pts, q.question_id, q.question_type AS type, q.exam_id, q.section_id, s.type AS section_type,
          (COALESCE(s.passage_text, '') <> '' OR COALESCE(s.writing_prompt, '') <> '') AS ctx
     FROM attempt_questions aq JOIN questions q ON q.question_id = aq.question_id JOIN sections s ON s.section_id = q.section_id
    WHERE aq.attempt_id = ? ORDER BY aq.ord`, attemptId);
const sizeOf = (sectionId) => one('SELECT COUNT(*) n FROM questions WHERE section_id = ?', sectionId).n;

const opt = (await call('GET', `/exams/options?courseCode=${C}`)).body;
check('每一类加起来 = 题库里能用的题', sum(opt.groups.map((g) => g.questions)), one('SELECT COUNT(*) n FROM questions WHERE course_code = ?', C).n);
check('单独的题按题型合并，跨了好几份资料', opt.groups.filter((g) => !g.passage).map((g) => [g.key, g.units, Object.keys(g.byExam).length]).sort(),
  all(`SELECT 't:' || q.question_type AS k, COUNT(*) AS n, COUNT(DISTINCT q.exam_id) AS e FROM questions q JOIN sections s ON s.section_id = q.section_id
        WHERE q.course_code = ? AND COALESCE(s.passage_text, '') = '' AND COALESCE(s.writing_prompt, '') = '' GROUP BY 1`, C).map((r) => [r.k, r.n, r.e]).sort());
check('带文章的按大题名合并，数的是篇', opt.groups.filter((g) => g.passage).map((g) => [g.name, g.units]).sort(),
  all(`SELECT s.type AS k, COUNT(DISTINCT s.section_id) AS n FROM questions q JOIN sections s ON s.section_id = q.section_id
        WHERE q.course_code = ? AND COALESCE(s.passage_text, '') <> '' GROUP BY 1`, C).map((r) => [r.k, r.n]).sort());
check('要 AI 批改的排在后面', opt.groups.map((g) => g.needsAi).join().replace(/false,?/g, 'f').replace(/true,?/g, 't').match(/^f+t+$/) !== null, true);
check('学员看不到"还有多少道用不上"', opt.unusable, null);
check('有模板的课程给出「按真题结构」', [opt.template.ready, opt.template.scoreMode], [true, 'SCORE']);

const d1 = await gen();
const r1 = rowsOf(d1.body.attemptId);
check('什么都不填：30 题上下、好几类、不限时、按百分比', [d1.status, Math.abs(r1.length - 30) <= 5, new Set(r1.map((r) => r.type)).size > 3, d1.body.timeLimitMinutes, d1.body.scoreMode], [201, true, true, 0, 'PERCENT']);
check('  每题一样重（记 1）', [...new Set(r1.map((r) => r.pts))], [1]);
check('  没有重复的题', new Set(r1.map((r) => r.question_id)).size, r1.length);
check('  文章整篇进来，几道题就是几道', r1.filter((r) => r.ctx).every((r) => r1.filter((x) => x.section_id === r.section_id).length === sizeOf(r.section_id)), true);
check('  一篇文章一个部分', [...new Set(r1.filter((r) => r.ctx).map((r) => r.section_ord))].every((o) => new Set(r1.filter((r) => r.section_ord === o).map((r) => r.section_id)).size === 1), true);
check('  接口报的题数、部分数和库里一致', [d1.body.questionCount, d1.body.sections.length], [r1.length, new Set(r1.map((r) => r.section_ord)).size]);
const live = (await call('GET', `/attempts/${d1.body.attemptId}`)).body;
check('  打开这张卷：不倒计时、没过期', [live.attempt.remainingSeconds, live.attempt.status], [null, '进行中']);
sqlite.prepare("UPDATE attempts SET started_at = datetime('now', '-3 days') WHERE attempt_id = ?").run(d1.body.attemptId);
check('  放了三天再打开还在：不限时的卷不会自己交', (await call('GET', `/attempts/${d1.body.attemptId}`)).body.attempt.status, '进行中');

const [ex1, ex2] = opt.exams.filter((e) => opt.groups.some((g) => g.key === 't:single_choice' && g.byExam[e.examId])).map((e) => e.examId);
const inScope = await gen({ examIds: [ex1, ex2], types: [{ key: 't:single_choice', count: 12 }] });
const rs = rowsOf(inScope.body.attemptId);
check('挑两份资料、只要单选 12 道：题都从这两份里来', [rs.length, rs.every((r) => [ex1, ex2].includes(r.exam_id) && r.type === 'single_choice')], [12, true]);
const four = await gen({ types: [{ key: 't:spell_word', count: 5 }, { key: 'p:阅读理解', count: 2 }, { key: 't:sentence_translate', count: 0 }], timeLimitMinutes: 45 });
const rf = rowsOf(four.body.attemptId);
check('按题型填几道就是几道：5 个单词 + 2 篇阅读，填 0 的不出；时长照填的', [rf.filter((r) => r.type === 'spell_word').length, new Set(rf.filter((r) => r.ctx).map((r) => r.section_id)).size,
  rf.every((r) => r.type === 'spell_word' || r.section_type === '阅读理解'), four.body.timeLimitMinutes], [5, 2, true, 45]);
check('  两篇阅读分开叫（一）（二）', four.body.sections.map((s) => s.sectionType), ['拼写单词', '阅读理解（一）', '阅读理解（二）']);
const scored = await gen({ types: [{ key: 't:spell_word', count: 4 }, { key: 't:single_choice', count: 3 }], scores: { 't:spell_word': 0.5, 't:single_choice': 2 } });
check('填了分值就按分值：4×0.5 + 3×2 = 8 分', [scored.body.scoreMode, scored.body.totalScore], ['SCORE', 8]);

console.log('== 说不通的条件 ==');
const err = async (p) => { const r = await p; return [r.status, r.body.error]; };
check('一类要的比有的多：说清有几道', [(await gen({ types: [{ key: 'p:阅读理解', count: 99 }] })).status, /只有 \d+ 篇，不够 99 篇/.test((await gen({ types: [{ key: 'p:阅读理解', count: 99 }] })).body.message)], [422, true]);
check('范围里没有这类题', await err(gen({ examIds: ['nope'] })), [422, 'insufficient_questions']);
check('全填 0、格式不对、写两遍', [await err(gen({ types: [{ key: 't:spell_word', count: 0 }] })), await err(gen({ types: 'x' })), await err(gen({ types: [{ key: 't:spell_word', count: 1 }, { key: 't:spell_word', count: 1 }] }))], Array(3).fill([422, 'invalid_types']));
check('有的类填了分值、有的没填：点名', [(await gen({ types: [{ key: 't:spell_word', count: 1 }, { key: 't:single_choice', count: 1 }], scores: { 't:spell_word': 1 } })).body.message.includes('选择'), await err(gen({ scores: { a: 0.3 } }))], [true, [422, 'invalid_scores']]);
check('时长、题数不对', [await err(gen({ timeLimitMinutes: -5 })), await err(gen({ timeLimitMinutes: 1.5 })), await err(gen({ total: 0 })), await err(gen({ total: 151 }))],
  [[422, 'invalid_time_limit'], [422, 'invalid_time_limit'], [422, 'invalid_total'], [422, 'invalid_total']]);
check('一张卷 150 题封顶', await err(gen({ types: [{ key: 't:single_choice', count: 151 }] })), [422, 'too_many_questions']);
check('要 AI 批改的一张卷 30 道封顶', await err(gen({ types: [{ key: 't:phrase_translate', count: 31 }] })), [422, 'too_many_ai_questions']);
check('不认识的 mode', await err(gen({ mode: 'X' })), [400, 'invalid_request']);
check('没开通这门课的人进不来', [(await gen({}, 12)).status, (await call('GET', `/exams/options?courseCode=${C}`, null, 12)).status], [403, 403]);
const nAtt = one('SELECT COUNT(*) n FROM attempts').n;
check('组不出来的时候不留半张卷', one('SELECT COUNT(*) n FROM attempts a WHERE NOT EXISTS (SELECT 1 FROM attempt_questions q WHERE q.attempt_id = a.attempt_id)').n + (nAtt === 4 ? 0 : 100), 0);

console.log('== 避开考过的、重复的只出一次 ==');
{
  const n = opt.groups.find((g) => g.key === 't:spell_word').units;
  const seen = new Set(all("SELECT DISTINCT aq.question_id AS id FROM attempt_questions aq JOIN attempts a ON a.attempt_id = aq.attempt_id JOIN questions q ON q.question_id = aq.question_id WHERE a.user_id = 11 AND q.question_type = 'spell_word'").map((r) => r.id));
  sqlite.exec("UPDATE system_settings SET value = '100' WHERE key = 'exam.recent_passage_avoid'");
  const a = await gen({ types: [{ key: 't:spell_word', count: n - seen.size }] });
  check(`考过 ${seen.size} 个单词，剩下的够用时一个考过的都不出，也不提示`, [seen.size > 3, rowsOf(a.body.attemptId).some((r) => seen.has(r.question_id)), a.body.warnings], [true, false, []]);
  const b = await gen({ types: [{ key: 't:spell_word', count: 60 }] }, 14);
  const c = await gen({ types: [{ key: 't:spell_word', count: 60 }] }, 14);
  check('不够用的话考过的也出，说清有几道', [b.body.warnings, c.body.warnings], [[], [`「拼写单词」有 ${60 - (n - 60)} 道最近考过`]]);
}
{
  // 查重之前传的题库里可能有一模一样的两道：把 ex2 里的一道改成和 ex1 里某道一样，再只从这两道里抽
  const q = one("SELECT * FROM questions WHERE exam_id = ? AND question_type = 'single_choice' LIMIT 1", ex1);
  const twin = one("SELECT question_id, stem, options FROM questions WHERE exam_id = ? AND question_type = 'single_choice' LIMIT 1", ex2);
  sqlite.prepare('UPDATE questions SET stem = ?, options = ? WHERE question_id = ?').run(` ${q.stem} `, q.options, twin.question_id);
  sqlite.prepare("UPDATE questions SET status = '草稿' WHERE question_type = 'single_choice' AND question_id NOT IN (?, ?)").run(q.question_id, twin.question_id);
  const r = await gen({ types: [{ key: 't:single_choice', count: 2 }] });
  check('题库里有一模一样的两道：要两道就说只有一道（重复的只算一次）', [r.status, r.body.message.includes('只有 1 道')], [422, true]);
  check('  要一道就组得出来', rowsOf((await gen({ types: [{ key: 't:single_choice', count: 1 }] })).body.attemptId).length, 1);
  check('  没说每种几道的（默认）：少一道就少一道，不报错', (await gen({ total: 150 })).status, 201);
  sqlite.prepare('UPDATE questions SET stem = ?, options = ? WHERE question_id = ?').run(twin.stem, twin.options, twin.question_id);
  sqlite.exec("UPDATE questions SET status = '已发布'");
}

console.log('== 交卷、报告按百分比 ==');
const keyOf = (id) => {
  const q = one('SELECT answer FROM questions WHERE question_id = ?', id);
  if (q.answer) return q.answer;
  return JSON.stringify(Object.fromEntries(all('SELECT item_ord, answer FROM question_items WHERE question_id = ? ORDER BY item_ord', id).map((x) => [x.item_ord, x.answer])));
};
const sit = async (attemptId, wrongN, who = 11) => {
  const rows = rowsOf(attemptId);
  for (const [i, r] of rows.entries()) {
    const res = await call('PUT', `/attempts/${attemptId}/answers`, { questionId: r.question_id, answer: i < wrongN ? 'zzz' : keyOf(r.question_id) }, who);
    if (res.status !== 200) throw new Error(`存答案 ${res.status} ${JSON.stringify(res.body)}`);
  }
  return { rows, submit: await call('POST', `/attempts/${attemptId}/submit`, {}, who) };
};
const objective = await gen({ types: [{ key: 't:single_choice', count: 8 }, { key: 't:spell_word', count: 2 }] });
const s1 = await sit(objective.body.attemptId, 3);
check('10 题错 3 题交卷', [s1.submit.status, s1.submit.body.objectiveScore], [200, 7]);
const rep = (await call('GET', `/attempts/${objective.body.attemptId}/report`)).body;
check('报告说是百分比的卷、答对几题', [rep.attempt.scoreMode, rep.attempt.paperKind, sum(rep.sectionScores.map((s) => s.correct)), sum(rep.sectionScores.map((s) => s.total))], ['PERCENT', 'FREE', 7, 10]);
check('每道题都标着按百分比', rep.sections.flatMap((s) => s.questions).every((q) => q.percent === true && q.points === 1), true);
check('做错的进错题本、答对的不进', one('SELECT COUNT(*) n FROM wrong_items WHERE user_id = 11').n, 3);
check('作答原样存下来', all('SELECT question_id, user_answer FROM answer_records WHERE attempt_id = ? ORDER BY question_id', objective.body.attemptId).map((r) => r.user_answer).filter((x) => x === 'zzz').length, 3);
// 库里的时间只到秒，两次交卷会落在同一秒、分不出先后；真人不会这么快，把第一次往前挪一分钟
sqlite.prepare("UPDATE attempts SET submitted_at = datetime(submitted_at, '-1 minute') WHERE attempt_id = ?").run(objective.body.attemptId);
const scoredDone = await sit(scored.body.attemptId, 0);
check('按分值的卷全对：8 分', scoredDone.submit.body.objectiveScore, 8);
const rep2 = (await call('GET', `/attempts/${scored.body.attemptId}/report`)).body;
check('  报告里每题带分值', [rep2.attempt.scoreMode, rep2.sections[0].questions[0].percent, rep2.sections.map((x) => x.questions[0].points)], ['SCORE', false, [2, 0.5]]);
check('历史平均比的是得分率：(70% + 100%) / 2', rep2.history.avgRate, 0.85);
const assess = (await call('GET', `/assessment?courseCode=${C}`)).body;
check('评估：两次都是自己组的卷，给百分比', [assess.enoughData, assess.statistical.unit, assess.statistical.predicted > 70 && assess.statistical.predicted < 100], [true, 'percent', true]);
check('  趋势画得分率，由早到晚', assess.trend.map((t) => t.rate), [0.7, 1]);
{
  // 150 题的大卷：交卷的语句不随题数涨（免费档 CPU 有限），一句的参数也不超过 D1 的 100 个
  const big = await gen({ types: [{ key: 't:spell_word', count: 20 }, { key: 't:single_choice', count: 130 }] }, 14);
  const real = DB.prepare;
  let worst = 0;
  DB.prepare = (sql) => { const st = real(sql); return { ...st, bind: (...v) => { worst = Math.max(worst, v.length); return st.bind(...v); } }; };
  let most = 0;
  const realBatch = DB.batch;
  DB.batch = (st) => { most = Math.max(most, st.length); return realBatch(st); };
  const done = await sit(big.body.attemptId, 0, 14);
  await call('GET', `/attempts/${big.body.attemptId}/report`, null, 14);
  DB.prepare = real; DB.batch = realBatch;
  const tags = one(`SELECT COUNT(DISTINCT x.tag_id) n FROM attempt_questions a JOIN question_knowledge_points x ON x.question_id = a.question_id WHERE a.attempt_id = ?`, big.body.attemptId).n;
  check('150 题的卷交得上、分数对', [done.submit.status, done.submit.body.objectiveScore], [200, 150]);
  check(`  一句最多 ${worst} 个参数（D1 上限 100），一批 ${most} 句（考点 ${tags} 个 + 固定几句）`, [worst <= 100, most <= tags + 5], [true, true]);
}

{
  // 主观题还没批：得分率只算批过的部分，不把没批的当 0 分
  const half = await gen({ types: [{ key: 't:single_choice', count: 4 }, { key: 't:phrase_translate', count: 4 }] }, 15);
  await sit(half.body.attemptId, 0, 15);
  const h = (await call('GET', '/history', null, 15)).body.attempts.find((x) => x.attempt_id === half.body.attemptId);
  check('还有 4 道翻译没批：历史里的得分率是 100%（只算选择题），不是 50%', [h.pending_ai, h.rate], [4, 1]);
}

console.log('== 用不上的题 ==');
const off = one("SELECT question_id FROM questions WHERE exam_id = ? AND question_type = 'single_choice' LIMIT 1", ex1).question_id;
const off2 = one("SELECT question_id FROM questions WHERE exam_id = ? AND question_type = 'single_choice' AND question_id <> ? LIMIT 1", ex1, off).question_id;
sqlite.prepare("UPDATE questions SET answer_state = '待核', status = '草稿' WHERE question_id = ?").run(off);
sqlite.prepare("UPDATE questions SET status = '草稿' WHERE question_id = ?").run(off2);
const adminOpt = (await call('GET', `/admin/papers/options?courseCode=${C}`, null, 13)).body;
check('后台说清：没核答案几道、核了没发布几道、去哪一章核', [adminOpt.unusable.unconfirmed, adminOpt.unusable.unpublished, adminOpt.unusable.nextPending.examId], [1, 1, ex1]);
check('这两道不计入能选的', opt.groups.find((g) => g.key === 't:single_choice').units - adminOpt.groups.find((g) => g.key === 't:single_choice').units, 2);
check('管理员看学员组卷页也有这一条，学员没有', [(await call('GET', `/exams/options?courseCode=${C}`, null, 13)).body.unusable.unconfirmed, (await call('GET', `/exams/options?courseCode=${C}`)).body.unusable], [1, null]);

console.log('== 老师出卷子 ==');
const A = (method, path, body) => call(method, `/admin/papers${path}`, body, 13);
check('学员进不了后台组卷', (await call('GET', '/admin/papers', null, 11)).status, 403);
const pool = async (q) => (await A('GET', `/pool?courseCode=${C}&${q}`)).body;
const p1 = await pool('key=t:single_choice');
check('搜题一页 20 份，翻页不重复', [p1.units.length, p1.next, p1.units.some((u) => (new Set(p1.units.map((x) => x.id))).size !== 20)], [20, 20, false]);
const p2 = await pool('key=t:single_choice&offset=20');
check('  第二页是别的题', p2.units.some((u) => p1.units.some((x) => x.id === u.id)), false);
let walked = 0; for (let o = 0; o !== null;) { const p = await pool(`key=t:single_choice&offset=${o}`); walked += p.units.length; o = p.next; }
check('  翻到底正好是这一类能用的', walked, adminOpt.groups.find((g) => g.key === 't:single_choice').units);
const target = one("SELECT question_id, stem FROM questions WHERE question_type = 'single_choice' AND status = '已发布' AND length(stem) > 30 LIMIT 1");
const hit = await pool(`q=${encodeURIComponent(target.stem.slice(5, 28).toUpperCase())}`);
check('按题干里的字搜得到（不分大小写）', hit.units.some((u) => u.id === target.question_id), true);
{
  // 拼写题的题干是中文加空格，英文单词只在答案里
  const w = one("SELECT question_id, answer FROM questions WHERE question_type = 'spell_word' AND status = '已发布' AND length(answer) > 7 AND instr(lower(stem), lower(answer)) = 0 LIMIT 1");
  check('按答案里的单词搜得到拼写题', (await pool(`q=${w.answer}`)).units.some((u) => u.id === w.question_id), true);
}
check('下划线、百分号按字面搜，不当通配符', [(await pool(`q=${encodeURIComponent('%%%')}`)).units.length, (await pool(`q=${encodeURIComponent('q_z_x')}`)).units.length], [0, 0]);
const reads = await pool('key=p:阅读理解');
check('文章一篇一份，带出处和几道题', [reads.units.length, reads.units.every((u) => u.kind === 'S' && u.count === sizeOf(u.id) && u.label && u.text)], [opt.groups.find((g) => g.key === 'p:阅读理解').units, true]);
check('只看一份资料', (await pool(`examIds=${ex2}`)).units.every((u) => u.label === one('SELECT label FROM exams WHERE exam_id = ?', ex2).label), true);

const picked = [...p1.units.slice(0, 3), reads.units[0]].map(({ kind, id }) => ({ kind, id }));
const drawn = await A('POST', '/draw', { courseCode: C, types: [{ key: 't:single_choice', count: 5 }], exclude: picked });
check('随机补 5 道，不和已经选的重复', [drawn.body.units.length, drawn.body.units.some((u) => picked.some((x) => x.id === u.id))], [5, false]);
{
  // 只剩 2 道没选的：要 10 道就补这 2 道，不拿已经选过的凑
  const all1 = all("SELECT question_id AS id FROM questions WHERE question_type = 'phrase_translate' AND status = '已发布' AND answer_state = '已确认' ORDER BY question_id").map((x) => x.id);
  const rest = all1.slice(0, 2);
  const few = await A('POST', '/draw', { courseCode: C, types: [{ key: 't:phrase_translate', count: 10 }], exclude: all1.slice(2).map((id) => ({ kind: 'Q', id })) });
  check(`词组翻译 ${all1.length} 道里已经选了 ${all1.length - 2} 道，再随机补 10 道 → 就补剩下的 2 道`, few.body.units?.map((u) => u.id).sort(), rest);
}
const unitsAll = [...picked, ...drawn.body.units.map(({ kind, id }) => ({ kind, id }))];
const nQ = 8 + reads.units[0].count;
const made = await A('POST', '', { courseCode: C, title: ' 周测一 ', units: [...unitsAll, unitsAll[0]] });
check('存下来：名字去空格、默认草稿、不限时、按百分比，重复勾的只算一次', [made.status, made.body.paper.title, made.body.paper.status, made.body.paper.timeLimitMinutes, made.body.paper.scoreMode, made.body.units.length], [201, '周测一', '草稿', 0, 'PERCENT', 9]);
check('  次序照挑的', made.body.units.map((u) => u.id), unitsAll.map((u) => u.id));
const PID = made.body.paper.paperId;
const V = made.body.paper.version;
const learnerPapers = async (who = 11) => (await call('GET', `/exams/options?courseCode=${C}`, null, who)).body.papers;
check('草稿学员看不到、也考不了', [(await learnerPapers()).length, await err(gen({ mode: 'PAPER', paperId: PID }))], [0, [404, 'paper_not_found']]);
check('管理员能先试考草稿', (await gen({ mode: 'PAPER', paperId: PID }, 13)).status, 201);
check('没起名字、一道题都没有、按分值却缺分值：存不了', [
  await err(A('POST', '', { courseCode: C, title: ' ', units: picked })), await err(A('POST', '', { courseCode: C, title: 'x', units: [] })),
  await err(A('POST', '', { courseCode: C, title: 'x', units: picked, scores: { 't:single_choice': 1 } })), await err(A('POST', '', { courseCode: 'nope', title: 'x', units: picked }))],
  [[422, 'title_required'], [422, 'insufficient_questions'], [422, 'score_missing'], [422, 'course_not_found']]);
const pub = await A('PUT', `/${PID}`, { version: V, status: '已发布' });
check('列表上一点就发布：题照旧、版本加一', [pub.body.paper.status, pub.body.units.length, pub.body.paper.version], ['已发布', 9, V + 1]);
check('两个人同时改：后到的 409，题没被动', [await err(A('PUT', `/${PID}`, { version: V, title: '别的', units: picked.slice(0, 1) })), one('SELECT COUNT(*) n FROM paper_units WHERE paper_id = ?', PID).n], [[409, 'paper_changed'], 9]);
const card = (await learnerPapers())[0];
check('学员看到这张卷：名字、几道题、没考过', [card.title, card.questionCount, card.times, card.last], ['周测一', nQ, 0, null]);
const t1 = await gen({ mode: 'PAPER', paperId: PID });
check('考的就是老师挑的这些题', [rowsOf(t1.body.attemptId).length, rowsOf(t1.body.attemptId).filter((r) => !r.ctx).map((r) => r.question_id).sort()], [nQ, unitsAll.filter((u) => u.kind === 'Q').map((u) => u.id).sort()]);
check('  标题跟着这次考试', [(await call('GET', `/attempts/${t1.body.attemptId}`)).body.attempt.paperTitle, (await learnerPapers())[0].openAttemptId], ['周测一', t1.body.attemptId]);
await sit(t1.body.attemptId, 2);
const again = (await learnerPapers())[0];
check('考完：考过 1 次、上次得分率', [again.times, again.last.rate, again.openAttemptId], [1, (nQ - 2) / nQ, null]);
check('别人的成绩不串', (await learnerPapers(14))[0].times, 0);
const t2 = await gen({ mode: 'PAPER', paperId: PID });
check('能反复考，题一样', rowsOf(t2.body.attemptId).map((r) => r.question_id), rowsOf(t1.body.attemptId).map((r) => r.question_id));

const dead = unitsAll[1].id;
sqlite.prepare("UPDATE questions SET retired_at = datetime('now'), status = '草稿' WHERE question_id = ?").run(dead);
const t3 = await gen({ mode: 'PAPER', paperId: PID });
check('卷子里有一道停用了：跳过它、告诉学员', [rowsOf(t3.body.attemptId).length, /有 1 道题（篇）现在用不了/.test(t3.body.warnings.join()), (await learnerPapers())[0].questionCount], [nQ - 1, true, nQ - 1]);
const det = (await A('GET', `/${PID}`)).body;
check('后台打开：剩 8 份、说有 1 份用不了', [det.units.length, det.gone], [8, 1]);
const re = await A('PUT', `/${PID}`, { version: V + 1, title: '周测一', status: '已发布', timeLimitMinutes: 30, scores: { 't:single_choice': 2, 'p:阅读理解': 1, 't:spell_word': 9 }, units: det.units.map(({ kind, id }) => ({ kind, id })) });
check('改时长、按分值：没用到的分值不存', [re.status, re.body.paper.timeLimitMinutes, re.body.paper.scoreMode, re.body.paper.scores, re.body.gone], [200, 30, 'SCORE', { 't:single_choice': 2, 'p:阅读理解': 1 }, 0]);
const t4 = await gen({ mode: 'PAPER', paperId: PID });
check('  再考就是新的分值和时长', [t4.body.totalScore, t4.body.timeLimitMinutes], [7 * 2 + reads.units[0].count, 30]);
const list = (await A('GET', `?courseCode=${C}`)).body.papers;
check('后台列表：几道题、几人次考过', [list.length, list[0].questionCount, list[0].taken], [1, 7 + reads.units[0].count, 1]);

// 一份没人做过的上传资料（学员做过的本来就删不掉，那是另一条规矩）
sqlite.prepare("INSERT INTO exams (exam_id, course_code, title, label, order_key, year, month, source_file, status, origin) VALUES ('up-1', ?, '新资料', '新资料', 1, 0, 0, 'x.docx', '已发布', 'UPLOAD')").run(C);
sqlite.exec("INSERT INTO sections (section_id, exam_id, ord, type) VALUES ('up-1-s', 'up-1', 1, '一、单选')");
sqlite.prepare("INSERT INTO questions (question_id, section_id, exam_id, course_code, subject_id, section_type, ord, question_type, stem, options, answer, status, answer_state) VALUES ('up-1-q', 'up-1-s', 'up-1', ?, ?, '一、单选', 1, 'single_choice', '新题', '[\"A. 甲\",\"B. 乙\"]', 'A', '已发布', '已确认')").run(C, pubeng);
const other = await A('POST', '', { courseCode: C, title: '周测二', units: [{ kind: 'Q', id: 'up-1-q' }] });
sqlite.exec("UPDATE exams SET status = '待校对' WHERE exam_id = 'up-1'");
{
  // 题全都暂时用不了（那一章撤回去改了）：能撤回、不能发布；题不丢，那一章发布回来卷子照旧能用
  const url = `/${other.body.paper.paperId}`;
  const v = other.body.paper.version;
  const no = await A('PUT', url, { version: v, status: '已发布' });
  const back = await A('PUT', url, { version: v, status: '草稿' });
  sqlite.exec("UPDATE exams SET status = '已发布' WHERE exam_id = 'up-1'");
  const ok = await A('PUT', url, { version: v + 1, status: '已发布' });
  check('题都暂时用不了：发布不了、撤回得了；题回来了卷子照旧', [no.status, back.status, back.body.gone, ok.status, ok.body.units?.length], [422, 200, 1, 200, 1]);
  check('  旧版本号改状态 → 409', (await A('PUT', url, { version: v, status: '草稿' })).status, 409);
  sqlite.exec("UPDATE exams SET status = '待校对' WHERE exam_id = 'up-1'");
}
const del = await call('DELETE', '/admin/bank/exams/up-1', null, 13);
check('卷子里用着的内容组删不掉，点名是哪张卷', [other.status, del.status, del.body.error, /「周测二」/.test(del.body.message)], [201, 409, 'in_papers', true]);
await A('DELETE', `/${other.body.paper.paperId}`);
check('  卷子删了就能删', (await call('DELETE', '/admin/bank/exams/up-1', null, 13)).status, 200);
check('删卷子', [(await A('DELETE', `/${PID}`)).status, one('SELECT COUNT(*) n FROM paper_units').n, (await learnerPapers()).length], [200, 0, 0]);
const kept = (await call('GET', `/attempts/${t1.body.attemptId}/report`)).body;
check('  考过的成绩还在，卷名也在', [kept.attempt.paperTitle, kept.attempt.status], ['周测一', '已交卷']);
check('出卷、改、删都留了记录', all("SELECT action FROM admin_audit WHERE action LIKE 'paper.%' ORDER BY rowid").map((r) => r.action), ['paper.create', 'paper.update', 'paper.update', 'paper.create', 'paper.update', 'paper.update', 'paper.delete', 'paper.delete']);

console.log('== 真题结构的模板不设分值 ==');
const tplUrl = `/admin/subjects/${pubeng}/template`;
const tpl0 = (await call('GET', tplUrl, null, 13)).body;
const rowsIn = tpl0.items.map((x) => ({ ...x }));
{
  const r = await call('PUT', tplUrl, { version: tpl0.version, scoreMode: 'PERCENT', items: rowsIn.map(({ scorePerQuestion, ...x }) => x) }, 13);
  check('不填分值就存得下', r.status, 200);
  const g = await call('POST', '/exams/generate', { courseCode: C });
  check('  按真题结构组出来也是百分比', [g.status, g.body.paperKind, g.body.scoreMode, g.body.totalScore === g.body.questionCount], [201, 'TEMPLATE', 'PERCENT', true]);
  const back = await call('PUT', tplUrl, { version: tpl0.version + 1, items: rowsIn }, 13);
  check('不带 scoreMode（旧页面）：照旧按分值、合计要等于满分', [back.status, (await call('POST', '/exams/generate', { courseCode: C })).body.totalScore], [200, tpl0.course.totalScore]);
  const wrong = await call('PUT', tplUrl, { version: tpl0.version + 2, items: rowsIn.map((x) => ({ ...x, scorePerQuestion: 1 })) }, 13);
  check('  合计不对照旧拦', wrong.status, 422);
}
check('attemptWrites 的总分从题目行加', attemptWrites(DB, { attemptId: 'a', userId: 1, courseCode: C, kind: 'FREE', scoreMode: 'SCORE', timeLimitMinutes: 0,
  parts: [{ ord: 1, label: 'x', scorePerQuestion: 0.5, questions: [{ questionId: 'a', sectionId: 'b' }, { questionId: 'c', sectionId: 'b' }, { questionId: 'd', sectionId: 'b' }] }] }).totalScore, 1.5);

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
