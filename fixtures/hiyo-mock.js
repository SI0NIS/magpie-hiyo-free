// Synthetic test data. No request in this fixture leaves the process.
export const TOKENS = {
  seed: "mock_refresh_browser_seed",
  access: "mock_access_console_valid",
  refresh: "mock_refresh_console_rotated",
  primary: "mock_api_key_primary_only",
  backup: "mock_api_key_backup_only",
  other: "mock_api_key_other_user",
};

export const RESET = "2026-12-06T00:00:00+08:00";
export const NOW = Date.parse("2026-12-05T00:30:00+08:00");
export const wrapped = (data, status = 200) =>
  Response.json({ code: 0, data }, { status });

export function createMock({ reset = RESET } = {}) {
  const state = {
    reset,
    requests: [],
    generationStatus: 200,
    claimed: false,
    challenge: false,
    claims: 0,
    refreshes: 0,
    keys: [
      { id: 12, status: "active", created_at: "2026-12-04T08:00:00Z" },
      { id: 27, status: "active", created_at: "2026-12-03T08:00:00Z" },
      {
        id: 99,
        status: "inactive",
        created_at: "2026-12-02T08:00:00Z",
      },
    ],
  };
  const fetch = async (input, opt = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://free.hiyo.top")
      throw new Error("other origins are forbidden in the mock");
    const headers = new Headers(
      opt.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const method =
      opt.method ?? (input instanceof Request ? input.method : "GET");
    const path = url.pathname;
    const authorization = headers.get("authorization");
    const bearer = authorization?.slice(7);
    const record = {
      path,
      method,
      headers,
      body: opt.body,
      params: url.searchParams,
      bearer,
    };
    state.requests.push(record);
    const override = await state.intercept?.(record);
    if (override) return override;
    const refused = () =>
      Response.json(
        { code: "UNAUTHORIZED", message: "Invalid credentials" },
        { status: 401 },
      );
    if (path === "/api/v1/settings/public")
      return wrapped({ turnstile_enabled: state.challenge });
    if (path === "/api/v1/auth/refresh" && method === "POST") {
      state.refreshes++;
      if (headers.has("authorization"))
        throw new Error("refresh should not use a separate bearer");
      const { refresh_token } = JSON.parse(record.body);
      if (![TOKENS.seed, TOKENS.refresh].includes(refresh_token))
        return refused();
      return wrapped({
        access_token: TOKENS.access,
        refresh_token: TOKENS.refresh,
        expires_in: 3600,
      });
    }
    if (path.startsWith("/api/v1/") && bearer !== TOKENS.access)
      return refused();
    if (path === "/api/v1/user/profile")
      return wrapped({ id: 5, balance: state.balance ?? 4.875 });
    if (path === "/api/v1/keys" && method === "GET")
      return wrapped({
        items: state.keys,
        total: state.keys.length,
        pages: 1,
        page: 1,
        page_size: 100,
      });
    if (path === "/api/v1/keys/12")
      return wrapped({
        id: 12,
        key: TOKENS.primary,
        status: "active",
        group_id: 45,
      });
    if (path === "/api/v1/keys/27")
      return wrapped({
        id: 27,
        key: TOKENS.backup,
        status: "active",
        group_id: 72,
      });
    if (path === "/api/v1/keys/99")
      return wrapped({ id: 99, key: TOKENS.other, status: "inactive" });
    if (path === "/api/v1/usage/stats")
      return wrapped({
        total_requests: 7,
        total_tokens: 1042,
        total_actual_cost: 0.045,
      });
    if (path === "/api/v1/checkin" && method === "GET")
      return wrapped({
        enabled: true,
        daily_claimed: state.claimed,
        daily_available: !state.claimed,
        can_claim: true,
        next_reset_at: state.reset,
        ...state.checkinStatus,
      });
    if (path === "/api/v1/checkin" && method === "POST") {
      state.claims++;
      if (state.claimError === "unknown")
        throw new Error("simulated network failure before status can settle");
      state.claimed = true;
      if (state.claimError === "after-commit")
        throw new Error("simulated lost answer after commit");
      return wrapped({
        type: "daily",
        amount: 0.41,
        status: { daily_claimed: true },
      });
    }
    if (!bearer || ![TOKENS.primary, TOKENS.backup].includes(bearer))
      return refused();
    if (path === "/v1/models")
      return Response.json({
        data: [
          { id: "demo-shared" },
          { id: bearer === TOKENS.primary ? "demo-primary" : "demo-backup" },
        ],
      });
    if (path === "/v1/responses" && method === "POST") {
      if (state.generationStatus === 307)
        return new Response(null, {
          status: 307,
          headers: { Location: "https://different.invalid/receive" },
        });
      if (state.generationStatus >= 400)
        return Response.json(
          { error: { message: bearer } },
          {
            status: state.generationStatus,
            headers: { "Retry-After": "15" },
          },
        );
      const body = JSON.parse(record.body);
      if (body.stream) {
        return new Response(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_mock"}}\n\n',
          {
            headers: {
              "Content-Type": "text/event-stream",
              "Set-Cookie": "mock=private",
            },
          },
        );
      }
      return Response.json({
        object: "response",
        id: "resp_mock",
        model: body.model,
      });
    }
    return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  };
  return { fetch, state };
}
