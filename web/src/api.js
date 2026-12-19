const TOKEN_KEY = 'eng1300_token';

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 隐私模式下 localStorage 不可用，退化为仅本次会话有效 */ }
}

// 401 时广播，让 AuthProvider 统一清理登录态
function broadcastUnauthorized() {
  window.dispatchEvent(new CustomEvent('eng1300:unauthorized'));
}

export class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.message || payload?.error || `请求失败（${status}）`);
    this.status = status;
    this.code = payload?.error;
    this.payload = payload;
  }
}

// 网络没连上：浏览器只给一句英文的 "Failed to fetch"（网络断了一下、代理或服务器把连接掐了、手机切了网）。
// 以前原样显示给人看，看不懂，也不知道刚才那一下到底存上没有（2026-12，用户："有的时候保存 Failed to fetch"）。
// status 记 0，code 是 network；sent 说清这次请求可能已经到了服务器（不重发的 POST）还是确定没成（重试过也不行）。
export class NetworkError extends ApiError {
  constructor({ retried, method }) {
    super(0, {
      error: 'network',
      message: retried
        ? `网络没连上（自动重试了 ${retried} 次还是不行）。页面上填的内容还在，检查一下网络，过一会儿再点一次。`
        : `网络断了一下，这次${method === 'POST' ? '操作' : '请求'}不知道有没有到服务器。先刷新页面看看结果，再决定要不要重做。`,
    });
    this.retried = retried;
  }
}

// 网络断了、网关回 502/503/504（自己服务器上的反向代理连 Cloudflare 一时没连上、Cloudflare 那边一时没响应）时，
// 幂等的请求（GET、PUT、PATCH、DELETE：同样的请求发两遍和发一遍结果一样）自动等一会儿再发，最多 3 次。
// POST 不自动重发：建任务、开始识别、入库发两遍会做两遍；确实幂等的 POST 由调用方传 retry: true。
export const RETRY_DELAYS_MS = [800, 2000, 4000];
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']);
const GATEWAY = new Set([502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 测试里把等待调短（node 单测直接改它）
export const apiTiming = { delays: RETRY_DELAYS_MS };

export async function api(path, options = {}) {
  const { retry, raw, ...init } = options;
  const headers = { ...(init.headers || {}) };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  // raw=true 的请求直接发二进制 body（上传原始资料）。不加这个判断的话，
  // 下面会把一个 File 对象 JSON.stringify 成 "{}" 发出去——服务端收到空 body，
  // 报的是"没有收到文件内容"，而浏览器这边看起来文件明明选上了。
  let body = init.body;
  if (!raw && body !== undefined && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const method = String(init.method || 'GET').toUpperCase();
  const canRetry = retry ?? IDEMPOTENT.has(method);
  const delays = apiTiming.delays;

  for (let i = 0; ; i++) {
    const again = canRetry && i < delays.length;
    let res, text;
    try {
      res = await fetch(`/api${path}`, { ...init, body, headers });
      text = await res.text();
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      if (again) { await sleep(delays[i]); continue; }
      throw new NetworkError({ retried: canRetry ? i : 0, method });
    }
    let payload = null;
    let json = false;
    if (text) {
      try { payload = JSON.parse(text); json = true; } catch { payload = { message: text.slice(0, 200) }; }
    }
    // 网关错误回的是一页 HTML（不是我们接口的 JSON）。我们自己的接口回 503 时带 JSON，那种不重发
    if (GATEWAY.has(res.status) && !json) {
      if (again) { await sleep(delays[i]); continue; }
      payload = { error: 'gateway', message: `服务器暂时没响应（${res.status}）${canRetry && i ? `，自动重试了 ${i} 次还是不行` : ''}。过一会儿再试；一直这样就把这句话发给管理员。` };
    }

    if (!res.ok) {
      if (res.status === 401 && token) broadcastUnauthorized();
      throw new ApiError(res.status, payload);
    }
    return payload;
  }
}

export const get = (path) => api(path);
export const post = (path, body) => api(path, { method: 'POST', body: body ?? {} });
/** 发两遍和发一遍一样的 POST（标记"没问题"之类）：网络断了也自动重发 */
export const postIdempotent = (path, body) => api(path, { method: 'POST', body: body ?? {}, retry: true });
export const put = (path, body) => api(path, { method: 'PUT', body: body ?? {} });
export const patch = (path, body) => api(path, { method: 'PATCH', body: body ?? {} });
/** 发二进制 body，不做 JSON 序列化。上传 docx 等原始资料用。 */
export const postRaw = (path, body) =>
  api(path, { method: 'POST', body, raw: true, headers: { 'Content-Type': 'application/octet-stream' } });
