// 问答题答案里的分点被拆成了题的，按原文并回去（src/lib/import-essay.js，2026-12-20，用户的教育心理学复习资料）。
// 纯 node。原文照 Word 读出来的样子写（整行加粗的行末尾【加粗】、题和题之间空行）；
// "模型拆的结果"照偷懒的模型写：分点拆成单独的题、分点下面那几行丢掉。期望从原文现算，不和被测的同源。
import { essayFromSource, asksSomething } from '../src/lib/import-essay.js';
import { assembleSplit } from '../src/lib/import-split.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};
const TYPES = [{ code: 'single_choice', widget: 'choice' }, { code: 'short_answer', widget: 'textarea' }, { code: 'term', widget: 'textarea' }];
const B = ' 【加粗】';
const q = (no, stem, extra = {}) => ({ no, questionType: 'short_answer', stem, options: null, answer: null, explanation: null, pageNo: 1, doubt: null, ...extra });
const stems = (secs) => secs.flatMap((s) => s.questions.map((x) => x.stem));
const clone = (x) => JSON.parse(JSON.stringify(x));

console.log('== 在提问还是在陈述 ==');
check('「简述……」「……有哪些？」「请举例比较……」「……是什么」是提问', ['2. 简述奥苏贝尔提出的意义学习及其条件。', '影响自我效能感的因素有哪些？', '请举例比较经典条件作用与操作性条件作用的异同。', '学习动机是什么'].map(asksSomething), [true, true, true, true]);
check('答案里的分点不是：「外部条件：……」「(2) 说明新旧知识……」「2.内部条件」', ['1.外部条件：学习材料本身具有逻辑意义。', '(2) 说明新旧知识之间的本质区别。', '2.内部条件'].map(asksSomething), [false, false, false]);

console.log('== 题目加粗：后面没加粗的分点都是它的答案（用户给的例子）==');
const A1 = ['奥苏贝尔提出，有意义学习的实质是新旧知识建立非任意的和实质性的联系。', '有意义学习的条件分为外部条件和内部条件：',
  '1.外部条件：学习材料本身具有逻辑意义。', '2.内部条件', '① 学习者具备有意义学习的心向；', '② 学习者认知结构中具备适当知识。'];
const A2 = ['1. 直接经验：自身成功经验提升自我效能感。', '2. 替代经验：观察和自己水平相近榜样的成败。'];
const PAGE = ['三、简答题（每题15分）' + B, '', '1. 简述奥苏贝尔提出的意义学习及其条件。' + B, ...A1, '',
  '2. 影响自我效能感的因素有哪些？' + B, ...A2, '', '3. 不同的归因对学生的学习有什么影响？' + B, '归因影响情绪和预期。'].join('\n');
const naive = () => [{ type: '简答题', title: '简答题', questions: [
  q(1, '简述奥苏贝尔提出的意义学习及其条件。', { answer: A1.slice(0, 2).join('\n') }),
  q(1, '外部条件：学习材料本身具有逻辑意义。'),
  q(2, '内部条件'),                       // 下面「①」「②」两行被模型丢了
  q(2, '影响自我效能感的因素有哪些？'),
  q(1, '直接经验：自身成功经验提升自我效能感。', { questionType: 'single_choice', options: [] }),   // 题型写错成选择题、没有选项
  q(2, '替代经验：观察和自己水平相近榜样的成败。'),
  q(3, '不同的归因对学生的学习有什么影响？', { answer: '归因影响情绪和预期。' }),
] }];
{
  const secs = naive();
  const n = essayFromSource(secs, [{ pageNo: 1, text: PAGE }], TYPES);
  check('并回 4 个分点，剩 3 道题', [n, stems(secs)], [4, ['简述奥苏贝尔提出的意义学习及其条件。', '影响自我效能感的因素有哪些？', '不同的归因对学生的学习有什么影响？']]);
  const [x1, x2, x3] = secs[0].questions;
  check('第 1 题的答案按原文：模型丢掉的「①」「②」两行也回来了', x1.answer, A1.join('\n'));
  check('第 2 题的答案是它下面的两个分点（原文写法，带题号）', x2.answer, A2.join('\n'));
  check('第 3 题没有被拆的分点：原样不动、不记可疑', [x3.answer, x3.doubt], ['归因影响情绪和预期。', null]);
  check('并过的题记一处可疑，说清是哪几个分点', /「1\.外部条件：学习材料本」「2\.内部条件」.*并回/.test(x1.doubt), true);
}

console.log('== 不该并的不并 ==');
{
  // 原文没有格式（照片识别的字、没加粗没空行）：不动
  const plain = PAGE.replace(/ 【加粗】/g, '').replace(/\n\n/g, '\n');
  const secs = naive();
  check('没有加粗、没有空行的原文：一个都不并', [essayFromSource(secs, [{ pageNo: 1, text: plain }], TYPES), secs[0].questions.length], [0, 7]);
  // 题目没加粗、只靠空行分题，题目后面紧挨着的才是答案；紧挨着的如果在提问、或者题号接着往下数，是下一题
  const list = ['二、简答题', '', '1. 简述学习迁移的种类。', '2. 简述影响迁移的因素。', '3. 举例说明……', '', '4. 学习动机的作用有哪些？', '1.激发作用', '2.定向作用',
    '5. 学习动机有哪些种类', '', '9. 什么是学习策略？'].join('\n');
  const ls = [{ type: '简答题', title: '简答题', questions: [q(1, '简述学习迁移的种类。'), q(2, '简述影响迁移的因素。'), q(3, '举例说明……'), q(4, '学习动机的作用有哪些？'), q(1, '激发作用'), q(2, '定向作用'),
    q(5, '学习动机有哪些种类'), q(9, '什么是学习策略？')] }];
  const n = essayFromSource(ls, [{ pageNo: 1, text: list }], TYPES);
  check('只靠空行分题：只列题目的（提问、题号接着数）不并；第 4 题下面的两个分点并回去', [n, stems(ls)], [2, ['简述学习迁移的种类。', '简述影响迁移的因素。', '举例说明……', '学习动机的作用有哪些？', '学习动机有哪些种类', '什么是学习策略？']]);
  check('并回去的就是第 4 题下面那两行（紧挨着的下一题不算进去）', ls[0].questions[3].answer, '1.激发作用\n2.定向作用');
  // 题号跳了（中间缺题）、前面没空行，但在提问：也是下一题
  const ask = ['1. 什么是学习动机？', '学习动机是推动学习的动力。', '5. 简述迁移的种类。'].join('\n');
  const as = [{ type: '简答题', title: '简答题', questions: [q(1, '什么是学习动机？', { answer: '学习动机是推动学习的动力。' }), q(5, '简述迁移的种类。')] }];
  check('只靠空行分题（这页开头算空行）：题号不接着数、但在提问的，是下一题', essayFromSource(as, [{ pageNo: 1, text: ['', ask].join('\n') + '\n\n' }], TYPES), 0);
  // 只靠空行分题时，前面隔着空行的就是下一题（哪怕不像提问）
  const blank2 = ['名词一：解释一。', '补充一。', '', '名词二：解释二。'].join('\n');
  const bs = [{ type: '名词解释', title: '名词解释', questions: [q(null, '名词一：解释一。', { questionType: 'term' }), q(null, '名词二：解释二。', { questionType: 'term' })] }];
  check('只靠空行分题：前面是空行的（不带题号、也不像提问）不并', essayFromSource(bs, [{ pageNo: 1, text: blank2 }], TYPES), 0);
  // 加粗的题目后面跟着的下一道加粗的题：不并
  const bb = ['1. 学习动机' + B, '学习动机是指……', '2. 分布式认知' + B, '分布式认知是指……'].join('\n');
  const bq = [{ type: '名词解释', title: '名词解释', questions: [q(1, '学习动机', { questionType: 'term', answer: '学习动机是指……' }), q(2, '分布式认知', { questionType: 'term', answer: '分布式认知是指……' })] }];
  check('加粗的题后面还是加粗的题：不并', [essayFromSource(bq, [{ pageNo: 1, text: bb }], TYPES), bq[0].questions.length], [0, 2]);
  // 选择题不管：选项、「答：C」照旧
  const ch = ['一、单选题' + B, '', '1. 下列不属于学习者因素的是（ ）', 'A. 甲  B. 乙  C. 丙  D. 丁', '', '答：C', '2. 下一题（ ）', 'A. 甲  B. 乙  C. 丙  D. 丁'].join('\n');
  const cs = [{ type: '单选题', title: '单选题', questions: [q(1, '下列不属于学习者因素的是（ ）', { questionType: 'single_choice', options: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'], answer: 'C' }),
    q(2, '下一题（ ）', { questionType: 'single_choice', options: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'] })] }];
  check('选择题：一个都不动', [essayFromSource(cs, [{ pageNo: 1, text: ch }], TYPES), cs[0].questions.length], [0, 2]);
  // 加粗的题后面、题号接着往下数又在提问的：是下一题（哪怕没加粗——有的文档只有部分题目加粗）
  const mix = ['1. 简述甲。' + B, '答甲。', '2. 简述乙。', '答乙。'].join('\n');
  const ms = [{ type: '简答题', title: '简答题', questions: [q(1, '简述甲。', { answer: '答甲。' }), q(2, '简述乙。', { answer: '答乙。' })] }];
  check('加粗的题后面、题号接着数又在提问的没加粗的行：是下一题', [essayFromSource(ms, [{ pageNo: 1, text: mix }], TYPES), ms[0].questions.length], [0, 2]);
}

console.log('== 答案里的小标题被当成新大题、答案写过了页、分点太短 ==');
{
  // 「一、理论观点」「二、评价」没加粗：是答案里的小标题，模型把它们当成了新的大题；第 2 页开头接着写
  const P1 = ['四、论述题' + B, '', '1. 请述评建构主义学习理论的基本观点及其启示。' + B, '一、理论观点', '建构主义是众多理论的集合。',
    '1.知识观：知识不是客观、确定的真理。', '2.学习观', '①主动建构性', '②社会互动性'].join('\n');
  const P2 = ['二、评价', '贡献：', '1.打破客观主义知识观。', '2.推动探究、合作学习。', '', '五、案例分析' + B, '', '1. 结合下面的案例谈谈你的看法。' + B, '案例答案。'].join('\n');
  const secs = [
    { type: '论述题', title: '论述题', questions: [q(1, '请述评建构主义学习理论的基本观点及其启示。')] },
    { type: '理论观点', title: '一、理论观点', questions: [q(1, '知识观：知识不是客观、确定的真理。'), q(2, '学习观')] },
    { type: '评价', title: '二、评价', questions: [q(1, '打破客观主义知识观。', { pageNo: 2 }), q(2, '推动探究、合作学习。', { pageNo: 2 })] },
    { type: '案例分析', title: '五、案例分析', questions: [q(1, '结合下面的案例谈谈你的看法。', { pageNo: 2, answer: '案例答案。' })] },
  ];
  const n = essayFromSource(secs, [{ pageNo: 1, text: P1 }, { pageNo: 2, text: P2 }], TYPES);
  check('小标题当成的两个"大题"并回去、去掉；加粗的「五、案例分析」是真的大题，留着', [n, secs.map((s) => s.title)], [4, ['论述题', '五、案例分析']]);
  const want = [...P1.split('\n').slice(3), ...P2.split('\n').slice(0, 4)].join('\n');
  check('第 1 题的答案：从题目下一行到第 2 页那截答案完（「2.学习观」只有 3 个字也找到了）', secs[0].questions[0].answer, want);
  check('真的下一题原样不动', [secs[1].questions[0].stem, secs[1].questions[0].answer, secs[1].questions[0].doubt], ['结合下面的案例谈谈你的看法。', '案例答案。', null]);
}
{
  // 模型从下一批接过来的那截答案（continuation，这一页原文里没有）：重写答案时留着
  const page = ['1. 简述甲。' + B, '答甲开头。', '1.分点一', '2.分点二'].join('\n');
  const secs = [{ type: '简答题', title: '简答题', questions: [q(1, '简述甲。', { answer: '答甲开头。\n下一批开头接着写的那一截答案' }), q(1, '分点一'), q(2, '分点二')] }];
  essayFromSource(secs, [{ pageNo: 1, text: page }], TYPES);
  check('这一页原文里没有、模型写进答案的行（从下一批接过来的）留着，接在后面', secs[0].questions[0].answer, '答甲开头。\n1.分点一\n2.分点二\n下一批开头接着写的那一截答案');
}

{
  // 答案里本来就隔着空行（「1.分点一」下面空一行再写补充）：按模型给最后那个分点写的字，在原文里找到它写到哪
  const page = ['1. 简述甲。' + B, '1.分点一', '分点一的说明', '', '补充说明', '', '2. 简述乙。' + B, '答乙。'].join('\n');
  const secs = [{ type: '简答题', title: '简答题', questions: [q(1, '简述甲。'), q(1, '分点一', { answer: '分点一的说明\n补充说明' }), q(2, '简述乙。', { answer: '答乙。' })] }];
  essayFromSource(secs, [{ pageNo: 1, text: page }], TYPES);
  check('答案中间隔着空行的：照模型写到的地方为止，空行后面那截也在', [stems(secs), secs[0].questions[0].answer], [['简述甲。', '简述乙。'], '1.分点一\n分点一的说明\n补充说明']);
}
{
  // 只靠空行分题、第 1 题的答案分点也从 1 数：「2.定向作用」的 2 正好是"下一题的题号"，但它是接着上一个分点数的
  const page = ['1. 学习动机的作用有哪些？', '1.激发作用', '2.定向作用', '', '2. 简述学习迁移的种类。'].join('\n');
  const secs = [{ type: '简答题', title: '简答题', questions: [q(1, '学习动机的作用有哪些？'), q(1, '激发作用'), q(2, '定向作用'), q(2, '简述学习迁移的种类。')] }];
  essayFromSource(secs, [{ pageNo: 1, text: page }], TYPES);
  check('分点的题号接着上一个分点数（1、2）：不当成下一题', [stems(secs), secs[0].questions[0].answer], [['学习动机的作用有哪些？', '简述学习迁移的种类。'], '1.激发作用\n2.定向作用']);
}

console.log('== 拆题合并时自动跑（assembleSplit）==');
{
  const results = [{ sections: naive().map((s) => ({ ...s, continues: false })), answerKey: [], continuation: null }];
  const { sections } = assembleSplit(clone(results), [{ pageNo: 1, text: PAGE }], TYPES);
  check('合并出来的草稿里只剩 3 道问答，答案按原文', [stems(sections).length, sections[0].questions[0].answer], [3, A1.join('\n')]);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
