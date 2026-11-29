/**
 * The v2 deploy (`deploy.ts`, `deploy-lib.ts`) and the relay's config (plan
 * step 9a). The deploy runs against a stand-in for Wrangler that records its
 * calls, so no account is needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deployedVar,
  deployProblems,
  latestVersionIds,
  prebuiltProblems,
  RELAY_CODE_UPDATE,
  sourceProblems,
  relayUrlFromConfig,
  relayUrlFromDeployOutput,
  secretNamesFromList,
  secretProblems,
  VAULT_CLOUDFLARE_STAND_IN,
  type WorkerConfig,
} from "./deploy-lib.ts";

const V2_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const { experimental_readRawConfig } = await import("wrangler");
const read = (path: string): WorkerConfig => (experimental_readRawConfig({ config: path }) as { rawConfig: WorkerConfig }).rawConfig;
/** A ticket public key as a profile sets it: the tracked configs can't hold a deployment's own. */
const TICKET_KEY = "A".repeat(43);
const withTicketKey = (config: WorkerConfig): WorkerConfig => ({ ...config, vars: { ...config.vars, RELAY_TICKET_PUBLIC_KEY: TICKET_KEY } });
const tracked = () => ({
  main: read(join(V2_DIR, "wrangler.jsonc")),
  vault: withTicketKey(read(join(V2_DIR, "vault", "wrangler.jsonc"))),
  relay: withTicketKey(read(join(V2_DIR, "relay", "wrangler.jsonc"))),
});

test("the tracked configs fit together, and the relay keeps open sessions through a deploy", () => {
  const { main, vault, relay } = tracked();
  assert.deepEqual(deployProblems(main, vault, relay), []);
  assert.deepEqual(relay.durable_objects?.code_update_strategy, RELAY_CODE_UPDATE);
  assert.equal(RELAY_CODE_UPDATE.max_delay, 2400);
});

test("a relay config without its code-update setting is refused", () => {
  const { main, vault, relay } = tracked();
  const without = { ...relay, durable_objects: { ...relay.durable_objects, code_update_strategy: undefined } };
  assert.match(deployProblems(main, vault, without).join("\n"), /code_update_strategy/u);
  const shorter = { ...relay, durable_objects: { code_update_strategy: { mode: "deferred", max_delay: 300 } } };
  assert.match(deployProblems(main, vault, shorter).join("\n"), /code_update_strategy/u);
});

test("a relay location hint is optional, and only a known one is taken", () => {
  const { main, vault, relay } = tracked();
  assert.equal(relay.vars?.RELAY_LOCATION_HINT, undefined);
  const hinted = (value: unknown): WorkerConfig => ({ ...relay, vars: { ...relay.vars, RELAY_LOCATION_HINT: value } as WorkerConfig["vars"] });
  for (const good of ["enam", "apac-ne", "apac-se"]) assert.deepEqual(deployProblems(main, vault, hinted(good)), []);
  for (const bad of ["ENAM", "us-east", "", 1]) assert.match(deployProblems(main, vault, hinted(bad)).join("\n"), /RELAY_LOCATION_HINT/u);
});

test("bindings must name the Workers deployed with them", () => {
  const { main, vault, relay } = tracked();
  assert.match(deployProblems(main, { ...vault, name: "other-vault" }, relay).join("\n"), /VAULT binding/u);
  assert.match(deployProblems({ ...main, name: "other-gateway" }, vault, relay).join("\n"), /MAIN binding/u);
});

test("a kms vault holds no local setting, and only the vault holds vault settings", () => {
  const { main, vault, relay } = tracked();
  const kms = { ...vault, vars: { SECRET_VAULT_MODE: "kms", SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION: "1", RELAY_TICKET_PUBLIC_KEY: TICKET_KEY } };
  assert.match(deployProblems(main, kms, relay).join("\n"), /SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION/u);
  assert.deepEqual(deployProblems(main, { ...vault, vars: { SECRET_VAULT_MODE: "kms", RELAY_TICKET_PUBLIC_KEY: TICKET_KEY } }, relay), []);
  assert.match(deployProblems({ ...main, vars: { SECRET_VAULT_MODE: "local" } }, vault, relay).join("\n"), /from the gateway config/u);
  assert.match(deployProblems(main, vault, { ...relay, vars: { ...relay.vars, SECRET_VAULT_MODE: "local" } }).join("\n"), /from the relay config/u);
});

test("the relay's address comes from its custom domain or from Wrangler's output", () => {
  assert.equal(relayUrlFromConfig({ routes: [{ pattern: "relay.example.com", custom_domain: true }] }), "https://relay.example.com");
  assert.equal(relayUrlFromConfig({ routes: [{ pattern: "example.com/relay/*", zone_name: "example.com" }] }), undefined);
  const output = "Uploaded agw-test-v2-relay (1.2 sec)\nDeployed agw-test-v2-relay triggers\n  https://agw-test-v2-relay.team-1.workers.dev\nCurrent Version ID: x";
  assert.equal(relayUrlFromDeployOutput(output, "agw-test-v2-relay"), "https://agw-test-v2-relay.team-1.workers.dev");
  assert.equal(relayUrlFromDeployOutput("https://agw-test-v2.team-1.workers.dev", "agw-test-v2-relay"), undefined);
});

test("the gateway's current RELAY_URL is read from its newest deployment", () => {
  const list = JSON.stringify([
    { created_on: "2026-11-01T00:00:00Z", versions: [{ version_id: "old" }] },
    { created_on: "2026-11-20T00:00:00Z", versions: [{ version_id: "new" }] },
  ]);
  assert.deepEqual(latestVersionIds(list), ["new"]);
  assert.deepEqual(latestVersionIds("[]"), []);
  const version = JSON.stringify({ resources: { bindings: [{ name: "RELAY_URL", type: "plain_text", text: "https://r.example.com" }] } });
  assert.equal(deployedVar(version, "RELAY_URL"), "https://r.example.com");
  assert.equal(deployedVar(JSON.stringify({ resources: { bindings: [] } }), "RELAY_URL"), undefined);
});

test("the relay imports nothing from the gateway (plan section 5.2)", () => {
  const dir = join(V2_DIR, "relay", "src");
  for (const file of readdirSync(dir)) {
    const source = readFileSync(join(dir, file), "utf8");
    for (const [, from] of source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gmu)) {
      assert.ok(from!.startsWith("./") || from!.startsWith("cloudflare:"), `${file} imports ${from}`);
    }
  }
});

/** A stand-in for Wrangler: logs each call, prints a workers.dev address for the relay, and knows no deployment. */
function fakeWrangler(dir: string): { bin: string; calls: () => string[][] } {
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "wrangler");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const config = args[args.indexOf("--config") + 1] || "";
const worker = config.includes("/vault/") ? "vault" : config.includes("/relay/") ? "relay" : "gateway";
if (args[0] === "deployments") {
  // FAKE_GATEWAY: "missing" (a first install), "offline" (the lookup fails), or a deployed RELAY_URL.
  const gateway = process.env.FAKE_GATEWAY || "missing";
  if (gateway === "missing") { console.error("This Worker does not exist on your account. [code: 10007]"); process.exit(1); }
  if (gateway === "offline") { console.error("fetch failed"); process.exit(1); }
  process.stdout.write(JSON.stringify([{ created_on: "2026-11-20T00:00:00Z", versions: [{ version_id: "v1" }] }]));
  process.exit(0);
}
if (args[0] === "versions" && args[1] === "view") {
  const gateway = process.env.FAKE_GATEWAY;
  if (gateway === "view-fails") { console.error("Authentication error [code: 10000]"); process.exit(1); }
  const bindings = gateway === "secrets-only" ? [] : [{ name: "RELAY_URL", type: "plain_text", text: gateway }];
  process.stdout.write(JSON.stringify({ resources: { bindings } }));
  process.exit(0);
}
if (args[0] === "secret" && args[1] === "list") {
  // FAKE_SECRETS: the secret names each Worker holds, as JSON by worker; none by default.
  const held = JSON.parse(process.env.FAKE_SECRETS || "{}")[worker];
  if (held === "missing") { console.error('Worker "x" not found.'); process.exit(1); }
  if (held === "offline") { console.error("fetch failed"); process.exit(1); }
  process.stdout.write(JSON.stringify((held || []).map((name) => ({ name, type: "secret_text" }))));
  process.exit(0);
}
if (args[0] === "deploy" && worker === "relay" && !process.env.FAKE_NO_RELAY_URL) console.log("  https://app-ai-gateway-v2-relay.team-1.workers.dev");
`,
  );
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) };
}

/** A prebuilt folder: the gateway's bundle and the console. The vault and the relay come from the checkout. */
function prebuiltDir(dir: string): string {
  const out = join(dir, "prebuilt");
  mkdirSync(join(out, "worker"), { recursive: true });
  writeFileSync(join(out, "worker", "index.js"), "export default {};\n");
  mkdirSync(join(out, "console"), { recursive: true });
  return out;
}

function deploy(args: string[], bin: string, extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, APP_AI_GATEWAY_WRANGLER_BIN: bin, ...extra };
  return spawnSync(process.execPath, ["--experimental-strip-types", join(V2_DIR, "scripts", "deploy.ts"), ...args], {
    cwd: V2_DIR,
    encoding: "utf8",
    env,
  });
}

/** Copies of the three tracked configs as a temporary profile, removed after the test. */
function profileCopies(t: { after: (fn: () => void) => void }): { profile: string; edit: (worker: "main" | "vault" | "relay", change: (text: string) => string) => void } {
  const profile = `t${process.pid}${Math.random().toString(36).slice(2, 7)}`;
  const files = { main: "wrangler.jsonc", vault: "vault/wrangler.jsonc", relay: "relay/wrangler.jsonc" };
  const copies = Object.fromEntries(
    Object.entries(files).map(([worker, file]) => [worker, join(V2_DIR, file.replace("wrangler.jsonc", `wrangler.${profile}.jsonc`))]),
  ) as Record<keyof typeof files, string>;
  t.after(() => {
    for (const copy of Object.values(copies)) rmSync(copy, { force: true });
    // What a prebuilt deploy writes beside the gateway's config.
    rmSync(join(V2_DIR, `wrangler.${profile}.prebuilt.generated.jsonc`), { force: true });
  });
  for (const [worker, file] of Object.entries(files)) cpSync(join(V2_DIR, file), copies[worker as keyof typeof files]);
  const edit = (worker: keyof typeof files, change: (text: string) => string) => writeFileSync(copies[worker], change(readFileSync(copies[worker], "utf8")));
  // Each profile sets the ticket key, as a real one does.
  edit("vault", (text) => text.replace('"vars": {', `"vars": { "RELAY_TICKET_PUBLIC_KEY": "${TICKET_KEY}",`));
  edit("relay", (text) => text.replace('"name": "app-ai-gateway-v2-relay",', `"name": "app-ai-gateway-v2-relay",\n  "vars": { "RELAY_TICKET_PUBLIC_KEY": "${TICKET_KEY}" },`));
  return { profile, edit };
}

const kind = (call: string[]): string => {
  const config = call[call.indexOf("--config") + 1] ?? "";
  return `${call.slice(0, call[0] === "d1" ? 3 : 1).join(" ")} ${config.includes("/vault/") ? "vault" : config.includes("/relay/") ? "relay" : "gateway"}`;
};

test("a deploy goes vault, migrations, gateway, relay, and gives the gateway the relay's address", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  // Prebuilt, so the test doesn't build the console.
  const run = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin);
  assert.equal(run.status, 0, run.stderr);
  const deploys = fake.calls().filter((call) => !["deployments", "versions", "secret"].includes(call[0]!));
  assert.deepEqual(deploys.map(kind), ["deploy vault", "d1 migrations apply gateway", "deploy gateway", "deploy relay", "deploy gateway"]);
  // A first install: the gateway learns the relay's address once the relay exists.
  assert.ok(!deploys[2]!.includes("--var"));
  assert.ok(deploys[4]!.includes("RELAY_URL:https://app-ai-gateway-v2-relay.team-1.workers.dev"));
  // Every call is pinned to the config's top level: a CLOUDFLARE_ENV in the shell or a .env file is never used.
  for (const call of fake.calls()) {
    const at = call.indexOf("--env");
    assert.ok(at !== -1 && call[at + 1] === "", call.join(" "));
  }
});

test("a profile whose relay drops its code-update setting deploys nothing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  const profile = `t${process.pid}`;
  const files = ["wrangler.jsonc", "vault/wrangler.jsonc", "relay/wrangler.jsonc"].map((file) => [join(V2_DIR, file), join(V2_DIR, file.replace("wrangler.jsonc", `wrangler.${profile}.jsonc`))] as const);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [, copy] of files) rmSync(copy, { force: true });
  });
  for (const [original, copy] of files) cpSync(original, copy);
  const relayCopy = files[2]![1];
  writeFileSync(relayCopy, readFileSync(relayCopy, "utf8").replace(/"code_update_strategy"[^}]*\},?/u, ""));
  const fake = fakeWrangler(dir);
  const run = deploy(["--profile", profile, "--dry-run"], fake.bin);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /Nothing was deployed/u);
  assert.match(run.stderr, /code_update_strategy/u);
});

test("the relay and the vault must carry the same ticket key, which a deployment sets, never the tracked config (step 9a)", () => {
  const raw = { main: read(join(V2_DIR, "wrangler.jsonc")), vault: read(join(V2_DIR, "vault", "wrangler.jsonc")), relay: read(join(V2_DIR, "relay", "wrangler.jsonc")) };
  assert.equal(raw.vault.vars?.RELAY_TICKET_PUBLIC_KEY, undefined);
  assert.equal(raw.relay.vars?.RELAY_TICKET_PUBLIC_KEY, undefined);
  assert.match(deployProblems(raw.main, raw.vault, raw.relay).join("\n"), /RELAY_TICKET_PUBLIC_KEY/u);
  const { main, vault, relay } = tracked();
  const other = { ...relay, vars: { RELAY_TICKET_PUBLIC_KEY: "B".repeat(43) } };
  assert.match(deployProblems(main, vault, other).join("\n"), /RELAY_TICKET_PUBLIC_KEY/u);
  assert.match(deployProblems(main, vault, { ...relay, vars: { RELAY_TICKET_PUBLIC_KEY: "short" } }).join("\n"), /RELAY_TICKET_PUBLIC_KEY/u);
});

test("only the relay is bound to the vault's key-opening entrypoint, and it reaches the gateway's contract (step 9a)", () => {
  const { main, vault, relay } = tracked();
  const gatewayOnRelayKeys = { ...main, services: (main.services ?? []).map((s) => (s.binding === "VAULT" ? { ...s, entrypoint: "RelayKeys" } : s)) };
  assert.match(deployProblems(gatewayOnRelayKeys, vault, relay).join("\n"), /never RelayKeys/u);
  // A second binding next to the normal VAULT one, under another name (Sol round 1).
  const secondBinding = { ...main, services: [...(main.services ?? []), { binding: "KEYS", service: vault.name, entrypoint: "RelayKeys" }] };
  assert.match(deployProblems(secondBinding, vault, relay).join("\n"), /no binding to the vault's RelayKeys entrypoint, under any name/u);
  const relayOnDefault = { ...relay, services: (relay.services ?? []).map((s) => (s.binding === "VAULT" ? { binding: s.binding, service: s.service } : s)) };
  assert.match(deployProblems(main, vault, relayOnDefault).join("\n"), /entrypoint RelayKeys/u);
  const relayOnMainDefault = { ...relay, services: (relay.services ?? []).map((s) => (s.binding === "MAIN" ? { binding: s.binding, service: s.service } : s)) };
  assert.match(deployProblems(main, vault, relayOnMainDefault).join("\n"), /entrypoint RelayContract/u);
});

test("a relay with no address to give the gateway is refused, unless RELAY_URL is set", () => {
  const { main, vault, relay } = tracked();
  const hidden = { ...relay, workers_dev: false };
  assert.match(deployProblems(main, vault, hidden).join("\n"), /set RELAY_URL/u);
  assert.deepEqual(deployProblems({ ...main, vars: { RELAY_URL: "https://relay.example.com" } }, vault, hidden), []);
  assert.deepEqual(deployProblems(main, vault, { ...hidden, routes: [{ pattern: "relay.example.com", custom_domain: true }] }), []);
});

test("a prebuilt deploy refuses a build command or base_dir in any of the three configs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const out = prebuiltDir(dir);
  for (const [worker, setting] of [["relay", '"build": { "command": "echo hi" },'], ["vault", '"base_dir": "..",'], ["main", '"build": { "command": "echo hi" },']] as const) {
    const copies = profileCopies(t);
    copies.edit(worker, (text) => text.replace('"main":', `${setting} "main":`));
    const run = deploy(["--profile", copies.profile, "--prebuilt", out, "--dry-run"], fake.bin);
    assert.equal(run.status, 2, worker);
    assert.match(run.stderr, /build command|base_dir/u);
  }
});

test("a deploy fails when the relay's address can't be found", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const run = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_NO_RELAY_URL: "1" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /relay's address was not found/u);
});

test("the three Workers need three different names", () => {
  const { main, vault, relay } = tracked();
  assert.match(deployProblems(main, vault, { ...relay, name: main.name }).join("\n"), /each have their own Worker name/u);
  assert.match(deployProblems(main, { ...vault, name: relay.name }, relay).join("\n"), /each have their own Worker name/u);
});

test("the prebuilt build deletes and writes only inside v2/dist", () => {
  for (const out of [".", "src", "..", "dist", "/tmp/elsewhere"]) {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", join(V2_DIR, "scripts", "build-prebuilt.ts"), out], { cwd: V2_DIR, encoding: "utf8" });
    assert.equal(run.status, 2, out);
    assert.match(run.stderr, /must be inside/u);
  }
  assert.ok(readdirSync(join(V2_DIR, "src")).length > 0);
});

test("a prebuilt deploy uploads the vault and the relay from the checkout, unbundled", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const { profile } = profileCopies(t);
  const run = deploy(["--profile", profile, "--prebuilt", prebuiltDir(dir)], fake.bin);
  assert.equal(run.status, 0, run.stderr);
  const configOf = (call: string[]) => call[call.indexOf("--config") + 1];
  const deploys = fake.calls().filter((call) => call[0] === "deploy");
  // The profile's own configs, whose main is the checkout's file.
  assert.equal(configOf(deploys.find((call) => configOf(call)?.includes("/vault/"))!), join(V2_DIR, "vault", `wrangler.${profile}.jsonc`));
  assert.equal(configOf(deploys.find((call) => configOf(call)?.includes("/relay/"))!), join(V2_DIR, "relay", `wrangler.${profile}.jsonc`));
  const { vault, relay } = tracked();
  assert.match(deployProblems(tracked().main, { ...vault, no_bundle: false }, relay).join("\n"), /vault config must set no_bundle/u);
  assert.match(deployProblems(tracked().main, vault, { ...relay, no_bundle: undefined }).join("\n"), /relay config must set no_bundle/u);
});

test("a gateway whose RELAY_URL can't be read stops the deploy before the vault is touched", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const run = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_GATEWAY: "offline" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Could not read the gateway's current relay address; nothing was deployed/u);
  // Wrangler's own words show the real cause.
  assert.match(run.stderr, /fetch failed/u);
  assert.ok(fake.calls().every((call) => call[0] === "deployments"));
});

test("an existing gateway keeps its RELAY_URL; one only secrets:upload made counts as not deployed yet", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const relay = "https://app-ai-gateway-v2-relay.team-1.workers.dev";
  const kept = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_GATEWAY: relay });
  assert.equal(kept.status, 0, kept.stderr);
  const gatewayDeploys = () => fake.calls().filter((call) => call[0] === "deploy" && kind(call) === "deploy gateway");
  // Deployed once, with the address it already had.
  assert.equal(gatewayDeploys().length, 1);
  assert.ok(gatewayDeploys()[0]!.includes(`RELAY_URL:${relay}`));
  const fresh = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_GATEWAY: "secrets-only" });
  assert.equal(fresh.status, 0, fresh.stderr);
  // Like a first install: deployed without the address, then again once the relay's is known.
  assert.equal(gatewayDeploys().length, 3);
  assert.ok(gatewayDeploys()[2]!.includes(`RELAY_URL:${relay}`));
});

test("a failed read of the gateway's current version also stops the deploy before the vault", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const run = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_GATEWAY: "view-fails" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Could not read the gateway's current relay address; nothing was deployed/u);
  assert.match(run.stderr, /Authentication error/u);
  assert.ok(fake.calls().every((call) => call[0] === "deployments" || call[0] === "versions"));
});

test("the vault and the relay must run this checkout's vault/src and relay/src", () => {
  const { vault, relay } = tracked();
  const workers = (vaultMain: unknown, relayMain: unknown, dir = V2_DIR) => ({
    vault: { path: join(dir, "vault", "wrangler.test.jsonc"), config: { ...vault, main: vaultMain } },
    relay: { path: join(dir, "relay", "wrangler.test.jsonc"), config: { ...relay, main: relayMain } },
  });
  assert.deepEqual(sourceProblems(V2_DIR, workers("src/index.js", "src/index.js")), []);
  assert.match(sourceProblems(V2_DIR, workers("../relay/src/index.js", "src/index.js")).join("\n"), /vault config's main/u);
  assert.match(sourceProblems(V2_DIR, workers("src/index.js", "/tmp/other/index.js")).join("\n"), /relay config's main/u);
  // A config file somewhere else whose main still names this checkout's file passes; one beside a copy does not.
  assert.deepEqual(sourceProblems(V2_DIR, { ...workers("src/index.js", "src/index.js"), vault: { path: "/elsewhere/wrangler.jsonc", config: { ...vault, main: join(V2_DIR, "vault", "src", "index.js") } } }), []);
  assert.match(sourceProblems(V2_DIR, workers("src/index.js", "src/index.js", "/copy/v2")).join("\n"), /vault config's main/u);
  // The test vault's entry point: only for a test deploy, never for any other or a prebuilt one.
  const mock = "https://mock.example.workers.dev/";
  const testVault = (gatewayAt: string | undefined, prebuilt = false) => ({
    gateway: gatewayAt === undefined ? {} : { define: { __TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN__: JSON.stringify(gatewayAt) } },
    released: { name: vault.name },
    prebuilt,
  });
  const entry = (vars: Record<string, unknown>, name = "agw-t-vault") => {
    const both = workers("test-entry.js", "src/index.js");
    return { ...both, vault: { ...both.vault, config: { ...both.vault.config, name, vars: { ...vault.vars, ...vars } } } };
  };
  const withStandIn = { [VAULT_CLOUDFLARE_STAND_IN]: mock };
  assert.deepEqual(sourceProblems(V2_DIR, entry(withStandIn), testVault(mock)), []);
  assert.match(sourceProblems(V2_DIR, entry(withStandIn)).join("\n"), /test entry point/u);
  assert.match(sourceProblems(V2_DIR, entry(withStandIn), testVault(mock, true)).join("\n"), /prebuilt deploy never takes it/u);
  // Without the gateway's stand-in, without its own, or at another address.
  assert.match(sourceProblems(V2_DIR, entry(withStandIn), testVault(undefined)).join("\n"), /at the same address/u);
  assert.match(sourceProblems(V2_DIR, entry({}), testVault(mock)).join("\n"), /at the same address/u);
  assert.match(sourceProblems(V2_DIR, entry({ [VAULT_CLOUDFLARE_STAND_IN]: "https://elsewhere.example/" }), testVault(mock)).join("\n"), /at the same address/u);
  // Under the released vault's name it would replace that vault.
  assert.match(sourceProblems(V2_DIR, entry(withStandIn, String(vault.name)), testVault(mock)).join("\n"), /released vault's name \(app-ai-gateway-v2-vault\)/u);
  const relayToo = { ...entry(withStandIn), relay: workers("src/index.js", "test-entry.js").relay };
  assert.match(sourceProblems(V2_DIR, relayToo, testVault(mock)).join("\n"), /relay config's main/u);
});

test("a deploy takes the test vault's entry point only beside a test gateway, and a prebuilt deploy never", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const mock = "https://mock.example.workers.dev/";
  // A test vault of its own name, bound by the gateway and the relay under that name.
  const rename = (text: string) => text.replaceAll('"app-ai-gateway-v2-vault"', '"agw-t-vault"');
  const testVault = (copies: ReturnType<typeof profileCopies>, name = rename) => {
    copies.edit("vault", (text) => name(text.replace('"main": "src/index.js"', '"main": "test-entry.js"').replace('"vars": {', `"vars": { "${VAULT_CLOUDFLARE_STAND_IN}": "${mock}",`)));
    copies.edit("relay", name);
  };
  const testGateway = (copies: ReturnType<typeof profileCopies>, name = rename) =>
    copies.edit("main", (text) => name(text.replace('"compatibility_date": "2026-07-24"', `"compatibility_date": "2026-07-24", "define": { "__TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN__": ${JSON.stringify(JSON.stringify(mock))} }`)));
  const both = profileCopies(t);
  testVault(both);
  testGateway(both);
  const ok = deploy(["--profile", both.profile, "--dry-run"], fake.bin);
  assert.equal(ok.status, 0, ok.stderr);
  const alone = profileCopies(t);
  testVault(alone);
  const refused = deploy(["--profile", alone.profile, "--dry-run"], fake.bin);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /test entry point/u);
  // Under the released vault's name: refused, so a test deploy never replaces that vault.
  const released = profileCopies(t);
  testVault(released, (text) => text);
  testGateway(released, (text) => text);
  const replacing = deploy(["--profile", released.profile, "--dry-run"], fake.bin);
  assert.equal(replacing.status, 2);
  assert.match(replacing.stderr, /released vault's name/u);
  const prebuilt = deploy(["--profile", both.profile, "--prebuilt", prebuiltDir(dir), "--dry-run"], fake.bin);
  assert.equal(prebuilt.status, 2);
  assert.match(prebuilt.stderr, /test entry point/u);
});

test("a prebuilt deploy refuses a gateway profile that builds it differently from wrangler.jsonc", (t) => {
  const { main, vault, relay } = tracked();
  const workers = { gateway: main, vault, relay };
  assert.deepEqual(prebuiltProblems(workers, { profile: main, tracked: main }), []);
  const define = { ...main, define: { __FLAG__: "1" } } as WorkerConfig;
  assert.match(prebuiltProblems(workers, { profile: define, tracked: main }).join("\n"), /changes "define"/u);
  const date = { ...main, compatibility_date: "2026-01-01" } as WorkerConfig;
  assert.match(prebuiltProblems(workers, { profile: date, tracked: main }).join("\n"), /changes "compatibility_date"/u);
  // Through the deploy itself: nothing reaches Wrangler.
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const copies = profileCopies(t);
  copies.edit("main", (text) => text.replace('"compatibility_date": "2026-07-24"', '"compatibility_date": "2026-07-24", "define": { "__FLAG__": "1" }'));
  const run = deploy(["--profile", copies.profile, "--prebuilt", prebuiltDir(dir), "--dry-run"], fake.bin);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /changes "define"/u);
  assert.ok(!existsSync(join(dir, "calls.jsonl")));
});

test("the vault takes a stand-in for Cloudflare AI Gateway only with the gateway's own, at the same address, and never in a prebuilt deploy", () => {
  const { main, vault, relay } = tracked();
  const mock = "https://mock.example.workers.dev/";
  const gateway = { ...main, define: { __TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN__: JSON.stringify(mock) } };
  const standIn = (origin: unknown) => ({ ...vault, vars: { ...vault.vars, [VAULT_CLOUDFLARE_STAND_IN]: origin } });
  assert.deepEqual(deployProblems(gateway, standIn(mock), relay), []);
  assert.deepEqual(deployProblems(gateway, standIn("https://mock.example.workers.dev"), relay), []);
  // Without the gateway's, or at another address: refused.
  assert.match(deployProblems(main, standIn(mock), relay).join("\n"), /TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN/u);
  assert.match(deployProblems(gateway, standIn("https://elsewhere.example/"), relay).join("\n"), /same address/u);
  // The gateway's alone stays as it was: its Cloudflare-routed calls are then refused by the vault.
  assert.deepEqual(deployProblems(gateway, vault, relay), []);
  // A release's prebuilt deploy never takes it, even beside a gateway built with it.
  assert.match(prebuiltProblems({ gateway: main, vault: standIn(mock), relay }).join("\n"), /never takes it/u);
  assert.deepEqual(prebuiltProblems({ gateway: main, vault, relay }), []);
});

test("the relay and the vault read tickets with the same file: the two Workers are uploaded apart and share none (step 9a)", () => {
  assert.equal(readFileSync(join(V2_DIR, "vault", "src", "ticket.js"), "utf8"), readFileSync(join(V2_DIR, "relay", "src", "ticket.js"), "utf8"));
});

test("a gateway or relay that holds a vault secret, or a kms vault that holds a local one, is refused (step 13)", () => {
  const { vault } = tracked();
  const kms = { ...vault, vars: { SECRET_VAULT_MODE: "kms" } };
  const clean = { gateway: ["JWT_SECRET", "BETTER_AUTH_SECRET", "RELAY_TICKET_PRIVATE_KEY"], vault: ["SECRET_VAULT_LOCAL_KEK_V1"], relay: [] };
  assert.deepEqual(secretProblems(clean, vault), []);
  assert.deepEqual(secretProblems({ ...clean, vault: ["SECRET_VAULT_KMS_URL", "SECRET_VAULT_KMS_TOKEN"] }, kms), []);
  // A v1 gateway, or a v2 one from before the vault Worker: Wrangler would keep its vault key through the deploy.
  assert.match(secretProblems({ ...clean, gateway: [...clean.gateway, "SECRET_VAULT_LOCAL_KEK_V1"] }, vault).join("\n"), /gateway Worker holds the vault's secrets SECRET_VAULT_LOCAL_KEK_V1/u);
  // The relay holds none at all, a stray ticket signing key included.
  assert.match(secretProblems({ ...clean, relay: ["SECRET_VAULT_KMS_TOKEN"] }, vault).join("\n"), /relay Worker must hold no secrets; delete SECRET_VAULT_KMS_TOKEN/u);
  assert.match(secretProblems({ ...clean, relay: ["RELAY_TICKET_PRIVATE_KEY"] }, vault).join("\n"), /relay Worker must hold no secrets; delete RELAY_TICKET_PRIVATE_KEY/u);
  // A local vault left holding kms secrets, as a vault switched back to local mode would.
  assert.match(secretProblems({ ...clean, vault: ["SECRET_VAULT_LOCAL_KEK_V1", "SECRET_VAULT_KMS_URL"] }, vault).join("\n"), /local mode must hold no kms secret; delete SECRET_VAULT_KMS_URL/u);
  assert.match(secretProblems({ ...clean, vault: ["SECRET_VAULT_KMS_TOKEN", "SECRET_VAULT_LOCAL_KEK_V1"] }, kms).join("\n"), /kms mode must hold no local secret; delete SECRET_VAULT_LOCAL_KEK_V1/u);
  assert.deepEqual(secretNamesFromList('[{"name":"A","type":"secret_text"},{"name":"B","type":"secret_text"}]'), ["A", "B"]);
});

test("a deploy reads only the names of the Workers' secrets, and deploys nothing over a gateway holding a vault secret", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agw-v2-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeWrangler(dir);
  const refused = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, {
    FAKE_SECRETS: JSON.stringify({ gateway: ["JWT_SECRET", "SECRET_VAULT_LOCAL_KEK_V1"] }),
  });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Nothing was deployed:[\s\S]*SECRET_VAULT_LOCAL_KEK_V1/u);
  assert.ok(fake.calls().every((call) => call[0] === "deployments" || call[0] === "secret"));
  assert.ok(fake.calls().filter((call) => call[0] === "secret").every((call) => call[1] === "list"));
  // Workers that don't exist yet hold nothing; a failed read stops the deploy.
  const first = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_SECRETS: JSON.stringify({ vault: "missing", relay: "missing" }) });
  assert.equal(first.status, 0, first.stderr);
  const offline = deploy(["--profile", profileCopies(t).profile, "--prebuilt", prebuiltDir(dir)], fake.bin, { FAKE_SECRETS: JSON.stringify({ vault: "offline" }) });
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /Could not read the names of the Workers' secrets; nothing was deployed/u);
});
