// 服务商限流、过载（429、503）时当场等一会儿再发（lib/ai.js 的 chat），拆题按"忙"往后排、不算重试次数
//（lib/import-split.js 的 splitFailure / busyBackoffSec）。2026-12，用户："有的时候会说请求次数太多，被限流了"。
// 纯 node：假 fetch、假 DB（只数记了几笔用量）。
import { chat, retryAfterMs } from '../src/lib/ai.js';
import { splitFailure, busyBackoffSec, SPLIT_MAX_BUSY } from '../src/lib/import-split.js';

let pass = 0, fail = 0;
const check = (desc, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${desc}${ok ? '' : `\n       期望 ${JSON.stringify(want)}\n       实际 ${JSON.stringify(got)}`}`);
};

// 假 DB：记下每笔用量（ai_usage_logs 的 INSERT 带着 success 那一列）
function fakeDb() {
  const logs = [];
  return {
    logs,
    prepare: (sql) => ({ bind: (...args) => ({ sql, args }) }),
    batch: async (stmts) => {
      for (const s of stmts) if (/INSERT INTO ai_usage_logs/.test(s.sql)) logs.push(s);
      return [];
    },
  };
}
const settings = { base_url: 'http://fake', model: 'm', apiKey: 'k' };
const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
const busy = (status, headers = {}, body = JSON.stringify({ code: status, message: 'TPM limit reached' })) => new Response(body, { status, headers });

// 按顺序回一串回复，记下发了几次、各次之间隔了多久
function script(replies) {
  const calls = [];
  const fn = async () => {
    calls.push(Date.now());
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    return typeof r === 'function' ? r() : r;
  };
  fn.calls = calls;
  return fn;
}
async function run(replies, { delays = '5,5', timeoutMs } = {}) {
  const realFetch = globalThis.fetch;
  const f = script(replies);
  globalThis.fetch = f;
  const db = fakeDb();
  const env = { DB: db, AI_RETRY_DELAYS_MS: delays };
  try {
    const r = await chat(env, { purpose: 'TEXT_PARSING', feature: 't', settings, messages: [{ role: 'user', content: 'x' }], timeoutMs });
    return { result: r.content, sends: f.calls.length, logs: db.logs.length, calls: f.calls };
  } catch (e) {
    return { error: `${e.code}/${e.status ?? ''}`, retryAfterMs: e.retryAfterMs ?? null, sends: f.calls.length, logs: db.logs.length, calls: f.calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const pick = (r, ...keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));

console.log('== 限流、过载：当场等一会儿再发 ==');
check('429 两次后好了 → 成功，一共发 3 次，只记 1 笔用量（被拒的不记）',
  pick(await run([() => busy(429), () => busy(429), ok]), 'result', 'sends', 'logs'), { result: '好', sends: 3, logs: 1 });
check('503 一次后好了 → 成功，发 2 次',
  pick(await run([() => busy(503), ok]), 'result', 'sends'), { result: '好', sends: 2 });
check('一直 429 → 等满两回还不行就报限流（ai_error/429），发 3 次、记 1 笔失败',
  pick(await run([() => busy(429)]), 'error', 'sends', 'logs'), { error: 'ai_error/429', sends: 3, logs: 1 });
check('500、400 不当场重发（不是"忙"）',
  [pick(await run([() => busy(500), ok]), 'error', 'sends'), pick(await run([() => busy(400), ok]), 'error', 'sends')],
  [{ error: 'ai_error/500', sends: 1 }, { error: 'ai_error/400', sends: 1 }]);
check('忙的时候回的不是 JSON（网关一页 HTML）：照样认成 503 再试，不报成"连不上"',
  pick(await run([() => busy(503, {}, '<html>503 Service Temporarily Unavailable</html>'), ok]), 'result', 'sends'), { result: '好', sends: 2 });
check('一直回 HTML 的 503：报 ai_error/503（状态码没丢）',
  pick(await run([() => busy(503, {}, '<html>busy</html>')]), 'error', 'sends'), { error: 'ai_error/503', sends: 3 });
{
  const r = await run([() => busy(429, { 'Retry-After': '0.2' }), ok], { delays: '5' });
  check('带 Retry-After: 0.2 → 至少等 200 毫秒才重发', [r.result, r.sends, r.calls[1] - r.calls[0] >= 190], ['好', 2, true]);
}
check('Retry-After 要等 120 秒（超过 30 秒）：不当场等，直接报回去、带上要等多久',
  pick(await run([() => busy(429, { 'Retry-After': '120' }), ok]), 'error', 'sends', 'retryAfterMs'), { error: 'ai_error/429', sends: 1, retryAfterMs: 120000 });
check('设了时限（练习批改，学员在等）、等完会超时：不等，直接报限流',
  pick(await run([() => busy(429), ok], { delays: '5000', timeoutMs: 1000 }), 'error', 'sends'), { error: 'ai_error/429', sends: 1 });
check('AI_RETRY_DELAYS_MS 给 "1"：只重试一回（第二回还忙就报限流）',
  [pick(await run([() => busy(429), ok], { delays: '1' }), 'result', 'sends'), pick(await run([() => busy(429), () => busy(429), ok], { delays: '1' }), 'error', 'sends')],
  [{ result: '好', sends: 2 }, { error: 'ai_error/429', sends: 2 }]);

console.log('== Retry-After 的两种写法 ==');
check('秒数、小数秒、HTTP 日期、读不懂、没有',
  [retryAfterMs('3'), retryAfterMs('1.5'), retryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', Date.parse('Thu, 01 Jan 2026 00:00:00 GMT')), retryAfterMs('soon'), retryAfterMs(null), retryAfterMs('')],
  [3000, 1500, 10000, null, null, null]);

console.log('== 拆题：限流、过载算"忙"，往后排 ==');
const sf = splitFailure;
check('429、503 是忙；500、400、超时、连不上不是',
  [sf({ code: 'ai_error', status: 429 }).busy, sf({ code: 'ai_error', status: 503 }).busy, sf({ code: 'ai_error', status: 500 }).busy,
    sf({ code: 'ai_error', status: 400 }).busy, sf({ code: 'ai_timeout' }).busy, sf({ code: 'ai_unavailable' }).busy],
  [true, true, false, false, false, false]);
check('503 的原因说"忙不过来"，带上服务商的话',
  sf({ code: 'ai_error', status: 503, detail: { message: 'Model service overloaded' } }).reason, 'AI 服务商那边忙不过来（HTTP 503：Model service overloaded）');
check('往后排：第 1、2、3、4、5 回 1、2、4、8、15 分钟，再往后都是 15 分钟',
  [1, 2, 3, 4, 5, 6, 9].map((n) => busyBackoffSec(n)), [60, 120, 240, 480, 900, 900, 900]);
check('服务商说的 Retry-After 更久就按它（不早于它）；更短就按自己的',
  [busyBackoffSec(1, 300000), busyBackoffSec(1, 10000), busyBackoffSec(2, 90500)], [300, 60, 120]);
{
  const totalMin = Array.from({ length: SPLIT_MAX_BUSY - 1 }, (_, i) => busyBackoffSec(i + 1)).reduce((a, b) => a + b, 0) / 60;
  check(`被拒满 SPLIT_MAX_BUSY 回才记失败，之前一共等 20–40 分钟（不是几分钟就放弃，也不是没完没了）：${totalMin} 分钟`,
    totalMin >= 20 && totalMin <= 40, true);
}

console.log(`\n== 小结: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
