// 多选题与改题型的纯函数（2026-12-22，用户："选择的时候现在只能单选，但是可能有多选……如果要进一步修改题型的话，可以进入校对页"）。
// 纯 node。每条都成对：该当多选的当多选、不该的不动。判分走真的判分循环，不另写一套比对。
import { answerLetters, choiceTypes, letterOf, lettersOf, severalLetters, toggleLetter } from '../src/lib/choice.js';
import { settleChoiceTypes } from '../src/lib/import-choice.js';
import { checkDraft } from '../src/lib/import-checks.js';
import { adoptHandAnswers, assembleSplit, looseSame, resolveQuestionType, splitPrompt } from '../src/lib/import-split.js';
import { materialChoice, shapeAnswer, shapeOf } from '../src/lib/ai-answer.js';
import { answerPlace, blankCount, planTypeChange } from '../src/lib/type-change.js';
import { answerKeyProblems } from '../src/lib/answer-check.js';
import { gradeQuestion } from '../src/lib/grade.js';
import { resolveNormalizers } from '../src/normalizers/index.js';
import { withMultiChoice } from '../src/lib/subject-setup.js';
import { reviewRank } from '../src/routes/admin-answers.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  OK   ${desc}`); }
  else { fail++; console.log(`  FAIL ${desc} (期望 ${JSON.stringify(want)}, 实际 ${JSON.stringify(got)})`); }
};
const ONE = { code: 'single_choice', name: '单项选择', widget: 'choice', answerShape: 'CHOICE_ONE', gradingStrategy: 'EXACT' };
const MANY = { code: 'multi_choice', name: '多项选择', widget: 'choice', answerShape: 'CHOICE_MANY', gradingStrategy: 'EXACT' };
const TERM = { code: 'term', name: '名词解释', widget: 'textarea', answerShape: 'LONG_TEXT', gradingStrategy: 'AI_SCORE_POINTS' };
const FILL = { code: 'fill_text', name: '填空', widget: 'text', answerShape: 'BLANKS', gradingStrategy: 'EXACT' };
const ESSAY = { code: 'essay', name: '作文', widget: 'textarea', answerShape: 'LONG_TEXT', gradingStrategy: 'AI_DIMENSION' };
const TYPES = [ONE, MANY, TERM, FILL];
const ABCD = ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'];
const ABCDE = [...ABCD, 'E. 戊'];

console.log('== 选项字母 ==');
check('选项标号的几种写法', ['A. x', '(B) x', 'C、x', 'd) 丁', '（E）戊'].map(letterOf), ['A', 'B', 'C', 'D', 'E']);
check('没有标号按位置；"e.g. …" 开头的不当成标号 E', [letterOf('甲', 2), letterOf('e.g. tea', 0)], ['C', 'A']);
check('答案的几种写法都读成按字母排好的一串', ['ABD', 'B、A、D', 'a,b,d', '（A）（B）（D）', 'Ａ Ｂ Ｄ', 'D和B和A'].map((x) => answerLetters(x)?.join('')), Array(6).fill('ABD'));
check('空的、夹着别的字、同一个字母写两遍：认不出来', ['', null, '甲乙', 'A甲', 'AAB', 'A1'].map((x) => answerLetters(x)), Array(6).fill(null));
check('给了选项：有字母不在选项里就不算（"BE" 对四个选项）', [answerLetters('BE', ABCD), answerLetters('BE', ABCDE)], [null, ['B', 'E']]);
check('一个字母不算"几个"', [severalLetters('A', ABCD), severalLetters('AB', ABCD)], [null, ['A', 'B']]);
check('点一下选上、再点一下取消，永远按字母排好', [toggleLetter('B', 'A'), toggleLetter('AB', 'D'), toggleLetter('ABD', 'A'), toggleLetter('', 'C'), toggleLetter('C', 'C')], ['AB', 'ABD', 'BD', 'C', '']);
check('一门课里哪个是单选、哪个是多选', [choiceTypes(TYPES).one.code, choiceTypes(TYPES).many.code, choiceTypes([ONE, FILL]).many ?? null], ['single_choice', 'multi_choice', null]);

console.log('== 判分：整道比对，不分先后；少选、多选、错选都不得分 ==');
const typeOf = (t, norms) => ({ ...t, normalizerNames: norms, normalizers: resolveNormalizers(norms, t.code) });
const packTypes = new Map([typeOf(ONE, ['cjk-width', 'choice']), typeOf(MANY, ['cjk-width', 'choice-set'])].map((t) => [t.code, t]));
const pack = {
  subjectId: 1, code: 'x', types: packTypes, grading: { partialCredit: false, caseSensitive: false },
  rubric: { grading: { partialCredit: false, caseSensitive: false }, mastery: { correctThreshold: 1, pointCorrectThreshold: 0.6 } },
  typeOf: (c) => { if (!packTypes.has(c)) throw new Error(c); return packTypes.get(c); },
};
const mq = { question_id: 'q', question_type: 'multi_choice', answer: 'ABD', options: JSON.stringify(ABCDE) };
const hit = (a) => { const r = gradeQuestion(pack, mq, a, 2, { items: [] }); return `${r.isCorrect}/${r.score}`; };
check('ABD、DBA、"A、B、D"、小写都对', ['ABD', 'DBA', 'A、B、D', 'abd'].map(hit), Array(4).fill('1/2'));
check('少选 AB、多选 ABCD、错选 ABC、空着都是 0 分', ['AB', 'ABCD', 'ABC', ''].map(hit), Array(4).fill('0/0'));

const hitOne = (answer) => { const r = gradeQuestion(pack, { question_id: 'q', question_type: 'single_choice', answer, options: JSON.stringify(ABCD) }, 'B', 2, { items: [] }); return `${r.isCorrect}/${r.score}`; };
console.log('== 标准答案自检：单选正好一个字母、多选的字母都要在选项里 ==');
const problems = (type, answer, options = ABCD) => answerKeyProblems(pack, { question_id: 'q', question_type: type, answer, options: JSON.stringify(options) }, []).length > 0;
check('单选 A 可以；AB、E、甲 不行', [problems('single_choice', 'A'), problems('single_choice', 'AB'), problems('single_choice', 'E'), problems('single_choice', '甲')], [false, true, true, true]);
check('「B. 乙」把选项文字也写进来了：判分器照样认得出 B，不拦', [problems('single_choice', 'B. 乙'), hitOne('B. 乙')], [false, '1/2']);
check('多选 AB、单独一个 C（不定项）可以；AE 不行、五个选项时 AE 可以', [problems('multi_choice', 'AB'), problems('multi_choice', 'C'), problems('multi_choice', 'AE'), problems('multi_choice', 'AE', ABCDE)], [false, false, true, false]);

console.log('== 拆题之后定单选还是多选 ==');
const settle = (title, qs, types = TYPES) => { const s = [{ title, questions: qs.map((q) => ({ options: ABCD, questionType: 'single_choice', stem: 's', ...q })) }]; settleChoiceTypes(s, types); return s[0].questions; };
const brief = (qs) => qs.map((q) => `${q.questionType}:${q.answer ?? '-'}`);
check('资料答案是几个字母的 → 多选，按字母排好；一个字母的照旧单选', brief(settle('选择题', [{ answer: 'D、A、B' }, { answer: '（b）' }])), ['multi_choice:ABD', 'single_choice:B']);
check('大题名写着多选的，没有答案的也当多选', brief(settle('二、多项选择题', [{}, { answer: 'AC' }])), ['multi_choice:-', 'multi_choice:AC']);
check('题干里标着（多选）', brief(settle('选择题', [{ stem: '下列（多选）' }, { stem: '下列【多选题】' }, { stem: '多选几个朋友' }])), ['multi_choice:-', 'multi_choice:-', 'single_choice:-']);
check('模型写了多选、答案只有一个字母、哪里也没说多选 → 单选；不定项的照旧多选',
  [brief(settle('选择题', [{ questionType: 'multi_choice', answer: 'B' }])), brief(settle('不定项选择题', [{ questionType: 'multi_choice', answer: 'B' }]))], [['single_choice:B'], ['multi_choice:B']]);
check('字母不在选项里的不算几个答案（"BE"、四个选项）', brief(settle('选择题', [{ answer: 'BE' }])), ['single_choice:BE']);
const conflict = settle('一、单项选择题', [{ answer: 'AB' }]);
check('大题名写单选、答案却有两个：按多选放，记一处疑点让人看', [brief(conflict)[0], /单项选择题.*AB/.test(conflict[0].doubt || '')], ['multi_choice:AB', true]);
settleChoiceTypes([{ title: '一、单项选择题', questions: conflict }], TYPES);
check('再跑一遍一样，疑点不重复记', [brief(conflict)[0], conflict[0].doubt.split('大题名是').length - 1], ['multi_choice:AB', 1]);
check('这门课没有多选题型：题型不动', brief(settle('多项选择题', [{ answer: 'AB' }], [ONE, FILL])), ['single_choice:AB']);
check('不是选择题的不碰', brief(settle('多项选择题', [{ questionType: 'fill_text', answer: 'ab' }])), ['fill_text:ab']);
const hs = [{ questions: [{ questionType: 'multi_choice', handwrittenAnswer: 'A / C', handwrittenUnclear: true }, { questionType: 'single_choice', handwrittenAnswer: 'A / C', handwrittenUnclear: true }] }];
adoptHandAnswers(hs, 'multi_choice');
check('多选题旁边手写了 A、C 两个都没划掉：就是 AC；单选题照旧看不出、不采用', hs[0].questions.map((q) => q.answer ?? null), ['AC', null]);
check('「B、A」和「AB」当同一个答案；大小写混着的词不当字母比', [looseSame('B、A', 'AB'), looseSame('AB', 'AC')], [true, false]);
check('模型写的题型名字：多选题、单选题、选择题', ['多选题', '不定项选择', '单选题', '选择题'].map((n) => resolveQuestionType(n, true, TYPES)?.code), ['multi_choice', 'multi_choice', 'single_choice', 'single_choice']);
const asked = splitPrompt({ subjectName: 'S', types: TYPES, sectionTypes: [], chunk: [{ pageNo: 1, text: 'x' }], prev: null });
check('拆题提示里说清了哪个是多选（没有多选题型的课不提）', [/multi_choice[^\n]*两个或更多/.test(asked), /两个或更多/.test(splitPrompt({ subjectName: 'S', types: [ONE], sectionTypes: [], chunk: [{ pageNo: 1, text: 'x' }], prev: null }))], [true, false]);
check('  还说了什么时候写多选：大题名写着、或者答案有几个字母', /「多选」[^\n]*几个字母的，题型写 multi_choice/.test(asked), true);
// 整条合并：模型一律写单选（偷懒的模型），大题名在后一批
const text = '二、多项选择题\n1. 下列属于水果的有\nA. 苹果  B. 桌子  C. 梨  D. 桃  E. 椅子\n答案：ACD';
const merged = assembleSplit([{ sections: [{ type: 't', title: '二、多项选择题', questions: [{ no: 1, questionType: 'single_choice', stem: '下列属于水果的有', options: null, answer: 'A、C、D', pageNo: 1 }] }], answerKey: [] }],
  [{ pageNo: 1, text, source: { kind: 'docx', filename: 'a.docx' } }], TYPES);
const mq1 = merged.sections[0].questions[0];
check('合并之后：多选、答案 ACD、五个选项都从原文找回来了', [mq1.questionType, mq1.answer, lettersOf(mq1.options).join('')], ['multi_choice', 'ACD', 'ABCDE']);

console.log('== 体检 ==');
const typeMap = Object.fromEntries(TYPES.map((t) => [t.code, t]));
const rules = (questionType, answer, options = ABCD, title = '选择题') => checkDraft({ sections: [{ type: 't', title, questions: [{ id: 'q1', no: 1, pageNo: 1, questionType, stem: 's', options, answer }] }] }, [], typeMap).map((i) => i.rule);
check('多选题五个选项、答案 ABE：不报', rules('multi_choice', 'ABE', ABCDE), []);
check('单选题答案有两个字母、多选题答案只有一个：都报', [rules('single_choice', 'AB'), rules('multi_choice', 'B')], [['answer'], ['answer']]);
check('不定项的大题里只有一个答案：不报', rules('multi_choice', 'B', ABCD, '不定项选择题'), []);
check('多选题只有三个选项：报选项不齐', rules('multi_choice', 'AB', ABCD.slice(0, 3)), ['options']);

console.log('== AI 出答案 ==');
const cq = (o) => ({ questionId: 'q', stem: 's', options: ABCDE, items: [], ...o });
check('多选题要全部字母，单选题照旧要一个', [shapeOf(cq({ many: true })).kind, shapeOf(cq({})).kind], ['CHOICES', 'CHOICE']);
const shaped = (choices) => { try { return shapeAnswer({ choices }, cq({ many: true }), { kind: 'CHOICES' }).answer; } catch (e) { return e.message.slice(0, 14) && 'bad'; } };
check('数组、一串字母都认，按字母排好；空的、照抄示例的「…」、选项里没有的字母不收', [shaped(['D', 'A']), shaped('B、A'), shaped([]), shaped(['…', '…']), shaped(['A', 'Z'])], ['AD', 'AB', 'bad', 'bad', 'bad']);
check('资料答案：多选题 "D、A" → AD；单选题 "AD" 不挑一个', [materialChoice(cq({ many: true, materialAnswer: 'D、A' })), materialChoice(cq({ materialAnswer: 'AD' })), materialChoice(cq({ materialAnswer: 'D' }))], ['AD', null, 'D']);

console.log('== 核答案的疑点：题型像是认错了 ==');
const rk = (o) => reviewRank({ question_type: 'single_choice', widget: 'choice', answer_shape: 'CHOICE_ONE', options: JSON.stringify(ABCD), answer_state: '待核', ...o }, o.answer ?? null, TYPES);
const several = rk({ answer: 'A', book_answer: 'A、B、D' });
check('单选题、资料答案 ABD → 提示换成多选、答案 ABD，排在前面', [several.hint?.code, several.hint?.answer, several.rank, several.reasons.some((r) => r.kind === 'type')], ['multi_choice', 'ABD', 1, true]);
check('资料答案就一个字母的单选题没有这条', rk({ answer: 'A', book_answer: 'A' }).hint ?? null, null);
check('多选题资料写「B、A」、现在是 AB：一样，不算疑点', rk({ question_type: 'multi_choice', answer_shape: 'CHOICE_MANY', answer: 'AB', book_answer: 'B、A', confidence: '高' }).reasons, []);

console.log('== 改题型：答案跟着换地方 ==');
const it = (kind, answer, i) => ({ item_ord: i, item_kind: kind, answer });
const plan = (o) => planTypeChange({ question: { question_id: 'q', subject_id: 7, stem: 's', ...o.question }, items: o.items || [], from: o.from, to: o.to });
const rowsOf = (p) => p.rows.map((r) => `${r.item_ord}:${r.item_kind}:${r.answer}`);
check('答案存在哪儿', [ONE, MANY, TERM, FILL, ESSAY].map(answerPlace), ['choice', 'choice', 'points', 'blanks', 'whole']);
check('单选 ↔ 多选：什么都不搬', [plan({ from: ONE, to: MANY, question: { answer: 'A' } }), plan({ from: MANY, to: ONE, question: { answer: 'AB' } })], [null, null]);
let p = plan({ from: ONE, to: TERM, question: { answer: 'A', options: JSON.stringify(ABCD) } });
check('选择题 → 名词解释：字母不当采分点，选项去掉', [p.place, p.answer, rowsOf(p), p.dropOptions], ['points', null, [], true]);
p = plan({ from: TERM, to: FILL, question: { stem: '甲＿＿乙＿＿' }, items: [it('SCORE_POINT', '一', 1), it('SCORE_POINT', '二', 2)] });
check('采分点 → 填空：题干两个空、两点文字，正好照填', rowsOf(p), ['1:BLANK:一', '2:BLANK:二']);
p = plan({ from: TERM, to: FILL, question: { stem: '甲＿＿乙' }, items: [it('SCORE_POINT', '一', 1), it('SCORE_POINT', '二', 2)] });
check('  空数和文字对不上：空着，不猜哪个填哪个', rowsOf(p), ['1:BLANK:null']);
p = plan({ from: FILL, to: TERM, items: [it('BLANK', '一', 1), it('BLANK', '', 2), it('BLANK', '三', 3)] });
check('填空 → 名词解释：有字的空变成采分点，重新编号', rowsOf(p), ['1:SCORE_POINT:一', '2:SCORE_POINT:三']);
p = plan({ from: ESSAY, to: TERM, question: { answer: '一整段' } });
check('一整段参考答案 → 一个采分点', [rowsOf(p), p.answer], [['1:SCORE_POINT:一整段'], null]);
p = plan({ from: null, to: ONE, items: [it('SCORE_POINT', '一', 1)] });
check('原来的题型已经从能力包里删掉了：按单元认出原来是采分点', [p.place, p.answer, p.rows.length], ['choice', null, 0]);
check('空数：连着的下划线算一个，没标的算一个', ['＿＿＿', '甲__乙＿＿丙', '没有', 'a_b'].map(blankCount), [1, 2, 1, 1]);

console.log('== 新开的课带着多选题型 ==');
const row = { type_code: 'single_choice', name: '单项选择', input_widget: 'choice', answer_shape: 'CHOICE_ONE', sort_order: 1 };
const wm = withMultiChoice([row, { ...row, type_code: 'essay', input_widget: 'textarea', answer_shape: 'LONG_TEXT', sort_order: 2 }]);
check('有单选没多选的，补在单选后面、后面的顺延一位', wm.map((r) => `${r.sort_order}:${r.type_code}:${r.answer_shape}`), ['1:single_choice:CHOICE_ONE', '2:multi_choice:CHOICE_MANY', '3:essay:LONG_TEXT']);
check('已经有多选的、没有单选的不加', [withMultiChoice(wm).length, withMultiChoice([wm[2]]).length], [3, 1]);

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
