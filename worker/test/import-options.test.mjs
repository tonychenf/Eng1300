// 选择题的选项从原文找回（lib/import-options.js，2026-12）。纯 node。
// 起因：用户的 Word 复习资料，拆题的模型把 87 道单选题的选项整个丢了（原文「A. …  B. …  C. …  D. …」一行都在）。
// 期望值都是照下面的原文手写的，不拿被测函数自己算。用户的原件不进仓库，这里的题是照它的版式另编的。
import { fillOptionsFromSource, optionsAfter, locateStem, optionsComplete } from '../src/lib/import-options.js';
import { normalizeOptions, splitPrompt, assembleSplit, validateSplit } from '../src/lib/import-split.js';
import { TRUTH_PAGES } from '../src/ocr-bench/truth-data.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};
const TYPES = [{ code: 'single_choice', widget: 'choice' }, { code: 'short_answer', widget: 'textarea' }];
const q = (id, no, stem, pageNo, extra = {}) => ({ id, no, questionType: 'single_choice', stem, options: null, pageNo, doubt: null, ...extra });
const optsOf = (secs) => Object.fromEntries(secs.flatMap((s) => s.questions).map((x) => [x.id, x.options]));

// 照用户资料的版式：题号行、选项挤在一行（两个空格隔开）、下一行「答：X」
const PAGE1 = [
  '教育心理学复习资料',
  '一、 单选题（每题2分，共30分）',
  '1. 学习过程中，下面不属于学习者因素的是（ ）',
  'A. 已有知识  B. 学习动机  C. 教室灯光  D. 认知风格',
  '答：C',
  '2. 下列关于记忆叙述正确的是（ ）。',
  'A. 记忆只有一种  B. 遗忘先快后慢',
  'C. 复述没有作用  D. 记忆与理解无关',
  '答：B',
  '3. 下列关于动机叙述正确的是（ ）。',
  'A. 动机越强越好',
  'B. 动机与任务难度有关',
  'C. 动机与学习无关',
  'D. 动机不能培养',
  '答：B',
  '4. 把 A、B 两组学生分开教学，这属于（ ）',
  'Ａ．分组教学  Ｂ．个别教学  Ｃ．班级授课  Ｄ．复式教学',
  '答：A',
  '5. “以学生为中心”是谁提出的（ ）',
  '(A) 杜威  (B) 罗杰斯  (C) 布鲁纳  (D) 加涅  答：B',
  '6. 这道题原文里没有选项，后面直接是答案（ ）',
  '答：A',
  '7. 皮亚杰认为（ ）阶段的儿童能进行抽象思维',
].join('\n');
const PAGE2 = [
  'A. 感知运动  B. 前运算  C. 具体运算  D. 形式运算',
  '答：D',
  '二、 简答题',
  '1. 简述学习动机的作用。',
  '学习动机有激活、指向、强化作用。A. 不是选项  B. 也不是',
].join('\n');
const pages = () => [{ pageNo: 1, text: PAGE1 }, { pageNo: 2, text: PAGE2 }];

console.log('== 用户资料的版式：选项挤在一行、分两行、一行一个、全角、带括号、答案跟在同一行 ==');
{
  const secs = [{ questions: [
    q('q1', 1, '学习过程中，下面不属于学习者因素的是（）', 1),
    q('q2', 2, '下列关于记忆叙述正确的是（ ）。', 1),
    q('q3', 3, '3. 下列关于动机叙述正确的是（ ）。', 1),       // 模型把题号也抄进了题干
    q('q4', 4, '把A、B两组学生分开教学，这属于（ ）', 1),
    q('q5', 5, '"以学生为中心"是谁提出的（ ）', 1),             // 模型把弯引号换成了直引号
    q('q6', 6, '这道题原文里没有选项，后面直接是答案（ ）', 1),
    q('q7', 7, '皮亚杰认为（ ）阶段的儿童能进行抽象思维', 1),   // 选项翻到了下一段开头
  ] }, { questions: [q('s1', 1, '简述学习动机的作用。', 2, { questionType: 'short_answer' })] }];
  const r = fillOptionsFromSource(secs, pages(), TYPES);
  const o = optsOf(secs);
  check('一行挤着四个选项：拆成四项', o.q1, ['A. 已有知识', 'B. 学习动机', 'C. 教室灯光', 'D. 认知风格']);
  check('两行各两个', o.q2, ['A. 记忆只有一种', 'B. 遗忘先快后慢', 'C. 复述没有作用', 'D. 记忆与理解无关']);
  check('一行一个（题干里带着题号也找得到）', o.q3, ['A. 动机越强越好', 'B. 动机与任务难度有关', 'C. 动机与学习无关', 'D. 动机不能培养']);
  check('题干里的「A、B 两组」不当选项；全角标号', o.q4, ['A. 分组教学', 'B. 个别教学', 'C. 班级授课', 'D. 复式教学']);
  check('(A) 这种标号；同一行后面的「答：B」不算进 D', o.q5, ['A. 杜威', 'B. 罗杰斯', 'C. 布鲁纳', 'D. 加涅']);
  check('原文没有选项：不去拿下一题的', o.q6, null);
  check('选项翻到下一段开头：接着下一段找', o.q7, ['A. 感知运动', 'B. 前运算', 'C. 具体运算', 'D. 形式运算']);
  check('不是选择题的不动（答案里的 A. B. 不当选项）', o.s1, null);
  check('找回了 6 道，1 道没找到', [r.filled, r.missing], [['q1', 'q2', 'q3', 'q4', 'q5', 'q7'], 1]);
}

console.log('== 只补不齐的：齐的不动、不齐的换、模型的疑点跟着去掉 ==');
{
  const secs = [{ questions: [
    q('q1', 1, '学习过程中，下面不属于学习者因素的是（ ）', 1, { options: ['A. 模型给的甲', 'B. 模型给的乙', 'C. 模型给的丙', 'D. 模型给的丁'] }),
    q('q2', 2, '下列关于记忆叙述正确的是（ ）。', 1, { options: ['A. 记忆只有一种', 'B. 遗忘先快后慢'] }),
    q('q3', 3, '下列关于动机叙述正确的是（ ）。', 1, { options: ['A. 动机越强越好', 'A. 动机越强越好'], doubt: '要看图；选项没读出来（模型给的格式不对），请对照原文补上' }),
  ] }];
  const r = fillOptionsFromSource(secs, pages(), TYPES);
  const o = optsOf(secs);
  check('齐的（A–D）不动，哪怕和原文不一样', o.q1, ['A. 模型给的甲', 'B. 模型给的乙', 'C. 模型给的丙', 'D. 模型给的丁']);
  check('只有 A、B：原文有 A–D 就换成四个', o.q2, ['A. 记忆只有一种', 'B. 遗忘先快后慢', 'C. 复述没有作用', 'D. 记忆与理解无关']);
  check('A 重复：换成原文的', o.q3[1], 'B. 动机与任务难度有关');
  check('「选项没读出来」那条疑点去掉，别的疑点留着', secs[0].questions[2].doubt, '要看图');
  check('跑第二遍什么都不动', fillOptionsFromSource(secs, pages(), TYPES).filled, []);
  // 齐的 A–C（三选一）、原文那里只认出 A、B：不拿少的换多的
  const three = [{ questions: [q('t', 1, '这道题原文只有两个选项（ ）', 1, { options: ['A. 一', 'B. 二', 'C. 三'] })] }];
  fillOptionsFromSource(three, [{ pageNo: 1, text: '1. 这道题原文只有两个选项（ ）\nA. 甲  B. 乙\n答：A' }], TYPES);
  check('齐的三个选项：原文只认出两个时不换', three[0].questions[0].options, ['A. 一', 'B. 二', 'C. 三']);
  check('第一遍补了 2 道', r.filled.length, 2);
}

console.log('== 找题：题干后半截相同的不认错、页号写错看前后一页、重复题干按顺序认 ==');
{
  const text = ['1. 下列关于甲叙述正确的是（ ）。', 'A. 甲一  B. 甲二  C. 甲三  D. 甲四', '2. 下列关于乙乙叙述正确的是（ ）。',
    'A. 乙一  B. 乙二  C. 乙三  D. 乙四', '3. 下列关于乙乙叙述正确的是（ ）。', 'A. 丙一  B. 丙二  C. 丙三  D. 丙四'].join('\n');
  const secs = [{ questions: [q('a', 1, '下列关于甲叙述正确的是（ ）。', 5), q('b', 2, '下列关于乙乙叙述正确的是（ ）。', 4),
    q('c', 3, '下列关于乙乙叙述正确的是（ ）。', 5)] }];
  // 第 4 段是空的：b 的页号写成了 4，应该到第 5 段去找
  fillOptionsFromSource(secs, [{ pageNo: 4, text: '说明文字' }, { pageNo: 5, text }], TYPES);
  const o = optsOf(secs);
  check('甲', o.a?.[0], 'A. 甲一');
  check('页号写错一页：在旁边那段找到', o.b?.[0], 'A. 乙一');
  check('一模一样的题干出现两次：第二道认第二处', o.c?.[0], 'A. 丙一');
  check('locateStem：后半截「正确的是（）」只在别的题上对得上时，不认那道', locateStem('下列关于丁叙述正确的是（ ）。',
    { s: '1.下列关于甲叙述正确的是(1)。', at: [...Array(18).keys()] }), -1);
}

console.log('== 公共英语转写稿（真资料）：选项全去掉，再从原文找回来，和原文的一样 ==');
{
  let total = 0, same = 0;
  const bad = [];
  for (const page of [121, 122, 123, 124]) {
    const t = TRUTH_PAGES.find((p) => p.page === page);
    if (!t) continue;
    const qs = [];
    for (const block of t.text.split(/\n(?=\d+\. )/)) {
      const [first, ...rest] = block.split('\n');
      const m = first.match(/^(\d+)\.\s+(.*)$/);
      if (!m) continue;
      // 期望：转写稿的选项（"A) …  B) …"），换成 "A. …"
      const want = [...rest.join('  ').matchAll(/([A-D])\)\s*(.+?)(?=\s{2,}[A-D]\)|$)/g)].map((o) => `${o[1]}. ${o[2].trim()}`);
      if (want.length !== 4) continue;
      qs.push({ ...q(`p${page}-${m[1]}`, Number(m[1]), m[2], page), want });
    }
    fillOptionsFromSource([{ questions: qs }], [{ pageNo: page, text: t.text }], TYPES);
    for (const x of qs) {
      total++;
      if (JSON.stringify(x.options) === JSON.stringify(x.want)) same++; else bad.push(x.id);
    }
  }
  check(`转写稿 ${total} 道四选一，找回的选项和原文一样（不一样的：${bad.join(',') || '无'}）`, same === total && total >= 20, true);
}

console.log('== 选项不按 A、B、C、D 往下排（用户拍的英语题书第 173 页）：两栏竖排、错位、夹着手写和批注 ==');
{
  const at0 = (t) => optionsAfter(t, 0);
  // 178：左栏 A、B，右栏 C、D，一行一行读出来是 A C / B D
  check('两栏竖排（A C / B D）按字母排回去', at0([
    '178. ____, her only purpose in saying all that is to help you help yourself.',
    'A) To believe it or not to      C) To believe it or not',
    'B) Believe it or not      D) Believe it or not to',
  ].join('\n')), ['A. To believe it or not to', 'B. Believe it or not', 'C. To believe it or not', 'D. Believe it or not to']);
  // 182：C 印在 A 上面一行
  check('C 在 A 上面一行（C / A D / B）', at0([
    '182. The restless young patient relaxed after being told there was ____ with him.',
    '                        C) nothing seriously wrong',
    'A) nothing wrong seriously      D) seriously wrong nothing',
    'B) seriously nothing wrong',
  ].join('\n')), ['A. nothing wrong seriously', 'B. seriously nothing wrong', 'C. nothing seriously wrong', 'D. seriously wrong nothing']);
  check('三行两栏六个选项（A D / B E / C F）', at0('1. 题（ ）\nA) 甲  D) 丁\nB) 乙  E) 戊\nC) 丙  F) 己'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁', 'E. 戊', 'F. 己']);
  // 识别时手写标成【手写：…】、批注标成【批注：…】（IMPORT_OCR_PROMPT）：不是选项的字
  check('选项后面的批注、行尾的手写答案不进选项', at0([
    '177. We never ____ when we meet with difficulties in our work.  【手写：B（划掉）】【手写：A】',
    'A) lose heart 【批注：失去信心】  B) lose our heart',
    'C) lose our hearts  D) lose hearts  【手写：A】',
  ].join('\n')), ['A. lose heart', 'B. lose our heart', 'C. lose our hearts', 'D. lose hearts']);
  check('手写单独占一行、夹在两行选项中间：不算夹着别的字', at0('1. 题（ ）\nA. 甲  B. 乙\n【手写：B】\nC. 丙  D. 丁'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);
  check('选项文字里有像标号的「Vitamin C:」：不切开', at0('1. Which one?\nA. Vitamin C: ascorbic acid  B. Vitamin D\nC. Vitamin E  D. Vitamin K'),
    ['A. Vitamin C: ascorbic acid', 'B. Vitamin D', 'C. Vitamin E', 'D. Vitamin K']);
  check('题干里提到「(C)」、选项挤在一行：还是原文那四个', at0('1. 下面 (C) 指的是什么（ ）\nA. 甲  B. 乙  C. 丙  D. 丁'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);
  check('两栏竖排后面跟着一行别的「F) …」：前面四个照样认', at0('1. 题（ ）\nA) 甲  C) 丙\nB) 乙  D) 丁\nF) 页边上拍进来的别的字'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);
  check('两栏竖排、下一题的题号行被漏掉了：读这一题的，不读成下一题的', at0('1. 题（ ）\nA) 甲  C) 丙\nB) 乙  D) 丁\nA) 子  C) 寅\nB) 丑  D) 卯'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);
  check('下一题的题号行被漏掉了：不把下一题的选项接上来', at0('1. 题（ ）\nA) 甲  B) 乙\nC) 丙  D) 丁\nA) 子  B) 丑\nC) 寅  D) 卯'),
    ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);

  // 整页：转写稿第 173 页改成照片上的排法（178 两栏竖排、182 错位、169 的选项和题干隔一个空行、
  // 划掉的原答案和改成的、批注照新的识别提示词标出来），选项全去掉再找回。期望是转写稿原来的选项
  const t = TRUTH_PAGES.find((p) => p.page === 173);
  const photo = t.text
    .replace('169. When the meeting began, the Party secretary spoke ____.\n', '169. When the meeting began, the Party secretary spoke ____. 【手写：A（划掉）】【手写：D】\n\n')
    .replace('177. We never ____ when we meet with difficulties in our work.', '177. We never ____ when we meet with difficulties in our work.  【手写：B（划掉）】【手写：A】')
    .replace('A) lose heart  B) lose our heart', 'A) lose heart 【批注：失去信心】  B) lose our heart')
    .replace('A) To believe it or not to  B) Believe it or not\nC) To believe it or not  D) Believe it or not to',
      'A) To believe it or not to      C) To believe it or not\nB) Believe it or not      D) Believe it or not to   【手写：B】')
    .replace('A) nothing wrong seriously  B) seriously nothing wrong\nC) nothing seriously wrong  D) seriously wrong nothing',
      '                        C) nothing seriously wrong\nA) nothing wrong seriously      D) seriously wrong nothing\nB) seriously nothing wrong      【手写：C】');
  check('改出来的照片排法确实和转写稿不一样（七个标记都改进去了）', (photo.match(/【/g) || []).length === 7 && photo.includes('      C) To believe'), true);
  const qs = [];
  for (const block of t.text.split(/\n(?=\d+\. )/)) {
    const [first, ...rest] = block.split('\n');
    const m = first.match(/^(\d+)\.\s+(.*)$/);
    if (!m) continue;
    const want = [...rest.join('  ').matchAll(/([A-D])\)\s*(.+?)(?=\s{2,}[A-D]\)|$)/g)].map((o) => `${o[1]}. ${o[2].trim()}`);
    qs.push({ ...q(`p173-${m[1]}`, Number(m[1]), m[2], 173), want });
  }
  const r = fillOptionsFromSource([{ questions: qs }], [{ pageNo: 173, text: photo }], TYPES);
  const wrong = qs.filter((x) => JSON.stringify(x.options) !== JSON.stringify(x.want)).map((x) => x.no);
  check(`第 173 页照片排法：${qs.length} 道全部找回、和转写稿一样（不一样的：${wrong.join(',') || '无'}）`,
    [qs.length, r.filled.length, r.missing, wrong.length], [17, 17, 0, 0]);
}

console.log('== optionsAfter / optionsComplete 边界 ==');
{
  check('只有 A 一个：不算', optionsAfter('题干（ ）\nA. 只有一个\n答：A', 0), null);
  check('标号后面是空的：不算', optionsAfter('题干（ ）\nA.   B. 乙  C. 丙  D. 丁', 0), null);
  check('维生素A. 这种（前面是汉字）不是标号', optionsAfter('缺乏维生素A. 会怎样（ ）\nA. 夜盲  B. 坏血病', 0), ['A. 夜盲', 'B. 坏血病']);
  // 题干同一行里「维生素A.」「维生素B.」挨着：要是当成标号，会凑成两个"选项"、把真选项挤掉
  check('题干里「维生素A. 和维生素B.」不凑成选项', optionsAfter('缺乏维生素A. 和维生素B. 分别会怎样（ ）\nA. 夜盲和脚气病  B. 坏血病和佝偻病', 0),
    ['A. 夜盲和脚气病', 'B. 坏血病和佝偻病']);
  check('选项之间夹着别的字：到那为止', optionsAfter('题干（ ）\nA. 甲  B. 乙\n这是一段说明\nC. 丙  D. 丁', 0), ['A. 甲', 'B. 乙']);
  check('optionsComplete：A–D', optionsComplete(['A. 1', 'B. 2', 'C. 3', 'D. 4']), true);
  check('optionsComplete：缺 B', optionsComplete(['A. 1', 'C. 3']), false);
  check('optionsComplete：null', optionsComplete(null), false);
}

console.log('== 模型回来的选项规整：挤在一项里的拆开、照抄示例的占位去掉 ==');
{
  check('一项里挤着四个', normalizeOptions(['A. 学习过程  B. 教学过程  C. 评价过程  D. 反思过程']).options,
    ['A. 学习过程', 'B. 教学过程', 'C. 评价过程', 'D. 反思过程']);
  check('两项各挤两个', normalizeOptions(['A. 甲  B. 乙', 'C. 丙  D. 丁']).options, ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁']);
  check('照抄示例的 "A. …"：当没有', normalizeOptions(['A. …', 'B. …', 'C. …', 'D. …']).options, null);
  check('正常的原样', normalizeOptions(['A. 甲', 'B. 乙']).options, ['A. 甲', 'B. 乙']);
  check('拆出来标号不挨着的不拆', normalizeOptions(['A. 选 C. 维生素', 'B. 乙']).options, ['A. 选 C. 维生素', 'B. 乙']);
  // 名词解释照抄了示例的选项占位：不该因此被当成选择题
  const v = validateSplit({ sections: [{ type: '名词解释', questions: [{ no: 1, questionType: 'short_answer', stem: '负强化', options: ['A. …', 'B. …', 'C. …', 'D. …'], pageNo: 1 }] }] },
    { typeCodes: ['single_choice', 'short_answer'], pageNos: [1], types: TYPES });
  check('名词解释照抄示例的占位选项：options 是 null、不记疑点', [v.sections[0].questions[0].options, v.sections[0].questions[0].doubt], [null, null]);
}

console.log('== 拆题提示：选项一定要写、示例里不是 options:null ==');
{
  const p = splitPrompt({ subjectName: '教育心理学', types: [{ code: 'single_choice', name: '单项选择', widget: 'choice' }], sectionTypes: [],
    chunk: [{ pageNo: 1, text: '1. 题（ ）\nA. 甲  B. 乙' }], prev: null });
  check('规则里说了选择题一定要写 options、挤在一行的要拆开', /选择题一定要写 options/.test(p) && /挤在同一行/.test(p), true);
  check('输出示例里不再是 "options":null（模型会照抄示例）', p.includes('"options":null'), false);
}

console.log('== 拆题合并（assembleSplit）时自动补上 ==');
{
  const results = [{ sections: [{ type: '单选题', title: '一、 单选题', passage: null, printedCount: null, continues: false, questions: [
    { no: 1, questionType: 'single_choice', stem: '学习过程中，下面不属于学习者因素的是（ ）', options: null, answer: 'C', explanation: null, handwrittenAnswer: null, pageNo: 1, doubt: null },
  ] }], answerKey: [], continuation: null }];
  const { sections } = assembleSplit(results, pages(), TYPES);
  check('模型没给选项的，合并完已经从原文补上', sections[0].questions[0].options, ['A. 已有知识', 'B. 学习动机', 'C. 教室灯光', 'D. 认知风格']);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
