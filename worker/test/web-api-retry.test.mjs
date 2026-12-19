// 前端请求（web/src/api.js）：网络断了、网关 502/503/504 时幂等请求自动重发，报错说人话（2026-12，用户：
// "有的时候保存 Failed to fetch"）；出答案一批一批调到完（web/src/lib/ai-answers.js）。纯 node：假 fetch、假 localStorage。
globalThis.window = globalThis.window || { dispatchEvent: () => {} };
globalThis.localStorage = { getItem: () => 'tok', setItem: () => {}, removeItem: () => {} };
globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(type) { this.type = type; } };

const { api, get, post, patch, postIdempotent, apiTiming, NetworkError, ApiError } = await import('../../web/src/api.js');
const { generateAllAnswers } = await import('../../web/src/lib/ai-answers.js');
apiTiming.delays = [1, 1, 1];

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${desc}${ok ? '' : `\n       期望 ${JSON.stringify(want)}\n       实际 ${JSON.stringify(got)}`}`);
};

const netDown = () => { throw new TypeError('Failed to fetch'); };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
const html = (status) => new Response(`<html><body>${status} Bad Gateway</body></html>`, { status, headers: { 'Content-Type': 'text/html' } });
function script(replies) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init?.method || 'GET', body: init?.body });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    return r();
  };
  return calls;
}
async function outcome(fn) {
  try { return { ok: await fn() }; } catch (e) {
    return { name: e.constructor.name, code: e.code ?? null, status: e.status ?? null, message: e.message };
  }
}

console.log('== 网络断了：幂等的自动重发 ==');
{
  const calls = script([netDown, netDown, () => json({ ok: true })]);
  const r = await outcome(() => patch('/x', { a: 1 }));
  check('PATCH（保存）断两次、第三次通了 → 成功，一共发 3 次、每次带着同样的内容', [r.ok, calls.length, calls.every((c) => c.body === '{"a":1}')], [{ ok: true }, 3, true]);
}
{
  const calls = script([netDown]);
  const r = await outcome(() => patch('/x', { a: 1 }));
  check('一直断 → 发 1 + 3 次，报 NetworkError（code network、status 0），说清重试过、内容还在',
    [calls.length, r.name, r.code, r.status, /自动重试了 3 次/.test(r.message), /填的内容还在/.test(r.message), /Failed to fetch/.test(r.message)],
    [4, 'NetworkError', 'network', 0, true, true, false]);
}
{
  const calls = script([netDown, () => json({ ok: true })]);
  const r = await outcome(() => post('/jobs', {}));
  check('POST（建任务、入库）不自动重发：发 1 次，说"不知道有没有到服务器，先刷新看看"',
    [calls.length, r.code, /不知道有没有到服务器/.test(r.message), /刷新/.test(r.message)], [1, 'network', true, true]);
}
{
  const calls = script([netDown, () => json({ ok: true })]);
  const r = await outcome(() => postIdempotent('/issues/resolve', { ids: [1] }));
  check('标成幂等的 POST（标记"没问题"）照样重发', [r.ok, calls.length], [{ ok: true }, 2]);
}
{
  const calls = script([netDown, netDown, () => json({ n: 1 })]);
  const r = await outcome(() => get('/jobs/1'));
  check('GET（刷新进度）也重发', [r.ok, calls.length], [{ n: 1 }, 3]);
}
{
  script([() => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }]);
  const r = await outcome(() => get('/x'));
  check('主动取消的（AbortError）原样抛、不重发、不包成网络错误', [r.name, r.message], ['Error', 'aborted']);
}

console.log('== 网关错误（反向代理、Cloudflare 一时没响应） ==');
{
  const calls = script([() => html(502), () => json({ ok: 1 })]);
  const r = await outcome(() => get('/x'));
  check('GET 遇到 502 的 HTML 页 → 重发一次就好了', [r.ok, calls.length], [{ ok: 1 }, 2]);
}
{
  const calls = script([() => html(504)]);
  const r = await outcome(() => patch('/x', {}));
  check('一直 504 → 发 4 次，报"服务器暂时没响应（504），自动重试了 3 次"，不把一页 HTML 当报错原文',
    [calls.length, r.code, r.status, /服务器暂时没响应（504）/.test(r.message), /自动重试了 3 次/.test(r.message), /<html>/.test(r.message)],
    [4, 'gateway', 504, true, true, false]);
}
{
  const calls = script([() => html(502), () => json({ ok: 1 })]);
  const r = await outcome(() => post('/x', {}));
  check('POST 遇到 502：不重发，同样说人话', [calls.length, r.code, /服务器暂时没响应（502）/.test(r.message), /重试/.test(r.message)], [1, 'gateway', true, false]);
}
{
  const calls = script([() => json({ error: 'ai_not_configured', message: '还没配 AI' }, 503), () => json({ ok: 1 })]);
  const r = await outcome(() => get('/x'));
  check('我们自己接口回的 503（带 JSON 的错误）不当网关错误：不重发，原样报', [calls.length, r.name, r.code, r.message], [1, 'ApiError', 'ai_not_configured', '还没配 AI']);
}
{
  const calls = script([() => json({ error: 'not_failed', message: '状态刚变过' }, 409)]);
  const r = await outcome(() => patch('/x', {}));
  check('4xx 不重发', [calls.length, r.status, r.message], [1, 409, '状态刚变过']);
}
check('NetworkError 是 ApiError 的一种（调用方 catch 里照样读 message）', new NetworkError({ retried: 0, method: 'GET' }) instanceof ApiError, true);

console.log('== 出答案一批一批调到完 ==');
{
  // 45 道缺答案：服务端一批 20 道，回 next / remaining
  const pages = [
    { generated: 18, attempted: 20, remaining: 25, next: { afterOrd: 20, afterId: 'q20' }, failures: [{ questionId: 'q3', ord: 3 }], withoutExplanation: [], withoutKnowledgePoints: [{ questionId: 'q1' }],
      withMaterialAnswer: 5, withNewPoints: 1, withKnowledgePoints: 17, newKnowledgePoints: ['甲'], purpose: 'TEXT_PARSING', mediaKind: 'text', ok: true },
    { generated: 20, attempted: 20, remaining: 5, next: { afterOrd: 40, afterId: 'q 40&x' }, failures: [], withoutExplanation: [{ questionId: 'q22' }], withoutKnowledgePoints: [],
      withMaterialAnswer: 0, withNewPoints: 0, withKnowledgePoints: 20, newKnowledgePoints: ['甲', '乙'], ok: true },
    { generated: 4, attempted: 5, remaining: 0, next: null, failures: [{ questionId: 'q44', ord: 44 }], withoutExplanation: [], withoutKnowledgePoints: [],
      withMaterialAnswer: 2, withNewPoints: 0, withKnowledgePoints: 4, newKnowledgePoints: [], ok: true },
  ];
  const calls = script(pages.map((p) => () => json(p)));
  const seen = [];
  const a = await generateAllAnswers('ex 1', { onProgress: (p) => seen.push(`${p.attempted}/${p.remaining}`) });
  check('调 3 次：第一次不带游标，后面带上一批的 next（编码过）', calls.map((c) => c.url),
    ['/api/admin/bank/exams/ex%201/ai-answers', '/api/admin/bank/exams/ex%201/ai-answers?afterOrd=20&afterId=q20', '/api/admin/bank/exams/ex%201/ai-answers?afterOrd=40&afterId=q%2040%26x']);
  check('合起来：生成 42 / 45 道、2 道失败、按资料 7 道、考点 41 道、新考点去重', [a.generated, a.attempted, a.failures.map((f) => f.ord), a.withMaterialAnswer, a.withKnowledgePoints, a.newKnowledgePoints, a.withoutExplanation.length, a.withoutKnowledgePoints.length, a.purpose],
    [42, 45, [3, 44], 7, 41, ['甲', '乙'], 1, 1, 'TEXT_PARSING']);
  check('每批报一次进度（已做 / 还剩）', seen, ['20/25', '40/5', '45/0']);
}
{
  script([() => json({ generated: 1, attempted: 1, remaining: 3, next: { afterOrd: 1, afterId: 'a' }, failures: [], withKnowledgePoints: null, newKnowledgePoints: null, knowledgePointsFailed: '写不进去' }),
    () => json({ generated: 3, attempted: 3, remaining: 0, next: null, failures: [], withKnowledgePoints: 3, newKnowledgePoints: ['丙'] })]);
  const a = await generateAllAnswers('e');
  check('有一批考点存失败了：带上考点几道是"不知道"（null），不加成一个数；失败原因留着', [a.withKnowledgePoints, a.newKnowledgePoints, a.knowledgePointsFailed], [null, null, '写不进去']);
}
{
  const calls = script([() => json({ generated: 20, attempted: 20, remaining: 10, next: { afterOrd: 20, afterId: 'q20' }, failures: [] }), netDown]);
  const a = await generateAllAnswers('e').catch((e) => ({ threw: e.message }));
  check('第二批网络一直断：停下，把第一批出了的报出来（interrupted 写原因、还剩几道），不当成整步失败',
    [a.generated, a.remaining, /网络没连上/.test(a.interrupted || ''), calls.length], [20, 10, true, 1 + 4]);
}
{
  script([() => json({ error: 'ai_not_configured', message: '还没配' }, 422)]);
  const r = await outcome(() => generateAllAnswers('e'));
  check('第一批就没成：抛出去（调用方说"这一步没跑成"）', [r.status, r.message], [422, '还没配']);
}
{
  const calls = script([netDown, () => json({ generated: 2, attempted: 2, remaining: 0, next: null, failures: [] })]);
  const a = await generateAllAnswers('e');
  check('出答案的请求网络断了也重发（重发只出还缺答案的，出过的不会再出）', [a.generated, calls.length, calls[0].method], [2, 2, 'POST']);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
