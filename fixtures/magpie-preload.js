import { createMock, TOKENS } from "./hiyo-mock.js";

// Installed before the actual Magpie host saves its real fetch. Even an
// unknown path cannot make a real network request in the smoke test.
const { state, fetch } = createMock({
  reset: new Date(Date.now() + 12 * 3600_000).toISOString(),
});
state.intercept = (request) => {
  if (request.path === "/v1/responses") {
    const content = JSON.parse(request.body);
    if (
      content.model !== "demo-backup" ||
      request.bearer !== TOKENS.backup ||
      request.headers.has("cookie")
    ) {
      return Response.json(
        { error: { message: "mock rejected an incorrectly routed request" } },
        { status: 401 },
      );
    }
  }
};
globalThis.fetch = fetch;
