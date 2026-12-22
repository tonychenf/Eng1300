#!/usr/bin/env node
// 测试用的假 AI 服务：模仿 OpenAI Chat Completions 协议。
//
// 沙箱的出站策略拦掉了真实的 AI 服务商，而 M5 的作文批改、错题分析、能力评估
// 都要走这条链路。用一个本地替身把链路跑通，同时还能按需制造"返回非法 JSON"
// 和"服务不可用"两种失败，验证 PRD §10.3 的降级行为。
//
// 路由：
//   /v1/chat/completions      正常返回
//   /bad/v1/chat/completions  返回非法 JSON（验证重试后标记待重试）
//   /fail/v1/chat/completions 返回 500
//   /wrongshape/v1/chat/completions  返回**合法 JSON 但形状不对**
//   /echo/v1/chat/completions  作文批改把提示里的 JSON 示例原样抄回来（CR-M11），别的照常回
//   /kpbad/v1/chat/completions 给上传的题出答案时，答案照常、考点给得不像样（照抄示例、占位名、不是数组）
//   /stats                     采分点批改调用的次数与最大并发（?reset=1 清零）
//   /v1/models                 模型清单（识别实测页取候选模型）
//
// 识别实测（改进阶段 2 第二期）：读图请求按**模型名**回，替身看不懂图：
//   stub-ocr:<页码>:<k>  回原书这一页的转写稿，前 k 个小写字母换成 #（编辑距离正好是 k）
//   stub-ocr-fail        回 400（服务商说不支持这个模型）
//   stub-ocr-free:<k>    回一段转写稿里没有的文字（别的学科的一页），第 2 行前 k 个字换成 #——测"对不上转写稿、
//                        只能对着图看、几个模型说法不一样的行标出来"那条路
//
// 采分点式主观题批改（生化名词解释、问答，2026-10-04）按**学生答案里的记号**决定怎么回，
// 好让一张卷里几道题各走一条路，而不是整次运行只能走一条：
//   【全对】全部答到   【全错】全部没答到（带理由）   【坏键】少一个采分点、多一个不存在的
//   【照抄】把提示里的 JSON 示例原样抄回来           【非对象】points 回成一句话
//   【单号】单号采分点答到、双号没答到   【超时】5 秒才回（测练习批改的时限）
//   没有记号：答案里原样出现了哪个采分点的话，哪个就算答到（照采分点写的全中、跑题的一个不中）
// 每次故意慢 300 毫秒，好让并发上限测得出来（瞬间返回的话永远只有一个在飞）。
//
// 最后那条是 N6b 加的，它测的东西和 /bad/ 不一样：/bad/ 是"解析不出来"，
// 而真实服务商更常见的失败是"回了一个像模像样的 JSON，字段数对不上题"。
// 前者会被 JSON.parse 挡住，后者只有形状校验挡得住——而形状校验没写对时，
// 表现是半个答案被写进库，看起来像"已经录过了"。
import http from 'node:http';
import { truthFor } from '../src/ocr-bench/evaluate.js';

import { FREE_PAGE } from './fixtures/ocr-free-page.mjs';   // stub-ocr-free 回的"别的学科的一页"

const PORT = Number(process.argv[2] || 8899);
const bodyHas = (raw, key) => { try { return Object.prototype.hasOwnProperty.call(JSON.parse(raw), key); } catch { return false; } };

// 采分点批改：从提示里读出采分点序号（JSON 示例的键）和学生答案，按记号回
const POINTS_MARK = '逐个判断学生答案有没有答到';
function replyPoints(promptText) {
  const JSON_MARK = '只输出这个 JSON：';
  const example = promptText.slice(promptText.lastIndexOf(JSON_MARK) + JSON_MARK.length).trim();
  const ords = Object.keys(JSON.parse(example).points);
  const answer = promptText.match(/学生答案：\n([\s\S]*?)\n\n采分点共/)?.[1] || '';
  // 采分点原文：提示里形如"1.（权重 2）……"的那几行
  const text = Object.fromEntries([...promptText.matchAll(/^(\d+)\.（[^）]*）(.*)$/gm)].map((m) => [m[1], m[2]]));
  if (answer.includes('【照抄】')) return example;
  if (answer.includes('【非对象】')) return JSON.stringify({ points: '基本都答到了' });
  const hitOf = (ord) => (answer.includes('【全对】') ? true
    : answer.includes('【全错】') ? false
      : answer.includes('【单号】') ? Number(ord) % 2 === 1
        : Boolean(text[ord]) && answer.includes(text[ord]));
  const points = {};
  for (const o of ords) {
    points[o] = { hit: hitOf(o), reason: hitOf(o) ? `替身：第 ${o} 点答到了` : `替身：第 ${o} 点没有提到` };
  }
  if (answer.includes('【坏键】')) { delete points[ords[0]]; points['99'] = { hit: true, reason: '多出来的' }; }
  return JSON.stringify({ points });
}
let pointsInflight = 0;
let pointsMaxInflight = 0;
let pointsCalls = 0;

function reply(promptText) {
  if (promptText.includes('批改这篇自考英语作文')) {
    return JSON.stringify({
      content: 5, language: 4, vocabulary: 4.5, coherence: 5, length: 6,
      comments: {
        content: '要点覆盖完整。', language: '有几处时态问题。',
        vocabulary: '用词尚可。', coherence: '结构清楚。', length: '字数达标。',
      },
      suggestions: ['注意一般现在时', '多用连接词', '结尾再点题'],
    });
  }
  if (promptText.includes('分析学生这道题做错的原因')) {
    return JSON.stringify({
      errorReason: '把细节题当成了主旨题，定位到了错误段落。',
      memoryPoint: '细节题先回原文找关键词，再比对选项。',
    });
  }
  if (promptText.includes('给出能力评估')) {
    return JSON.stringify({
      predictedLow: 62, predictedHigh: 71,
      levelDesc: '接近及格线，阅读稳定，完形和写作是短板。',
      weakPoints: ['词汇辨析', '逻辑关系判断'],
      suggestions: ['每天背 20 个高频词', '完形填空专项练一周', '作文套用固定结构'],
    });
  }
  if (promptText.includes('给学生讲解这道题')) {
    return JSON.stringify({ explanation: '本题考查细节定位，原文第二段明确提到了该信息。' });
  }
  // N6b：给上传进来的题生成候选答案。**数量从提示词里现读**，不写死——
  // 写死 6 的话，换一道 4 空的题就会被形状校验拒掉，而那正是这条链路要测的东西，
  // 分不清"校验起作用了"和"替身答错了"。
  //
  // N7c：答案和解析是同一次调用要的，所以替身也一起回。**只在提示词真的要了
  // explanation 时才回**——写死成总是回的话，"忘了在提示词里要解析"这个 bug
  // 就被替身盖住了，线上换成真模型才会发现一片空解析。
  const wantsExpl = promptText.includes('explanation');
  const EXPL = '替身解析：这里本该说清楚为什么选它，长度要够过下限。';
  // 2026-10-03：考点也是同一次调用要的（用户：考点由题库里的题产生）。和解析一样，
  // **只在提示词真的要了 knowledgePoints 时才回**。回两个：提示里列出的第一个已有考点
  // （照抄名字——验"复用已有的、不另起一个"），加一个固定的新名字（验"在本学科下新建、只建一次"）。
  const wantsKp = promptText.includes('knowledgePoints');
  const firstKnown = promptText.match(/本学科已有的考点[^：]*：([^、。]+)/)?.[1];
  const KPS = [...(firstKnown ? [firstKnown] : []), '替身新考点'];
  // 第三期 D：出答案时顺带回"把握"和"题面有问题"。题干里写【低把握】【题面坏】就照回，其余把握"高"、题面没问题
  const wantsFlags = promptText.includes('stemProblem');
  const flags = !wantsFlags ? {} : {
    confidence: promptText.includes('【低把握】') ? '低' : '高',
    stemProblem: promptText.includes('【题面坏】') ? '选项 C 和 D 一样，没有唯一正确答案' : null,
  };
  const withExpl = (o) => JSON.stringify({
    ...o,
    ...(wantsExpl ? { explanation: EXPL } : {}),
    ...(wantsKp ? { knowledgePoints: KPS } : {}),
    ...flags,
  });

  // 资料上带着答案的（导入时读出来的，2026-12）：像听话的模型一样照资料答——题干里写【不服】就故意选别的
  const material = promptText.match(/资料上给的答案是：「([^」]*)」/)?.[1] ?? null;
  if (promptText.includes('请给出正确选项')) {
    const m = promptText.match(/^\s*([A-Z])\s*[.、．]/m);
    if (material && !promptText.includes('【不服】')) return withExpl({ choice: material });
    if (material) return withExpl({ choice: material === 'A' ? 'B' : 'A' });
    return withExpl({ choice: m ? m[1] : 'A' });
  }
  // 多选题（2026-12-22）：有资料答案照资料答，【不服】时回头两个以外的；没有资料答案回前两个选项；【只选一个】回一个
  if (promptText.includes('把正确选项全部选出来')) {
    const all = [...promptText.matchAll(/^\s*([A-Z])\s*[.、．]/gm)].map((m) => m[1]);
    if (material && !promptText.includes('【不服】')) return withExpl({ choices: [...material.replace(/[^A-Z]/g, '')] });
    if (promptText.includes('【只选一个】')) return withExpl({ choices: all.slice(0, 1) });
    return withExpl({ choices: promptText.includes('【不服】') ? all.slice(-2) : all.slice(0, 2) });
  }
  if (promptText.includes('blanks 的长度必须正好是')) {
    const n = Number(promptText.match(/正好是\s*(\d+)/)?.[1] || 1);
    const parts = material ? material.split(/[；;]/).map((x) => x.trim()) : null;
    if (parts && parts.length === n) return withExpl({ blanks: parts });
    return withExpl({ blanks: Array.from({ length: n }, (_, i) => `替身第${i + 1}空`) });
  }
  if (promptText.includes('每条是一句可独立判定命中与否的要点')) {
    // 两种问法：已有采分点的题要"共 N 条"；还没有采分点的（上传的名词解释、问答，2026-10-07）
    // 要"A 到 B 条"、条数由模型定——替身回 A+1 条，落在范围里、又不贴着边
    const range = promptText.match(/(\d+)\s*到\s*(\d+)\s*条/);
    const n = range ? Number(range[1]) + 1 : Number(promptText.match(/共\s*(\d+)\s*条/)?.[1] || 1);
    return withExpl({ points: Array.from({ length: n }, (_, i) => `替身采分点${i + 1}`) });
  }
  if (promptText.includes('下面是一道简答题')) return withExpl({ answer: '替身参考答案' });

  // 连通性自测：后台"测试连接"发的探针，不属于任何一类功能
  if (promptText.includes('回复两个字')) return JSON.stringify({ ok: true });

  // 分发不到就明说。
  //
  // N3 把提示词搬进了数据库，模板措辞一改，上面这些固定短语就匹配不上。
  // 原来这里回落成 { ok: true }，于是 AI 调用"成功"、作文却判不出分，
  // 报错是一句 ai_bad_shape，看不出根因在替身这边——查了很久。
  // 这正是替身的结构性盲区：它照我们要的形状返回，所以本地怎么跑都像是对的。
  return JSON.stringify({
    stubCannotClassify: true,
    hint: '替身按提示词里的固定短语分发。改了模板措辞就分发不到，'
        + '表现为"调用成功但结果不对"。对照 migrations/0009_subject_pack.sql 里的模板。',
    promptHead: promptText.slice(0, 120),
  });
}

// 最近一次收到的提示词。N5b 要验一件替身平时验不了的事：喂给模型的题干里，
// ![fig1] 有没有真的被换成 [图：alt]（§6.4.6、G3）。这件事只有"模型那头收到了什么"
// 说得清——单测能证明替换函数对，证明不了调用方记得传 assets。
let lastPrompt = '';
// 一次 /ai/.../run 会并发发好几条（错题分析每题一条、作文批改一条），
// 只留最后一条的话，断言要看的那条很可能被别的盖掉。
const allPrompts = [];
// 读图模型因为带了 enable_thinking 被拒的次数（同一个模型拒过一次后，Worker 应该记住、不再带）
let thinkingRejects = 0;
// AI 拆题导入：每次识别调用按顺序记下标记（#alt 是第二遍），拆题调用次数
const importOcrCalls = [];
let splitCalls = 0;
// 拆题的故障模拟（2026-12，逐批拆题）：
//   splitMax=N   一次调用里的题（"数字. " 开头的行）超过 N 道就照真模型写到上限那样：回半截 JSON、finish_reason=length
//   flaky=K      接下来 K 次提示里带 STUBSPLITFLAKY 的拆题调用回 HTTP flakyStatus（默认 500；429 是限流）
//                flakyRetryAfter=S 时那几次回复带 Retry-After: S（服务商说多少秒以后再来）
//   splitDelay=MS 每次拆题调用等这么久才回（量同时在拆几批：splitMaxInflight）
//   dropOptions=1 照真模型（2026-12 用户的 Word 资料）把选择题的选项整个丢掉：options 一律回 null，题干、答案照常
// splitLog 记每次拆题调用拆的是哪几页、几道题、看没看到上一批的尾巴
let splitMax = 0;
let flakyLeft = 0;
let flakyStatus = 500;
let flakyRetryAfter = null;
let splitDelay = 0;
let splitInflight = 0;
let splitMaxInflight = 0;
let dropOptions = false;
const splitLog = [];
// 照转写稿的格式拆：每个【第 N 张照片】块里，"数字. 题干"起一道题，下面的 A) B) C) D) 是选项。
// 后一段标 continues: true（转写稿的选择题一组一直往下编号），由 Worker 并回去。
// Word / Excel 读出来的段（【第 N 段，来自…】，2026-12）同样拆，外加资料上的答案：
//   "答案：B" / "解析：…" 跟在题后 → 那道题的 answer / explanation；
//   "参考答案" 那一行之后的 "2. B"、"1-5 BCADB" → 顶层 answerKey（不拆成题）；
//   Excel 的 "第 N 行　题号：1；题干：…；A：…；答案：B" → 一行一道题。
// 问答题（【题型码】N. 题干）的答案里"数字. "开头的分点照偷懒的模型拆成单独的选择题，分点下面那几行丢掉（当选项没读出来）——
// 由 Worker 按原文的加粗、空行并回去（lib/import-essay.js）。行末的【加粗】原样抄进题干，由 Worker 去掉。
// "二、多项选择题" 单独一行 → 后面的题另起一部分、大题名照抄；题型照样写 single_choice（照偷懒的模型），由 Worker 按大题名和答案改。
function stubSplit(prompt) {
  const blocks = [...prompt.matchAll(/【第 (\d+) (?:张照片|段)[^】]*】\n([\s\S]*?)(?=\n\n【第 |$)/g)];
  let questions = [];
  const sections = [{ title: '单项选择题', questions }];
  const answerKey = [];
  let inKey = false;
  for (const [, pageNo, text] of blocks) {
    inKey = false;   // 答案表只管它所在的那一页 / 段
    for (const ln of text.split('\n')) {
      if (!ln.trim() || /^【工作表/.test(ln)) continue;
      if (/^参考答案/.test(ln.trim())) { inKey = true; continue; }
      const many = ln.trim().match(/^[一二三四五六七八九十]+、\s*(多项选择题|多选题)$/);
      if (many) { questions = []; sections.push({ title: many[1], questions }); continue; }
      if (inKey) {
        const range = ln.match(/^(\d+)\s*-\s*(\d+)\s+([A-Z]+)$/);
        if (range) { [...range[3]].forEach((a, i) => answerKey.push({ section: null, no: Number(range[1]) + i, answer: a, explanation: null, pageNo: Number(pageNo) })); continue; }
        const one = ln.match(/^(\d+)[.．、]\s*(\S+)$/);
        if (one) { answerKey.push({ section: '单项选择题', no: Number(one[1]), answer: one[2], explanation: null, pageNo: Number(pageNo) }); continue; }
      }
      const row = ln.match(/^第 \d+ 行\u3000(.*)$/);
      if (row) {
        const f = Object.fromEntries(row[1].split('；').map((kv) => { const i = kv.indexOf('：'); return [kv.slice(0, i), kv.slice(i + 1)]; }));
        questions.push({ no: Number(f['题号']) || null, questionType: 'single_choice', stem: f['题干'] || '',
          options: ['A', 'B', 'C', 'D'].filter((k) => f[k]).map((k) => `${k}. ${f[k]}`),
          answer: f['答案'] || null, explanation: f['解析'] || null, handwrittenAnswer: null, pageNo: Number(pageNo), doubt: null });
        continue;
      }
      const ans = ln.match(/^答案[:：]\s*(\S+)/);
      if (ans) { const q = questions[questions.length - 1]; if (q) q.answer = ans[1]; continue; }
      const ex = ln.match(/^解析[:：]\s*(.+)$/);
      if (ex) { const q = questions[questions.length - 1]; if (q) q.explanation = ex[1]; continue; }
      // 【题型码】1. 题干：不是选择题（翻译、简答），后面不像选项、答案的行都是它的参考答案（照真资料：题后整段、没写「答案」）
      const typed = ln.match(/^【([a-z_]+)】(\d+)\.\s+(.*)$/);
      if (typed) {
        questions.push({ no: Number(typed[2]), questionType: typed[1], stem: typed[3], options: null, answer: null, explanation: null,
          handwrittenAnswer: null, pageNo: Number(pageNo), doubt: null });
        continue;
      }
      const m = ln.match(/^(\d+)\.\s+(.*)$/);
      if (m) {
        const pic = m[2].includes('[图]');
        // 题号行末尾识别时标的【手写：…】：只照抄第一处进 handwrittenAnswer（划掉的「B（划掉）」也原样抄），
        // 题干里也不去掉——照一个偷懒的模型，由 Worker 收拾（validateSplit）
        const hw = m[2].match(/【手写：([^】]*)】/);
        questions.push({ no: Number(m[1]), questionType: 'single_choice', stem: m[2].replace(/\s*\[图\]/g, ''), options: [], answer: null, explanation: null,
          handwrittenAnswer: hw ? hw[1] : null, pageNo: Number(pageNo), doubt: pic ? '要看图' : null });
        continue;
      }
      const q = questions[questions.length - 1];
      if (!q) continue;
      if (q.questionType !== 'single_choice') { q.answer = q.answer ? `${q.answer}\n${ln}` : ln; continue; }
      for (const o of ln.matchAll(/([A-D])\)\s*(.+?)(?=\s{2,}[A-D]\)|$)/g)) q.options.push(`${o[1]}. ${o[2].trim()}`);
    }
  }
  if (dropOptions) for (const s of sections) for (const q of s.questions) q.options = null;
  return { sections: sections.filter((s, i) => !i || s.questions.length).map((s, i) => ({ type: '选择填空', title: s.title, passage: null, printedCount: null,
    continues: !i && prompt.includes('上一段最后一部分'), questions: s.questions })), answerKey };
}

const server = http.createServer((req, res) => {
  if (req.url === '/last-prompt') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ prompt: lastPrompt, prompts: allPrompts }));
    return;
  }
  if (req.url.startsWith('/stats')) {
    const q = new URL(req.url, 'http://x').searchParams;
    if (q.get('reset') === '1') {
      pointsMaxInflight = 0; pointsCalls = 0; thinkingRejects = 0; importOcrCalls.length = 0; splitCalls = 0;
      splitMax = 0; flakyLeft = 0; flakyStatus = 500; flakyRetryAfter = null; splitLog.length = 0;
      splitDelay = 0; splitMaxInflight = 0; dropOptions = false;
    }
    if (q.has('dropOptions')) dropOptions = q.get('dropOptions') === '1';
    if (q.has('splitMax')) splitMax = Number(q.get('splitMax'));
    if (q.has('flaky')) {
      flakyLeft = Number(q.get('flaky')); flakyStatus = Number(q.get('flakyStatus') || 500);
      flakyRetryAfter = q.get('flakyRetryAfter');
    }
    if (q.has('splitDelay')) { splitDelay = Number(q.get('splitDelay')); splitMaxInflight = 0; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pointsCalls, pointsMaxInflight, pointsInflight, thinkingRejects, importOcrCalls, splitCalls, splitLog, flakyLeft,
      splitMaxInflight }));
    return;
  }
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'Qwen/Qwen2.5-VL-72B-Instruct' }, { id: 'deepseek-ai/DeepSeek-OCR' }, { id: 'Qwen/Qwen3-8B' }] }));
    return;
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let ocr = null;
    let importImg = null;
    try {
      const b = JSON.parse(body);
      // AI 拆题导入（第三期）：模型名 stub-import*。替身看不懂图，测试把要回什么埋在"照片"的字节里：
      //   STUBPAGE:<转写稿页码>:<改掉的小写字母数>[:garble][:bad]
      //     garble → 第一遍在第 2 行插一个 □（体检命中、会再识别一遍；第二遍不插，两次不一致）
      //     bad    → 识别出的文字里带 STUBSPLITBAD，拆题那一步回一个形状不对的结果
      //     hand<题号><答案>[to<改成的>|and<另一个>] → 那道题的题号行末尾加「【手写：答案】」，照识别提示词的写法：
      //                    to：原来的划掉了「【手写：B（划掉）】【手写：A】」；and：两个都没划「【手写：B】【手写：C】」。
      //                    拆题时只抄第一处进 handwrittenAnswer（偷懒的模型），由 Worker 按原文读全
      //     note<题号>     → 那道题选项 A 后面加「【批注：生词意思】」（做题人的笔记），拆题时照抄进选项
      //   STUBFAIL → 这一页识别失败（500）
      const img = (b.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .find((x) => x.type === 'image_url')?.image_url?.url;
      if (img && String(b.model || '').startsWith('stub-import')) {
        const raw = Buffer.from(String(img).split(',')[1] || '', 'base64').toString('latin1');
        const prompt = (b.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((x) => x.type === 'text')?.text || '';
        importImg = { tag: raw.match(/STUB(?:PAGE:[\w:]+|ANS:[\w:@,-]+|FAIL)/)?.[0] || '', alt: prompt.includes('一行一行地抄') };
      }
      const hasImage = (b.messages || []).some((m) => Array.isArray(m.content) && m.content.some((x) => x.type === 'image_url'));
      if (hasImage && String(b.model || '').startsWith('stub-ocr')) ocr = String(b.model);
    } catch { /* 不是识别请求 */ }
    if (importImg) {
      if (bodyHas(body, 'enable_thinking')) {   // 读图模型不认这个参数（同 stub-ocr）
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 20015, message: 'current model does not support enable_thinking', data: null }));
        return;
      }
      importOcrCalls.push(importImg.tag + (importImg.alt ? '#alt' : ''));
      if (!importImg.tag || importImg.tag === 'STUBFAIL') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub import ocr failure' } }));
        return;
      }
      // 原书答案页（第三期 D）：STUBANS:<起>-<止>:<答案>[:<另一个答案>@<题号>,<题号>]
      if (importImg.tag.startsWith('STUBANS')) {
        const [, range, base, odd] = importImg.tag.split(':');
        const [from, to] = range.split('-').map(Number);
        const [oddAns, oddNos] = odd ? odd.split('@') : [null, ''];
        const oddSet = new Set(String(oddNos || '').split(',').filter(Boolean).map(Number));
        const answers = [];
        for (let n = from; n <= to; n++) answers.push({ no: n, answer: oddSet.has(n) ? oddAns : base });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ answers }) } }], usage: { prompt_tokens: 800, completion_tokens: 100 } }));
        return;
      }
      const [, page, k, ...flags] = importImg.tag.split(':');
      let text = truthFor(Number(page)).text || '（这一页没有转写稿）';
      let left = Number(k) || 0;
      text = text.replace(/[a-z]/g, (ch) => (left-- > 0 ? '#' : ch));
      const lines = text.split('\n');
      if (flags.includes('garble') && !importImg.alt) lines[1] = `□${lines[1]}`;
      if (flags.includes('bad')) lines.push('STUBSPLITBAD');
      // hand<题号><答案>：书上这道题旁边有手写答案（第三期 D：拆题时读出来，出完 AI 答案后拿去比）
      for (const f of flags) {
        const h = f.match(/^hand(\d+)([A-Z]+)(?:(to|and)([A-Z]+))?$/);
        const n = f.match(/^note(\d+)$/);
        const at = (no) => lines.findIndex((l) => l.startsWith(`${no}. `));
        if (h) {
          const mark = h[3] === 'to' ? `【手写：${h[2]}（划掉）】【手写：${h[4]}】`
            : h[3] === 'and' ? `【手写：${h[2]}】【手写：${h[4]}】` : `【手写：${h[2]}】`;
          if (at(h[1]) >= 0) lines[at(h[1])] += `  ${mark}`; else lines.push(mark);
        }
        if (n && at(n[1]) >= 0) lines[at(n[1]) + 1] = lines[at(n[1]) + 1].replace(/^(A\)\s*.+?)(\s{2,}B\))/, '$1 【批注：生词意思】$2');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `【页码】${page}\n${lines.join('\n')}` } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 } }));
      return;
    }
    if (ocr) {
      // 真实的读图模型（Qwen2.5-VL、DeepSeek-OCR 这类）不认 enable_thinking，带了就 400——
      // 2026-11-10 线上实测报的就是这个；以前替身不管这个参数，所以一直测不出来
      if (bodyHas(body, 'enable_thinking')) {
        thinkingRejects++;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 20015, message: 'current model does not support enable_thinking', data: null }));
        return;
      }
      if (ocr === 'stub-ocr-fail') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Model does not support image input' } }));
        return;
      }
      if (ocr.startsWith('stub-ocr-free')) {
        const lines = [...FREE_PAGE];
        let left = Number(ocr.split(':')[1]) || 0;
        lines[1] = [...lines[1]].map((ch) => (left-- > 0 ? '#' : ch)).join('');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: lines.join('\n') } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 } }));
        return;
      }
      const [, page, k] = ocr.split(':');
      let text = truthFor(Number(page)).text || '（这一页没有转写稿）';
      let left = Number(k) || 0;
      text = text.replace(/[a-z]/g, (ch) => (left-- > 0 ? '#' : ch));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `· ${page} ·\n${text}` } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 } }));
      return;
    }
    if (req.url.startsWith('/fail/')) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'stub failure' } }));
      return;
    }
    let promptText = '';
    try {
      const parsed = JSON.parse(body);
      promptText = (parsed.messages || []).map((m) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
      // 顺带校验强制参数：漏了它线上会有约 2/3 的空响应（PRD §10.0）
      if (parsed.enable_thinking !== false) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'enable_thinking 必须显式设为 false' } }));
        return;
      }
    } catch { /* 保持空 */ }
    lastPrompt = promptText;
    allPrompts.push(promptText);
    if (allPrompts.length > 50) allPrompts.shift();

    if (promptText.includes('拆成大题和题目')) {
      splitCalls++;
      const blocks = [...promptText.matchAll(/【第 (\d+) (?:张照片|段)[^】]*】\n([\s\S]*?)(?=\n\n【第 |$)/g)];
      const nQ = blocks.reduce((n, b) => n + b[2].split('\n').filter((l) => /^(?:【[a-z_]+】)?\d+\.\s/.test(l)).length, 0);
      splitLog.push({ pages: blocks.map((b) => Number(b[1])), questions: nQ, sawTail: promptText.includes('上一段最后几行是') });
      if (flakyLeft > 0 && promptText.includes('STUBSPLITFLAKY')) {
        flakyLeft--;
        res.writeHead(flakyStatus, { 'Content-Type': 'application/json', ...(flakyRetryAfter ? { 'Retry-After': flakyRetryAfter } : {}) });
        res.end(JSON.stringify({ code: flakyStatus, message: flakyStatus === 429 ? 'TPM limit reached' : 'stub flaky', data: null }));
        return;
      }
      let content = promptText.includes('STUBSPLITBAD') ? JSON.stringify({ foo: 1 }) : JSON.stringify(stubSplit(promptText));
      let finish = 'stop';
      if (splitMax && nQ > splitMax) { content = content.slice(0, Math.floor(content.length / 2)); finish = 'length'; }
      const reply = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: finish }], usage: { prompt_tokens: 2000, completion_tokens: finish === 'length' ? 8000 : 1000 } }));
      };
      if (!splitDelay) { reply(); return; }
      splitInflight++;
      splitMaxInflight = Math.max(splitMaxInflight, splitInflight);
      setTimeout(() => { splitInflight--; reply(); }, splitDelay);
      return;
    }
    if (promptText.includes(POINTS_MARK) && !req.url.startsWith('/bad/')) {
      pointsCalls++;
      pointsInflight++;
      pointsMaxInflight = Math.max(pointsMaxInflight, pointsInflight);
      // 【超时】：故意 5 秒才回，练习批改的时限（测试里由 PRACTICE_AI_TIMEOUT_MS 调短）到了就该中止
      const delay = promptText.includes('【超时】') ? 5000 : 300;
      setTimeout(() => {
        pointsInflight--;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: replyPoints(promptText) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }));
      }, delay);
      return;
    }

    let content;
    if (req.url.startsWith('/bad/')) {
      content = '这不是 JSON，故意的';
    } else if (req.url.startsWith('/echo/')) {
      // 模型把提示里的 JSON 示例原样抄回来（CR-M11）。作文批改的示例用 0 占位、评语留空，
      // 抄回来是一个形状完全合法的"0 分"——线上实测 #6 作文拿了 0 分，这是可能的原因之一。
      // 只对作文这么做，别的调用照常回：一次 AI 运行里只让作文这一处出事，看得清是谁拦住的。
      const MARK = '只输出这个 JSON：';
      content = promptText.includes('批改这篇自考英语作文') && promptText.includes(MARK)
        ? promptText.slice(promptText.lastIndexOf(MARK) + MARK.length).trim()
        : reply(promptText);
    } else if (req.url.startsWith('/kpbad/')) {
      // 答案照常，只让考点这一处出事：选择题回一个字符串（不是数组），别的题回照抄示例的"…"、
      // 占位名、空串、超长的名字。这些一个都不该收——收下的话会成为本学科的考点，出现在每道题的备选里。
      const o = JSON.parse(reply(promptText));
      o.knowledgePoints = promptText.includes('请给出正确选项')
        ? '替身考点（不是数组）'
        : ['…', '考点1', '知识点', '', 'x'.repeat(30)];
      content = JSON.stringify(o);
    } else if (req.url.startsWith('/wrongshape/')) {
      // 合法 JSON、字段名也对，就是数量不对（少给一项）。
      if (promptText.includes('请给出正确选项')) {
        // 选择题的"形状不对"另有一种：字段对、是个字母，但**不是这道题的选项**。
        // 真实模型偶尔会回一个题面里根本没有的字母，而它长得完全合法——
        // 只有"这个字母在不在本题选项里"那道校验拦得住。
        content = JSON.stringify({ choice: 'Z' });
      } else {
        const n = Number(promptText.match(/正好是\s*(\d+)/)?.[1]
          || promptText.match(/共\s*(\d+)\s*条/)?.[1] || 2);
        content = JSON.stringify(promptText.includes('blanks')
          ? { blanks: Array.from({ length: Math.max(0, n - 1) }, (_, i) => `少一个${i}`) }
          : { points: Array.from({ length: Math.max(0, n - 1) }, (_, i) => `少一个${i}`) });
      }
    } else {
      content = reply(promptText);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`AI 替身已启动: http://127.0.0.1:${PORT}`));
