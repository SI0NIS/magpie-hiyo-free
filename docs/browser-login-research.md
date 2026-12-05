# Can Magpie sign in through Hiyo's website?

Do not offer automatic browser sign-in based on the public evidence reviewed. Magpie can open a URL and wait for an authorization result, but opening Hiyo's login page does not give the plugin a credential. A link to Hiyo can help users sign in and manage their account, but it must not imply that returning to Magpie completes authorization. The plugin keeps both explicit API-key entry and a manually authorized browser-session import so neither flow is mistaken for third-party authorization.

## What the public evidence establishes

- The [Hiyo login page](https://free.hiyo.top/login) offers email/password and GitHub or Linux.do sign-in. These options sign the user into Hiyo. They do not establish that Hiyo can authorize Magpie to call its API on the user's behalf.
- Unauthenticated GETs to Hiyo's [OpenID discovery URL](https://free.hiyo.top/.well-known/openid-configuration) and [OAuth discovery URL](https://free.hiyo.top/.well-known/oauth-authorization-server) both returned HTTP 200 with `text/html` and the Hiyo app shell, not JSON authorization-server metadata. The reviewed [docs page](https://free.hiyo.top/docs) documents API addresses, keys and client configuration, but no third-party authorization or device-code flow. These checks do not rule out an undocumented or separately hosted integration.
- In Magpie v0.1.5380, the [GUI](https://github.com/yetone/magpie/blob/b5a9a75eb31cc59f7b3ba42a8fd943481c8ef547/internal/gui/assets/app.js#L12967-L13007) collects configured prompts before opening the authorization URL. The [plugin host](https://github.com/yetone/magpie/blob/b5a9a75eb31cc59f7b3ba42a8fd943481c8ef547/internal/plugin/host.js#L2983-L3037) waits for the auth method's callback and saves credentials only on success. A pre-launch prompt therefore cannot collect a key created later in the browser as part of the same step.
- Magpie's [Copilot sign-in](https://github.com/yetone/magpie/blob/b5a9a75eb31cc59f7b3ba42a8fd943481c8ef547/internal/provider/copilot_signin.go#L1-L6) illustrates the distinction: GitHub supports a device flow for that integration. It is not evidence that Hiyo supports the same exchange or accepts that token.

## When to revisit

Revisit automatic sign-in when Hiyo documents a supported third-party flow, including how Magpie is identified, how the user approves access, and how the plugin receives a credential accepted by the Hiyo API. Until then, treat a completed website login as website login only; do not read browser cookies or profiles, and do not reuse tokens from Hiyo's upstream identity providers. The existing session-import method uses only a user-supplied refresh token and is compatible with the site's console API, not a claim of official authorization.

## Codex client recognition

Hiyo can reject a working API key when the caller does not identify as one of its supported coding clients. The plugin therefore sends the public Codex compatibility markers `User-Agent: codex_cli_rs/…`, `originator: codex_cli_rs`, a matching `version`, and a request-session identifier on its `/v1/models` and `/v1/responses` requests. This is transport compatibility, not evidence that Magpie or the plugin is an officially registered Hiyo OAuth client.
