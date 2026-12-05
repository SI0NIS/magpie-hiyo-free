import {
  amount,
  API,
  browserRefresh,
  CODEX_CLIENT_IDENTITY,
  createAPI,
  dateRange,
  HiyoError,
  money,
  numericID,
  ORIGIN,
  safeError,
  secret,
  statsLine,
} from "./api.js";
import { createCheckin } from "./checkin.js";
import { availableKeyIDs, createPool } from "./pool.js";

const ID = "hiyo-free";
const SDK = "@ai-sdk/openai";
const AUTO_KEY_LIMIT = 6;
const IMPORT_LIMIT = 100;
const ACTIONS = [
  { id: "login-page", label: "打开 Hiyo 登录页与控制台" },
  { id: "week", label: "近 7 天用量" },
  { id: "key-usage", label: "已选 Key 与各自今日用量" },
  { id: "usage-page", label: "打开 Hiyo 用量明细" },
  { id: "keys-page", label: "在 Hiyo 管理 API Keys" },
];
const USAGE_ACTIONS = ACTIONS.filter(({ id }) =>
  ["week", "key-usage", "usage-page", "keys-page"].includes(id),
);
const RECOVERY_ACTIONS = ACTIONS.filter(({ id }) => id === "login-page");
const PAGE_ACTIONS = ACTIONS.filter(({ id }) =>
  ["login-page", "usage-page", "keys-page"].includes(id),
);
const SESSION_HELP =
  "无需 API Key。先在浏览器打开 https://free.hiyo.top/login 完成登录；已登录时，从开发者工具 → Application → Local Storage → https://free.hiyo.top 复制 refresh_token。插件只使用该字段，不读取浏览器的其他数据。";
const SESSION_HELP_EN =
  "No API key needed. Sign in at https://free.hiyo.top/login first. If already signed in, open DevTools → Application → Local Storage → https://free.hiyo.top and copy refresh_token. Only that field is used; no other browser data is read.";
const REFRESH_PLACEHOLDER =
  "粘贴 refresh_token 值，或仅包含 refresh_token 的 JSON";

function signInFailed(error) {
  return {
    type: "failed",
    error: safeError(error, "Hiyo 登录未完成，请检查容器网络或重新登录"),
  };
}

function errorResponse(status, message, code, retryAfter) {
  const headers = {};
  if (retryAfter && /^\d{1,8}$/.test(retryAfter))
    headers["Retry-After"] = retryAfter;
  return Response.json(
    { error: { message, type: "hiyo_free_error", code } },
    { status, headers },
  );
}

function describeUnavailable(rows, auto = false) {
  if (!rows.length && auto) {
    return new HiyoError(
      "Hiyo 未发现处于启用且未过期的 API Key；仍可查看余额和签到",
    );
  }
  if (rows.length === 1 && rows[0].id === "local" && rows[0].code === 401) {
    return new HiyoError("Hiyo 已拒绝此 API Key，请检查密钥或重新登录", {
      status: 401,
      expired: true,
    });
  }
  if (rows.some((row) => row.status === "masked")) {
    return new HiyoError(
      "Hiyo 未返回可用于调用的完整 Key；可改用 API Key 单独接入",
    );
  }
  return new HiyoError(
    "所选 Hiyo Key 暂无可用模型：请核对 Key ID、启用状态及绑定分组",
  );
}

async function readModelRequest(input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.pathname !== "/v1/responses" ||
    (
      init.method ?? (input instanceof Request ? input.method : "POST")
    ).toUpperCase() !== "POST"
  )
    return null;
  const bytes =
    init.body ??
    (input instanceof Request ? await input.clone().text() : undefined);
  const text =
    typeof bytes === "string"
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new TextDecoder().decode(bytes)
        : undefined;
  if (!text) return null;
  const data = JSON.parse(text);
  if (typeof data?.model !== "string" || !data.model) return null;
  return {
    model: data.model,
    body: text,
    signal:
      init.signal ?? (input instanceof Request ? input.signal : undefined),
  };
}

// The only production origin is ORIGIN. Injection of fetch/clock is used by
// offline tests, is not a Magpie option, and is never driven by request data.
export function createProvider({ fetch, attempts, now = Date.now }) {
  const api = createAPI(fetch, now);
  const pool = createPool(api, now);
  const checkin = createCheckin(api, attempts, now);

  async function consoleLogin(input, { signal } = {}) {
    try {
      const token = browserRefresh(input?.browserRefresh);
      if (!token) throw new HiyoError("缺少 Hiyo 控制台 Refresh Token");
      const claimed = await api.refresh(token, signal);
      const [profile, inventory] = await Promise.all([
        api.profile(claimed.access, signal),
        api.keys(claimed.access, signal),
      ]);
      const userId = numericID(profile?.id);
      if (!userId) throw new HiyoError("Hiyo 未返回有效的账户 ID");
      const available = availableKeyIDs(inventory.items, now());
      // Save this session even if a selected key is currently unusable. A
      // one-time refresh token was already rotated; throwing away its new
      // pair would require another browser login just to repair a key.
      return {
        type: "success",
        ...claimed,
        accountId: `Hiyo-${userId}`,
        keyMode: "auto",
        keyIDs: available.slice(0, AUTO_KEY_LIMIT).join(","),
        availableKeyCount: available.length,
        selectedKeyCount: Math.min(available.length, AUTO_KEY_LIMIT),
      };
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function keyLogin(input, { signal } = {}) {
    try {
      const key = secret(input?.apiKey);
      if (!key) throw new HiyoError("缺少有效的 Hiyo API Key");
      const snapshot = await pool.get({ type: "api", key }, { signal });
      if (!pool.rowsFor(snapshot).length)
        throw describeUnavailable(snapshot.rows);
      return { type: "success", key };
    } catch (error) {
      return signInFailed(error);
    }
  }

  async function importSessions(texts, { signal } = {}) {
    const files = (Array.isArray(texts) ? texts : []).filter(
      (text) => typeof text === "string" && text.trim(),
    );
    if (!files.length)
      return { type: "failed", error: "导入文件中未找到 Hiyo 会话" };
    if (files.length > IMPORT_LIMIT)
      return {
        type: "failed",
        error: `一次最多导入 ${IMPORT_LIMIT} 个文件；本次未刷新任何凭据`,
      };
    const tokens = [];
    const seen = new Set();
    for (const text of files) {
      const token = browserRefresh(text);
      if (!token || seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
    if (!tokens.length)
      return { type: "failed", error: "导入文件中未找到有效的 Hiyo 会话" };
    return Promise.all(
      tokens.map((token) => consoleLogin({ browserRefresh: token }, { signal })),
    );
  }

  async function modelFetch(getAuth, input, init = {}) {
    let request;
    try {
      request = await readModelRequest(input, init);
    } catch {
      /* return generic error below */
    }
    if (!request)
      return errorResponse(
        400,
        "Hiyo 仅接收合规的 POST /v1/responses 请求",
        "hiyo_bad_request",
      );
    const auth = await getAuth();
    if (!auth) return errorResponse(401, "尚未登录 Hiyo", "hiyo_not_signed_in");
    const snapshot = await pool.get(auth, { signal: request.signal });
    const row = pool.rowsFor(snapshot, request.model)[0];
    if (!row) {
      if (pool.rowsFor(snapshot).length)
        return errorResponse(
          404,
          "已选 Key 均未列出这个模型",
          "hiyo_model_not_listed",
        );
      const error = describeUnavailable(snapshot.rows, snapshot.auto);
      return errorResponse(error.status || 503, error.message, "hiyo_no_key");
    }
    let upstream;
    try {
      upstream = await fetch(`${API}/responses`, {
        method: "POST",
        headers: {
          ...CODEX_CLIENT_IDENTITY,
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          Authorization: `Bearer ${row.key}`,
        },
        body: request.body,
        signal: request.signal,
        redirect: "manual",
      });
    } catch {
      return errorResponse(
        502,
        "Hiyo 模型请求中断或无法连接；插件没有重发",
        "hiyo_connection",
      );
    }
    const contentType = upstream.headers.get("content-type") ?? "";
    if (
      upstream.ok &&
      upstream.body &&
      /^(?:text\/event-stream|application\/(?:[a-z0-9.-]+\+)?json)(?:;|$)/i.test(
        contentType,
      )
    ) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { "Content-Type": contentType },
      });
    }

    void upstream.body?.cancel().catch(() => {});
    if (upstream.status === 401) {
      pool.rejectKey(row);
      return errorResponse(
        auth.type === "api" ? 401 : 502,
        "Hiyo 拒绝了所选 API Key；本次请求未重发，请检查 Key 状态",
        "hiyo_key_refused",
      );
    }
    if (upstream.status === 429)
      return errorResponse(
        429,
        "Hiyo 请求限流；插件不会换 Key 重试本次请求",
        "hiyo_rate_limited",
        upstream.headers.get("retry-after"),
      );
    if (upstream.status >= 400 && upstream.status < 600)
      return errorResponse(
        upstream.status,
        `Hiyo 返回 HTTP ${upstream.status}；插件未重发`,
        "hiyo_upstream",
        upstream.headers.get("retry-after"),
      );
    return errorResponse(
      502,
      "Hiyo 返回重定向或非预期内容；没有转发密钥",
      "hiyo_bad_response",
    );
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth();
    if (auth?.type !== "oauth") {
      return {
        plan: "Hiyo Free · API Key",
        windows: [
          {
            name: "账户用量",
            display: "余额、账户用量和签到需要导入网页会话",
            aside: true,
          },
        ],
        actions: PAGE_ACTIONS,
      };
    }
    const [start, end] = dateRange(now(), 1);
    const [profile, stats, keys] = await Promise.allSettled([
      api.profile(auth.access, signal),
      api.stats(auth.access, start, end, signal),
      pool.get(auth, { signal }),
    ]);
    if (profile.status === "rejected" && profile.reason?.signIn === "expired") {
      return {
        user: auth.accountId,
        error: profile.reason.message,
        signIn: "expired",
        actions: RECOVERY_ACTIONS,
      };
    }
    const balance =
      profile.status === "fulfilled"
        ? amount(profile.value?.balance)
        : undefined;
    const summary = stats.status === "fulfilled" ? statsLine(stats.value) : "";
    const snapshot = keys.status === "fulfilled" ? keys.value : undefined;
    const ready =
      snapshot === undefined ? undefined : pool.rowsFor(snapshot).length;
    const ids = snapshot?.rows.map((row) => row.id) ?? [];
    const available =
      snapshot === undefined ? undefined : snapshot.availableCount;
    const keySummary =
      available === undefined
        ? "查询失败或未返回 Key 列表"
        : available === 0
          ? "0 把可用（仍可查看余额和签到）"
          : `${available} 把可用 · 自动选用前 ${Math.min(available, AUTO_KEY_LIMIT)} 把` +
            (ready === undefined ? "" : ` · ${ready} 把已确认可路由`);
    return {
      plan: "Hiyo Free",
      user: auth.accountId,
      ...(balance === undefined ? {} : { balance: money(balance) }),
      // Hiyo subscription groups can use plan quota rather than the wallet.
      // Do not mark an account blocked just because the prepaid balance is 0.
      windows: [
        {
          name: "账户余额",
          display:
            balance === undefined
              ? "查询失败或未返回余额"
              : `${money(balance)} USD`,
          aside: true,
        },
        {
          name: `今日用量 · ${end}`,
          display: summary || "查询失败或未返回用量",
          aside: true,
        },
        {
          name: "可用 API Key",
          display: keySummary,
          aside: true,
        },
        {
          name: auth.keyMode === "auto" ? "自动发现 Key ID" : "手动 Key ID",
          display: ids.map((id) => `#${id}`).join(" → ") || "暂无可路由 Key",
          aside: true,
        },
      ],
      actions: USAGE_ACTIONS,
    };
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    if (id === "login-page") return { url: `${ORIGIN}/login` };
    if (id === "usage-page" || id === "console-page")
      return { url: `${ORIGIN}/usage` };
    if (id === "keys-page") return { url: `${ORIGIN}/keys` };
    const auth = await getAuth();
    if (auth?.type !== "oauth") throw new HiyoError("此查询需要 Hiyo 网页会话");
    if (id === "week") {
      const [start, end] = dateRange(now(), 7);
      const summary = statsLine(
        await api.stats(auth.access, start, end, signal),
      );
      if (!summary) throw new HiyoError("Hiyo 未返回近 7 天用量");
      return { message: `${start} ~ ${end}（UTC+8）：${summary}` };
    }
    if (id === "key-usage") {
      const [day] = dateRange(now(), 1);
      const snapshot = await pool.get(auth, { signal });
      const ids = snapshot.rows.map((row) => row.id);
      const items = await Promise.all(
        ids.map(async (id) => {
          const ready =
            snapshot.rows.find((row) => row.id === id)?.status === "ready";
          const stat = await api
            .stats(auth.access, day, day, signal, id)
            .catch(() => undefined);
          const calls = amount(stat?.total_requests),
            cost = amount(stat?.total_actual_cost);
          const summary = [
            calls === undefined ? "" : `${calls} 次`,
            cost === undefined ? "" : money(cost),
          ]
            .filter(Boolean)
            .join(" / ");
          return `#${id} ${summary || "无读数"}${ready ? "" : "（不可用）"}`;
        }),
      );
      const full = `今日：${items.join("；")}`;
      if (full.length <= 300) return { message: full };
      return {
        message: `今日：${items.slice(0, 3).join("；")}。其余 Key 请打开 Hiyo 用量明细。`,
      };
    }
    throw new HiyoError("未知的 Hiyo 操作");
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider[ID] = {
        name: "Hiyo Free",
        api: API,
        npm: SDK,
        models: {},
      };
    },
    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        if (!auth) return {};
        const snapshot = await pool.get(auth, { signal });
        const rows = pool.rowsFor(snapshot);
        if (!rows.length)
          throw describeUnavailable(snapshot.rows, snapshot.auto);
        const ids = new Set(rows.flatMap((row) => [...row.models]));
        return Object.fromEntries(
          [...ids].sort().map((id) => {
            const known = Object.hasOwn(provider?.models ?? {}, id)
              ? provider.models[id]
              : {};
            return [
              id,
              {
                ...known,
                id,
                name: known.name ?? id,
                api: { id, url: API, npm: SDK },
              },
            ];
          }),
        );
      },
    },
    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          label: "Import a signed-in Hiyo browser session (automatic Key discovery)",
          labels: { zh: "从已登录的 Hiyo 网页导入（自动获取可用 Key）" },
          placeholder: REFRESH_PLACEHOLDER,
          prompts: [
            {
              type: "password",
              key: "browserRefresh",
              message: SESSION_HELP_EN,
              messages: {
                zh: SESSION_HELP,
              },
              placeholder: REFRESH_PLACEHOLDER,
              validate(value) {
                const token = browserRefresh(value);
                if (!token)
                  return "未找到有效的 refresh_token；请复制该字段的值，或只含该字段的 JSON";
                if (/^sk-/i.test(token))
                  return "这看起来是 Hiyo API Key；请改用下方的“仅使用 Hiyo API Key”方式";
                return null;
              },
            },
          ],
          authorize: consoleLogin,
        },
        {
          type: "api",
          label: "Hiyo API Key only",
          labels: { zh: "仅使用 Hiyo API Key" },
          placeholder: "粘贴 Hiyo API Key",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "Paste a Hiyo API Key (hidden)",
              messages: { zh: "粘贴 Hiyo API Key（隐藏输入）" },
              placeholder: "sk-…",
            },
          ],
          authorize: keyLogin,
        },
      ],
      import: importSessions,
      importFrom: "a Hiyo session export that contains refresh_token",
      importFroms: { zh: "包含 refresh_token 的 Hiyo 会话导出文件" },
      refreshLead: 90_000,
      async refresh(auth) {
        return api.refresh(auth.refresh);
      },
      async loader(getAuth) {
        return {
          baseURL: API,
          fetch: (input, init) => modelFetch(getAuth, input, init),
        };
      },
      usage,
      action,
      async checkin(getAuth) {
        return checkin(await getAuth());
      },
    },
  };
}
