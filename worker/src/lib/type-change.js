// 改题型（2026-12-22，用户："有可能是因为你的题型有问题……如果要进一步修改题型的话，可以进入校对页"）。
//
// 题型一换，答案存在哪儿也跟着换：选择题在 questions.answer（选项字母），填空、拼写在一个个空（question_items 的 BLANK），
// 名词解释、问答在采分点（SCORE_POINT），作文只有一段参考答案。只改 question_type 那一列的话，答案留在旧地方——
// 页面上看着没变，判分器一道都判不了。所以这里把答案搬到新题型要的地方，搬不了的（选项字母当采分点没有意义）清掉、
// 交给人填或者让 AI 重新出。
//
// 纯函数，只算"改完是什么样"；写库和限制（学员做过的题不许换答案结构）在 routes/admin-bank.js。
import { INPUT_KINDS, JUDGE_KINDS } from './item-kinds.js';

/** 这种题型的答案存在哪儿：choice 选项字母 / points 采分点 / whole 一段参考答案 / blanks 逐空 */
export function answerPlace(type) {
  if (!type) return null;
  if (type.widget === 'choice') return 'choice';
  if (type.gradingStrategy === 'AI_SCORE_POINTS') return 'points';
  if (type.gradingStrategy === 'AI_DIMENSION') return 'whole';
  return 'blanks';
}

/** 题干里有几个空（连着的下划线算一个）；一个都没标的算一个。 */
export const blankCount = (stem) => Math.min(20, Math.max(1, (String(stem ?? '').match(/＿+|_{2,}/g) || []).length));

/**
 * @param question 库里那一行；stem / options 传改完之后的
 * @param items    现有的得分单元（库里的行）
 * @param from, to 能力包里的题型（from 可能是 null：旧题型已经从能力包里删掉了）
 * @returns null（答案还在老地方，单元不动）或者
 *   { place, answer, rows: [新的单元行], dropOptions }
 */
export function planTypeChange({ question, items, from, to }) {
  const was = answerPlace(from) || (items.some((r) => JUDGE_KINDS.includes(r.item_kind)) ? 'points'
    : items.some((r) => INPUT_KINDS.includes(r.item_kind)) ? 'blanks' : question.options ? 'choice' : 'whole');
  const place = answerPlace(to);
  if (was === place) return null;
  // 旧答案里有意义的文字：各空、各采分点，或者那一段参考答案。选择题的字母换了题型就没有意义了
  const texts = was === 'choice' ? []
    : (items.length ? items.map((r) => r.answer) : [question.answer]).map((x) => String(x ?? '').trim()).filter(Boolean);
  const row = (kind, answer, i) => ({
    question_id: question.question_id, item_ord: i + 1, subject_id: question.subject_id, item_kind: kind,
    grading_strategy: null, group_key: null, answer, alt_answers: null, weight: 1, params: null,
  });
  if (place === 'choice') return { place, answer: null, rows: [], dropOptions: false };
  if (place === 'points') return { place, answer: null, rows: texts.map((t, i) => row('SCORE_POINT', t, i)), dropOptions: true };
  if (place === 'whole') return { place, answer: texts.join('\n') || null, rows: [], dropOptions: true };
  // 逐空：空数按题干；旧的几段文字正好和空数一样多才照填，对不上就留空（填错位比空着糟）
  const n = blankCount(question.stem);
  return {
    place, answer: null, dropOptions: true,
    rows: Array.from({ length: n }, (_, i) => row('BLANK', texts.length === n ? texts[i] : null, i)),
  };
}
