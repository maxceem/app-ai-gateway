/**
 * `agw deployment setup` and `update` (plan step 13), against stand-ins for
 * Cloudflare, Wrangler and the deployed Workers: no account and no network.
 * What these hold: the deploy order, which secrets reach which Worker (by
 * name, from what Wrangler reads on stdin), that no secret is ever an argument
 * or a file, both vault modes, resuming, each Worker's identity, and that a v1
 * gateway, or any gateway holding a vault secret, is never deployed over.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deploymentSetup, deploymentUpdate, vaultKeyPath, type DeploymentDeps } from "../src/deployment.ts";
import type { CloudflareClient, WorkerBinding } from "../src/cloudflare.ts";
import type { Context } from "../src/context.ts";
import type { Flags } from "../src/parser.ts";
import { VERSION } from "../src/manifest.ts";
import type { ReleaseArtifact, ReleaseConfig } from "../src/release.ts";
import { hasCode } from "./helpers.ts";
import { CLOUDFLARE_API, privateFailure, wranglerEnvironment } from "../src/cloudflare.ts";

const V2_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ACCOUNT = "account-1";
const { experimental_readRawConfig } = await import("wrangler");
const tracked = (path: string): ReleaseConfig => {
  const { $schema: _schema, ...config } = (experimental_readRawConfig({ config: join(V2_DIR, path) }) as { rawConfig: ReleaseConfig }).rawConfig;
  return config;
};

/** The release as `scripts/release.mjs` lays out its configs, from the tracked files. */
async function artifact(t: TestContext, version = VERSION): Promise<ReleaseArtifact> {
  const directory = await mkdtemp(join(tmpdir(), "agw-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "manifest.json"), "{}");
  // Not in the manifest: never copied into a deployment.
  await writeFile(join(directory, "stray.js"), "export default {};");
  const gateway = tracked("wrangler.jsonc");
  return {
    directory,
    manifest: { format: 1, version, node: "22.19.0", wrangler: "4.156.2", schema: 1, upgradeFrom: [VERSION, version], files: {} },
    configs: {
      gateway: { ...gateway, main: "./worker/index.js", no_bundle: true, assets: { ...gateway.assets, directory: "./console" }, d1_databases: [{ binding: "DB", migrations_dir: "migrations" }] },
      vault: tracked("vault/wrangler.jsonc"),
      relay: tracked("relay/wrangler.jsonc"),
    },
  };
}

interface Run {
  args: string[];
  /** For `secret bulk`: the names Wrangler read on stdin, and their values. */
  secrets?: string[];
  secretValues?: string[];
  config?: Record<string, unknown>;
}

/**
 * Cloudflare and Wrangler as one stand-in: a deploy sets the Worker's bindings
 * from its config, keeping its secrets; `secret bulk` adds the secrets it is
 * piped. `exposure` is each Worker's live workers.dev and preview setting.
 */
function fakeCloud(
  initial: Record<string, WorkerBinding[]> = {},
  options: { failOn?: (run: Run) => boolean; domains?: { hostname: string; service: string }[]; exposure?: Record<string, { enabled: boolean; previews_enabled: boolean }> } = {},
) {
  const workers = new Map(Object.entries(structuredClone(initial)));
  const runs: Run[] = [];
  const cf: CloudflareClient = {
    authenticate: async () => {},
    account: async () => ACCOUNT,
    all: (async (path: string) => {
      if (path.endsWith("/workers/scripts")) return [...workers.keys()].map((id) => ({ id }));
      if (path.endsWith("/workers/domains")) return options.domains ?? [];
      return [];
    }) as CloudflareClient["all"],
    request: (async (path: string, request: { method?: string } = {}) => {
      const settings = /\/workers\/scripts\/([^/]+)\/settings$/u.exec(path)?.[1];
      if (settings !== undefined) {
        const bindings = workers.get(decodeURIComponent(settings));
        return bindings === undefined ? null : { success: true, result: { bindings } };
      }
      const exposed = /\/workers\/scripts\/([^/]+)\/subdomain$/u.exec(path)?.[1];
      if (exposed !== undefined) return { success: true, result: options.exposure?.[decodeURIComponent(exposed)] ?? { enabled: true, previews_enabled: false } };
      if (path.endsWith("/workers/subdomain")) return { success: true, result: { subdomain: "team" } };
      if (request.method === "POST" && path.endsWith("/d1/database")) return { success: true, result: { uuid: "db-new", name: "x" } };
      if (/\/d1\/database\/[^/]+$/u.test(path)) return { success: true, result: { uuid: "db-1", name: "gateway-db" } };
      throw new Error(`unexpected request ${path}`);
    }) as unknown as CloudflareClient["request"],
    run: async (args: string[], wranglerOptions = {}) => {
      const run: Run = { args };
      const config = JSON.parse(await readFile(args[args.indexOf("--config") + 1]!, "utf8")) as Record<string, any>;
      run.config = config;
      const piped: Record<string, string> = args[0] === "secret" ? (JSON.parse(wranglerOptions.input ?? "{}") as Record<string, string>) : {};
      if (args[0] === "secret") {
        run.secrets = Object.keys(piped).sort();
        run.secretValues = Object.values(piped);
      }
      runs.push(run);
      if (options.failOn?.(run)) throw Object.assign(new Error("wrangler failed"), { code: "wrangler_failed" });
      const kept = (workers.get(config.name) ?? []).filter((binding) => binding.type === "secret_text");
      if (args[0] === "deploy") {
        workers.set(config.name, [
          ...Object.entries(config.vars ?? {}).map(([name, text]) => ({ name, type: "plain_text", text: String(text) })),
          ...(config.services ?? []).map((s: any) => ({ name: s.binding, type: "service", service: s.service, entrypoint: s.entrypoint })),
          ...(config.d1_databases ?? []).map((d: any) => ({ name: d.binding, type: "d1", id: d.database_id })),
          ...(config.r2_buckets ?? []).map((b: any) => ({ name: b.binding, type: "r2_bucket", bucket_name: b.bucket_name, jurisdiction: b.jurisdiction })),
          ...(config.send_email ?? []).map((e: any) => ({ ...e, type: "send_email" })),
          ...(config.analytics_engine_datasets ?? []).map((a: any) => ({ name: a.binding, type: "analytics_engine", dataset: a.dataset })),
          ...kept,
        ]);
      }
      if (args[0] === "secret") {
        workers.set(config.name, [...(workers.get(config.name) ?? []).filter((binding) => !(binding.name in piped)), ...Object.keys(piped).map((name) => ({ name, type: "secret_text" }))]);
      }
      return "";
    },
  };
  return { cf, runs, workers };
}

/** The deployed Workers' answers: healthy, at `version`. Counts what it was asked. */
function healthy(version = VERSION) {
  const asked: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    asked.push(path);
    const body = path === "/v2/healthz" ? { ok: true, service: "app-ai-gateway", api: "v2", vault: "ok" } : path === "/v2/console/capabilities" ? { serverVersion: version } : { ok: true };
    return Response.json(body);
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

async function deps(t: TestContext, cf: CloudflareClient, release: ReleaseArtifact, extra: Partial<DeploymentDeps> & { home?: string } = {}): Promise<DeploymentDeps> {
  const home = extra.home ?? (await mkdtemp(join(tmpdir(), "agw-home-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { cf, loadRelease: async () => release, home, fetch: healthy(release.manifest.version).fetch, sleep: async () => {}, readSecret: async () => "kms-token-SENTINEL", ...extra };
}

const ctx = { say: () => {} } as unknown as Context;
const setupFlags = (extra: Flags = {}): Flags => ({ name: "agw-t", email: "me@example.com", yes: true, "no-input": true, ...extra });
const kmsFlags: Flags = { "vault-mode": "kms", "kms-url": "https://kms.example.com" };
const kind = (run: Run) => `${run.args.slice(0, run.args[0] === "d1" ? 3 : run.args[0] === "secret" ? 2 : 1).join(" ")} ${String(run.config?.name)}`;
const INSTALL = ["deploy agw-t-vault", "secret bulk agw-t-vault", "d1 migrations apply agw-t", "deploy agw-t", "secret bulk agw-t", "deploy agw-t-relay"];
const UPDATE = ["deploy agw-t-vault", "d1 migrations apply agw-t", "deploy agw-t", "deploy agw-t-relay"];
const secretNames = (bindings: WorkerBinding[] | undefined) => (bindings ?? []).filter((b) => b.type === "secret_text").map((b) => b.name).sort();
const varsOf = (bindings: WorkerBinding[] | undefined) => Object.fromEntries((bindings ?? []).filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));

/** Every file under `dir`, read whole. */
async function everyFile(dir: string): Promise<string> {
  let text = "";
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), "utf8");
  }
  return text;
}

test("a local-mode setup deploys vault, migrations, gateway, relay, and gives each Worker only its own secrets, on stdin", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const result = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(result.installed, true);
  assert.deepEqual(cloud.runs.map(kind), INSTALL);
  const vault = cloud.runs[1]!;
  const gateway = cloud.runs[4]!;
  assert.deepEqual(vault.secrets, ["SECRET_VAULT_LOCAL_KEK_V1"]);
  assert.deepEqual(gateway.secrets, ["BETTER_AUTH_SECRET", "JWT_SECRET", "RELAY_TICKET_PRIVATE_KEY"]);
  // No value is ever an argument, and none is in a file Wrangler is given.
  const values = [...vault.secretValues!, ...gateway.secretValues!];
  for (const run of cloud.runs) for (const value of values) assert.ok(!run.args.join(" ").includes(value));
  assert.ok(cloud.runs.every((run) => !run.args.includes("--secrets-file")));
  const deployments = join(d.home, "deployments");
  for (const value of values) assert.ok(!(await everyFile(deployments)).includes(value));
  // Only the files the release's manifest lists are copied.
  assert.ok(!existsSync(join(deployments, ACCOUNT, "agw-t", "release", "stray.js")));
  // The record keeps no generated secret once the gateway holds them; only the vault key file keeps its key, privately.
  const recorded = await everyFile(join(d.home, "installations"));
  for (const value of gateway.secretValues!) assert.ok(!recorded.includes(value));
  const keyFile = vaultKeyPath(d.home, result.deploymentId!);
  assert.equal(result.vaultKeyFile, keyFile);
  assert.equal((await stat(keyFile)).mode & 0o077, 0);
  assert.ok((await readFile(keyFile, "utf8")).includes(`SECRET_VAULT_LOCAL_KEK_V1=${vault.secretValues![0]}`));
  // The bindings name each other, and the relay and the vault check tickets with the same public key.
  const deployed = cloud.workers;
  assert.deepEqual(secretNames(deployed.get("agw-t")), ["BETTER_AUTH_SECRET", "JWT_SECRET", "RELAY_TICKET_PRIVATE_KEY"]);
  assert.deepEqual(secretNames(deployed.get("agw-t-vault")), ["SECRET_VAULT_LOCAL_KEK_V1"]);
  assert.deepEqual(secretNames(deployed.get("agw-t-relay")), []);
  const vars = { gateway: varsOf(deployed.get("agw-t")), vault: varsOf(deployed.get("agw-t-vault")), relay: varsOf(deployed.get("agw-t-relay")) };
  assert.equal(vars.vault.RELAY_TICKET_PUBLIC_KEY, vars.relay.RELAY_TICKET_PUBLIC_KEY);
  assert.equal(vars.gateway.DEPLOYMENT_ID, result.deploymentId);
  assert.equal(vars.vault.SECRET_VAULT_MODE, "local");
  assert.deepEqual(Object.keys(vars.gateway).filter((name) => name.startsWith("SECRET_VAULT_")), []);
  assert.equal(vars.gateway.RELAY_URL, "https://agw-t-relay.team.workers.dev");
  assert.equal(vars.gateway.CONSOLE_ORIGIN, "https://agw-t.team.workers.dev");
  assert.equal(vars.gateway.ALLOWED_REGISTRATION_EMAILS, "me@example.com");
  assert.deepEqual(cloud.runs[5]!.config!.durable_objects, tracked("relay/wrangler.jsonc").durable_objects);
  for (const run of cloud.runs) assert.equal(run.args[run.args.indexOf("--env") + 1], "");
});

test("setup at ready answers at once: nothing deployed, nothing waited for", async (t) => {
  const cloud = fakeCloud();
  const watched = healthy();
  const d = await deps(t, cloud.cf, await artifact(t), { fetch: watched.fetch });
  await deploymentSetup(ctx, setupFlags(), d);
  const runs = cloud.runs.length;
  const asked = watched.asked.length;
  const again = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(again.alreadyInstalled, true);
  assert.equal(cloud.runs.length, runs);
  assert.equal(watched.asked.length, asked);
});

test("a kms-mode setup gives the vault only the KMS address and token, keeps no local setting, and writes the token nowhere", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const result = await deploymentSetup(ctx, setupFlags(kmsFlags), d);
  assert.equal(result.vaultMode, "kms");
  assert.equal(result.vaultKeyFile, undefined);
  // The next step says how to check it for real, and how to fix a wrong token.
  assert.match(result.next ?? "", /wrangler secret put SECRET_VAULT_KMS_TOKEN --name agw-t-vault/u);
  assert.deepEqual(cloud.runs[1]!.secrets, ["SECRET_VAULT_KMS_TOKEN", "SECRET_VAULT_KMS_URL"]);
  assert.deepEqual(Object.keys(cloud.runs[0]!.config!.vars as object).filter((name) => name.startsWith("SECRET_VAULT_")), ["SECRET_VAULT_MODE"]);
  assert.deepEqual(secretNames(cloud.workers.get("agw-t-vault")), ["SECRET_VAULT_KMS_TOKEN", "SECRET_VAULT_KMS_URL"]);
  assert.deepEqual(secretNames(cloud.workers.get("agw-t")).filter((name) => name.startsWith("SECRET_VAULT_")), []);
  assert.ok(!(await everyFile(d.home)).includes("kms-token-SENTINEL"));
});

test("KMS flags without --vault-mode kms are refused, not quietly ignored", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags({ "kms-url": "https://kms.example.com" }), d), hasCode("conflicting_flags"));
  await assert.rejects(deploymentSetup(ctx, setupFlags({ "key-stdin": true }), d), hasCode("conflicting_flags"));
  assert.equal(cloud.runs.length, 0);
});

test("setup never takes over a Worker it did not start, on a first run or a retry", async (t) => {
  const first = fakeCloud({ "agw-t-relay": [] });
  await assert.rejects(deploymentSetup(ctx, setupFlags(), await deps(t, first.cf, await artifact(t))), hasCode("worker_name_collision"));
  assert.equal(first.runs.length, 0);
  // The first run stops after the vault; before the retry, someone else makes a relay under the name.
  let fail = true;
  const cloud = fakeCloud({}, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d));
  fail = false;
  cloud.workers.set("agw-t-relay", [{ name: "MAIN", type: "service", service: "someone-else" }]);
  const before = cloud.runs.length;
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, "deployment_identity_mismatch");
    assert.match(error.message ?? "", /agw-t-relay has another DEPLOYMENT_ID, or none/u);
    return true;
  });
  assert.equal(cloud.runs.length, before);
  // A stranger's vault, made between the first run's start and its vault deploy, is refused too.
  const stranger = fakeCloud({}, { failOn: (run) => run.args[0] === "deploy" });
  const s = await deps(t, stranger.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), s));
  stranger.workers.set("agw-t-vault", [{ name: "RELAY_TICKET_PUBLIC_KEY", type: "plain_text", text: "someone-elses" }]);
  await assert.rejects(deploymentSetup(ctx, setupFlags(), s), hasCode("deployment_identity_mismatch"));
});

test("a setup that stopped halfway resumes: the vault keeps its key, the gateway gets its secrets once", async (t) => {
  let fail = true;
  const cloud = fakeCloud({}, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d));
  const firstKey = cloud.runs[1]!.secretValues![0];
  const done = cloud.runs.length;
  fail = false;
  const resumed = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(resumed.installed, true);
  // The vault already holds its key: deployed again without one, so it is never replaced.
  assert.deepEqual(cloud.runs.slice(done).map(kind), INSTALL.filter((step) => step !== "secret bulk agw-t-vault"));
  assert.ok((await readFile(resumed.vaultKeyFile!, "utf8")).includes(firstKey!));
});

test("a setup resumed with a newer agw installs and checks the newer release", async (t) => {
  const cloud = fakeCloud({}, { failOn: (run) => run.args[0] === "deploy" && run.config?.name === "agw-t-relay" });
  const home = await mkdtemp(join(tmpdir(), "agw-home-"));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), await deps(t, cloud.cf, await artifact(t), { home })));
  const newer = fakeCloud(Object.fromEntries(cloud.workers));
  const resumed = await deploymentSetup(ctx, setupFlags(), await deps(t, newer.cf, await artifact(t, "2.0.1"), { home }));
  assert.equal(resumed.installed, true);
  assert.equal(resumed.version, "2.0.1");
});

test("setup says when this machine's record names Workers that were deleted, and which file to delete", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const installed = await deploymentSetup(ctx, setupFlags(), d);
  cloud.workers.clear();
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), (error: { code?: string; nextAction?: string }) => {
    assert.equal(error.code, "installation_record_stale");
    assert.ok(error.nextAction?.includes(join(d.home, "installations", `${installed.deploymentId}.json`)));
    return true;
  });
});

test("setup's check finds a vault secret on the gateway after the deploy", async (t) => {
  const cloud = fakeCloud();
  const leaky: CloudflareClient = {
    ...cloud.cf,
    run: async (args, options) => {
      const out = await cloud.cf.run(args, options);
      const gateway = cloud.workers.get("agw-t");
      if (gateway && !gateway.some((b) => b.name === "SECRET_VAULT_LOCAL_KEK_V1")) gateway.push({ name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" });
      return out;
    },
  };
  const d = await deps(t, leaky, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), (error: { code?: string; details?: { problems?: string } }) => {
    assert.equal(error.code, "deployment_secrets");
    assert.match(error.details?.problems ?? "", /gateway Worker holds the vault's secrets SECRET_VAULT_LOCAL_KEK_V1/u);
    return true;
  });
});

const setups = new Map<string, Promise<Record<string, WorkerBinding[]>>>();

/** Three deployed v2 Workers, as a setup leaves them: one setup per vault mode, copied for each test. */
async function installed(t: TestContext, flags: Flags = {}) {
  const mode = String(flags["vault-mode"] ?? "local");
  if (!setups.has(mode)) {
    setups.set(
      mode,
      (async () => {
        const cloud = fakeCloud();
        await deploymentSetup(ctx, setupFlags(flags), await deps(t, cloud.cf, await artifact(t)));
        return Object.fromEntries(cloud.workers);
      })(),
    );
  }
  return structuredClone(await setups.get(mode)!);
}

test("an update deploys all three in order, with no secrets, keeping variables, custom domains, addresses and optional bindings", async (t) => {
  for (const flags of [{}, kmsFlags]) {
    const workers = await installed(t, flags);
    const before = Object.fromEntries(Object.entries(workers).map(([name, bindings]) => [name, varsOf(bindings)]));
    // Set in the dashboard after setup: all kept.
    workers["agw-t"]!.push(
      { name: "ALLOWED_REGISTRATION_EMAILS", type: "plain_text", text: "*" },
      { name: "CONVERSATIONS", type: "r2_bucket", bucket_name: "chats", jurisdiction: "eu" },
      { name: "EMAIL", type: "send_email", allowed_sender_addresses: ["gateway@example.com"] },
      { name: "MANAGEMENT_ANALYTICS", type: "analytics_engine", dataset: "agw_management" },
      { name: "ANALYTICS", type: "service", service: "my-analytics", entrypoint: "AnalyticsHook" },
    );
    const cloud = fakeCloud(workers, {
      domains: [{ hostname: "ai.example.com", service: "agw-t" }],
      exposure: { "agw-t": { enabled: false, previews_enabled: false }, "agw-t-relay": { enabled: true, previews_enabled: true } },
    });
    const result = await deploymentUpdate(ctx, { name: "agw-t", yes: true, "no-input": true }, await deps(t, cloud.cf, await artifact(t)));
    assert.equal(result.updated, true);
    assert.equal(result.vaultMode, flags === kmsFlags ? "kms" : "local");
    assert.deepEqual(cloud.runs.map(kind), UPDATE);
    assert.ok(cloud.runs.every((run) => run.secrets === undefined));
    const gateway = cloud.runs[2]!.config! as Record<string, any>;
    // No routes or custom domains in the config: Wrangler then leaves the live ones, with their settings, as they are.
    assert.equal(gateway.routes, undefined);
    // workers.dev stays off where it was turned off.
    assert.equal(gateway.workers_dev, false);
    assert.equal((cloud.runs[3]!.config as Record<string, any>).preview_urls, true);
    assert.deepEqual(gateway.r2_buckets, [{ binding: "CONVERSATIONS", bucket_name: "chats", jurisdiction: "eu" }]);
    assert.deepEqual(gateway.send_email, [{ name: "EMAIL", allowed_sender_addresses: ["gateway@example.com"] }]);
    assert.deepEqual(gateway.analytics_engine_datasets, [{ binding: "MANAGEMENT_ANALYTICS", dataset: "agw_management" }]);
    assert.ok(gateway.services.some((s: any) => s.binding === "ANALYTICS" && s.service === "my-analytics" && s.entrypoint === "AnalyticsHook"));
    assert.equal(varsOf(cloud.workers.get("agw-t")).ALLOWED_REGISTRATION_EMAILS, "*");
    assert.deepEqual(varsOf(cloud.workers.get("agw-t-vault")), before["agw-t-vault"]);
    assert.deepEqual(varsOf(cloud.workers.get("agw-t-relay")), before["agw-t-relay"]);
  }
});

test("an update that stops halfway runs again from the start, with nothing to clean up", async (t) => {
  const workers = await installed(t);
  let fail = true;
  const cloud = fakeCloud(workers, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, d));
  fail = false;
  const done = cloud.runs.length;
  const again = await deploymentUpdate(ctx, { name: "agw-t", yes: true }, d);
  assert.equal(again.updated, true);
  assert.deepEqual(cloud.runs.slice(done).map(kind), UPDATE);
});

test("an update goes on when the gateway does not say its release, and says so", async (t) => {
  const cloud = fakeCloud(await installed(t));
  const silent = (async (url: string | URL | Request) =>
    new URL(String(url)).pathname === "/v2/console/capabilities" && cloud.runs.length === 0
      ? new Response("down", { status: 503 })
      : healthy().fetch(url)) as typeof globalThis.fetch;
  const result = await deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, cloud.cf, await artifact(t), { fetch: silent }));
  assert.equal(result.updated, true);
  assert.equal(result.fromVersion, "unknown");
});

test("an update never deploys over a v1 gateway, Workers agw did not make, or a gateway that holds a vault secret (plan section 9.1)", async (t) => {
  // A v1 gateway: no VAULT binding, and the vault key among its own secrets.
  const v1 = fakeCloud({ "app-ai-gateway": [{ name: "DB", type: "d1", id: "db" }, { name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" }] });
  await assert.rejects(deploymentUpdate(ctx, { name: "app-ai-gateway", yes: true }, await deps(t, v1.cf, await artifact(t))), hasCode("not_v2_gateway"));
  assert.equal(v1.runs.length, 0);
  // A relay bound to another gateway or vault, or a vault of another installation.
  for (const change of [
    (w: Record<string, WorkerBinding[]>) => (w["agw-t-relay"] = w["agw-t-relay"]!.map((b) => (b.name === "MAIN" ? { ...b, service: "other" } : b))),
    (w: Record<string, WorkerBinding[]>) => (w["agw-t-relay"] = w["agw-t-relay"]!.map((b) => (b.name === "VAULT" ? { ...b, service: "other-vault" } : b))),
    (w: Record<string, WorkerBinding[]>) => (w["agw-t-vault"] = w["agw-t-vault"]!.map((b) => (b.name === "DEPLOYMENT_ID" ? { ...b, text: "another-install" } : b))),
  ]) {
    const mixed = await installed(t);
    change(mixed);
    const foreign = fakeCloud(mixed);
    await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, foreign.cf, await artifact(t))), hasCode("deployment_identity_mismatch"));
    assert.equal(foreign.runs.length, 0);
  }
  // A v2 gateway that holds one (from before the vault Worker): Wrangler would keep it through the deploy.
  const workers = await installed(t);
  workers["agw-t"]!.push({ name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" });
  const held = fakeCloud(workers);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, held.cf, await artifact(t))), (error: { code?: string; details?: { problems?: string } }) => {
    assert.equal(error.code, "deployment_secrets");
    assert.match(error.details?.problems ?? "", /only the vault Worker may/u);
    return true;
  });
  assert.equal(held.runs.length, 0);
  // A kms vault holding a local key, and a relay holding any secret.
  const kms = await installed(t, kmsFlags);
  kms["agw-t-vault"]!.push({ name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" });
  kms["agw-t-relay"]!.push({ name: "RELAY_TICKET_PRIVATE_KEY", type: "secret_text" });
  const local = fakeCloud(kms);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, local.cf, await artifact(t))), (error: { details?: { problems?: string } }) => {
    assert.match(error.details?.problems ?? "", /kms mode must hold no local secret/u);
    assert.match(error.details?.problems ?? "", /relay Worker must hold no secrets/u);
    return true;
  });
  assert.equal(local.runs.length, 0);
});

test("an update refuses a binding it would drop or change, and a release it cannot update from", async (t) => {
  const workers = await installed(t);
  workers["agw-t"]!.push({ name: "BILLING", type: "service", service: "billing" });
  const custom = fakeCloud(workers);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, custom.cf, await artifact(t))), hasCode("deployment_binding_unsupported"));
  assert.equal(custom.runs.length, 0);
  // A known name of another kind: kept as the release declares it, it would change.
  const odd = await installed(t);
  odd["agw-t"]!.push({ name: "CONVERSATIONS", type: "kv_namespace", id: "kv" });
  const wrongKind = fakeCloud(odd);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, wrongKind.cf, await artifact(t))), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, "deployment_binding_unsupported");
    assert.match(error.message ?? "", /CONVERSATIONS \(a kv_namespace, not a r2_bucket\)/u);
    return true;
  });
  const older = fakeCloud(await installed(t));
  const old = (async () => Response.json({ serverVersion: "1.9.0" })) as typeof fetch;
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, older.cf, await artifact(t), { fetch: old })), hasCode("unsupported_upgrade"));
  assert.equal(older.runs.length, 0);
});

test("dry runs check the configs and change nothing", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const plan = await deploymentSetup(ctx, setupFlags({ "dry-run": true }), d);
  assert.equal(plan.dryRun, true);
  assert.equal(cloud.runs.length, 0);
  assert.ok(!existsSync(join(d.home, "installations")));
  const update = fakeCloud(await installed(t));
  const planned = await deploymentUpdate(ctx, { name: "agw-t", "dry-run": true }, await deps(t, update.cf, await artifact(t)));
  assert.equal(planned.dryRun, true);
  assert.equal(update.runs.length, 0);
});

test("Wrangler runs without the shell's values for the secrets it is given, and without CLOUDFLARE_ENV", async (t) => {
  process.env["JWT_SECRET"] = "from-the-shell";
  process.env["CLOUDFLARE_ENV"] = "staging";
  t.after(() => {
    delete process.env["JWT_SECRET"];
    delete process.env["CLOUDFLARE_ENV"];
  });
  const env = wranglerEnvironment({ secretNames: ["JWT_SECRET"] });
  assert.equal(env["JWT_SECRET"], undefined);
  assert.equal(env["CLOUDFLARE_ENV"], undefined);
  assert.equal(env["WRANGLER_LOG_SANITIZE"], "true");
});

test("each Worker is checked again right before its secrets go on it, and a stranger gets none", async (t) => {
  const cloud = fakeCloud();
  // Right after the vault's deploy, someone else's vault takes the name.
  const racing: CloudflareClient = {
    ...cloud.cf,
    run: async (args, options) => {
      const out = await cloud.cf.run(args, options);
      const config = JSON.parse(await readFile(args[args.indexOf("--config") + 1]!, "utf8")) as { name?: string };
      if (args[0] === "deploy" && config.name === "agw-t-vault") cloud.workers.set("agw-t-vault", [{ name: "DEPLOYMENT_ID", type: "plain_text", text: "someone-else" }]);
      return out;
    },
  };
  await assert.rejects(deploymentSetup(ctx, setupFlags(), await deps(t, racing, await artifact(t))), hasCode("deployment_identity_mismatch"));
  assert.ok(cloud.runs.every((run) => run.args[0] !== "secret"));
});

test("setup refuses a secret already on the wrong Worker before writing anything", async (t) => {
  let fail = true;
  const cloud = fakeCloud({}, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d));
  fail = false;
  cloud.workers.get("agw-t-vault")!.push({ name: "SECRET_VAULT_KMS_TOKEN", type: "secret_text" });
  const done = cloud.runs.length;
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), hasCode("deployment_secrets"));
  assert.equal(cloud.runs.length, done);
});

test("a setup retry never undoes a ticket key someone rotated since: it stops, and writes nothing", async (t) => {
  let fail = true;
  const cloud = fakeCloud({}, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t-relay" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d));
  fail = false;
  cloud.workers.set("agw-t-vault", cloud.workers.get("agw-t-vault")!.map((b) => (b.name === "RELAY_TICKET_PUBLIC_KEY" ? { ...b, text: "rotated" } : b)));
  const done = cloud.runs.length;
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), (error: { code?: string; nextAction?: string }) => {
    assert.equal(error.code, "ticket_key_changed");
    assert.match(error.nextAction ?? "", /agw deployment update --name agw-t/u);
    return true;
  });
  assert.equal(cloud.runs.length, done);
});

test("Wrangler is pinned to Cloudflare's production API and sign-in, and a secret upload leaves no output file", () => {
  process.env["WRANGLER_API_ENVIRONMENT"] = "staging";
  process.env["CLOUDFLARE_COMPLIANCE_REGION"] = "fedramp_high";
  process.env["WRANGLER_OUTPUT_FILE_PATH"] = "/tmp/elsewhere.json";
  try {
    const env = wranglerEnvironment({ private: true });
    assert.equal(env["CLOUDFLARE_API_BASE_URL"], CLOUDFLARE_API);
    assert.equal(env["WRANGLER_API_ENVIRONMENT"], "production");
    assert.equal(env["CLOUDFLARE_COMPLIANCE_REGION"], "public");
    assert.equal(env["WRANGLER_AUTH_DOMAIN"], "dash.cloudflare.com");
    assert.equal(env["WRANGLER_OUTPUT_FILE_PATH"], "");
    assert.equal(env["WRANGLER_OUTPUT_FILE_DIRECTORY"], "");
  } finally {
    delete process.env["WRANGLER_API_ENVIRONMENT"];
    delete process.env["CLOUDFLARE_COMPLIANCE_REGION"];
    delete process.env["WRANGLER_OUTPUT_FILE_PATH"];
  }
});

test("a failed secret upload names the Worker and its status, never Wrangler's output, and writes no Wrangler log", async (t) => {
  const args = ["secret", "bulk", "--config", "/state/deployments/a/agw-t/vault.json", "--env", ""];
  const failure = privateFailure(args, 1);
  assert.equal(failure.code, "wrangler_failed");
  assert.match(failure.message, /secret bulk for the vault exited with status 1/u);
  assert.equal(failure.details, undefined);
  const cloud = fakeCloud({}, { failOn: (run) => run.args[0] === "secret" });
  const failing: CloudflareClient = {
    ...cloud.cf,
    run: async (runArgs, options) => {
      try {
        return await cloud.cf.run(runArgs, options);
      } catch {
        throw privateFailure(runArgs, 1);
      }
    },
  };
  await assert.rejects(deploymentSetup(ctx, setupFlags(), await deps(t, failing, await artifact(t))), (error: { message?: string; details?: unknown }) => {
    assert.match(error.message ?? "", /Putting the secrets on agw-t-vault failed/u);
    assert.equal(error.details, undefined);
    return true;
  });
  assert.equal(wranglerEnvironment({ private: true })["WRANGLER_WRITE_LOGS"], "false");
  process.env["CLOUDFLARE_API_BASE_URL"] = "https://elsewhere.example";
  process.env["CF_API_BASE_URL"] = "https://elsewhere.example";
  t.after(() => {
    delete process.env["CLOUDFLARE_API_BASE_URL"];
    delete process.env["CF_API_BASE_URL"];
  });
  const env = wranglerEnvironment();
  assert.equal(env["CLOUDFLARE_API_BASE_URL"], CLOUDFLARE_API);
  assert.equal(env["CF_API_BASE_URL"], undefined);
});
