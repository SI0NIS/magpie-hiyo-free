import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { HiyoFreePlugin } from "../index.js";
import {
  browserRefresh,
  CODEX_CLIENT_IDENTITY,
  ORIGIN,
  dateRange,
  statsLine,
} from "../src/api.js";
import { createAttemptStore } from "../src/checkin.js";
import { availableKeyIDs, selectedIDs } from "../src/pool.js";
import { createProvider } from "../src/provider.js";
import {
  createMock,
  NOW,
  RESET,
  TOKENS,
  wrapped,
} from "../fixtures/hiyo-mock.js";

const account = {
  type: "oauth",
  accountId: "Hiyo-5",
  access: TOKENS.access,
  refresh: TOKENS.refresh,
  keyMode: "auto",
  keyIDs: "12,27",
};
const getAuth = () => account;
const apiAuth = () => ({ type: "api", key: TOKENS.primary });
const checkinPath = "/api/v1/checkin";
const generated = (state) =>
  state.requests.filter(({ path }) => path === "/v1/responses");

function setup() {
  const { state, fetch } = createMock();
  const seen = new Set();
  let time = NOW;
  const options = {
    fetch,
    now: () => time,
    attempts: {
      async reserve(account, reset) {
        const id = `${account}/${reset}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    },
  };
  return {
    state,
    options,
    plugin: createProvider(options),
    advance(ms) {
      time += ms;
    },
  };
}

async function send(
  plugin,
  {
    model = "demo-shared",
    stream = false,
    auth = getAuth,
    url = `${ORIGIN}/v1/responses`,
    init = {},
  } = {},
) {
  const opts = await plugin.auth.loader(auth);
  return opts.fetch(url, {
    method: "POST",
    body: JSON.stringify({ model, input: "synthetic", stream }),
    ...init,
  });
}

test("production entry exports a Hiyo provider with two masked login methods, no install dependencies", async () => {
  const plugin = await HiyoFreePlugin({});
  const config = {};
  await plugin.config(config);
  assert.equal(plugin.auth.provider, "hiyo-free");
  assert.equal(config.provider["hiyo-free"].npm, "@ai-sdk/openai");
  assert.equal(config.provider["hiyo-free"].api, `${ORIGIN}/v1`);
  assert.deepEqual(
    plugin.auth.methods.map((method) => method.prompts.at(-1).type),
    ["password", "password"],
  );
  assert.deepEqual(
    plugin.auth.methods[0].prompts.map((prompt) => prompt.key),
    ["browserRefresh"],
  );
  assert.match(
    plugin.auth.methods[0].prompts[0].messages.zh,
    /free\.hiyo\.top\/login/u,
  );
  assert.match(
    plugin.auth.methods[0].prompts[0].placeholder,
    /refresh_token/u,
  );
  assert.equal(
    plugin.auth.methods[0].prompts[0].validate("valid-refresh-token-123"),
    null,
  );
  assert.match(
    plugin.auth.methods[0].prompts[0].validate(
      JSON.stringify({ access_token: "must-not-be-used" }),
    ),
    /refresh_token/u,
  );
  assert.match(
    plugin.auth.methods[0].prompts[0].validate("sk-should-use-api-key-method"),
    /API Key/u,
  );
});

test("select only explicit unique numeric IDs, in order", () => {
  assert.deepEqual(selectedIDs("  27，12, 99  "), ["27", "12", "99"]);
  for (const invalid of [
    "all",
    "12,12",
    "1,2,3,4,5,6,7",
    "12,",
    "0",
    "/12",
    "12,-1",
    TOKENS.primary,
  ]) {
    assert.deepEqual(selectedIDs(invalid), []);
  }
});

test("active Key discovery excludes disabled, exhausted, expired and malformed rows", () => {
  assert.deepEqual(
    availableKeyIDs(
      [
        { id: 12, status: "active" },
        { id: 27, status: "active", expires_at: "2026-12-06T00:00:00+08:00" },
        { id: 31, status: "active", expires_at: "2026-12-04T00:00:00+08:00" },
        { id: 42, status: "quota_exhausted" },
        { id: 58, status: "inactive" },
        { id: "bad", status: "active" },
      ],
      NOW,
    ),
    ["12", "27"],
  );
});

test("console login needs only refresh_token and discovers account, expiry and active Key IDs", async () => {
  const { plugin, state } = setup();
  const result = await plugin.auth.methods[0].authorize({
    browserRefresh: TOKENS.seed,
  });
  assert.deepEqual(result, {
    type: "success",
    accountId: "Hiyo-5",
    access: TOKENS.access,
    refresh: TOKENS.refresh,
    expires: NOW + 3600_000,
    keyMode: "auto",
    keyIDs: "12,27",
    availableKeyCount: 2,
    selectedKeyCount: 2,
  });
  assert.deepEqual(
    state.requests.map((r) => [r.path, r.method, r.bearer]),
    [
      ["/api/v1/auth/refresh", "POST", undefined],
      ["/api/v1/user/profile", "GET", TOKENS.access],
      ["/api/v1/keys", "GET", TOKENS.access],
    ],
  );
  assert.equal(JSON.stringify(result).includes(TOKENS.seed), false);
  assert.equal((await plugin.auth.refresh(result)).refresh, TOKENS.refresh);
});

test("paste formats derive refresh_token locally; revoked refresh is reported without echoing raw errors", async () => {
  const { plugin, state } = setup();
  const exported = JSON.stringify({
    access_token: "must-not-be-used",
    refresh_token: TOKENS.seed,
  });
  assert.equal(
    (await plugin.auth.methods[0].authorize({ browserRefresh: exported })).type,
    "success",
  );
  assert.equal(state.requests[0].path, "/api/v1/auth/refresh");
  assert.deepEqual(JSON.parse(state.requests[0].body), {
    refresh_token: TOKENS.seed,
  });
  state.intercept = () =>
    Response.json(
      { code: "REFRESH_TOKEN_EXPIRED", message: `expired ${TOKENS.seed}` },
      { status: 400 },
    );
  const result = await plugin.auth.methods[0].authorize({
    browserRefresh: TOKENS.seed,
  });
  assert.match(result.error, /失效/);
  assert.ok(!result.error.includes(TOKENS.seed));
});

test("JSON parsing fails closed and plain text requires an explicit field separator", async () => {
  for (const value of [
    '{"note":"refresh_token: mock_refresh_browser_seed"}',
    "refresh_token_expiry=mock_refresh_browser_seed",
    "refresh_token mock_refresh_browser_seed",
    '{"refresh_token":',
  ]) {
    assert.equal(browserRefresh(value), "");
  }
  assert.equal(
    browserRefresh('dump\n"refresh_token": "mock_refresh_browser_seed"'),
    TOKENS.seed,
  );
  const { plugin, state } = setup();
  const result = await plugin.auth.methods[0].authorize({
    browserRefresh: '{"note":"refresh_token: mock_refresh_browser_seed"}',
  });
  assert.equal(result.type, "failed");
  assert.equal(state.requests.length, 0);
});

test("API-Key-shaped refresh tokens are rejected before any network request", async () => {
  const apiKey = "sk-this-must-never-become-a-refresh-token";
  const { plugin, state } = setup();
  const direct = await plugin.auth.methods[0].authorize({
    browserRefresh: apiKey,
  });
  assert.equal(direct.type, "failed");
  assert.match(direct.error, /API Key/);
  const imported = await plugin.auth.import([
    JSON.stringify({ refresh_token: apiKey }),
  ]);
  assert.equal(imported[0].type, "failed");
  assert.equal(state.requests.length, 0);
});

test("session import accepts nested storage and named text, but ignores access-only JSON", async () => {
  const { plugin, state } = setup();
  const nested = JSON.stringify({
    "hiyo-auth": JSON.stringify({
      session: {
        access_token: "must-not-be-used",
        refresh_token: TOKENS.seed,
      },
    }),
  });
  const text = `storage dump\n"refresh_token": "${TOKENS.seed}"\naccess_token: ignored`;
  for (const browserRefresh of [nested, text]) {
    const result = await plugin.auth.methods[0].authorize({ browserRefresh });
    assert.equal(result.type, "success");
    assert.equal(state.requests.at(-3).path, "/api/v1/auth/refresh");
    assert.deepEqual(JSON.parse(state.requests.at(-3).body), {
      refresh_token: TOKENS.seed,
    });
  }
  const rejected = await plugin.auth.methods[0].authorize({
    browserRefresh: JSON.stringify({ access_token: TOKENS.access }),
  });
  assert.equal(rejected.type, "failed");
  assert.equal(rejected.error.includes(TOKENS.access), false);
});

test("file import runs each refresh token through account and Key discovery", async () => {
  const { plugin, state } = setup();
  const imported = await plugin.auth.import([
    JSON.stringify({ refresh_token: TOKENS.seed }),
    JSON.stringify({ refresh_token: TOKENS.seed }),
  ]);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].type, "success");
  assert.equal(imported[0].accountId, "Hiyo-5");
  assert.equal(imported[0].availableKeyCount, 2);
  assert.equal(
    state.requests.filter(({ path }) => path === "/api/v1/auth/refresh").length,
    1,
  );
  const tooMany = await plugin.auth.import(
    Array.from({ length: 101 }, (_, i) =>
      JSON.stringify({ refresh_token: `unused_refresh_token_${i}` }),
    ),
  );
  assert.equal(tooMany.type, "failed");
  assert.match(tooMany.error, /100/);
});

test("API key only authenticates against /v1/models and cannot sign in or query wallet", async () => {
  const { plugin, state } = setup();
  assert.deepEqual(
    await plugin.auth.methods[1].authorize({ apiKey: TOKENS.primary }),
    { type: "success", key: TOKENS.primary },
  );
  assert.equal((await plugin.auth.checkin(apiAuth)).outcome, "inactive");
  assert.match(
    (await plugin.auth.usage(apiAuth)).windows[0].display,
    /需要导入/,
  );
  assert.ok(state.requests.every((r) => r.path === "/v1/models"));
});

test("account balance fetched each time; today stats follow UTC+8 and preserve zero", async () => {
  const { plugin, state } = setup();
  const first = await plugin.auth.usage(getAuth);
  state.balance = 0;
  const second = await plugin.auth.usage(getAuth);
  assert.equal(first.balance, "$4.875");
  assert.equal(second.balance, "$0.00");
  assert.equal(second.windows[0].aside, true);
  assert.match(first.windows[1].display, /7 次.*1,042 tokens.*\$0.045/);
  assert.match(first.windows[2].display, /2 把可用.*2 把已确认可路由/);
  assert.equal(first.windows[3].display, "#12 → #27");
  assert.deepEqual(
    [...state.requests[1].params],
    [
      ["timezone", "Asia/Shanghai"],
      ["start_date", "2026-12-05"],
      ["end_date", "2026-12-05"],
    ],
  );
  assert.deepEqual(dateRange(Date.parse("2027-01-01T00:01:00+08:00"), 7), [
    "2026-12-26",
    "2027-01-01",
  ]);
});

test("usage partial failure does not invent a number or hide the good balance", async () => {
  const { plugin, state } = setup();
  state.intercept = (r) =>
    r.path.endsWith("/stats")
      ? new Response("<html>", { status: 503 })
      : undefined;
  const result = await plugin.auth.usage(getAuth);
  assert.equal(result.balance, "$4.875");
  assert.match(result.windows[1].display, /查询失败/);
  assert.equal(
    statsLine({ total_requests: 0, total_tokens: 0, total_actual_cost: 0 }),
    "0 次 · 0 tokens · $0.00 实扣",
  );
});

test("expired account card retains the browser login action", async () => {
  const { plugin, state } = setup();
  state.intercept = ({ path }) =>
    path === "/api/v1/user/profile"
      ? Response.json({ code: "UNAUTHORIZED" }, { status: 401 })
      : undefined;
  const result = await plugin.auth.usage(getAuth);
  assert.equal(result.signIn, "expired");
  assert.ok(result.actions.some(({ id }) => id === "login-page"));
});

test("Magpie actions provide 7-day totals, per-key stats and official console links", async () => {
  const { plugin, state } = setup();
  const run = (id) => plugin.auth.action(getAuth, null, { id });
  assert.match((await run("week")).message, /^2026-11-29 ~ 2026-12-05.*7 次/);
  assert.match((await run("key-usage")).message, /#12 7 次.*#27 7 次/);
  assert.deepEqual(
    state.requests
      .filter((r) => r.params.has("api_key_id"))
      .map((r) => r.params.get("api_key_id"))
      .sort(),
    ["12", "27"],
  );
  assert.deepEqual(await run("usage-page"), { url: `${ORIGIN}/usage` });
  assert.deepEqual(await run("keys-page"), { url: `${ORIGIN}/keys` });
});

test("Hiyo model and Responses requests use the Codex client identity", async () => {
  const { plugin, state } = setup();
  await plugin.provider.models({}, { auth: getAuth() });
  assert.equal((await send(plugin)).status, 200);
  const called = state.requests.filter(
    ({ path }) => path === "/v1/models" || path === "/v1/responses",
  );
  assert.ok(called.length >= 2);
  for (const { headers } of called) {
    assert.equal(headers.get("user-agent"), CODEX_CLIENT_IDENTITY["User-Agent"]);
    assert.equal(headers.get("originator"), "codex_cli_rs");
    assert.equal(headers.get("version"), "0.174.0");
    assert.match(headers.get("session_id"), /^[0-9a-f-]{36}$/u);
  }
});

test("model discovery uses each Key, excludes inactive Keys and reserves management bearer for management", async () => {
  const { plugin, state } = setup();
  const rr = await plugin.provider.models(
    {},
    { auth: { ...account, keyIDs: "12,99,27" } },
  );
  assert.deepEqual(Object.keys(rr), [
    "demo-backup",
    "demo-primary",
    "demo-shared",
  ]);
  assert.equal(rr["demo-backup"].api.npm, "@ai-sdk/openai");
  assert.ok(
    state.requests
      .filter((r) => r.path.startsWith("/api/v1/keys"))
      .every((r) => r.bearer === TOKENS.access),
  );
  assert.deepEqual(
    new Set(
      state.requests
        .filter((r) => r.path === "/v1/models")
        .map((r) => r.bearer),
    ),
    new Set([TOKENS.primary, TOKENS.backup]),
  );
});

test("automatic Key inventory follows site changes after the short cache without another login", async () => {
  const { plugin, state, advance } = setup();
  const first = await plugin.provider.models({}, { auth: getAuth() });
  assert.deepEqual(Object.keys(first), [
    "demo-backup",
    "demo-primary",
    "demo-shared",
  ]);
  advance(46_000);
  state.keys = state.keys.filter((key) => key.id === 27);
  const second = await plugin.provider.models({}, { auth: getAuth() });
  assert.deepEqual(Object.keys(second), ["demo-backup", "demo-shared"]);
  assert.equal((await send(plugin, { model: "demo-shared" })).status, 200);
  assert.equal(generated(state).at(-1).bearer, TOKENS.backup);
});

test("account with no active Key still keeps balance and check-in access", async () => {
  const { plugin, state } = setup();
  state.keys = [{ id: 99, status: "inactive" }];
  const result = await plugin.auth.methods[0].authorize({
    browserRefresh: TOKENS.seed,
  });
  assert.equal(result.type, "success");
  assert.equal(result.keyMode, "auto");
  assert.equal(result.availableKeyCount, 0);
  assert.equal(result.keyIDs, "");
  assert.match((await plugin.auth.usage(getAuth)).windows[2].display, /0 把可用/);
});

test("selected priority and model compatibility control the Key per request; Responses SSE is unbuffered", async () => {
  const { plugin, state } = setup();
  const streamed = await send(plugin, {
    stream: true,
    init: {
      headers: {
        authorization: "incoming-gateway-only",
        cookie: "not-forwarded",
      },
    },
  });
  assert.match(streamed.headers.get("content-type"), /event-stream/);
  assert.equal(streamed.headers.get("set-cookie"), null);
  assert.match(await streamed.text(), /response.completed/);
  assert.equal((await send(plugin, { model: "demo-backup" })).status, 200);
  assert.deepEqual(
    generated(state).map((r) => r.bearer),
    [TOKENS.primary, TOKENS.backup],
  );
  assert.ok(generated(state).every((r) => !r.headers.has("cookie")));
  assert.equal((await send(plugin, { model: "unavailable" })).status, 404);
  assert.equal(generated(state).length, 2);
});

test("no same-request replay on rate limiting or revoked key; only later request can select second Key on 401", async () => {
  const { plugin, state } = setup();
  state.generationStatus = 429;
  const limited = await send(plugin);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "15");
  assert.equal(generated(state).length, 1);
  assert.ok(!(await limited.text()).includes(TOKENS.primary));
  state.generationStatus = 401;
  assert.equal((await send(plugin)).status, 502);
  assert.deepEqual(
    generated(state).map((r) => r.bearer),
    [TOKENS.primary, TOKENS.primary],
  );
  state.generationStatus = 200;
  assert.equal((await send(plugin)).status, 200);
  assert.equal(generated(state).at(-1).bearer, TOKENS.backup);
});

test("masked key and refreshed disable state are excluded without borrowing a different unauthorized Key", async () => {
  const { plugin, state, advance } = setup();
  assert.equal((await send(plugin)).status, 200);
  advance(46_000);
  state.intercept = (r) =>
    r.path.endsWith("/keys/12")
      ? wrapped({ id: 12, key: "sk-***redacted", status: "active" })
      : undefined;
  assert.equal((await send(plugin, { model: "demo-primary" })).status, 404);
  assert.equal((await send(plugin)).status, 200);
  assert.deepEqual(
    generated(state).map((r) => r.bearer),
    [TOKENS.primary, TOKENS.backup],
  );
  const disconnected = await send(plugin, {
    auth: () => ({ ...account, keyMode: "manual", keyIDs: "12" }),
  });
  assert.match(await disconnected.text(), /完整 Key/);
});

test("other origins, malformed requests and redirects do not forward secrets", async () => {
  const { plugin, state } = setup();
  assert.equal(
    (await send(plugin, { url: "https://different.invalid/v1/responses" }))
      .status,
    400,
  );
  assert.equal(
    (await send(plugin, { url: `${ORIGIN}/v1/chat/completions` })).status,
    400,
  );
  assert.equal(
    (await send(plugin, { init: { body: "not json" } })).status,
    400,
  );
  assert.equal(state.requests.length, 0);
  state.generationStatus = 307;
  assert.equal((await send(plugin)).status, 502);
  assert.equal(generated(state).length, 1);
});

test("check-in only posts once in concurrent requests and verifies status before returning claimed", async () => {
  const { plugin, state } = setup();
  const res = await Promise.all([
    plugin.auth.checkin(getAuth),
    plugin.auth.checkin(getAuth),
  ]);
  assert.deepEqual(
    res.map((r) => [r.outcome, r.credit]),
    [
      ["claimed", 0.41],
      ["claimed", 0.41],
    ],
  );
  assert.deepEqual(
    state.requests.filter((r) => r.path === checkinPath).map((r) => r.method),
    ["GET", "POST", "GET"],
  );
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "done");
  assert.equal(state.claims, 1);
});

test("daily-only check-in skips bonus-only eligibility and human verification", async () => {
  const { plugin, state } = setup();
  state.checkinStatus = { daily_available: false, can_claim: true };
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "ineligible");
  delete state.checkinStatus;
  state.challenge = true;
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "captcha");
  assert.equal(state.claims, 0);
});

test("lost claim reply with live read-back is done and never repeats", async () => {
  const { plugin, state } = setup();
  state.claimError = "after-commit";
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "done");
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "done");
  assert.equal(state.claims, 1);
});

test("ambiguous write is held through reset even in a new plugin process", async (t) => {
  const parent = resolve(process.env.HIYO_TEST_TMP ?? tmpdir());
  const directory = await mkdtemp(join(parent, "hiyo-checkin-test-"));
  t.after(async () => {
    if (
      dirname(resolve(directory)) === parent &&
      basename(directory).startsWith("hiyo-checkin-test-")
    )
      await rm(directory, { recursive: true });
  });
  const { state, options, advance } = setup();
  state.claimError = "unknown";
  const newPlugin = () =>
    createProvider({ ...options, attempts: createAttemptStore(directory) });
  const result = await newPlugin().auth.checkin(getAuth);
  assert.equal(result.outcome, "failed");
  assert.equal(result.until, Date.parse(RESET));
  assert.equal((await newPlugin().auth.checkin(getAuth)).outcome, "failed");
  assert.equal(state.claims, 1);
  assert.equal(
    (await readdir(join(directory, "hiyo-free", "checkin-attempts"))).length,
    1,
  );
  advance(86_400_000);
  state.reset = "2026-12-07T00:00:00+08:00";
  delete state.claimError;
  assert.equal((await newPlugin().auth.checkin(getAuth)).outcome, "claimed");
  assert.equal(state.claims, 2);
});

test("missing day boundary or challenge state fails closed", async () => {
  const { plugin, state } = setup();
  state.reset = undefined;
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "failed");
  state.reset = RESET;
  state.intercept = (r) =>
    r.path.endsWith("/settings/public") ? wrapped({}) : undefined;
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, "failed");
  assert.equal(state.claims, 0);
});
