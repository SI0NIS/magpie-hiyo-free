import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { TOKENS } from "../fixtures/hiyo-mock.js";

const [bunPath, hostPath] = process.argv.slice(2);
if (!bunPath || !hostPath)
  throw new Error(
    "Usage: node scripts/verify-magpie-host.js <Bun executable> <Magpie internal/plugin/host.js>",
  );
const parent = resolve(process.env.HIYO_TEST_TMP ?? tmpdir());
const directory = await mkdtemp(join(parent, "hiyo-magpie-smoke-"));
const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const authPath = join(directory, "plugin-auth.json");
const child = spawn(
  resolve(bunPath),
  ["--preload", join(root, "fixtures", "magpie-preload.js"), resolve(hostPath)],
  {
    cwd: directory,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  },
);
const closed = once(child, "close");
child.stderr.resume();
const waiting = new Map();
let id = 0;
createInterface({ input: child.stdout }).on("line", (line) => {
  const msg = JSON.parse(line);
  const waiter = waiting.get(msg.id);
  if (!waiter) return;
  if (msg.event === "head") waiter.head = msg;
  else if (msg.event === "chunk")
    waiter.chunks.push(Buffer.from(msg.data, "base64"));
  else {
    waiting.delete(msg.id);
    clearTimeout(waiter.timeout);
    if (msg.error) waiter.reject(new Error(msg.error.message));
    else
      waiter.resolve(
        waiter.head
          ? { head: waiter.head, body: Buffer.concat(waiter.chunks).toString() }
          : msg.result,
      );
  }
});

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const n = ++id;
    const timeout = setTimeout(() => {
      waiting.delete(n);
      reject(new Error(`Magpie host did not answer ${method}`));
    }, 12_000);
    waiting.set(n, { resolve, reject, timeout, chunks: [] });
    child.stdin.write(JSON.stringify({ id: n, method, params }) + "\n");
  });
}

try {
  const provider = "hiyo-free";
  const init = await rpc("init", {
    authPath,
    directory,
    plugins: [{ spec: root, target: root }],
    listMillis: 5000,
  });
  assert.ok(!init.plugins[0].error, init.plugins[0].error);
  const [pre] = await rpc("providers", {});
  assert.equal(pre.id, provider);
  assert.equal(pre.checkin, true);
  assert.deepEqual(
    pre.methods.map((method) => method.keyAsked),
    [true, true],
  );
  assert.equal(pre.importable, true);
  const { prompt } = await rpc("prompt", {
    provider,
    method: 0,
    inputs: {},
  });
  assert.equal(prompt.type, "password");
  assert.match(prompt.placeholder, /refresh_token/);

  const login = await rpc("apiKey", {
    provider,
    method: 0,
    inputs: { browserRefresh: TOKENS.seed },
    account: "new",
  });
  assert.equal(login.ok, true, login.error);
  const { account } = login;
  const persisted = await readFile(authPath, "utf8");
  assert.equal(JSON.parse(persisted)[account].type, "oauth");
  assert.equal(JSON.parse(persisted)[account].keyMode, "auto");
  assert.equal(JSON.parse(persisted)[account].keyIDs, "12,27");
  assert.equal(JSON.parse(persisted)[account].availableKeyCount, 2);
  assert.ok(
    !persisted.includes(TOKENS.seed) &&
      !persisted.includes(TOKENS.primary) &&
      !persisted.includes(TOKENS.backup),
  );

  const [listed] = await rpc("providers", {});
  assert.deepEqual(listed.models.map(({ id }) => id).sort(), [
    "demo-backup",
    "demo-primary",
    "demo-shared",
  ]);
  assert.ok(listed.models.every((model) => model.npm === "@ai-sdk/openai"));
  const usage = await rpc("usage", { provider, account });
  assert.equal(usage.balance, "$4.875");
  assert.equal(usage.actions.length, 4);
  assert.ok(usage.actions.some(({ id }) => id === "usage-page"));
  assert.ok(usage.actions.some(({ id }) => id === "keys-page"));
  const action = await rpc("action", { provider, account, id: "key-usage" });
  assert.match(action.message, /#12.*#27/);
  const keysPage = await rpc("action", {
    provider,
    account,
    id: "keys-page",
  });
  assert.equal(keysPage.url, "https://free.hiyo.top/keys");

  const streamed = await rpc("fetch", {
    provider,
    account,
    model: "demo-backup",
    npm: "@ai-sdk/openai",
    url: "https://free.hiyo.top/v1/responses",
    method: "POST",
    headers: { cookie: "never forward this" },
    body: Buffer.from(
      JSON.stringify({
        model: "demo-backup",
        input: "synthetic",
        stream: true,
      }),
    ).toString("base64"),
  });
  assert.equal(streamed.head.status, 200);
  assert.match(streamed.head.headers["content-type"], /event-stream/);
  assert.match(streamed.body, /response\.completed/);

  const checked = await rpc("checkin", { provider, account });
  assert.equal(checked.outcome, "claimed", checked.message);
  assert.equal(checked.credit, 0.41);
  assert.equal((await rpc("checkin", { provider, account })).outcome, "done");

  for (const key of [TOKENS.primary, TOKENS.backup, TOKENS.primary]) {
    const extra = await rpc("apiKey", {
      provider,
      method: 1,
      inputs: { apiKey: key },
      account: "new",
    });
    assert.equal(extra.ok, true, extra.error);
  }
  const rows = Object.values(JSON.parse(await readFile(authPath, "utf8")));
  assert.equal(rows.filter((row) => row.type === "oauth").length, 1);
  assert.equal(rows.filter((row) => row.type === "api").length, 2);
  console.log(
    "Magpie Bun host smoke passed: masked prompts, auth storage, model discovery, usage/actions, SSE, daily check-in and separate API keys.",
  );
} finally {
  child.stdin.end();
  child.kill();
  await closed;
  if (
    dirname(resolve(directory)) === parent &&
    basename(directory).startsWith("hiyo-magpie-smoke-")
  )
    await rm(directory, { recursive: true });
}
