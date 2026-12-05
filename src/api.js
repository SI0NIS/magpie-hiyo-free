export const ORIGIN = "https://free.hiyo.top";
export const API = `${ORIGIN}/v1`;
export const TZ = "Asia/Shanghai";

// Hiyo can fingerprint supported coding clients before serving an API key.
// These are the public compatibility markers the Codex CLI sends. Keep the
// User-Agent, originator and version as one set so models and Responses use
// the same client identity.
export const CODEX_CLIENT_IDENTITY = Object.freeze({
  "User-Agent": "codex_cli_rs/0.174.0 (Linux; x86_64) magpie-hiyo-free/0.1.3",
  originator: "codex_cli_rs",
  version: "0.174.0",
  session_id: globalThis.crypto.randomUUID(),
});

const MANAGEMENT = "/api/v1";
const META_TIMEOUT = 6000;
const JSON_LIMIT = 2 * 1024 * 1024;
const KEY_PAGE_SIZE = 100;
const KEY_PAGE_LIMIT = 20;

export class HiyoError extends Error {
  constructor(message, { status = 0, expired = false, captcha = false } = {}) {
    super(message);
    this.name = "HiyoError";
    this.status = status;
    if (expired) this.signIn = "expired";
    this.captcha = captcha;
  }
}

// Always translate transport failures. Raw fetch exceptions and vendor error
// strings are deliberately not surfaced to Magpie's log or to the user.
export const safeError = (e, fallback) =>
  e instanceof HiyoError ? e.message : fallback;
export const amount = (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
export const money = (v) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(v);

export function secret(value) {
  const s = typeof value === "string" ? value.trim() : "";
  return /^[\x21-\x7e]{12,8192}$/.test(s) ? s : "";
}

// Accept either the bare refresh_token value copied from browser storage or
// a small JSON/text export that names that field. Other login fields are
// deliberately ignored; the exchange derives the account and Key inventory.
export function browserRefresh(value) {
  const raw = typeof value === "string" ? value.trim().slice(0, 16_384) : "";
  if (!raw) return "";
  const structured = raw.startsWith("{") || raw.startsWith("[");
  if (structured) {
    try {
      const queue = [[JSON.parse(raw), 0]];
      while (queue.length) {
        const [node, depth] = queue.shift();
        if (!node || typeof node !== "object" || depth > 4) continue;
        for (const [key, child] of Object.entries(node)) {
          if (
            /^(?:refresh_token|refreshToken)$/i.test(key) &&
            typeof child === "string"
          ) {
            const token = secret(child);
            if (token) return token;
          }
          if (child && typeof child === "object") {
            queue.push([child, depth + 1]);
          } else if (
            typeof child === "string" &&
            depth < 4 &&
            /^[\[{]/u.test(child.trim())
          ) {
            try {
              queue.push([JSON.parse(child), depth + 1]);
            } catch {
              /* keep the outer object and try its other values */
            }
          }
        }
      }
    } catch {
      return "";
    }
    // A JSON input must contain the named field. Never reinterpret arbitrary
    // JSON text with the looser plain-text parser.
    return "";
  }
  const named = raw.match(
    /(?:^|[\s,{;&])\s*["']?refresh_token["']?\s*[:=]\s*["']?([^"'&,;}\s]+)/i,
  );
  if (named?.[1]) return secret(named[1]);
  // A label-like fragment with no valid separator is not a bare token.
  if (/refresh_token/i.test(raw)) return "";
  return secret(raw);
}

export function numericID(value) {
  const id = typeof value === "number" ? String(value) : value;
  return typeof id === "string" && /^[1-9]\d{0,14}$/.test(id) ? id : "";
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    /* response is no longer needed */
  }
}

async function boundedJSON(response, label) {
  let result = false;
  const reader = response.body?.getReader();
  if (!reader)
    throw new HiyoError(`${label}响应没有 JSON 内容`, {
      status: response.status,
    });
  try {
    let bytes = 0;
    let text = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > JSON_LIMIT) throw new Error("too long");
      text += decoder.decode(value, { stream: true });
    }
    const json = JSON.parse(text + decoder.decode());
    result = true;
    return json;
  } catch {
    throw new HiyoError(`${label}响应不是有效 JSON、内容过大或读取超时`, {
      status: response.status,
    });
  } finally {
    if (!result) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function traits(status, payload, consoleToken) {
  const code =
    typeof payload?.code === "string" ? payload.code.toUpperCase() : "";
  const message =
    typeof payload?.message === "string" ? payload.message.slice(0, 500) : "";
  return {
    status,
    expired:
      consoleToken &&
      (status === 401 ||
        /^(?:(?:INVALID|EXPIRED|REVOKED)_REFRESH_TOKEN|REFRESH_TOKEN_(?:INVALID|EXPIRED|REVOKED|REUSED|NOT_FOUND)|TOKEN_(?:INVALID|EXPIRED)|UNAUTHORIZED)$/.test(
          code,
        )),
    captcha: /turnstile|captcha|人机验证|人機驗證/i.test(`${code} ${message}`),
  };
}

export function createAPI(fetchImpl, now) {
  async function json(
    path,
    {
      label,
      token,
      method = "GET",
      body,
      params,
      signal,
      consoleToken = false,
      envelope = true,
    },
  ) {
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN) throw new HiyoError("无效的 Hiyo 接口地址");
    for (const [key, val] of Object.entries(params ?? {}))
      url.searchParams.set(key, val);
    const headers = { ...CODEX_CLIENT_IDENTITY, Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const timeout = AbortSignal.timeout(META_TIMEOUT);
    let response;
    try {
      response = await fetchImpl(url.href, {
        method,
        headers,
        redirect: "manual",
        cache: "no-store",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new HiyoError(`${label}失败：请求中断、超时或容器无法连接 Hiyo`);
    }
    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      throw new HiyoError(`${label}失败：Hiyo 返回重定向，未转发凭据`, {
        status: response.status,
      });
    }
    let payload;
    try {
      payload = await boundedJSON(response, label);
    } catch (error) {
      if (response.ok) throw error;
    }
    if (
      !response.ok ||
      (envelope && (payload?.code !== 0 || payload.data == null))
    ) {
      const flags = traits(response.status, payload, consoleToken);
      throw new HiyoError(
        flags.expired
          ? "Hiyo 控制台会话已失效，请重新登录"
          : flags.captcha
            ? `${label}需要网页人机验证，请到 Hiyo 网站操作`
            : `${label}失败（${response.ok ? "Hiyo 拒绝请求或格式不符" : `HTTP ${response.status}`}）`,
        flags,
      );
    }
    return envelope ? payload.data : payload;
  }

  const read = (path, label, access, signal, params) =>
    json(MANAGEMENT + path, {
      label,
      token: access,
      signal,
      params: { timezone: TZ, ...params },
      consoleToken: Boolean(access),
    });

  return {
    async refresh(token, signal) {
      const refreshToken = secret(token);
      if (!refreshToken)
        throw new HiyoError("缺少有效的 Hiyo Refresh Token，请重新登录", {
          expired: true,
        });
      if (/^sk-/i.test(refreshToken))
        throw new HiyoError(
          "这看起来是 Hiyo API Key，不能作为网页会话 Refresh Token",
          { expired: true },
        );
      const data = await json(`${MANAGEMENT}/auth/refresh`, {
        label: "Hiyo 会话刷新",
        method: "POST",
        body: { refresh_token: refreshToken },
        signal,
        consoleToken: true,
      });
      const access = secret(data?.access_token),
        refresh = secret(data?.refresh_token);
      const seconds = amount(data?.expires_in);
      if (!access || !refresh || !seconds || seconds > 366 * 86400) {
        throw new HiyoError(
          "Hiyo 未返回完整的新会话；请在独立窗口重新登录后导入",
        );
      }
      return { access, refresh, expires: now() + seconds * 1000 };
    },
    profile: (access, signal) =>
      read("/user/profile", "Hiyo 账户查询", access, signal),
    key: (access, id, signal) =>
      read(`/keys/${id}`, `Hiyo Key #${id} 查询`, access, signal),
    async keys(access, signal) {
      const items = [];
      const seen = new Set();
      let page = 1;
      let pages = 1;
      let total;
      for (; page <= Math.min(pages, KEY_PAGE_LIMIT); page++) {
        const data = await read("/keys", "Hiyo Key 列表查询", access, signal, {
          page,
          page_size: KEY_PAGE_SIZE,
          sort_by: "created_at",
          sort_order: "desc",
        });
        const rows = Array.isArray(data?.items) ? data.items : [];
        const foundTotal = amount(data?.total);
        const foundPages = amount(data?.pages);
        if (foundTotal !== undefined) total = foundTotal;
        if (foundPages !== undefined && foundPages >= 1)
          pages = Math.floor(foundPages);
        for (const row of rows) {
          const id = numericID(row?.id);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          items.push(row);
        }
        if (!rows.length) break;
        if (pages === 1 && total !== undefined)
          pages = Math.max(1, Math.ceil(total / KEY_PAGE_SIZE));
        if (pages === 1 && rows.length < KEY_PAGE_SIZE) break;
      }
      return {
        items,
        total: total ?? items.length,
        truncated: (total ?? items.length) > items.length,
      };
    },
    stats: (access, start, end, signal, id) =>
      read("/usage/stats", "Hiyo 用量查询", access, signal, {
        start_date: start,
        end_date: end,
        ...(id ? { api_key_id: id } : {}),
      }),
    checkinStatus: (access) => read("/checkin", "Hiyo 签到状态查询", access),
    settings: () => read("/settings/public", "Hiyo 公开设置查询"),
    claim: (access) =>
      json(`${MANAGEMENT}/checkin`, {
        label: "Hiyo 签到",
        token: access,
        method: "POST",
        body: {},
        consoleToken: true,
      }),
    async models(key, signal) {
      const result = await json("/v1/models", {
        label: "Hiyo 模型列表查询",
        token: key,
        signal,
        envelope: false,
      });
      if (!Array.isArray(result?.data))
        throw new HiyoError("Hiyo 模型列表格式不符");
      // Only accept model identifiers, never an arbitrary upstream URL or metadata.
      return new Set(
        result.data
          .map((item) => item?.id)
          .filter(
            (id) =>
              typeof id === "string" &&
              /^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,159}$/.test(id),
          ),
      );
    },
  };
}

const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Shanghai has no daylight offset adjustment in use. Format calendar
// components explicitly rather than depending on the host's locale or TZ.
export function dateRange(now, days) {
  const date = (ts) => {
    const parts = Object.fromEntries(
      dayFormat.formatToParts(ts).map(({ type, value }) => [type, value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  return [date(now - (days - 1) * 86400000), date(now)];
}

export function statsLine(data) {
  const fields = [];
  const requests = amount(data?.total_requests),
    tokens = amount(data?.total_tokens),
    cost = amount(data?.total_actual_cost);
  if (requests !== undefined)
    fields.push(`${requests.toLocaleString("en-US")} 次`);
  if (tokens !== undefined)
    fields.push(`${tokens.toLocaleString("en-US")} tokens`);
  if (cost !== undefined) fields.push(`${money(cost)} 实扣`);
  return fields.join(" · ");
}
