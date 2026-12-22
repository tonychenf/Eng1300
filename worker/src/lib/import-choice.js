// 拆题草稿里的选择题：答案规整成字母、定下是单选还是多选。单独一个文件是因为导入核对页也用它
// （算"有几道题型和资料对不上"），不能把拆题那一整套（调 AI 的）带进浏览器。
import { answerLetters, choiceTypes, saysMany, saysOne } from './choice.js';

/** 记一处疑点，核对页上让人看。 */
export const addDoubt = (q, text) => { q.doubt = q.doubt ? `${q.doubt}；${text}` : text; };

/**
 * 选择题的答案规整成字母（"（B）""B." → "B"，"A、B、D" → "ABD"），并定下是单选还是多选（2026-12-22）。
 * 拆题的模型常把多选题也写成单选；看得准的线索按先后是：
 *   资料给的答案是几个选项字母 → 只能是多选（大题名却写着单选的，照样按多选放、记一处疑点让人看）；
 *   大题名、题目旁边写着「多选」「多项选择」「不定项」 → 多选；
 *   模型写了多选，可是答案只有一个字母、或者大题名写着单选，哪里也没说是多选 → 单选。
 * 本学科没有多选题型的不改题型（体检会报出来）。跑几遍结果一样。
 */
export function settleChoiceTypes(sections, types) {
  const { one, many } = choiceTypes(types);
  const codes = new Set(types.filter((t) => t.widget === 'choice').map((t) => t.code));
  for (const s of sections) {
    // 大题名写的为准；大题类别（type）是模型从已有的名字里挑的，大题名没说才看它
    const label = [s.title, s.type].find((x) => saysMany(x) || saysOne(x)) || '';
    const many0 = saysMany(label) && !saysOne(label);
    const one0 = saysOne(label) && !saysMany(label);
    for (const q of s.questions) {
      if (!codes.has(q.questionType)) continue;
      const raw = q.answer ? answerLetters(q.answer) : null;
      // 一个字母的照收（不在选项里由体检报）；几个字母的得都是选项里的，不然可能是一个词
      const letters = raw && (raw.length === 1 || answerLetters(q.answer, q.options?.length ? q.options : EIGHT)) ? raw : null;
      if (letters) q.answer = letters.join('');
      if (!one || !many) continue;
      const several = letters?.length > 1;
      const marked = many0 || STEM_MANY.test(q.stem || '');
      if (several || marked) q.questionType = many.code;
      else if (q.questionType === many.code && (letters || one0)) q.questionType = one.code;
      if (several && one0) {
        const text = `大题名是「${label}」，资料上的答案却是 ${q.answer}，先按「${many.name}」放`;
        if (!q.doubt?.includes(text)) addDoubt(q, text);
      }
    }
  }
}
const EIGHT = 'ABCDEFGH'.split('').map((l) => `${l}.`);
// 题干里标着的「（多选）」「【多选题】」
const STEM_MANY = /[(（[【]\s*(?:多选|多项选择|不定项(?:选择)?)题?\s*[)）\]】]/;
