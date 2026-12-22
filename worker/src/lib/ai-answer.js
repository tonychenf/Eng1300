// 给上传进来的题生成候选答案（§6.4.10 的"可选的 AI 辅助"）。
//
// **产出一律落 待核，永远不自动发布。** 这是 §6.4.10 的硬约束，也是蓝本
// docs/项目全档.md §9.3 那条教训的直接延伸：AI 返回结构不符时静默给了 0 分，
// 学生看到的是一个理直气壮的错误。答案是判分的基准，错一个答案会让所有做对的
// 学生被判错。
//
// **形状对不上就整道放弃，不写半个答案。** 一道 6 空的填空题，AI 只回了 4 个答案，
// 把前 4 个填进去、后 2 个留空，比整道留空危险得多——前者看起来像"已经录过了"。
import { chatJSON, mapLimit } from './ai.js';
import { INPUT_KINDS } from './question-items.js';
import { answerLetters, lettersOf, severalLetters } from './choice.js';

// 与错题分析同一个上限（study.js）。单次 3-4 秒 × 34 道，串行就是两分钟起，
// 而并发开太大会把供应商的速率限制打爆。
export const ANSWER_GEN_CONCURRENCY = 5;

const DEFAULT_SYSTEM =
  '你是一位学科教师。回答一律用简体中文，只输出 JSON，不要任何额外文字。';

/**
 * 答案要落到哪些得分单元上，按 ord 排好。
 * **写回时也用这一个函数**——形状是按它算的，写回按另一套顺序的话，
 * 答案会整体错位一格，而每一空都有值、看起来完全正常。
 */
export function targetItems(question) {
  const items = [...(question.items || [])].sort((a, b) => a.ord - b.ord);
  const inputs = items.filter((it) => INPUT_KINDS.includes(it.kind));
  return inputs.length ? inputs : items;
}

// 按采分点判分的题（名词解释、问答）还没有采分点时，让 AI 拆几条（2026-10-07）。
// 以前这类题要的是"一整段参考答案"：进了卷子，AI 批改按采分点判、一个采分点都没有，每次都失败。
export const POINTS_MIN = 2;
export const POINTS_MAX = 6;

/** 一道题要 AI 回什么形状，取决于它的题型与得分单元。 */
export function shapeOf(question) {
  const items = question.items || [];
  const targets = targetItems(question);
  if (targets.length && items.some((it) => INPUT_KINDS.includes(it.kind))) {
    return { kind: 'BLANKS', count: targets.length };
  }
  if (targets.length) return { kind: 'POINTS', count: targets.length };
  // 题型按采分点判、题上还没有采分点：条数让 AI 按题的分量定，拆出来的落库成新的采分点（newItems）
  if (question.wantPoints) return { kind: 'POINTS', count: 0, min: POINTS_MIN, max: POINTS_MAX };
  // 多选题（2026-12-22）：要全部正确选项。many 由调用方按题型声明的作答形态给
  if (question.options && question.options.length) return question.many ? { kind: 'CHOICES' } : { kind: 'CHOICE', count: 1 };
  // 既没有单元也没有选项：一句话的简答，要一个整体答案
  return { kind: 'TEXT', count: 1 };
}

// 解析（answer_explanation）和答案一起要，不另跑一轮：同一道题问两次，
// 第二次拿不到第一次的上下文，容易解释出另一个答案来；而且调用次数翻倍。
const EXPL_RULE =
  '同时给出解析，写进 explanation 字段：说清楚为什么是这个答案，' +
  '**面向做错的学生**，两到四句，不要复述题干。';

// 考点也一起要（用户 2026-10-03：考点由题库里的题产生），同样不另跑一轮。
// 提示里带上本学科已有的考点名，合适的就原样照抄——同一个知识点起两个名字，
// 备选里就会出现两个只差一个字的考点，练习按考点抽题时也会被拆成两份。
export const KP_MAX = 3;
const KP_NAME_MAX = 20;
function kpRule(kpNames) {
  const known = kpNames.length
    ? `本学科已有的考点（合适的就原样照抄名字，都不合适才起新名字）：${kpNames.join('、')}。`
    : '本学科还没有考点，按题意起名字。';
  return `另外给出这道题考查的考点，写进 knowledgePoints 字段：1 到 ${KP_MAX} 个，` +
    `每个是一个简短的名词短语（不超过 ${KP_NAME_MAX} 个字），不要写题型。` + known;
}

// 第三期 D（批量核答案）：拿不准的、题面本身有问题的排到核答案队列最前面（PRD P3-D2、P3-C3 的"做题反查"）。
// 示例里的 confidence 写成 "高|中|低"：原样抄回来就认不出、当没给，不会被当成"很有把握"。
const FLAG_RULE =
  '再给两项：confidence 写你对这个答案有多确定，只能是 高、中、低 之一；' +
  '题面本身有问题（题干不完整、选项不成立、没有正确选项、有两个都对的选项、没法作答）就把问题用一句话写进 stemProblem，没有问题写 null。';

/** 拿不准、题面有问题：读不懂的一律当没给（null），不当"高""没问题"。 */
export function shapeFlags(data) {
  const c = String(data?.confidence ?? '').trim();
  const sp = data?.stemProblem;
  const problem = typeof sp === 'string' && sp.trim().length >= 4 && !/^(null|无|没有|none|n\/a)$/i.test(sp.trim()) ? sp.trim().slice(0, 200) : null;
  return { confidence: ['高', '中', '低'].includes(c) ? c : null, stemProblem: problem };
}

// 资料上带着答案的题（导入时从 Word / Excel / 照片里读出来的，2026-12）：以资料为准，AI 只负责把它
// 落到这道题要的形状上（各空、采分点）、写解析和考点。资料答案明显错了也照写，只在 stemProblem 里说——
// 由人去判断，不让模型自己改掉资料。
const MATERIAL_RULE = {
  CHOICE: () => 'choice 写资料的那个字母',
  CHOICES: () => 'choices 写资料的那几个字母，一个不多、一个不少',
  BLANKS: (shape) => `按题干里空的先后，把资料答案分到 ${shape.count} 个空里，不要改字`,
  POINTS: () => '采分点只从资料答案里拆，不要另加资料里没有的内容',
  TEXT: () => 'answer 照抄资料答案',
};
function materialLines(question, shape) {
  if (!question.materialAnswer) return '';
  // 单选题、资料答案却是几个字母：两样必有一样不对，"照资料写"没法照。不提它，由核答案那一页点出来让人改题型
  if (shape.kind === 'CHOICE' && severalLetters(question.materialAnswer, question.options)) return '';
  const rule = (MATERIAL_RULE[shape.kind] || MATERIAL_RULE.TEXT)(shape);
  return `\n资料上给的答案是：「${question.materialAnswer}」。以资料答案为准：${rule}。` +
    '你认为资料答案错了，答案仍按资料写，在 stemProblem 里说明哪里不对。' +
    (question.materialExplanation ? `\n资料上的解析：「${question.materialExplanation}」（explanation 照它的意思写）。` : '');
}

/**
 * 资料答案对得上这道题的选项就返回字母（单选一个，多选按字母排好的一串 "ABD"），对不上返回 null（交给 AI 自己做）。
 * 单选题的资料答案有几个字母：这里不挑一个，交给 AI 先答、由核答案那一页点出来"更像多选题"。
 */
export function materialChoice(question) {
  const letters = answerLetters(question.materialAnswer, question.options);
  return letters && (question.many || letters.length === 1) ? letters.join('') : null;
}

function askFor(question, shape, kpNames = []) {
  const stem = (question.stem || '') + materialLines(question, shape);
  const opts = (question.options || []).join('\n');
  const KP = ',"knowledgePoints":["…"],"confidence":"高|中|低","stemProblem":null';
  const tail = EXPL_RULE + kpRule(kpNames) + FLAG_RULE;
  switch (shape.kind) {
    case 'CHOICE':
      return `下面是一道单项选择题，请给出正确选项。\n题干：${stem}\n选项：\n${opts}\n\n` +
        `只输出 JSON：{"choice":"A","explanation":"…"${KP}}，choice 必须是上面选项里出现过的那个字母。`
        + tail;
    case 'CHOICES':
      return `下面是一道多项选择题，正确选项有两个或更多，请把正确选项全部选出来，不要漏选、不要多选。\n题干：${stem}\n选项：\n${opts}\n\n` +
        // 示例里不写真字母：模型照抄示例的话，["A","C"] 就是一个形状完全合法的错答案
        `只输出 JSON：{"choices":["…","…"],"explanation":"…"${KP}}，choices 是全部正确选项的字母，只能用上面选项里出现过的。`
        + tail;
    case 'BLANKS':
      return `下面是一道填空题，题干里的 ＿ 表示要填的空，共 ${shape.count} 个。\n` +
        `题干：${stem}\n\n只输出 JSON：{"blanks":["第1空","第2空",...],"explanation":"…"${KP}}，` +
        `blanks 的长度必须正好是 ${shape.count}，顺序与题干里的空一致。每一项只写答案本身。`
        + tail;
    case 'POINTS':
      if (!shape.count) {
        return `下面是一道${question.typeName || '主观题'}，学生写一段话作答，评分按采分点命中计。\n题干：${stem}\n\n` +
          `只输出 JSON：{"points":["采分点1","采分点2",...],"explanation":"…"${KP}}，` +
          `${shape.min} 到 ${shape.max} 条（按这道题的分量定，名词解释一般 2 到 3 条，问答一般 4 到 6 条），` +
          '每条是一句可独立判定命中与否的要点，不要写成一整段话，也不要两条说同一件事。' + tail;
      }
      return `下面是一道主观题，评分按采分点命中计。\n题干：${stem}\n\n` +
        `只输出 JSON：{"points":["采分点1","采分点2",...],"explanation":"…"${KP}}，共 ${shape.count} 条，` +
        '每条是一句可独立判定命中与否的要点，不要写成一整段话。' + tail;
    default:
      return `下面是一道简答题。\n题干：${stem}\n\n` +
        `只输出 JSON：{"answer":"参考答案","explanation":"…"${KP}}。` + tail;
  }
}

/**
 * 解析是**可缺的**，答案不是。
 *
 * 判据还是那条：这次失败改变了用户要的那个结果吗。答案错了，全班做对的人被判错；
 * 解析没生成，学员少看一段话，题照样判得对。所以解析缺失不作废整道题——
 * 但要单独记账报出来，否则就成了"静默为空"，界面上看不出哪些题没有解析。
 */
function shapeExplanation(data) {
  const v = String(data?.explanation ?? '').trim();
  // 太短的基本是"因为答案是A"这类废话，当成没有，免得占着位置让人以为有解析了
  return v.length >= 8 ? v : '';
}

// 模型会照抄提示里的 JSON 示例（CLAUDE.md "替身的盲区"）：示例里写的是 ["…"]，原样抄回来
// 就是一个叫"…"的考点。"考点1""知识点"这类占位名同理。这些一律不收——收下的话，
// 它会作为本学科的新考点出现在每一道题的备选里。
const KP_PLACEHOLDER = /^(?:[.…。·・\-_*~\s]+|(?:考点|知识点)(?:名称?|名字)?\s*\d*|x+)$/i;

/**
 * 考点和解析一样是**可缺的**：没给、给的不像样，答案照样落库，这道题记进"没有考点"那一栏。
 * 回的是全路径（"蛋白质化学/肽与肽键"）时取最后一段——库里存的是最后一段。
 */
export function shapeKnowledgePoints(data) {
  const raw = data?.knowledgePoints;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const v of raw) {
    const s = String(v ?? '').split('/').pop().trim().replace(/\s+/g, ' ');
    if (s.length < 2 || s.length > KP_NAME_MAX || KP_PLACEHOLDER.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length === KP_MAX) break;
  }
  return out;
}

/** 把 AI 的返回对到题目的形状上。对不上就抛错——由调用方按题记账，不写半个答案。 */
export function shapeAnswer(data, question, shape) {
  const bad = (why) => {
    const e = new Error(`ai_bad_shape: ${question.questionId} ${why}`);
    e.code = 'ai_bad_shape';
    throw e;
  };
  if (shape.kind === 'CHOICE') {
    const v = String(data?.choice ?? '').trim().toUpperCase();
    if (!/^[A-Z]$/.test(v)) bad(`要一个选项字母，收到 ${JSON.stringify(data?.choice)}`);
    // 必须是这道题真有的选项。回一个 E 而题目只有 A-D，是明确的错答，不是"也许对"。
    const labels = lettersOf(question.options);
    if (labels.length && !labels.includes(v)) bad(`回了 ${v}，而这道题的选项是 ${labels.join('/')}`);
    return { answer: v, items: null, explanation: shapeExplanation(data), knowledgePoints: shapeKnowledgePoints(data) };
  }
  if (shape.kind === 'CHOICES') {
    // 数组是要的写法；写成一串 "ABD" 的也认（意思明白）
    const raw = Array.isArray(data?.choices) ? data.choices.join('、') : typeof data?.choices === 'string' ? data.choices : null;
    const letters = raw === null ? null : answerLetters(raw, question.options);
    if (!letters) bad(`要几个选项字母（选项是 ${lettersOf(question.options).join('/')}），收到 ${JSON.stringify(data?.choices ?? null).slice(0, 80)}`);
    return { answer: letters.join(''), items: null, explanation: shapeExplanation(data), knowledgePoints: shapeKnowledgePoints(data) };
  }
  if (shape.kind === 'BLANKS') {
    const arr = data?.blanks;
    if (!Array.isArray(arr)) bad(`要 blanks 数组，收到 ${typeof arr}`);
    if (arr.length !== shape.count) bad(`要 ${shape.count} 个空，收到 ${arr.length} 个`);
    const vals = arr.map((x) => String(x ?? '').trim());
    if (vals.some((x) => !x)) bad('有空的项');
    return { answer: null, items: vals, explanation: shapeExplanation(data), knowledgePoints: shapeKnowledgePoints(data) };
  }
  if (shape.kind === 'POINTS') {
    const arr = data?.points;
    if (!Array.isArray(arr)) bad(`要 points 数组，收到 ${typeof arr}`);
    if (shape.count && arr.length !== shape.count) bad(`要 ${shape.count} 个采分点，收到 ${arr.length} 个`);
    if (!shape.count && (arr.length < shape.min || arr.length > shape.max)) {
      bad(`要 ${shape.min} 到 ${shape.max} 个采分点，收到 ${arr.length} 个`);
    }
    const vals = arr.map((x) => String(x ?? '').trim());
    if (vals.some((x) => !x)) bad('有空的采分点');
    // 照抄示例（"采分点1""采分点2"）就是没拆：收下的话，这道题就按两句占位话判分
    if (vals.some((x) => /^采分点\s*\d*$/.test(x))) bad('采分点是示例里的占位名，没有真的拆');
    if (new Set(vals).size !== vals.length) bad('有两条一模一样的采分点');
    return {
      answer: null, items: vals, newItems: !shape.count,
      explanation: shapeExplanation(data), knowledgePoints: shapeKnowledgePoints(data),
    };
  }
  const v = String(data?.answer ?? '').trim();
  if (!v) bad('answer 是空的');
  return { answer: v, items: null, explanation: shapeExplanation(data), knowledgePoints: shapeKnowledgePoints(data) };
}

const isChoice = (shape) => shape.kind === 'CHOICE' || shape.kind === 'CHOICES';
/** 资料答案能原样落库的（选择题的字母、一句话的简答）；要按空、按采分点拆的回 null。 */
const materialAsIs = (q, shape) => (isChoice(shape) ? materialChoice(q) : shape.kind === 'TEXT' ? q.materialAnswer || null : null);

/**
 * 逐题生成候选答案。
 * 返回 { generated, failures }，**不抛错**：题面已经在库里了，
 * 生成不出来的题留在缺答案就好——这次失败没有改变调用方要的那个结果。
 */
export async function generateAnswers(env, { questions, subjectId, prompt, purpose = 'TEXT_PARSING', kpNames = [] }) {
  const failures = [];
  const generated = [];
  // 答案生成出来了、解析没有的题。单独一栏报出来，不混进 failures——
  // 混进去的话"这道题还要重跑"和"这道题只是少段解析"就分不开了。
  const withoutExplanation = [];
  // 考点同理：答案有了、考点没给出能用的，单独一栏
  const withoutKnowledgePoints = [];
  await mapLimit(questions, ANSWER_GEN_CONCURRENCY, async (q) => {
    const shape = shapeOf(q);
    try {
      const { data } = await chatJSON(env, {
        purpose,
        subjectId,
        feature: 'answer_generate',
        messages: [
          { role: 'system', content: prompt?.system_prompt || DEFAULT_SYSTEM },
          { role: 'user', content: askFor(q, shape, kpNames) },
        ],
      });
      const shaped = shapeAnswer(data, q, shape);
      const flags = shapeFlags(data);
      // 资料答案能原样用的不信模型的转述：直接用资料的。
      // 模型选的和资料不一样又没说为什么，把两个都写进"做题时发现的问题"，让人看
      let fromMaterial = false;
      const mat = materialAsIs(q, shape);
      // 多选题只选出一个：答案照收（"不定项"就可能只有一个），排到前面让人看
      if (shape.kind === 'CHOICES' && !mat && shaped.answer.length === 1 && !flags.stemProblem) {
        flags.stemProblem = `这是多选题，AI 只选出了一个（${shaped.answer}），看看是不是漏选、或者其实是单选题`;
      }
      if (mat) {
        if (isChoice(shape) && shaped.answer !== mat && !flags.stemProblem) {
          flags.stemProblem = `AI 做这道题选的是 ${shaped.answer}，资料答案是 ${mat}，请确认资料答案对不对`;
        }
        shaped.answer = mat;
        fromMaterial = true;
      }
      if (!shaped.explanation) withoutExplanation.push({ questionId: q.questionId, ord: q.ord });
      if (!shaped.knowledgePoints.length) withoutKnowledgePoints.push({ questionId: q.questionId, ord: q.ord });
      generated.push({ questionId: q.questionId, shape: shape.kind, ...shaped, flags, fromMaterial });
    } catch (e) {
      // AI 没出来，但资料上的答案能原样用（选择题字母、简答）：答案照样落库（待核），只是没有 AI 写的解析和考点
      const mat = materialAsIs(q, shape);
      if (mat) {
        withoutExplanation.push({ questionId: q.questionId, ord: q.ord });
        withoutKnowledgePoints.push({ questionId: q.questionId, ord: q.ord });
        generated.push({ questionId: q.questionId, shape: shape.kind, answer: mat, items: null, explanation: '', knowledgePoints: [],
          flags: { confidence: null, stemProblem: null }, fromMaterial: true, aiFailed: e.code || 'ai_failed' });
        return;
      }
      failures.push({ questionId: q.questionId, ord: q.ord, reason: e.code || 'ai_failed',
        message: String(e.message || e).slice(0, 200) });
    }
  });
  return { generated, failures, withoutExplanation, withoutKnowledgePoints };
}
