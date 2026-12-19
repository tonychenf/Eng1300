// AI 调用封装（PRD §10）。
//
// 关键约束（实测得出，见 PRD §10.0）：Qwen3-8B 是推理模型，不显式关闭思考模式时
// 约 2/3 的结构化请求会把 token 全部消耗在内部推理上、返回空对象，延迟也从 3 秒
// 涨到 15 秒以上。因此这里对所有教学类调用强制带 enable_thinking: false。
//
// 但这个参数只有"能切换思考"的模型认：Qwen2.5-VL、DeepSeek-OCR 这类读图模型带了它直接 400
//（"current model does not support enable_thinking"，2026-11-10 识别实测在线上报的）。
// 所以：先带着发；服务商回的错误里提到 enable_thinking，就去掉它重发一次，并记住这个模型，
// 这个 Worker 实例里后面再调它就不带了。不按模型名列白名单——换一家、换一个模型都不用改代码。

import { purposeChain } from './ai-purposes.js';
import { decryptSecret } from './crypto.js';

const DEFAULT_MAX_TOKENS = 2000;
// 不认 enable_thinking 的模型（"服务商地址|模型名"）。只在本实例内存里，冷启动后第一次多一次被拒的请求
const NO_THINKING_PARAM = new Set();
const rejectsThinkingParam = (status, data) => status >= 400 && status < 500 && /enable_thinking/i.test(JSON.stringify(data ?? ''));

// 服务商说"忙"：429 是限流（每分钟请求数、token 数到顶了），503 是模型那边过载。两种都是等一会儿就好，
// 当场等几秒再发（2026-12，用户：拆题、出答案时常报"请求太多，被限流了"）。被拒的那几次不记用量、
// 不算练习的每日次数——服务商在排队前就拒了，没花钱；只记最后那一次的结果。
// 服务商带了 Retry-After 就按它等；它要的超过 30 秒就不当场等了，报回去（拆题按它往后排）。
// 调用方设了时限（学员在页面上等着的练习批改）的，
// 等完会超时就不等了，直接报限流。测试里用 AI_RETRY_DELAYS_MS（逗号分隔的毫秒数）调短。
export const AI_BUSY_STATUS = new Set([429, 503]);
const AI_RETRY_DELAYS_MS = [2000, 6000];
const RETRY_AFTER_CAP_MS = 30000;
function retryDelays(env) {
  const raw = env?.AI_RETRY_DELAYS_MS;
  if (raw == null || raw === '') return AI_RETRY_DELAYS_MS;
  return String(raw).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
}
/** Retry-After 头：秒数或 HTTP 日期，换成毫秒；没有、读不懂就是 null */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 取某用途的 AI 配置。
 *
 * N3 起这张表按 (purpose, subject_id) 存，subject_id = 0 是全局兜底。
 * 传 subjectId 时先找该学科的覆盖，没有就回落到全局——学科可以自己指定模型，
 * 不指定就跟着平台走。ORDER BY subject_id DESC 让覆盖排在兜底前面。
 */
export async function loadAISettings(env, purpose, subjectId = 0) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM ai_settings WHERE purpose = ? AND subject_id IN (?, 0)
      ORDER BY subject_id DESC LIMIT 1`
  ).bind(purpose, subjectId || 0).all();
  const row = results[0];
  if (!row) return null;
  const apiKey = await decryptSecret(row.api_key_encrypted, env.ENCRYPTION_KEY);
  return { ...row, apiKey };
}

/**
 * 按回落链取配置：自己没配就往下找（链在 lib/ai-purposes.js）。
 *
 * **回落必须说得出来。** 返回里带上 `_usedPurpose`：管理员在「文字解析 AI」那栏
 * 什么都没填时，实际跑的是图片解析那档——不报出来的话，他会以为自己配的模型在跑，
 * 而账单、时延、效果全来自另一个模型，三者都对不上又找不到原因。
 * `_fallback` 保留给既有调用方，语义不变（用的不是自己那一档）。
 */
export async function resolveSettings(env, purpose, subjectId = 0) {
  for (const code of purposeChain(purpose)) {
    const cfg = await loadAISettings(env, code, subjectId);
    if (cfg?.base_url && cfg?.apiKey) {
      return { ...cfg, _usedPurpose: code, _fallback: code !== purpose };
    }
  }
  return null;
}

/** 北京时间的自然月 yyyy-mm（库里存世界时，按月汇总花费要按北京月切）。 */
export function beijingMonth(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 7);
}

/**
 * 按配置里的单价算这次调用花了多少元。单价没填（NULL）就返回 null——**不当 0 算**：
 * 当 0 的话花费页会显示"没花钱"，而真实账单在服务商那边一直在涨。
 */
export function costOf(cfg, usage) {
  const pin = cfg?.price_in_per_m;
  const pout = cfg?.price_out_per_m;
  if (pin == null || pout == null) return null;
  const tin = Number(usage?.prompt_tokens || 0);
  const tout = Number(usage?.completion_tokens || 0);
  return Math.round(((tin * Number(pin) + tout * Number(pout)) / 1e6) * 1e6) / 1e6;
}

// 记账：一条用量日志 + 当月累计一行，同一个 batch。查"到没到每月上限"只读累计那一行。
// 记账失败不能影响主流程（这次调用的结果用户已经要到了），吞掉并告警。
async function logUsage(env, { purpose, feature, usage, latencyMs, success, errorMessage, cfg, subjectId, userId }) {
  const cost = costOf(cfg, usage);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO ai_usage_logs (purpose, feature, tokens_in, tokens_out, latency_ms, success, error_message,
                                    subject_id, user_id, cost_yuan)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        purpose,
        feature || null,
        usage?.prompt_tokens || 0,
        usage?.completion_tokens || 0,
        latencyMs || null,
        success ? 1 : 0,
        errorMessage || null,
        subjectId || null,
        userId || null,
        cost,
      ),
      env.DB.prepare(
        `INSERT INTO ai_spend_monthly (month, cost_yuan, calls, calls_without_price) VALUES (?, ?, 1, ?)
         ON CONFLICT(month) DO UPDATE SET cost_yuan = cost_yuan + excluded.cost_yuan, calls = calls + 1,
           calls_without_price = calls_without_price + excluded.calls_without_price`
      ).bind(beijingMonth(), cost ?? 0, cost == null ? 1 : 0),
    ]);
  } catch (e) {
    console.warn('AI 记账失败：', String(e?.message || e).slice(0, 200));
  }
}

/**
 * 调用聊天补全。
 * @param {object} opts
 * @param {'PARSING'|'TUTORING'} opts.purpose
 * @param {string} opts.feature   用量归类，如 'answer_explain' / 'essay_grade'
 * @param {Array}  opts.messages
 * @param {boolean} opts.json     是否要求 JSON 输出
 * @param {number} opts.maxTokens
 */
export async function chat(env, opts) {
  const { purpose, feature, messages, json = false, maxTokens = DEFAULT_MAX_TOKENS, settings,
          subjectId, userId, timeoutMs } = opts;
  const cfg = settings || (await resolveSettings(env, purpose));
  if (!cfg) {
    const err = new Error('ai_not_configured');
    err.code = 'ai_not_configured';
    throw err;
  }

  const modelKey = `${cfg.base_url}|${cfg.model}`;
  const body = {
    model: cfg.model,
    messages,
    max_tokens: maxTokens,
    // 强制关闭思考模式——不加会导致约2/3的空响应，且延迟涨到15秒以上（不认这个参数的模型除外，见文件头）
    ...(NO_THINKING_PARAM.has(modelKey) ? {} : { enable_thinking: false }),
  };
  if (json) body.response_format = { type: 'json_object' };

  const started = Date.now();
  const acct = { purpose, feature, cfg, subjectId, userId };
  // 超时是可选的（改进阶段 2 给练习批改用：学员在页面上等着）。不传就和以前一样不设上限，
  // 其他调用的行为不变。
  const ctrl = timeoutMs ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let resp, data;
  let retryAfter = null;
  const send = async () => {
    const r = await fetch(`${cfg.base_url.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    // 出错时回的不一定是 JSON（网关的 502/503 是一页 HTML、限流有时只回一行字）。
    // 以前直接 r.json()，解析失败落进下面的 catch，报成"连不上 AI 服务"，真正的状态码丢了
    const text = await r.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = r.ok ? undefined : { message: text.slice(0, 200) }; }
    if (parsed === undefined) throw new Error(`AI 服务回的不是 JSON：${text.slice(0, 80)}`);
    return [r, parsed];
  };
  const delays = retryDelays(env);
  try {
    [resp, data] = await send();
    // 这个模型不认 enable_thinking：去掉重发一次（被拒的那次不算用量——服务商在校验参数时就拒了）
    if ('enable_thinking' in body && rejectsThinkingParam(resp.status, data)) {
      NO_THINKING_PARAM.add(modelKey);
      delete body.enable_thinking;
      [resp, data] = await send();
    }
    for (let i = 0; AI_BUSY_STATUS.has(resp.status) && i < delays.length; i++) {
      retryAfter = retryAfterMs(resp.headers.get('retry-after'));
      // 服务商说要等很久（超过 30 秒）：当场等不值，直接报回去，由调用方安排（拆题按它往后排）
      if (retryAfter != null && retryAfter > RETRY_AFTER_CAP_MS) break;
      // 抖一抖：几个并发的调用一起被拒，别又一起回来
      let wait = Math.round(delays[i] * (0.8 + Math.random() * 0.4));
      if (retryAfter != null) wait = Math.max(wait, retryAfter);
      if (timeoutMs && Date.now() - started + wait >= timeoutMs) break;
      await sleep(wait);
      [resp, data] = await send();
    }
    if (AI_BUSY_STATUS.has(resp.status)) retryAfter = retryAfterMs(resp.headers.get('retry-after'));
  } catch (e) {
    const timedOut = ctrl?.signal.aborted;
    await logUsage(env, {
      ...acct, latencyMs: Date.now() - started, success: false,
      errorMessage: timedOut ? `超时（${timeoutMs} 毫秒）` : String(e),
    });
    const err = new Error(timedOut ? 'ai_timeout' : 'ai_unavailable');
    err.code = timedOut ? 'ai_timeout' : 'ai_unavailable';
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const latencyMs = Date.now() - started;
  if (!resp.ok) {
    await logUsage(env, {
      ...acct, latencyMs, success: false,
      errorMessage: JSON.stringify(data).slice(0, 500),
    });
    const err = new Error('ai_error');
    err.code = 'ai_error';
    err.status = resp.status;
    err.detail = data;
    // 服务商说了多久以后再来（拆题按它安排下一次，不早于它）
    if (retryAfter != null) err.retryAfterMs = retryAfter;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content ?? '';
  await logUsage(env, { ...acct, usage: data.usage, latencyMs, success: true });
  // finish_reason = 'length'：写到 max_tokens 被截断了（JSON 会缺尾巴）。调用方据此分"太长"和"写坏了"
  return { content, usage: data.usage, latencyMs, finishReason: data?.choices?.[0]?.finish_reason ?? null };
}

/** 要求返回 JSON 的调用：解析失败自动重试一次（PRD §10.3） */
export async function chatJSON(env, opts) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { content, usage, latencyMs } = await chat(env, { ...opts, json: true });
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
        return { data: parsed, usage, latencyMs };
      }
    } catch {
      // 落到下一次重试
    }
  }
  const err = new Error('ai_bad_json');
  err.code = 'ai_bad_json';
  throw err;
}

/** 视觉/OCR 调用：把图片交给解析 AI 取文字 */
export async function ocrImage(env, { imageDataUrl, prompt, settings }) {
  const cfg = settings || (await resolveSettings(env, 'PARSING'));
  if (!cfg) {
    const err = new Error('ai_not_configured');
    err.code = 'ai_not_configured';
    throw err;
  }
  return chat(env, {
    purpose: 'PARSING',
    feature: 'ocr',
    settings: cfg,
    maxTokens: 4000,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageDataUrl } },
          { type: 'text', text: prompt || '请完整识别这张图片中的所有文字，保持原有换行与结构。' },
        ],
      },
    ],
  });
}

// 有并发上限地并行跑一批任务。
//
// 起因：交卷后那次 AI 处理要批改作文再逐条分析错题，原本是串行的。本地替身
// 瞬间返回，看不出问题；接到真实服务商上，一次调用 3-4 秒、错题最多 20 条，
// 整个请求就要 80 秒以上——线上实测客户端 60 秒超时拿不到任何返回，而服务端
// 那边已经默默分析了十几条。学员在成绩报告页点一下按钮，等到的就是这个。
//
// 上限取 5：20 条分四批约 15 秒，既压住总时长，也不至于把供应商的速率限制打爆。
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
