// 查重（lib/bank-dup.js，2026-12-22，用户："如果发现题目和答案都一样的话，把这道题排除掉，不再加入题库"）。
// 前半段是纯函数；后半段把那两条 SQL 放到真的 SQLite 里跑（库用迁移建），确认 SQL 里去标点和这里去标点对得上。
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { matchDuplicates, normText, distance, coarseKeys, findDuplicates, dropDuplicates } from '../src/lib/bank-dup.js';

let pass = 0; let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`  OK   ${name}`); } else { fail++; console.log(`  FAIL ${name}（期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}）`); }
};
const same = (a, b) => normText(a) === normText(b);

console.log('== 归一化 ==');
check('空白、全半角、标点写法、大小写不算不同', same('下列属于　酶的是（  ）。', '下列属于酶的是( )') && same('ＤＮＡ 聚合酶', 'dna聚合酶'), true);
check('下划线长短不算不同', same('It pays to ____ as much as you can.', 'It pays to __________ as much as you can'), true);
check('撇号弯的直的一样', same('make one’s way', "make one's way"), true);
check('every day 和 everyday 是两个词', same('every day', 'everyday'), false);
check('1.5 和 15、1/2 和 12、1:2 和 12 不一样', [same('1.5', '15'), same('1/2', '12'), same('1:2', '12')], [false, false, false]);
check('1.5 和 1/5、1:5 不一样（标点去掉之后都剩 1 和 5）', [same('1.5', '1/5'), same('1.5', '1:5')], [false, false]);
check('-5 和 5、5% 和 5 不一样', [same('x=-5', 'x=5'), same('5%', '5')], [false, false]);
check('NAD+ 和 NAD 不一样', same('NAD+', 'NAD'), false);
check('连字符长短一样：1-2 / 1–2', same('1-2', '1–2'), true);

console.log('== 差几个字 ==');
check('一样 0，换一个 1，多一个 1，少两个 2', [distance('abcdef', 'abcdef', 3), distance('abcdef', 'abXdef', 3), distance('abcdef', 'abcXdef', 3), distance('abcdef', 'adef', 3)], [0, 1, 1, 2]);
check('两处分开的错算两个', distance('0123456789', '0x234567y9', 3), 2);
check('超过上限就停，回上限 + 1', distance('abcdefgh', 'stuvwxyz', 3), 4);
check('一头长出来的', [distance('', 'abc', 3), distance('abc', 'abcdefgh', 3)], [3, 4]);

const O = ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'];
const LONG = '下列关于氨基酸等电点的叙述，说得最准确、最完整的一项是哪一项（ ）';
const nq = (id, stem, options, answer, extra = {}) => ({ id, no: Number(String(id).replace(/\D/g, '')) || null, type: options ? 'single_choice' : 'short_answer', stem, options, answer, ...extra });
const bq = (id, stem, options, answer, extra = {}) => nq(id, stem, options, answer, { examId: 'e1', label: '旧卷', ...extra });
const run = (news, olds, opt = {}, passage = {}) => matchDuplicates(
  [{ title: '一', passage: passage.now || '', questions: news }],
  { questions: passage.old ? [] : olds, passages: passage.old ? [{ passage: passage.old, questions: olds }] : [] }, opt);
const kinds = (r) => ({ out: [...r.excluded], flags: r.flags.map((f) => `${f.kind}:${f.qid ?? f.sectionIdx}`) });

console.log('== 选择题 ==');
check('题干、选项、答案都一样：排除', kinds(run([nq('q1', LONG, O, 'B')], [bq('b7', LONG, O, 'B')])), { out: ['q1'], flags: [] });
const one = run([nq('q1', LONG, O, 'B')], [bq('b7', LONG, O, 'B')]).duplicates[0];
check('说清是题库里哪一道', [one.where, one.examId, one.questionId, one.label, one.no, one.kept, one.noAnswer], ['bank', 'e1', 'b7', '旧卷', 7, false, false]);
check('答案不一样：不排除，让人看', kinds(run([nq('q1', LONG, O, 'C')], [bq('b7', LONG, O, 'B')])), { out: [], flags: ['answer:q1'] });
check('答案不一样时两边的答案都写出来', /答案不一样：这份是「C\. 丙」，题库里是「B\. 乙」/.test(run([nq('q1', LONG, O, 'C')], [bq('b7', LONG, O, 'B')]).flags[0].message), true);
check('资料没写答案、题一样：排除，注明没写答案', [kinds(run([nq('q1', LONG, O, null)], [bq('b7', LONG, O, 'B')])), run([nq('q1', LONG, O, null)], [bq('b7', LONG, O, 'B')]).duplicates[0].noAnswer], [{ out: ['q1'], flags: [] }, true]);
check('题库里那道没答案、这份写了：让人看', kinds(run([nq('q1', LONG, O, 'B')], [bq('b7', LONG, O, null)])), { out: [], flags: ['answer:q1'] });
check('选项写法不同（A、甲 / （A）甲）：一样', kinds(run([nq('q1', LONG, ['A、甲', '（B）乙', 'C) 丙', 'D．丁'], 'B')], [bq('b7', LONG, O, 'B')])).out, ['q1']);
check('选项先后不同、答案是同一个选项的：排除', kinds(run([nq('q1', LONG, ['A. 乙', 'B. 甲', 'C. 丙', 'D. 丁'], 'A')], [bq('b7', LONG, O, 'B')])).out, ['q1']);
check('选项先后不同、字母一样但说的不是同一个选项：不排除', kinds(run([nq('q1', LONG, ['A. 乙', 'B. 甲', 'C. 丙', 'D. 丁'], 'B')], [bq('b7', LONG, O, 'B')])), { out: [], flags: ['answer:q1'] });
check('题干一样、选项不一样：是另一道题，不出声', kinds(run([nq('q1', '下列说法正确的是', ['A. 子', 'B. 丑', 'C. 寅', 'D. 卯'], 'B')], [bq('b7', '下列说法正确的是', O, 'B')])), { out: [], flags: [] });
check('多选题：字母先后、隔开的写法不算不同', kinds(run([nq('q1', LONG, O, 'B、A、D', { type: 'multi_choice' })], [bq('b7', LONG, O, 'ABD', { type: 'multi_choice' })])).out, ['q1']);
check('多选题：少一个字母就是不一样', kinds(run([nq('q1', LONG, O, 'AB')], [bq('b7', LONG, O, 'ABD')])).flags, ['answer:q1']);
check('答案写成「B. 乙」、直接写选项的字，都认', [kinds(run([nq('q1', LONG, O, 'B. 乙')], [bq('b7', LONG, O, 'B')])).out, kinds(run([nq('q1', LONG, O, '乙')], [bq('b7', LONG, O, 'B')])).out], [['q1'], ['q1']]);
check('题库的答案后来改过，和当初资料上的一样也算一样', kinds(run([nq('q1', LONG, O, 'C')], [bq('b7', LONG, O, 'B', { book: 'C' })])).out, ['q1']);
const ITS = ["A. its", "B. it's", 'C. their', 'D. them'];
check("选项只差撇号（its / it's）：按原样比，不会认错", [kinds(run([nq('q1', LONG, ITS, 'A')], [bq('b7', LONG, ITS, 'B')])).flags, kinds(run([nq('q1', LONG, ITS, 'A')], [bq('b7', LONG, ITS, 'A')])).out], [['answer:q1'], ['q1']]);
check('题库里有两道一样的、只有一道答案对得上：排除', run([nq('q1', LONG, O, 'C')], [bq('b7', LONG, O, 'B'), bq('b8', LONG, O, 'C')]).duplicates[0].questionId, 'b8');
check('只有选项、没有题干：不替人排除', kinds(run([nq('q1', '', O, 'B')], [bq('b7', '', O, 'B')])), { out: [], flags: ['answer:q1'] });

console.log('== 几乎一样 ==');
check('差一个字：让人看，不排除', kinds(run([nq('q1', LONG.replace('准确', '淮确'), O, 'B')], [bq('b7', LONG, O, 'B')])), { out: [], flags: ['near:q1'] });
const nr = run([nq('q1', LONG.replace('准确', '淮确'), O, 'B')], [bq('b7', LONG, O, 'B')]).flags[0];
check('把差的那几个字写出来', nr.message.includes('最淮确') && nr.message.includes('最准确') && nr.message.includes('答案一样') && nr.sameAnswer === true, true);
check('短的题（肽键 / 肽链）差一个字就是两道题', kinds(run([nq('q1', '肽键', null, '甲')], [bq('b7', '肽链', null, '甲')])), { out: [], flags: [] });
check('差得多的不出声', kinds(run([nq('q1', LONG.replace('氨基酸等电点', '蛋白质的变性'), O, 'B')], [bq('b7', LONG, O, 'B')])), { out: [], flags: [] });

console.log('== 不是选择题 ==');
const REF = '学习策略是学习者为了提高学习的效果和效率，有目的、有意识地制定的有关学习过程的复杂的方案，包括认知策略、元认知策略和资源管理策略。';
const pts = (...a) => a.map((x) => ({ kind: 'SCORE_POINT', answer: x }));
check('答案的大段文字和当初资料上的一样：排除', kinds(run([nq('q1', '学习策略', null, REF)], [bq('b7', '学习策略', null, null, { items: pts('别的话', '另一句'), book: REF })])).out, ['q1']);
check('题库里拆成了几个采分点、每点都在这份答案里：排除', kinds(run([nq('q1', '学习策略', null, REF)], [bq('b7', '学习策略', null, null, { items: pts('提高学习效果和效率', '认知策略和元认知策略') })])).out, ['q1']);
check('有一个采分点这份答案里没有：让人看', kinds(run([nq('q1', '学习策略', null, REF)], [bq('b7', '学习策略', null, null, { items: pts('提高学习效果和效率', '教师应当及时强化') })])), { out: [], flags: ['answer:q1'] });
check('大段答案差一个字（拍照认错的）：算一样', kinds(run([nq('q1', '学习策略', null, REF.replace('复杂', '复朵'))], [bq('b7', '学习策略', null, REF)])).out, ['q1']);
check('短答案差一个字：不一样', kinds(run([nq('q1', '合成蛋白质的场所', null, '核糖体')], [bq('b7', '合成蛋白质的场所', null, '核仁体')])).flags, ['answer:q1']);
const bl = (...a) => a.map((x) => ({ kind: 'BLANK', answer: x }));
check('几个空：「甲；乙」和两个空各是甲、乙一样', kinds(run([nq('q1', '一是＿，二是＿', null, '甲；乙', { type: 'fill_text' })], [bq('b7', '一是____，二是____', null, null, { type: 'fill_text', items: bl('甲', '乙') })])).out, ['q1']);
check('一个空：别的写法（altAnswers）也算', kinds(run([nq('q1', '合成场所是＿', null, 'ribosome')], [bq('b7', '合成场所是＿', null, null, { items: [{ kind: 'BLANK', answer: '核糖体', altAnswers: ['ribosome'] }] })])).out, ['q1']);
check('没写答案、题型也不一样：不替人排除', kinds(run([nq('q1', '学习策略', null, null, { type: 'term_explain' })], [bq('b7', '学习策略', null, REF, { type: 'short_answer' })])), { out: [], flags: ['answer:q1'] });
check('作文题干一样、写作要求不一样：是两道题', kinds(run([nq('q1', '请根据材料写作', null, null, { prompt: 'I Like Playing Sports' })], [bq('b7', '请根据材料写作', null, null, { prompt: 'My Hometown' })])), { out: [], flags: [] });

console.log('== 同一份资料里重复的（两张照片拍重了一段） ==');
const twice = run([nq('q1', LONG, O, 'B'), nq('q2', '另一道', O, 'A'), nq('q3', LONG, O, 'B')], []);
check('后一道排除，说和第几题一样', [[...twice.excluded], twice.duplicates[0].where, twice.duplicates[0].no], [['q3'], 'here', 1]);
check('答案不一样：让人看', kinds(run([nq('q1', LONG, O, 'B'), nq('q3', LONG, O, 'C')], [])), { out: [], flags: ['answer:q3'] });
check('前面那道没写答案、后面的写了：留写了答案的', kinds(run([nq('q1', LONG, O, null), nq('q3', LONG, O, 'C')], [])), { out: ['q1'], flags: [] });
check('三道一样的留一道', kinds(run([nq('q1', LONG, O, null), nq('q2', LONG, O, 'C'), nq('q3', LONG, O, 'C')], [])).out, ['q1', 'q3']);
check('题库里也有：三道都排除', kinds(run([nq('q1', LONG, O, 'C'), nq('q2', LONG, O, 'C')], [bq('b7', LONG, O, 'C')])).out, ['q1', 'q2']);

console.log('== 还是要加 ==');
const kept = run([nq('q1', LONG, O, 'B')], [bq('b7', LONG, O, 'B')], { keep: ['q1'] });
check('列着、标着要加，不排除，也不再让人看一遍', [kept.duplicates.length, kept.duplicates[0].kept, kept.excluded.size, kept.flags.length], [1, true, 0, 0]);

console.log('== 有原文的按整篇 ==');
const PASSAGE = 'Music is believed to have a comforting effect on people. Doctors have used it in hospitals for many years, and patients say that it helps them to sleep. A recent study at a large university found that people who listened to quiet music for half an hour a day felt calmer than those who did not. It costs almost nothing, and it is easy to try at home every evening before going to bed.';
const po = (n) => ['A', 'B', 'C', 'D'].map((l) => `${l}. choice ${n}${l} of this blank`);
const five = (mk, ans = 'ABCDA') => [0, 1, 2, 3, 4].map((i) => mk(`${mk === nq ? 'q' : 'b'}${i + 1}`, '', po(i), ans[i]));
const P = { now: PASSAGE, old: PASSAGE };
check('原文、每道题都一样：整篇排除，算一条', [kinds(run(five(nq), five(bq), {}, P)), run(five(nq), five(bq), {}, P).duplicates[0].ids.length], [{ out: ['q1', 'q2', 'q3', 'q4', 'q5'], flags: [] }, 5]);
check('有一道答案不一样：一道都不排除，整篇让人看一次', kinds(run(five(nq, 'ABCDB'), five(bq), {}, P)), { out: [], flags: ['passage:0'] });
check('那一条里说清是第几题、两边各是什么', /5 道题里 4 道一样，第 5 题答案不一样（这份「B\. .*」，那边「A\. .*」）/.test(run(five(nq, 'ABCDB'), five(bq), {}, P).flags[0].message), true);
check('题库里那篇少一道题：不排除', [run(five(nq), five(bq).slice(0, 4), {}, P).excluded.size, /第 5 题那边没有/.test(run(five(nq), five(bq).slice(0, 4), {}, P).flags[0].message)], [0, true]);
check('选项一样、原文不是同一篇：是另一篇', kinds(run(five(nq), five(bq), {}, { now: PASSAGE, old: PASSAGE.replace(/music/gi, 'sport').split('. ').reverse().join('. ') })), { out: [], flags: [] });
check('原文、选项各有一个字认错：还是同一篇', kinds(run(five(nq).map((q, i) => (i === 2 ? { ...q, options: q.options.map((o) => o.replace('choice', 'cho1ce')) } : q)), five(bq), {}, { now: PASSAGE.replace('hospitals', 'hospita1s'), old: PASSAGE })).out.length, 5);
check('同一篇原文、题全不一样：不出声', kinds(run(five(nq), [1, 2].map((i) => bq(`b${i}`, `What does paragraph ${i} mainly tell the reader about?`, O, 'A')), {}, P)), { out: [], flags: [] });
check('没有原文的同样几个选项，不和有原文的那篇比', kinds(run([nq('q1', 'x', po(0), 'A')], five(bq), {}, { now: '', old: PASSAGE })), { out: [], flags: [] });
check('整篇也能"还是要加"', [run(five(nq), five(bq), { keep: ['q1', 'q2', 'q3', 'q4', 'q5'] }, P).excluded.size, run(five(nq), five(bq), { keep: ['q1', 'q2', 'q3', 'q4', 'q5'] }, P).flags.length], [0, 0]);

console.log('== 题库里现有的真题：不同的题不会认成同一道，原样再传一次全认得出来 ==');
const DATA = new URL('../../data/subjects/', import.meta.url);
const load = (code) => readdirSync(new URL(`${code}/groups/`, DATA)).filter((f) => f.endsWith('.json')).map((f) => ({ f, d: JSON.parse(readFileSync(new URL(`${code}/groups/${f}`, DATA), 'utf8')) }));
const asSections = (code) => load(code).flatMap(({ f, d }) => d.sections.map((s, si) => ({
  title: s.type, passage: s.passageText || '',
  questions: s.questions.map((q, i) => ({ id: `${f}:${si}.${i}`, no: q.order, type: q.questionType, stem: q.stem, options: q.options, answer: q.answer, items: q.items, prompt: s.writingPrompt })),
})));
for (const code of ['english', 'biochem', 'pubeng']) {
  const secs = asSections(code);
  const all = secs.flatMap((s) => s.questions);
  // 真有重复的（公共英语两套样卷和教材里重着几道）：每一道都要和它重的那一道一字不差，用另一套更笨的办法核（去掉全部空白再比）
  const r = matchDuplicates(secs, { questions: [], passages: [] });
  const squash = (x) => JSON.stringify([x.stem, x.options, x.answer, (x.items || []).map((i) => i.answer), x.prompt]).replace(/\\n|\s/g, '');
  const by = new Map();
  for (const q of all) by.set(squash(q), (by.get(squash(q)) || 0) + 1);
  // 单词不按题面逐字比（同一个词，教材里写「n. 结论」、样卷里写「结论」）：这里核拼写一样、而且题面里有同一个中文词
  const zh = (x) => new Set(String(x.stem).replace(/[(（][^)）]*[)）]/g, '').match(/[\u4e00-\u9fff]+/g) || []);
  const sameWord = (a, b) => a.id !== b.id && b.type === 'spell_word' && a.answer.toLowerCase() === b.answer.toLowerCase() && [...zh(a)].some((w) => zh(b).has(w));
  const wrong = r.duplicates.flatMap((d) => d.ids).map((id) => all.find((q) => q.id === id))
    .filter((q) => (q.type === 'spell_word' ? !all.some((o) => sameWord(q, o)) : by.get(squash(q)) < 2)).map((q) => `${q.answer} ${q.stem}`);
  check(`${code}：认成重复的 ${r.excluded.size} 道，都真的是同一道（单词看拼写和意思，别的一字不差）`, wrong, []);
  const bank = { words: all.filter((q) => q.type === 'spell_word'), questions: secs.filter((s) => !s.passage).flatMap((s) => s.questions), passages: secs.filter((s) => s.passage) };
  const again = matchDuplicates(secs, bank);
  check(`${code}：${all.length} 道原样再传一次，全部排除、没有要看的`, [again.excluded.size, again.flags.length], [all.length, 0]);
}

console.log('== 单词：看拼写和意思，不看题面写法 ==');
const w = (id, word, stem) => nq(id, stem, null, word, { type: 'spell_word' });
const words = (news, olds) => matchDuplicates([{ title: 'Unit 1', passage: '', questions: news }], { questions: [], passages: [], words: olds.map((o) => ({ ...o, examId: 'e1', label: '旧卷' })) });
check('词性写法、多写一个意思：还是同一个词', kinds(words([w('q1', 'Conclusion', 'n. 结论；结尾')], [w('b1', 'conclusion', '结论')])), { out: ['q1'], flags: [] });
check('拼写一样、意思不沾边：两个词都要', kinds(words([w('q1', 'content', 'n. 内容')], [w('b1', 'content', 'a. 满足的')])), { out: [], flags: [] });
check('题面一样、词不一样（都是「使沮丧」）：两个词都要，也不用人看', kinds(words([w('q1', 'depress', 'v. 使沮丧')], [w('b1', 'frustrate', 'v. 使沮丧')])), { out: [], flags: [] });
check('同一份里抄了两遍：留前面那个', kinds(words([w('q1', 'tide', 'n. 潮汐'), w('q2', 'tide', '潮汐')], [])), { out: ['q2'], flags: [] });
const unit6 = ['candle 蜡烛', 'bridge 桥', 'whistle 口哨', 'ladder 梯子'].map((x, i) => w(`q${i + 1}`, ...x.split(' ')));
const old = (n) => unit6.slice(0, n).map((q, i) => ({ ...q, id: `b${i + 1}` }));
const partial = (n, opt) => { const r = matchDuplicates([{ title: 'Unit 6', passage: '', questions: unit6 }], { questions: [], passages: [], words: old(n).map((o) => ({ ...o, examId: 'e1', label: '样卷' })) }, opt); return [[...r.excluded], r.wordsElsewhere]; };
check('一组里只有少数几个别处考过：整组照加，数出来几个', partial(1), [[], 1]);
check('一半以上都有了：有的不加，只加新的', [partial(2), partial(3)], [[['q1', 'q2'], 0], [['q1', 'q2', 'q3'], 0]]);
check('整组都有了：一个不加', partial(4), [['q1', 'q2', 'q3', 'q4'], 0]);
check('名单里写着是哪个词', words([w('q1', 'tide', 'n. 潮汐')], [w('b1', 'tide', '潮汐')]).duplicates[0].stem, 'tide n. 潮汐');

console.log('== 去库里找候选（真的 SQLite） ==');
const sql = new DatabaseSync(':memory:');
for (const f of readdirSync(new URL('../migrations/', import.meta.url)).sort()) sql.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
let queries = 0;
const db = {
  prepare(text) {
    const mk = (args) => ({
      bind: (...a) => mk(a),
      all: async () => { queries++; const st = sql.prepare(text); return { results: /\?\d/.test(text) ? st.all(Object.fromEntries(args.map((a, i) => [`?${i + 1}`, a]))) : st.all(...args) }; },
    });
    return mk([]);
  },
};
const sid = sql.prepare("SELECT subject_id FROM subjects WHERE code = 'biochem'").get().subject_id;
const other = sql.prepare("SELECT subject_id FROM subjects WHERE code = 'pubeng'").get().subject_id;
const ins = (t, row) => sql.prepare(`INSERT INTO ${t} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
ins('exams', { exam_id: 'old', course_code: 'biochem-main', title: '旧卷', label: '旧卷', year: 0, month: 0, order_key: 1, status: '待校对' });
ins('exams', { exam_id: 'pe', course_code: 'pubeng-main', title: '别科', label: '别科', year: 0, month: 0, order_key: 1, status: '待校对' });
ins('sections', { section_id: 'old-s1', exam_id: 'old', type: '选择题', ord: 1 });
ins('sections', { section_id: 'old-s2', exam_id: 'old', type: '阅读', ord: 2, passage_text: PASSAGE });
ins('sections', { section_id: 'pe-s1', exam_id: 'pe', type: '选择题', ord: 1 });
const addQ = (id, sec, ord, q, extra = {}) => ins('questions', { question_id: id, section_id: sec, exam_id: sec.split('-')[0], course_code: sec.startsWith('pe') ? 'pubeng-main' : 'biochem-main', subject_id: sec.startsWith('pe') ? other : sid,
  section_type: '选择题', ord, question_type: q.type, stem: q.stem, options: q.options ? JSON.stringify(q.options) : null, answer: q.answer ?? null, answer_state: q.answer ? '待核' : '缺答案', answer_source: q.answer ? 'AI' : null, ...extra });
const TRICKY = '下列"关于"——酶（Enzyme）的\n叙述，\'正确\'的是？';
addQ('o1', 'old-s1', 1, nq('o1', LONG, O, 'B'));
addQ('o2', 'old-s1', 2, nq('o2', TRICKY, ['A. 含"引号"的', 'B. 有\\反斜杠', 'C. 换\n行', 'D. 丁'], 'C'));
addQ('o3', 'old-s1', 3, nq('o3', '名词', null, null, { type: 'term_explain' }));
ins('question_items', { question_id: 'o3', item_ord: 1, subject_id: sid, item_kind: 'SCORE_POINT', answer: '一句话的意思', weight: 1 });
addQ('o4', 'old-s1', 4, nq('o4', '停用了的那道题，题面有这么长，粗筛也找得到', O, 'A'), { retired_at: '2026-12-01 00:00:00' });
five(bq).forEach((q, i) => addQ(`p${i + 1}`, 'old-s2', i + 5, q));
addQ('x1', 'pe-s1', 1, nq('x1', '别的学科里的一道题，题面有这么长，粗筛也找得到', O, 'A'));
const ask = (qs, passage = '') => findDuplicates(db, sid, [{ passage, questions: qs }]);
const names = async (p) => { const r = await p; return r.duplicates.map((d) => `${d.ids.join('+')}=${d.questionId}@${d.label}`).concat(r.flags.map((f) => `${f.kind}:${f.questionId}`)); };
check('库里有一样的：找得到', await names(ask([nq('q1', LONG, O, 'B')])), ['q1=o1@旧卷']);
check('引号、反斜杠、换行、破折号都有的：SQL 和这边去掉的是同一套', await names(ask([nq('q1', '下列关于酶(Enzyme)的叙述,正确的是?', ['A、含"引号"的', 'B、有\\反斜杠', 'C、换 行', 'D、丁'], 'C')])), ['q1=o2@旧卷']);
check('很短的题也找得到，采分点从得分单元里读', await names(ask([nq('q1', '名词。', null, '一句话的意思', { type: 'term_explain' })])), ['q1=o3@旧卷']);
check('开头认错一个字：靠结尾找到', await names(ask([nq('q1', LONG.replace('下列', '丅列'), O, 'B')])), ['near:o1']);
check('结尾的选项认错一个字：靠开头找到', await names(ask([nq('q1', LONG, [...O.slice(0, 3), 'D. 寸'], 'B')])), ['near:o1']);
check('停用了的不算、别的学科的不算', await names(ask([nq('q1', '停用了的那道题，题面有这么长，粗筛也找得到', O, 'A'), nq('q2', '别的学科里的一道题，题面有这么长，粗筛也找得到', O, 'A')])), []);
addQ('w1', 'old-s1', 90, nq('w1', '结论', null, null, { type: 'spell_word' }));
ins('question_items', { question_id: 'w1', item_ord: 1, subject_id: sid, item_kind: 'BLANK', answer: 'Conclusion', weight: 1 });
addQ('w2', 'old-s1', 91, nq('w2', '潮汐', null, 'tide', { type: 'spell_word' }), { retired_at: '2026-12-01 00:00:00' });
addQ('w3', 'pe-s1', 92, nq('w3', '旗帜', null, 'banner', { type: 'spell_word' }));
check('单词按拼写去找：答案写在得分单元里、大小写不同也找得到；停用的、别的学科的不算',
  [await names(ask([w('q1', 'conclusion', 'n. 结论')])), await names(ask([w('q2', 'tide', 'n. 潮汐')])), await names(ask([w('q3', 'banner', 'n. 旗帜')]))], [['q1=w1@旧卷'], [], []]);
check('整篇原文：找得到', await names(ask(five(nq), PASSAGE)), ['q1+q2+q3+q4+q5=p1@旧卷']);
check('有原文的题不会混进没有原文的里比', await names(ask([nq('q1', '', po(0), 'A')])), []);
queries = 0;
await ask([]);
check('一道题都没有：不查库', queries, 0);
sql.exec("UPDATE answer_review_flags SET book_answer = NULL");
ins('answer_review_flags', { question_id: 'o1', book_answer: 'D' });
check('资料答案从 answer_review_flags 里读', await names(ask([nq('q1', LONG, O, 'D')])), ['q1=o1@旧卷']);

const file = [
  { type: '选择题', order: 1, questions: [{ order: 1, questionType: 'single_choice', stem: LONG, options: O, answer: 'B' }, { order: 2, questionType: 'single_choice', stem: '新的一道', options: O, answer: 'A' }] },
  { type: '名词解释', order: 2, questions: [{ order: 3, questionType: 'term_explain', stem: '名词', items: [{ ord: 1, kind: 'SCORE_POINT', answer: '一句话的意思' }] }] },
];
const dropped = await dropDuplicates(db, sid, file);
check('题库文件去掉重复的：剩新的一道，空了的大题不留', dropped.sections.map((s) => `${s.type}:${s.questions.map((q) => q.order)}`), ['选择题:2']);
check('去掉的是哪几道', [[...dropped.droppedOrders], dropped.duplicates.map((d) => d.questionId)], [[1, 3], ['o1', 'o3']]);
check('原来那份没被改', file.map((s) => s.questions.length), [2, 1]);
check('粗筛的键：标点去掉、大写变小写，开头、结尾各 8 个字（不满 60 个字的首尾两段是重叠的，SQL 里也一样）', coarseKeys('（1）ABC，def'), ['1abcdef1', 'f1abcdef']);

console.log('== 真题装进库里，拿其中一份再导一次 ==');
for (const code of ['english', 'pubeng']) {
  const groups = load(code);
  const mine = sql.prepare('SELECT subject_id FROM subjects WHERE code = ?').get(code).subject_id;
  const course = sql.prepare('SELECT course_code FROM courses WHERE subject_id = ?').get(mine).course_code;
  sql.exec('BEGIN');
  for (const [gi, { d }] of groups.entries()) {
    const gid = `${code}-real-${gi}`;
    ins('exams', { exam_id: gid, course_code: course, title: gid, label: gid, year: 0, month: 0, order_key: gi, status: '待校对' });
    let n = 0;
    for (const [si, s] of d.sections.entries()) {
      ins('sections', { section_id: `${gid}-s${si}`, exam_id: gid, type: s.type, ord: si + 1, passage_text: s.passageText ?? null, writing_prompt: s.writingPrompt ?? null });
      for (const q of s.questions) {
        const id = `${gid}-q${++n}`;
        ins('questions', { question_id: id, section_id: `${gid}-s${si}`, exam_id: gid, course_code: course, subject_id: mine, section_type: s.type, ord: q.order, question_type: q.questionType,
          stem: q.stem ?? null, options: q.options ? JSON.stringify(q.options) : null, answer: q.answer ?? null, answer_state: '待核', answer_source: 'AI' });
        for (const it of q.items || []) ins('question_items', { question_id: id, item_ord: it.ord, subject_id: mine, item_kind: it.kind, answer: it.answer ?? null, alt_answers: it.altAnswers ? JSON.stringify(it.altAnswers) : null, weight: it.weight ?? 1 });
      }
    }
  }
  sql.exec('COMMIT');
  let left = 0; let flagged = 0; let total = 0;
  for (const { d } of groups) {
    const r = await dropDuplicates(db, mine, d.sections);
    total += d.sections.reduce((n, s) => n + s.questions.length, 0);
    left += r.sections.reduce((n, s) => n + s.questions.length, 0);
    flagged += r.similar.length;
  }
  check(`${code}：${groups.length} 份、${total} 道一份一份再导，一道都不剩、没有要看的`, [left, flagged], [0, 0]);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
