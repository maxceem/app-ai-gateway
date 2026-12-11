import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, LocalDirectoryError, VERSION } from "../src/common.ts";
import { customFields } from "../src/commands.ts";
import { main, MemoryCatalogCache } from "../src/main.ts";
import { signInFailure } from "../src/sign-in-retry.ts";
import { preview } from "../src/support.ts";
import { StateStore } from "../src/state.ts";
import type { RequestOptions } from "../src/transport.ts";
import { fakeClock, fakeTransport, memoryStore, signedInState, sinks } from "./helpers.ts";

/**
 * The built-in commands that change things: adding a provider with its key
 * from stdin or a browser, adding an app with its key in a private file, and
 * the `app update` shortcuts. Run end to end through `main`.
 */

const URL_ = "https://console.gw.example";

const APP = {
  id: "app_1",
  name: "Backend",
  status: "active",
  revision: 3,
  config: { authentication: { type: "api_key", end_user: { source: "none" } } },
  created_at: "2026-11-20T10:00:00.000Z",
  updated_at: "2026-11-20T10:00:00.000Z",
};

const KEY = { id: "key_1", name: "default", key_prefix: "agw_app_ab", created_at: "2026-11-20T10:00:00.000Z", key: "agw_app_abcdefghijklmnopqrstuvwxyz" };

const PROVIDER = {
  id: "prov_1",
  type: "openai",
  slug: "openai",
  name: "openai",
  status: "active",
  secretHint: "wxyz",
  baseUrl: null,
  pricing: null,
  revision: 2,
  createdAt: "2026-11-20T10:00:00.000Z",
  updatedAt: "2026-11-20T10:00:00.000Z",
};

async function run(argv: string[], handler: (path: string, options: RequestOptions) => unknown, store = memoryStore(signedInState(URL_, "agw_oat_1"))) {
  const out = sinks();
  const transport = fakeTransport(async (path, options) => ({ data: await handler(path, options) }));
  const code = await main(argv, {
    store,
    transport,
    stdout: out.stdout,
    stderr: out.stderr,
    io: { env: {}, clock: fakeClock(), openBrowser: async () => true },
    catalogCache: new MemoryCatalogCache(),
  });
  return { code, out: out.out.text, err: out.err.text, calls: transport.calls, json: () => JSON.parse(out.out.text) };
}

/** The gateway's answer to a key step while split keys are off. */
const splitKeysOff = () => new CliError("split_keys_off", "The gateway refused the request (HTTP 409): split keys are off.", "", 3, { status: 409 });

test("a server app's first key is written to a private file and never printed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const store = memoryStore(signedInState(URL_, "agw_oat_1"));
    const path = join(dir, "backend.key");
    store.keyOutput = new StateStore(dir).keyOutput.bind(new StateStore(dir));
    const result = await run(["app", "add", "--type", "server", "--name", "Backend", "--key-output", path, "--json"], (p, options) => {
      assert.equal(p, "/v2/admin/apps");
      assert.equal(options.method, "POST");
      assert.deepEqual(options.body, { name: "Backend", config: APP.config });
      return { app: APP, api_key: KEY };
    }, store);
    assert.equal(result.code, 0, result.err);
    assert.equal(await readFile(path, "utf8"), KEY.key + "\n");
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.ok(!result.out.includes(KEY.key));
    assert.equal(result.json().result.key.storagePath, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a key path that is already taken is refused before anything is created", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const path = join(dir, "taken.key");
    await writeFile(path, "keep me\n");
    const store = memoryStore(signedInState(URL_, "agw_oat_1"));
    store.keyOutput = new StateStore(dir).keyOutput.bind(new StateStore(dir));
    const result = await run(["app", "key", "add", "app_1", "--name", "ci", "--key-output", path, "--json"], () => assert.fail("nothing is created"), store);
    assert.equal(result.json().error.code, "output_unavailable");
    assert.equal(await readFile(path, "utf8"), "keep me\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an iOS app needs its team and bundle ids, and is created with no key file", async () => {
  const missing = await run(["app", "add", "--name", "My App", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(missing.json().error.code, "invalid_input");
  const created = await run(
    ["app", "add", "--name", "My App", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app", "--json"],
    (path, options) => {
      if (path.endsWith("/key-handoffs")) throw splitKeysOff();
      const body = options.body as { config: { authentication: { type: string; app_attest: object } } };
      assert.equal(body.config.authentication.type, "apple_app_attest");
      assert.deepEqual(body.config.authentication.app_attest, { team_id: "ABCDE12345", bundle_id: "com.example.app" });
      return { app: { ...APP, name: "My App" }, api_key: null };
    },
  );
  assert.equal(created.code, 0, created.err);
  assert.equal(created.json().result.key, null);
});

test("app add writes only the settings its flags name: environments, status, and provider endpoints", async () => {
  const sent: unknown[] = [];
  const created = await run(
    [
      "app", "add", "--name", "My App", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app",
      "--attest-environments", "production,development", "--status", "disabled",
      "--provider", "openai", "--provider", "mine=POST /chat/completions", "--provider", "mine=GET  /models/{model}", "--json",
    ],
    (path, options) => {
      if (path.endsWith("/key-handoffs")) throw splitKeysOff();
      sent.push(options.body);
      return { app: { ...APP, name: "My App" }, api_key: null };
    },
  );
  assert.equal(created.code, 0, created.err);
  assert.deepEqual(sent, [
    {
      name: "My App",
      status: "disabled",
      config: {
        authentication: {
          type: "apple_app_attest",
          end_user: { source: "app_install" },
          app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production", "development"] },
        },
        // A bare slug allows everything the connection offers, as the console does; each named one is added, its spaces made one.
        routing: { providers: { openai: {}, mine: { provider_endpoints: ["POST /chat/completions", "GET /models/{model}"] } } },
      },
    },
  ]);

  // As before this release: a server app ignores --team-id and --bundle-id.
  const keys = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const store = memoryStore(signedInState(URL_, "agw_oat_1"));
    store.keyOutput = new StateStore(keys).keyOutput.bind(new StateStore(keys));
    const ignored: unknown[] = [];
    const kept = await run(
      ["app", "add", "--type", "server", "--name", "Backend", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app", "--key-output", join(keys, "backend.key"), "--json"],
      (_path, options) => {
        ignored.push(options.body);
        return { app: APP, api_key: KEY };
      },
      store,
    );
    assert.equal(kept.code, 0, kept.out);
    assert.deepEqual(ignored, [{ name: "Backend", config: APP.config }]);
  } finally {
    await rm(keys, { recursive: true, force: true });
  }
  const server = await run(["app", "add", "--type", "server", "--name", "Backend", "--attest-environments", "production", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(server.json().error.code, "invalid_input");
  assert.match(server.json().error.message, /--attest-environments/);
  // A slug alone allows everything, so it never comes with named endpoints too; an endpoint named twice is a mistake.
  for (const providers of [["openai", "openai=POST /v1/chat/completions"], ["openai=POST /v1/chat/completions", "openai=POST /v1/chat/completions"], ["openai="]]) {
    const refused = await run(["app", "add", "--type", "server", "--name", "Backend", ...providers.flatMap((one) => ["--provider", one]), "--json"], () => assert.fail("nothing is sent"));
    assert.equal(refused.json().error.code, "invalid_input", providers.join(" "));
  }
  const filed = await run(["app", "add", "--file", "app.json", "--provider", "openai", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(filed.json().error.code, "conflicting_flags");
  // As before this release: --file wins over --user-header, --team-id and --bundle-id, which are left out.
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const document = { name: "From file", config: { authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.file" } } } };
    await writeFile(join(dir, "app.json"), JSON.stringify(document));
    const sent: unknown[] = [];
    const old = await run(["app", "add", "--file", join(dir, "app.json"), "--user-header", "x-user", "--team-id", "ZZZZZ99999", "--json"], (path, options) => {
      if (path.endsWith("/key-handoffs")) throw splitKeysOff();
      sent.push(options.body);
      return { app: { ...APP, name: "From file" }, api_key: null };
    });
    assert.equal(old.code, 0, old.err);
    assert.deepEqual(sent, [document]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const status = await run(["app", "add", "--name", "My App", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app", "--status", "paused", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(status.json().error.code, "invalid_input");
});

test("app update --status reads the revision and sends it once more after someone else's change", async () => {
  let reads = 0;
  let patches = 0;
  const result = await run(["app", "update", "app_1", "--status", "disabled", "--json"], (path, options) => {
    if (options.method === undefined || options.method === "GET") {
      reads++;
      return { app: { ...APP, revision: 3 + reads } };
    }
    patches++;
    assert.equal(path, "/v2/admin/apps/app_1");
    const body = options.body as { revision: number; operations: unknown[] };
    assert.deepEqual(body.operations, [{ op: "replace", path: "/status", value: "disabled" }]);
    if (patches === 1) throw new CliError("app_revision_conflict", "changed", "", 3, { status: 409 });
    assert.equal(body.revision, 5);
    return { app: { ...APP, status: "disabled", revision: 6 } };
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().result.app.status, "disabled");
  assert.equal(patches, 2);
});

test("app update with --patch needs --revision and sends the patch as given", async () => {
  const missing = await run(["app", "update", "app_1", "--patch", "[]", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(missing.json().error.code, "invalid_input");
  const ops = [{ op: "replace", path: "/config/limits/per_app/requests/per_minute", value: 10 }];
  const result = await run(["app", "update", "app_1", "--patch", JSON.stringify(ops), "--revision", "3", "--json"], (_path, options) => {
    assert.deepEqual(options.body, { revision: 3, operations: ops });
    return { app: APP };
  });
  assert.equal(result.code, 0, result.err);
});

test("provider add --browser opens the gateway's own page without printing its link, and --json answers the pending step", async () => {
  const result = await run(["provider", "add", "--type", "openai", "--browser", "--json"], (path, options) => {
    if (path === "/v2/admin/provider-handoffs") {
      assert.deepEqual(options.body, { type: "openai", name: "openai" });
      return { id: "op_1", kind: "provider.add", url: `${URL_}/approve/op_1#proof`, expiresAt: "2026-11-20T10:15:00.000Z" };
    }
    assert.equal(path, "/v2/admin/operations/op_1");
    return { id: "op_1", kind: "provider.add.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" };
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().result.state, "pending");
  // The link's fragment is the page's proof: it never reaches the terminal.
  assert.doesNotMatch(result.err + result.out, /proof|v2\/approve/);
  assert.match(result.err, /browser window/);
});

test("provider add through Cloudflare AI Gateway sends the ids to the browser step, and never takes the token on the command line", async () => {
  const pending = { id: "op_2", kind: "provider.add.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" };
  const result = await run(
    ["provider", "add", "--type", "openai", "--cloudflare-account-id", " acct ", "--cloudflare-gateway-id", "gw", "--browser", "--json"],
    (path, options) => {
      if (path === "/v2/admin/provider-handoffs") {
        assert.deepEqual(options.body, { type: "openai", name: "openai", cloudflareGateway: { accountId: "acct", gatewayId: "gw" } });
        return { id: "op_2", kind: "provider.add", url: `${URL_}/approve/op_2#proof`, expiresAt: "2026-11-20T10:15:00.000Z" };
      }
      return pending;
    },
  );
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().result.state, "pending");

  // The ids need --browser, and each other; a token has no flag at all.
  const keyed = await run(["provider", "add", "--type", "openai", "--cloudflare-account-id", "acct", "--cloudflare-gateway-id", "gw", "--key-stdin", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(keyed.json().error.code, "invalid_input");
  assert.match(keyed.json().error.nextAction, /--browser/);
  const half = await run(["provider", "add", "--type", "openai", "--cloudflare-account-id", "acct", "--browser", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(half.json().error.code, "invalid_input");
  const token = await run(["provider", "add", "--type", "openai", "--cloudflare-token", "x", "--browser", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(token.json().error.code, "unknown_flag");
});

test("provider add --type custom sends its key header, format and paths, read as the console reads path lines", async () => {
  assert.deepEqual(
    customFields("custom", {
      "key-header": "x-api-key",
      "key-format": "Key {key}",
      path: ["post chat/completions openai-chat", "GET models $0.001", "GET v1/live websocket $0.06/min"],
    }),
    {
      auth: { header: "x-api-key", format: "Key {key}" },
      passthrough: [
        { method: "POST", path: "chat/completions", style: "openai-chat" },
        { method: "GET", path: "models", per_request: 0.001 },
        { method: "GET", path: "v1/live", websocket: true, per_minute: 0.06 },
      ],
    },
  );
  // The console's defaults, and no paths until some are listed.
  assert.deepEqual(customFields("custom", {}), { auth: { header: "authorization", format: "Bearer {key}" } });
  assert.equal(customFields("openai", {}), null);

  const bad = await run(["provider", "add", "--type", "custom", "--base-url", "https://llm.example.com/v1/", "--path", "POST chat/completions chat", "--key-stdin", "--json"], () => assert.fail("nothing is sent"));
  assert.match(bad.json().error.message, /^--path: path 1: chat is not a price or an API style/u);
  // A custom provider's paths are chosen where it is added: never through a browser step.
  const browser = await run(["provider", "add", "--type", "custom", "--base-url", "https://llm.example.com/v1/", "--browser", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(browser.json().error.code, "invalid_input");
  // A built-in provider has no endpoints of its own: an app lists its passthrough endpoints in its config.
  const builtIn = await run(["provider", "add", "--type", "openai", "--path", "GET v1/files", "--key-stdin", "--json"], () => assert.fail("nothing is sent"));
  assert.match(builtIn.json().error.message, /only for --type custom/u);
  assert.match(builtIn.json().error.nextAction, /routing\.providers\.<slug>\.passthrough/u);
});

test("when no browser opens, the hand-off link goes to a private file and only its path is printed", async () => {
  const store = memoryStore(signedInState(URL_, "agw_oat_1"));
  const out = sinks();
  const transport = fakeTransport(async (path) => ({
    data:
      path === "/v2/admin/provider-handoffs"
        ? { id: "op_9", kind: "provider.add", url: `${URL_}/approve/op_9#proof`, expiresAt: "2026-11-20T10:15:00.000Z" }
        : { id: "op_9", kind: "provider.add.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" },
  }));
  const code = await main(["provider", "add", "--type", "openai", "--browser", "--json"], {
    store,
    transport,
    stdout: out.stdout,
    stderr: out.stderr,
    io: { env: {}, clock: fakeClock(), openBrowser: async () => false },
    catalogCache: new MemoryCatalogCache(),
  });
  assert.equal(code, 0, out.err.text);
  assert.equal(store.handoffs.get("op_9"), `${URL_}/approve/op_9#proof`);
  assert.match(out.err.text, /\/private\/handoffs\/op_9\.url/);
  assert.doesNotMatch(out.err.text + out.out.text, /proof/);
});

test("the handoff file is private", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const path = await new StateStore(dir).handoffFile("op_1", "https://console.gw.example/approve/op_1#proof");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await readFile(path, "utf8"), "https://console.gw.example/approve/op_1#proof\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("app update refuses a status apps do not have", async () => {
  const wrong = await run(["app", "update", "app_1", "--status", "enabled", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(wrong.json().error.code, "invalid_input");
});

test("a hand-off link off the gateway's origin is never opened", async () => {
  const result = await run(["provider", "add", "--type", "openai", "--browser", "--json"], () => ({
    id: "op_1",
    kind: "provider.add",
    url: "https://evil.example/approve/op_1",
    expiresAt: "2026-11-20T10:15:00.000Z",
  }));
  assert.equal(result.json().error.code, "invalid_response");
});

test("provider rotate-key finds the connection by slug and sends its revision with the new key from the browser step", async () => {
  const result = await run(["provider", "rotate-key", "openai", "--browser", "--json"], (path, options) => {
    if (path === "/v2/admin/providers") return { providers: [PROVIDER] };
    if (path === "/v2/admin/operations/op_2")
      return { id: "op_2", kind: "provider.rotate-key.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" };
    assert.equal(path, "/v2/admin/providers/prov_1/key-handoffs");
    assert.deepEqual(options.body, { revision: 2 });
    return { id: "op_2", kind: "provider.rotate-key", url: `${URL_}/approve/op_2#p`, expiresAt: "2026-11-20T10:15:00.000Z" };
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().result.id, "op_2");
});

test("a v1 gateway's commands are refused with the agw 1.x message", async () => {
  const out = sinks();
  const transport = fakeTransport(async (path) => {
    if (path === "/v1/cli/capabilities") return { data: { serverVersion: "0.22.1" } };
    throw new CliError("not_found", "no", "", 3, { status: 404 });
  });
  const code = await main(["app", "list", "--json"], {
    store: memoryStore(signedInState(URL_, "agw_oat_1")),
    transport,
    stdout: out.stdout,
    stderr: out.stderr,
    io: { env: {} },
    catalogCache: new MemoryCatalogCache(),
  });
  assert.equal(code, 3);
  const error = JSON.parse(out.out.text).error;
  assert.equal(error.code, "gateway_v1");
  assert.match(error.nextAction, /agw 1\.x/);
});

test("a state file that cannot be read never points at agw account login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-state-"));
  try {
    const store = new StateStore(dir);
    await store.update(() => {});
    await writeFile(store.path, "not JSON");
    const transport = fakeTransport(async () => assert.fail("nothing is called before the state is read"));
    const BOTH =
      "Move the connection state file aside. For a self-hosted gateway, then run agw deployment connect --url with its address; for the hosted one, run the same command again.";
    const cases: [string[], string][] = [
      // The command names its gateway, so running it again finds that one.
      [["deployment", "connect", "--url", URL_, "--json"], "Move the connection state file aside, then run the same command again."],
      [["account", "login", "--json"], BOTH],
      [["deployment", "status", "--json"], BOTH],
    ];
    for (const [argv, expected] of cases) {
      const out = sinks();
      const code = await main(argv, { store, transport, stdout: out.stdout, stderr: out.stderr, io: { env: {} }, catalogCache: new MemoryCatalogCache() });
      assert.equal(code, 4, argv.join(" "));
      const error = JSON.parse(out.out.text).error;
      assert.equal(error.code, "invalid_state", argv.join(" "));
      assert.equal(error.nextAction, expected, argv.join(" "));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("logout with an unsafe state file asks to repair it, never to move the sign-in out of reach", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-state-"));
  try {
    const store = new StateStore(dir);
    await store.update((state) => void Object.assign(state, signedInState(URL_, "agw_oat_1")));
    await chmod(store.path, 0o644);
    const transport = fakeTransport(async () => assert.fail("nothing is called before the state is read"));
    const out = sinks();
    const code = await main(["account", "logout", "--json"], { store, transport, stdout: out.stdout, stderr: out.stderr, io: { env: {} }, catalogCache: new MemoryCatalogCache() });
    assert.equal(code, 4);
    const error = JSON.parse(out.out.text).error;
    assert.equal(error.code, "unsafe_storage");
    assert.equal(
      error.nextAction,
      `Restore this file's mode to 0600 (owner read and write only), then run agw account logout again:\n${store.path}\nIf that is not possible, revoke the sign-in in the console under Access.`,
    );
    // The sign-in is still where the repaired file can end it.
    assert.equal(JSON.parse(await readFile(store.path, "utf8")).active.login.refreshToken, "agw_ort_test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("logout with a corrupt state file says only to revoke the sign-in under Access, never to change the file's mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-state-"));
  try {
    const store = new StateStore(dir);
    await writeFile(store.path, "{ not json", { mode: 0o600 });
    const transport = fakeTransport(async () => assert.fail("nothing is called before the state is read"));
    const out = sinks();
    const code = await main(["account", "logout", "--json"], { store, transport, stdout: out.stdout, stderr: out.stderr, io: { env: {} }, catalogCache: new MemoryCatalogCache() });
    assert.equal(code, 4);
    const error = JSON.parse(out.out.text).error;
    assert.equal(error.code, "invalid_state");
    assert.equal(
      error.nextAction,
      `The connection state file cannot be read, so its sign-in cannot be revoked from here. Revoke the sign-in in the console under Access:\n${store.path}`,
    );
    assert.doesNotMatch(error.nextAction, /0600/);
    // The file is left as it was.
    assert.equal(await readFile(store.path, "utf8"), "{ not json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a symlinked state directory gets its own hint, which names the directory", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-state-"));
  try {
    await mkdir(join(dir, "real"));
    const link = join(dir, "link");
    await symlink(join(dir, "real"), link);
    const store = new StateStore(link);
    const expected = `Replace this directory with a private directory you own, then run the same command again:\n${link}`;
    const error = await store.update(() => {}).then(
      () => assert.fail("a symlinked directory is refused"),
      (e: unknown) => e,
    );
    assert.ok(error instanceof LocalDirectoryError);
    assert.equal(error.code, "unsafe_storage");
    assert.equal(error.exitCode, 2);
    assert.equal(error.nextAction, expected);
    // Sign-in hints keep it rather than pointing at the state file.
    const shown = signInFailure(error, URL_);
    assert.ok(shown instanceof CliError);
    assert.equal(shown.nextAction, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("logout in a symlinked state directory asks to keep the sign-in, never to start over empty", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-state-"));
  try {
    await mkdir(join(dir, "real"));
    await new StateStore(join(dir, "real")).update((state) => void Object.assign(state, signedInState(URL_, "agw_oat_1")));
    const link = join(dir, "link with space");
    await symlink(join(dir, "real"), link);
    const store = new StateStore(link);
    const transport = fakeTransport(async () => assert.fail("nothing is called before the state is read"));
    const out = sinks();
    const code = await main(["account", "logout", "--json"], { store, transport, stdout: out.stdout, stderr: out.stderr, io: { env: {} }, catalogCache: new MemoryCatalogCache() });
    assert.equal(code, 2);
    const error = JSON.parse(out.out.text).error;
    assert.equal(error.code, "unsafe_storage");
    assert.equal(
      error.nextAction,
      `Keep connection.json. Replace this directory with a private directory you own at the same path, move connection.json into it, then run agw account logout again:\n${link}\nIf that is not possible, revoke the sign-in in the console under Access.`,
    );
    // The sign-in is still there to be ended.
    assert.equal(JSON.parse(await readFile(join(dir, "real", "connection.json"), "utf8")).active.login.refreshToken, "agw_ort_test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** One `main` run with the store, transport and environment given. */
async function runWith(argv: string[], options: { store: ReturnType<typeof memoryStore>; handler: (path: string) => unknown; env?: Record<string, string>; openBrowser?: () => Promise<boolean> }) {
  const out = sinks();
  const transport = fakeTransport(async (path) => ({ data: await options.handler(path) }));
  const code = await main(argv, {
    store: options.store,
    transport,
    stdout: out.stdout,
    stderr: out.stderr,
    io: { env: options.env ?? {}, clock: fakeClock(), openBrowser: options.openBrowser ?? (async () => true) },
    catalogCache: new MemoryCatalogCache(),
  });
  return { code, out: out.out.text, err: out.err.text };
}

const SESSION = {
  session: {
    user: { id: "u1", name: null, email: "ops@example.com", emailVerified: true },
    account: { id: "org_1", name: "Acme" },
    role: "owner",
    grant: "manage",
    credentialType: "apiKey",
    accounts: [{ id: "org_1", name: "Acme", role: "owner" }],
  },
};

test("connect with AGW_MANAGEMENT_KEY keeps a sign-in already stored for the same gateway, and names the hosted one when no URL is given", async () => {
  const store = memoryStore(signedInState(URL_, "agw_oat_1"));
  const same = await runWith(["deployment", "connect", "--url", URL_, "--json"], { store, handler: () => SESSION, env: { AGW_MANAGEMENT_KEY: "agw_mgmt_env" } });
  assert.equal(same.code, 0, same.err);
  assert.equal(store.held.active?.login?.accessToken, "agw_oat_1");
  const hosted = await runWith(["deployment", "connect", "--json"], { store: memoryStore(), handler: () => SESSION, env: { AGW_MANAGEMENT_KEY: "agw_mgmt_env" } });
  assert.equal(hosted.code, 0, hosted.err);
  assert.match(hosted.err, /hosted gateway, https:\/\/console\.appaigateway\.com/);
});

test("deployment status checks the gateway with no credential, and a refused AGW_MANAGEMENT_KEY is an error", async () => {
  const notV2 = (path: string) => {
    if (path === "/v1/cli/capabilities") return { serverVersion: "0.22.1" };
    throw new CliError("not_found", "no", "", 3, { status: 404 });
  };
  const bare = await runWith(["deployment", "status", "--json"], { store: memoryStore({ schemaVersion: 1, active: { url: URL_ } }), handler: notV2 });
  assert.equal(JSON.parse(bare.out).error.code, "gateway_v1");
  const refused = await runWith(["deployment", "status", "--json"], {
    store: memoryStore({ schemaVersion: 1, active: { url: URL_ } }),
    handler: () => {
      throw new CliError("auth_required", "no", "", 3, { status: 401 });
    },
    env: { AGW_MANAGEMENT_KEY: "agw_mgmt_bad" },
  });
  assert.equal(refused.code, 3);
  assert.equal(JSON.parse(refused.out).error.code, "auth_required");
});

test("the hand-off link file is removed once the command stops waiting, and a notice is cleaned of control characters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const store = memoryStore(signedInState(URL_, "agw_oat_1"));
    const real = new StateStore(dir);
    let written = "";
    store.handoffFile = async (id: string, url: string) => (written = await real.handoffFile(id, url));
    let reads = 0;
    const result = await runWith(["provider", "add", "--type", "openai", "--browser"], {
      store,
      openBrowser: async () => false,
      handler: (path) => {
        if (path === "/v2/admin/provider-handoffs")
          return { id: "op_5", kind: "provider.add", url: `${URL_}/approve/op_5#proof`, expiresAt: "2026-11-20T10:15:00.000Z", notice: "same\u001b[31m request" };
        reads++;
        return reads < 2
          ? { id: "op_5", kind: "provider.add.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" }
          : { id: "op_5", kind: "provider.add.browser", state: "completed", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z", result: { provider: PROVIDER } };
      },
    });
    assert.equal(result.code, 0, result.err);
    assert.ok(written);
    await assert.rejects(stat(written));
    assert.doesNotMatch(result.err, /\u001b/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("connect with AGW_MANAGEMENT_KEY leaves the stored sign-in's account beside it, and a key's command names no stored account", async () => {
  const store = memoryStore(signedInState(URL_, "agw_oat_1"));
  const other = { ...SESSION, session: { ...SESSION.session, account: { id: "org_9", name: "Other" } } };
  const connected = await runWith(["deployment", "connect", "--url", URL_, "--json"], { store, handler: () => other, env: { AGW_MANAGEMENT_KEY: "agw_mgmt_env" } });
  assert.equal(connected.code, 0, connected.err);
  assert.equal(store.held.active?.account?.id, "org_1");
  const json = JSON.parse(connected.out);
  assert.equal(json.result.account.id, "org_9");
  assert.equal(json.context.accountId, undefined);
});

test("app update refuses --revision beside the shortcuts", async () => {
  const result = await run(["app", "update", "app_1", "--status", "disabled", "--revision", "7", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(result.json().error.code, "conflicting_flags");
});

test("after logout, no command names the signed-out account", async () => {
  const store = memoryStore(signedInState(URL_, "agw_oat_1"));
  const out = sinks();
  const transport = fakeTransport(async (path) => {
    if (path === "/v2/console/capabilities") return { data: { billing: false, registrationOpen: true, googleAuth: false, oauth: true } };
    throw new Error(`unexpected ${path}`);
  }, () => ({ status: 200, data: {} }));
  const io = { env: {}, clock: fakeClock() };
  assert.equal(await main(["account", "logout", "--json"], { store, transport, stdout: out.stdout, stderr: out.stderr, io, catalogCache: new MemoryCatalogCache() }), 0);
  assert.equal(store.held.active?.account, undefined);
  // A state that still carries an account but no sign-in names none either.
  store.held = { schemaVersion: 1, active: { url: URL_, account: { id: "org_1", name: "Acme" } } };
  const status = sinks();
  const code = await main(["deployment", "status", "--json"], { store, transport, stdout: status.stdout, stderr: status.stderr, io, catalogCache: new MemoryCatalogCache() });
  assert.equal(code, 0, status.err.text);
  assert.equal(JSON.parse(status.out.text).context.accountId, undefined);
});

test("app conversations downloads batches and the media they name, and skips what is already there", async () => {
  const { gzipSync } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const media = `2026-11-01/media/${createHash("sha256").update(new Uint8Array([1, 2, 3])).digest("hex")}.png`;
  const batch = gzipSync(`{"v":1,"request":{"image":"agw-media:${media}"}}\n`);
  const name = "2026-11-01/010203-aaaaaaaa.jsonl.gz";
  const output = await mkdtemp(join(tmpdir(), "agw-conversations-"));
  try {
    const answer = (path: string, options: RequestOptions) => {
      if (path.startsWith("/v2/admin/apps/app_1/conversations/file")) {
        assert.equal(options.binary, true);
        const file = new URL(path, URL_).searchParams.get("name");
        return file === name ? new Uint8Array(batch) : new Uint8Array([1, 2, 3]);
      }
      assert.match(path, /^\/v2\/admin\/apps\/app_1\/conversations\?/);
      assert.equal(new URL(path, URL_).searchParams.get("from"), "2026-11-01");
      return { app_id: "app_1", files: [{ name, size: batch.byteLength, records: 1, uploaded_at: "2026-11-01T01:02:03.000Z" }], next_cursor: null };
    };
    const argv = ["app", "conversations", "app_1", "--from", "2026-11-01", "--to", "2026-11-02", "--output", output, "--media", "--json"];
    const first = await run(argv, answer);
    assert.equal(first.code, 0, first.err);
    assert.deepEqual(
      { files: first.json().result.files, downloaded: first.json().result.downloaded, media: first.json().result.media },
      { files: 1, downloaded: 1, media: 1 },
    );
    assert.deepEqual(await readFile(join(output, name)), batch);
    assert.equal((await stat(join(output, media))).size, 3);

    const again = await run(argv, answer);
    assert.equal(again.code, 0, again.err);
    assert.equal(again.json().result.downloaded, 0);
    assert.equal(again.json().result.media, 0);
    assert.equal(again.calls.filter((call) => call.path.includes("/conversations/file")).length, 0);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("app conversations downloads again a media file whose content does not match its name, and leaves nothing half-written (Sol round 7)", async () => {
  const { gzipSync } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const { mkdir, readdir } = await import("node:fs/promises");
  const good = new Uint8Array([1, 2, 3]);
  const media = `2026-11-01/media/${createHash("sha256").update(good).digest("hex")}.png`;
  const batch = gzipSync(`{"v":1,"request":{"image":"agw-media:${media}"}}\n`);
  const name = "2026-11-01/010203-aaaaaaaa.jsonl.gz";
  const output = await mkdtemp(join(tmpdir(), "agw-conversations-"));
  try {
    const listing = (path: string) => {
      assert.match(path, /^\/v2\/admin\/apps\/app_1\/conversations\?/);
      return { app_id: "app_1", files: [{ name, size: batch.byteLength, records: 1, uploaded_at: "2026-11-01T01:02:03.000Z" }], next_cursor: null };
    };
    const argv = ["app", "conversations", "app_1", "--from", "2026-11-01", "--to", "2026-11-02", "--output", output, "--media", "--json"];

    // An earlier export was cut short: a media file of the right name holds the wrong bytes.
    await mkdir(join(output, "2026-11-01", "media"), { recursive: true });
    await writeFile(join(output, media), new Uint8Array([1, 2]));
    const repaired = await run(argv, (path: string) => {
      if (!path.startsWith("/v2/admin/apps/app_1/conversations/file")) return listing(path);
      const file = new URL(path, URL_).searchParams.get("name");
      return file === name ? new Uint8Array(batch) : good;
    });
    assert.equal(repaired.code, 0, repaired.err);
    assert.equal(repaired.json().result.media, 1);
    assert.deepEqual(new Uint8Array(await readFile(join(output, media))), good);

    // A download that fails part way leaves no file under the real name, and no temporary file.
    await rm(join(output, media));
    const failed = await run(argv, (path: string) => {
      if (!path.startsWith("/v2/admin/apps/app_1/conversations/file")) return listing(path);
      const file = new URL(path, URL_).searchParams.get("name");
      if (file === name) return new Uint8Array(batch);
      throw new CliError("network_error", "connection reset");
    });
    assert.notEqual(failed.code, 0);
    await assert.rejects(stat(join(output, media)));
    assert.deepEqual((await readdir(join(output, "2026-11-01", "media"))).filter((file) => file.endsWith(".part")), []);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("app conversations keeps going past a media name the gateway does not hold, and lists it (Sol round 8)", async () => {
  const { gzipSync } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const good = new Uint8Array([1, 2, 3]);
  const real = `2026-11-01/media/${createHash("sha256").update(good).digest("hex")}.png`;
  // A prompt that quotes an example media name, which never was a file.
  const quoted = `2026-11-01/media/${"b".repeat(64)}.png`;
  const batch = gzipSync(`{"v":1,"request":{"text":"see agw-media:${quoted}","image":"agw-media:${real}"}}\n`);
  const name = "2026-11-01/010203-aaaaaaaa.jsonl.gz";
  const output = await mkdtemp(join(tmpdir(), "agw-conversations-"));
  try {
    const argv = ["app", "conversations", "app_1", "--from", "2026-11-01", "--to", "2026-11-02", "--output", output, "--media", "--json"];
    const result = await run(argv, (path: string) => {
      if (!path.startsWith("/v2/admin/apps/app_1/conversations/file")) {
        return { app_id: "app_1", files: [{ name, size: batch.byteLength, records: 1, uploaded_at: "2026-11-01T01:02:03.000Z" }], next_cursor: null };
      }
      const file = new URL(path, URL_).searchParams.get("name");
      if (file === name) return new Uint8Array(batch);
      if (file === real) return good;
      throw new CliError("not_found", "File not found", "Check the name.", 2, { status: 404 });
    });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.json().result.media, 1);
    assert.deepEqual(result.json().result.missing_media, [quoted]);
    assert.deepEqual(new Uint8Array(await readFile(join(output, real))), good);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("app conversations refuses a file name that would land outside its folder, and a malformed day", async () => {
  const output = await mkdtemp(join(tmpdir(), "agw-conversations-"));
  try {
    const outside = await run(["app", "conversations", "app_1", "--output", output, "--json"], () => ({
      app_id: "app_1",
      files: [{ name: "../escape.jsonl.gz", size: 1, records: 1, uploaded_at: "2026-11-01T01:02:03.000Z" }],
      next_cursor: null,
    }));
    assert.notEqual(outside.code, 0);
    assert.match(outside.out + outside.err, /outside the export folder/);
    await assert.rejects(stat(join(output, "..", "escape.jsonl.gz")));

    const badDay = await run(["app", "conversations", "app_1", "--from", "2026-13-40", "--output", output, "--json"], () => assert.fail("nothing is asked"));
    assert.notEqual(badDay.code, 0);
    assert.match(badDay.out + badDay.err, /YYYY-MM-DD/);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("operation wait exits 5 when it stops waiting, and the step stays open", async () => {
  const result = await run(["operation", "wait", "op_7", "--timeout", "4", "--json"], (path) => {
    assert.equal(path, "/v2/admin/operations/op_7");
    return { id: "op_7", kind: "provider.add.browser", state: "pending", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z" };
  });
  assert.equal(result.code, 5);
  const error = result.json().error;
  assert.equal(error.code, "operation_pending");
  assert.match(error.nextAction, /agw operation wait op_7/);
});

test("support send opens a ticket with what agw adds: its version and the context named, once the person said yes", async () => {
  const sent: unknown[] = [];
  const answer = { status: "sent", reference: "SUP-7F3K2Q", replyTo: "person@example.test", duplicate: false };
  const result = await run(
    ["support", "send", "--type", "Bug", "--message", " Streams stop halfway. ", "--context", "app_id=demo", "--context", "request_id=r1", "--yes", "--json"],
    (path, options) => {
      assert.equal(path, "/v2/admin/support");
      sent.push(options.body);
      return answer;
    },
  );
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(sent, [{ kind: "bug", message: "Streams stop halfway.", context: { app_id: "demo", request_id: "r1" }, client: `agw ${VERSION}` }]);
  assert.deepEqual(result.json().result, answer);

  // Shown plainly: the reference to quote and where the reply goes.
  const human = await run(["support", "send", "--type", "support", "--message", "Hi", "--yes"], () => ({ ...answer, duplicate: true }));
  assert.match(human.out, /Already sent as SUP-7F3K2Q in the last ten minutes; nothing new was sent\.\nReplies go to person@example\.test/u);
});

test("support send reads the message from stdin, and sends nothing without a yes, a valid type or well-formed context", async () => {
  const out = sinks();
  let body: { message?: string } | undefined;
  const transport = fakeTransport(async (_path, options) => {
    body = options.body as { message: string };
    return { data: { status: "sent", reference: "SUP-1", replyTo: "a@example.test", duplicate: false } };
  });
  const code = await main(["support", "send", "--type", "feedback", "--message-stdin", "--yes", "--json"], {
    store: memoryStore(signedInState(URL_, "agw_oat_1")),
    transport,
    stdout: out.stdout,
    stderr: out.stderr,
    io: { env: {}, clock: fakeClock(), openBrowser: async () => true },
    catalogCache: new MemoryCatalogCache(),
    stdin: async () => "From stdin.\n",
  });
  assert.equal(code, 0, out.err.text);
  assert.equal(body?.message, "From stdin.");

  // No terminal to ask on: the person must have agreed already, said with --yes.
  const unconfirmed = await run(["support", "send", "--type", "bug", "--message", "x", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(unconfirmed.json().error.code, "confirmation_required");
  const kind = await run(["support", "send", "--type", "complaint", "--message", "x", "--yes", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(kind.json().error.code, "invalid_input");
  const context = await run(["support", "send", "--type", "bug", "--message", "x", "--context", "app_id", "--yes", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(context.json().error.code, "invalid_input");
  const both = await run(["support", "send", "--type", "bug", "--message", "x", "--message-stdin", "--yes", "--json"], () => assert.fail("nothing is sent"));
  assert.equal(both.json().error.code, "conflicting_flags");
});

test("the support preview shows control characters as codes and keeps line breaks", async () => {
  const message = "First line\nSecond \u001b[31mred\u0007 \u202Eturned\r";
  const shown = preview("bug", message, { "app\u001b": "demo\u0000" });
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/.test(shown), false);
  assert.match(shown, /First line\nSecond \\u001b\[31mred\\u0007 \\u202eturned\\u000d/);
  assert.match(shown, /app\\u001b: demo\\u0000/);

  // Only the preview changes: the message is sent as written.
  const sent: unknown[] = [];
  const result = await run(["support", "send", "--type", "bug", "--message", "Line one\nLine \u001b[31mtwo", "--yes", "--json"], (_path, options) => {
    sent.push((options.body as { message: string }).message);
    return { status: "sent", reference: "SUP-7F3K2Q", replyTo: "person@example.test", duplicate: false };
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(sent, ["Line one\nLine \u001b[31mtwo"]);
});

const METADATA = { id: "key_9", name: "Initial key", key_prefix: "sec_abcdefgh", created_at: "2026-11-20T10:01:00.000Z" };

test("with split keys on, app add makes the app with no key unless a key file was asked for, and never a second app", async () => {
  const keysPage = `${URL_}/apps/app_1/keys`;
  const refused = () => {
    throw new CliError("split_keys_unsupported", "The gateway refused the request (HTTP 409): split keys are on.", "", 3, { status: 409, reason: "first_key" });
  };
  const keys = await mkdtemp(join(tmpdir(), "agw-v2-"));
  try {
    const store = memoryStore(signedInState(URL_, "agw_oat_1"));
    store.keyOutput = new StateStore(keys).keyOutput.bind(new StateStore(keys));
    const bodies: unknown[] = [];
    const handler = (path: string, options: RequestOptions) => {
      if (path === "/v2/admin/apps/app_1/key-handoffs") return { id: "op_k", kind: "app.key.add", url: `${URL_}/app-key/op_k?app=app_1&account_id=acc_1&proof=p`, expiresAt: "2026-11-20T10:15:00.000Z" };
      if (path === "/v2/admin/operations/op_k") return { id: "op_k", kind: "app.key.add.browser", state: "completed", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z", result: { app_id: "app_1", api_key: METADATA } };
      bodies.push(options.body);
      return (options.body as { without_first_key?: boolean }).without_first_key ? { app: APP, api_key: null, make_key_at: keysPage } : refused();
    };
    const made = await run(["app", "add", "--type", "server", "--name", "Backend"], handler, store);
    assert.equal(made.code, 0, made.err);
    assert.match(made.err, /browser window that opened/);
    assert.match(made.out, /Key Initial key \(key_9\), starting sec_abcdefgh/);
    assert.deepEqual(bodies, [{ name: "Backend", config: APP.config }, { name: "Backend", config: APP.config, without_first_key: true }]);

    // A key file asked for: nothing is created, and the person is told how to go on.
    bodies.length = 0;
    const asked = await run(["app", "add", "--type", "server", "--name", "Backend", "--key-output", join(keys, "backend.key"), "--json"], handler, store);
    assert.notEqual(asked.code, 0);
    assert.equal(asked.json().error.code, "split_keys_unsupported");
    assert.equal(bodies.length, 1);
    await assert.rejects(stat(join(keys, "backend.key")));

    // A document asking for no first key, with a key file: refused before anything is sent (Sol, #284 round 2).
    const file = join(keys, "app.json");
    await writeFile(file, JSON.stringify({ name: "Backend", config: APP.config, without_first_key: true }));
    bodies.length = 0;
    const conflicting = await run(["app", "add", "--file", file, "--key-output", join(keys, "backend.key"), "--json"], handler, store);
    assert.equal(conflicting.json().error.code, "conflicting_flags");
    assert.equal(bodies.length, 0);

    // Another split-key refusal, such as an ElevenLabs agent check, is not retried.
    let agentCalls = 0;
    const agent = await run(["app", "add", "--type", "server", "--name", "Backend", "--json"], () => {
      agentCalls++;
      throw new CliError("split_keys_unsupported", "agent checks don't work with split keys on", "", 3, { status: 409 });
    }, store);
    assert.equal(agent.json().error.code, "split_keys_unsupported");
    assert.equal(agentCalls, 1);

    // Split keys turned off before the retry: the key the gateway made after all is written, as on a first try.
    let first = true;
    const turnedOff = await run(["app", "add", "--type", "server", "--name", "Backend", "--json"], () => (first ? ((first = false), refused()) : { app: APP, api_key: KEY }), store);
    assert.equal(turnedOff.code, 0, turnedOff.err);
    const stored = turnedOff.json().result.key;
    assert.equal(stored.id, KEY.id);
    assert.equal((await readFile(stored.storagePath, "utf8")).trim(), KEY.key);
  } finally {
    await rm(keys, { recursive: true, force: true });
  }
});

/** A signed-in store whose new key files go to a fresh private folder. */
async function keyFileStore() {
  const store = memoryStore(signedInState(URL_, "agw_oat_1"));
  const dir = await mkdtemp(join(tmpdir(), "agw-v2-"));
  store.keyOutput = new StateStore(dir).keyOutput.bind(new StateStore(dir));
  return store;
}

test("with split keys on, app key add opens the key's console page, prints its link, and waits for the key's name and id", async () => {
  const store = await keyFileStore();
  const stepUrl = `${URL_}/app-key/op_k?app=app_1&account_id=acc_1&proof=p`;
  const refused = () => {
    throw new CliError("split_keys_unsupported", "The gateway refused the request (HTTP 409): split keys are on.", "", 3, { status: 409, reason: "app_key" });
  };
  const paths: string[] = [];
  const handler = (path: string, options: RequestOptions) => {
    paths.push(path);
    if (path === "/v2/admin/apps/app_1/keys") return refused();
    if (path === "/v2/admin/apps/app_1/key-handoffs") {
      assert.deepEqual(options.body, { name: "CI" });
      return { id: "op_k", kind: "app.key.add", url: stepUrl, expiresAt: "2026-11-20T10:15:00.000Z" };
    }
    assert.equal(path, "/v2/admin/operations/op_k");
    return { id: "op_k", kind: "app.key.add.browser", state: "completed", createdAt: "2026-11-20T10:00:00.000Z", expiresAt: "2026-11-20T10:15:00.000Z", result: { app_id: "app_1", api_key: { ...METADATA, name: "CI" } } };
  };
  const made = await run(["app", "key", "add", "app_1", "--name", "CI"], handler, store);
  assert.equal(made.code, 0, made.err);
  assert.match(made.err, /browser window that opened, then copy it there\.\nIf your browser didn't open, go to https:\/\/console\.gw\.example\/app-key\/op_k\?app=app_1&account_id=acc_1&proof=p/);
  assert.match(made.out, /Created a key for app_1\nKey CI \(key_9\), starting sec_abcdefgh/);
  assert.doesNotMatch(made.out, /Written to/);

  // --json answers the waiting step at once, with its link, for an agent to hand to the person.
  paths.length = 0;
  const pending = await run(["app", "key", "add", "app_1", "--name", "CI", "--json"], handler, store);
  assert.equal(pending.code, 0, pending.err);
  assert.deepEqual(pending.json().result, { app_id: "app_1", key_step: { id: "op_k", url: stepUrl, expiresAt: "2026-11-20T10:15:00.000Z" } });
  assert.deepEqual(paths, ["/v2/admin/apps/app_1/keys", "/v2/admin/apps/app_1/key-handoffs"]);

  // --no-open only prints the link.
  const unopened = await run(["app", "key", "add", "app_1", "--name", "CI", "--no-open", "--no-input"], handler, store);
  assert.equal(unopened.code, 0, unopened.err);
  assert.match(unopened.err, /Make the key with your passkey at https:\/\/console\.gw\.example\/app-key\/op_k\?/);
  assert.match(unopened.out, /Make the key at: .*\nYou make it there with your passkey, by 2026-11-20T10:15:00.000Z\. Run agw operation wait op_k to wait for it\./);

  // A key file asked for: no step is opened.
  paths.length = 0;
  const filed = await run(["app", "key", "add", "app_1", "--name", "CI", "--key-output", join(tmpdir(), `agw-${Date.now()}.key`), "--json"], handler, store);
  assert.equal(filed.json().error.code, "split_keys_unsupported");
  assert.deepEqual(paths, ["/v2/admin/apps/app_1/keys"]);
});

test("with split keys on, a new iOS app's first key is made in the browser; an older gateway leaves the app as before", async () => {
  const names: unknown[] = [];
  const ios = await run(["app", "add", "--name", "My App", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app", "--json"], (path, options) => {
    if (path === "/v2/admin/apps/app_1/key-handoffs") {
      names.push(options.body);
      return { id: "op_i", kind: "app.key.add", url: `${URL_}/app-key/op_i?app=app_1&account_id=acc_1&proof=p`, expiresAt: "2026-11-20T10:15:00.000Z" };
    }
    return { app: { ...APP, name: "My App" }, api_key: null };
  });
  assert.equal(ios.code, 0, ios.err);
  assert.deepEqual(names, [{ name: "First version" }]);
  assert.equal(ios.json().result.key_step.id, "op_i");

  const notFound = () => {
    throw new CliError("not_found", "The gateway refused the request (HTTP 404): Nothing is served at this path.", "", 3, { status: 404 });
  };
  const olderIos = await run(["app", "add", "--name", "My App", "--team-id", "ABCDE12345", "--bundle-id", "com.example.app", "--json"], (path) =>
    path.endsWith("/key-handoffs") ? notFound() : { app: { ...APP, name: "My App" }, api_key: null },
  );
  assert.equal(olderIos.code, 0, olderIos.err);
  assert.deepEqual(Object.keys(olderIos.json().result).sort(), ["app", "key"]);

  const olderServer = await run(["app", "add", "--type", "server", "--name", "Backend", "--json"], (path, options) => {
    if (path.endsWith("/key-handoffs")) return notFound();
    if ((options.body as { without_first_key?: boolean }).without_first_key) return { app: APP, api_key: null, make_key_at: `${URL_}/apps/app_1/keys` };
    throw new CliError("split_keys_unsupported", "split keys are on", "", 3, { status: 409, reason: "first_key" });
  }, await keyFileStore());
  assert.equal(olderServer.code, 0, olderServer.err);
  assert.equal(olderServer.json().result.make_key_at, `${URL_}/apps/app_1/keys`);
});

test("a key step that can't open still answers the app it made, and an older gateway's app key add says what it always said", async () => {
  const keysPage = `${URL_}/apps/app_1/keys`;
  const busy = await run(["app", "add", "--type", "server", "--name", "Backend", "--json"], (path, options) => {
    if (path.endsWith("/key-handoffs")) throw new CliError("rate_limited", "The gateway refused the request (HTTP 429): too many.", "", 3, { status: 429 });
    if ((options.body as { without_first_key?: boolean }).without_first_key) return { app: APP, api_key: null, make_key_at: keysPage };
    throw new CliError("split_keys_unsupported", "split keys are on", "", 3, { status: 409, reason: "first_key" });
  }, await keyFileStore());
  assert.equal(busy.code, 0, busy.err);
  assert.equal(busy.json().result.make_key_at, keysPage);
  assert.match(busy.err, /The app is created, but its key step could not open/);

  const older = await run(["app", "key", "add", "app_1", "--name", "CI", "--json"], (path) => {
    if (path.endsWith("/key-handoffs")) throw new CliError("not_found", "Nothing is served at this path.", "", 3, { status: 404 });
    throw new CliError("split_keys_unsupported", `Make the key on the app's Keys page: ${keysPage}`, "", 3, { status: 409, reason: "app_key" });
  }, await keyFileStore());
  assert.equal(older.json().error.code, "split_keys_unsupported");
  assert.match(older.json().error.message, /Keys page/);
});
