/**
 * `agw deployment setup` and `update` (plan step 13), against stand-ins for
 * Cloudflare, Wrangler and the deployed Workers: no account and no network.
 * What these hold: the deploy order, which secrets reach which Worker (by
 * name, read from the file Wrangler is given while it runs), that no secret is
 * ever an argument or left on disk, both vault modes, resuming, and that a v1
 * gateway, or any gateway holding a vault secret, is never deployed over.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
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

const V2_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ACCOUNT = "account-1";
const { experimental_readRawConfig } = await import("wrangler");
const tracked = (path: string): ReleaseConfig => {
  const { $schema: _schema, ...config } = (experimental_readRawConfig({ config: join(V2_DIR, path) }) as { rawConfig: ReleaseConfig }).rawConfig;
  return config;
};

/** The release as `scripts/release.mjs` lays out its configs, from the tracked files. */
async function artifact(t: TestContext): Promise<ReleaseArtifact> {
  const directory = await mkdtemp(join(tmpdir(), "agw-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const gateway = tracked("wrangler.jsonc");
  return {
    directory,
    manifest: { format: 1, version: VERSION, node: "22.19.0", wrangler: "4.156.2", schema: 1, upgradeFrom: [VERSION], files: {} },
    configs: {
      gateway: { ...gateway, main: "./worker/index.js", no_bundle: true, assets: { ...gateway.assets, directory: "./console" }, d1_databases: [{ binding: "DB", migrations_dir: "migrations" }] },
      vault: tracked("vault/wrangler.jsonc"),
      relay: tracked("relay/wrangler.jsonc"),
    },
  };
}

interface Run {
  args: string[];
  /** The names in the `--secrets-file` while the run had it, and whether it was private. */
  secrets?: string[];
  secretValues?: string[];
  privateFile?: boolean;
  config?: Record<string, unknown>;
}

/** Cloudflare and Wrangler as one stand-in: a deploy sets the Worker's bindings from its config and secrets file. */
function fakeCloud(initial: Record<string, WorkerBinding[]> = {}, options: { failOn?: (run: Run) => boolean; domains?: { hostname: string; service: string }[] } = {}) {
  const workers = new Map(Object.entries(structuredClone(initial)));
  const runs: Run[] = [];
  const requests: string[] = [];
  const cf: CloudflareClient = {
    authenticate: async () => {},
    account: async () => ACCOUNT,
    all: (async (path: string) => {
      if (path.endsWith("/workers/scripts")) return [...workers.keys()].map((id) => ({ id }));
      if (path.endsWith("/workers/domains")) return options.domains ?? [];
      return [];
    }) as CloudflareClient["all"],
    request: (async (path: string, request: { method?: string } = {}) => {
      requests.push(`${request.method ?? "GET"} ${path}`);
      const script = /\/workers\/scripts\/([^/]+)\/settings$/u.exec(path)?.[1];
      if (script !== undefined) {
        const bindings = workers.get(decodeURIComponent(script));
        return bindings === undefined ? null : { success: true, result: { bindings } };
      }
      if (path.endsWith("/workers/subdomain")) return { success: true, result: { subdomain: "team" } };
      if (request.method === "POST" && path.endsWith("/d1/database")) return { success: true, result: { uuid: "db-new", name: "x" } };
      if (/\/d1\/database\/[^/]+$/u.test(path)) return { success: true, result: { uuid: "db-1", name: "gateway-db" } };
      throw new Error(`unexpected request ${path}`);
    }) as unknown as CloudflareClient["request"],
    run: async (args: string[]) => {
      const run: Run = { args };
      const file = args.indexOf("--secrets-file");
      let secrets: Record<string, string> = {};
      if (file !== -1) {
        const path = args[file + 1]!;
        secrets = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
        run.secrets = Object.keys(secrets).sort();
        run.secretValues = Object.values(secrets);
        run.privateFile = ((await stat(path)).mode & 0o077) === 0;
      }
      const config = JSON.parse(await readFile(args[args.indexOf("--config") + 1]!, "utf8")) as Record<string, any>;
      run.config = config;
      runs.push(run);
      if (options.failOn?.(run)) throw Object.assign(new Error("wrangler failed"), { code: "wrangler_failed" });
      if (args[0] === "deploy") {
        const kept = (workers.get(config.name) ?? []).filter((binding) => binding.type === "secret_text");
        const bindings: WorkerBinding[] = [
          ...Object.entries(config.vars ?? {}).map(([name, text]) => ({ name, type: "plain_text", text: String(text) })),
          ...(config.services ?? []).map((s: any) => ({ name: s.binding, type: "service", service: s.service, entrypoint: s.entrypoint })),
          ...(config.d1_databases ?? []).map((d: any) => ({ name: d.binding, type: "d1", id: d.database_id })),
          ...kept.filter((binding) => !(binding.name in secrets)),
          ...Object.keys(secrets).map((name) => ({ name, type: "secret_text" })),
        ];
        workers.set(config.name, bindings);
      }
      return "";
    },
  };
  return { cf, runs, requests, workers };
}

/** The deployed Workers' answers: healthy, at this release. */
const healthy = (async (url: string | URL | Request) => {
  const path = new URL(String(url)).pathname;
  const body = path === "/v2/healthz" ? { ok: true, service: "app-ai-gateway", api: "v2", vault: "ok" } : path === "/v2/console/capabilities" ? { serverVersion: VERSION } : { ok: true };
  return Response.json(body);
}) as typeof fetch;

async function deps(t: TestContext, cf: CloudflareClient, release: ReleaseArtifact, extra: Partial<DeploymentDeps> = {}): Promise<DeploymentDeps> {
  const home = await mkdtemp(join(tmpdir(), "agw-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { cf, loadRelease: async () => release, home, fetch: healthy, sleep: async () => {}, readSecret: async () => "kms-token-SENTINEL", ...extra };
}

const ctx = { say: () => {} } as unknown as Context;
const setupFlags = (extra: Flags = {}): Flags => ({ name: "agw-t", email: "me@example.com", yes: true, "no-input": true, ...extra });
const kind = (run: Run) => `${run.args.slice(0, run.args[0] === "d1" ? 3 : 1).join(" ")} ${String(run.config?.name)}`;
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

test("a local-mode setup deploys vault, migrations, gateway, relay, and gives each Worker only its own secrets", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const result = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(result.installed, true);
  assert.deepEqual(cloud.runs.map(kind), ["deploy agw-t-vault", "d1 migrations apply agw-t", "deploy agw-t", "deploy agw-t-relay"]);
  const [vault, , gateway, relay] = cloud.runs;
  assert.deepEqual(vault!.secrets, ["SECRET_VAULT_LOCAL_KEK_V1"]);
  assert.deepEqual(gateway!.secrets, ["BETTER_AUTH_SECRET", "JWT_SECRET", "RELAY_TICKET_PRIVATE_KEY"]);
  assert.equal(relay!.secrets, undefined);
  assert.ok(vault!.privateFile && gateway!.privateFile);
  // No value is ever an argument, and no secrets file is left behind.
  const values = [...vault!.secretValues!, ...gateway!.secretValues!];
  for (const run of cloud.runs) for (const value of values) assert.ok(!run.args.join(" ").includes(value));
  const deployments = join(d.home, "deployments");
  assert.deepEqual((await readdir(join(deployments, ACCOUNT, "agw-t"))).filter((name) => name.includes("secrets")), []);
  // The record keeps no generated secret once the gateway holds them; only the vault key file keeps its key, privately.
  const recorded = await everyFile(join(d.home, "installations"));
  for (const value of gateway!.secretValues!) assert.ok(!recorded.includes(value));
  for (const value of gateway!.secretValues!) assert.ok(!(await everyFile(deployments)).includes(value));
  const keyFile = vaultKeyPath(d.home, result.deploymentId!);
  assert.equal(result.vaultKeyFile, keyFile);
  assert.equal((await stat(keyFile)).mode & 0o077, 0);
  assert.ok((await readFile(keyFile, "utf8")).includes(`SECRET_VAULT_LOCAL_KEK_V1=${vault!.secretValues![0]}`));
  // The bindings name each other, and the relay and the vault check tickets with the same public key.
  const deployed = cloud.workers;
  assert.deepEqual(secretNames(deployed.get("agw-t")), ["BETTER_AUTH_SECRET", "JWT_SECRET", "RELAY_TICKET_PRIVATE_KEY"]);
  assert.deepEqual(secretNames(deployed.get("agw-t-vault")), ["SECRET_VAULT_LOCAL_KEK_V1"]);
  assert.deepEqual(secretNames(deployed.get("agw-t-relay")), []);
  const vars = { gateway: varsOf(deployed.get("agw-t")), vault: varsOf(deployed.get("agw-t-vault")), relay: varsOf(deployed.get("agw-t-relay")) };
  assert.equal(vars.vault.RELAY_TICKET_PUBLIC_KEY, vars.relay.RELAY_TICKET_PUBLIC_KEY);
  assert.equal(vars.vault.SECRET_VAULT_MODE, "local");
  assert.deepEqual(Object.keys(vars.gateway).filter((name) => name.startsWith("SECRET_VAULT_")), []);
  assert.equal(vars.gateway.RELAY_URL, "https://agw-t-relay.team.workers.dev");
  assert.equal(vars.gateway.CONSOLE_ORIGIN, "https://agw-t.team.workers.dev");
  assert.equal(vars.gateway.ALLOWED_REGISTRATION_EMAILS, "me@example.com");
  assert.deepEqual(relay!.config!.durable_objects, tracked("relay/wrangler.jsonc").durable_objects);
  // Every run is pinned to the config's top level.
  for (const run of cloud.runs) assert.equal(run.args[run.args.indexOf("--env") + 1], "");
  // Run again: already installed, nothing deployed.
  const again = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(again.alreadyInstalled, true);
  assert.equal(cloud.runs.length, 4);
});

test("a kms-mode setup gives the vault only the KMS address and token, keeps no local setting, and writes the token nowhere", async (t) => {
  const cloud = fakeCloud();
  const d = await deps(t, cloud.cf, await artifact(t));
  const result = await deploymentSetup(ctx, setupFlags({ "vault-mode": "kms", "kms-url": "https://kms.example.com" }), d);
  assert.equal(result.vaultMode, "kms");
  assert.equal(result.vaultKeyFile, undefined);
  const vault = cloud.runs[0]!;
  assert.deepEqual(vault.secrets, ["SECRET_VAULT_KMS_TOKEN", "SECRET_VAULT_KMS_URL"]);
  assert.deepEqual(Object.keys(vault.config!.vars as object).filter((name) => name.startsWith("SECRET_VAULT_")), ["SECRET_VAULT_MODE"]);
  assert.equal(varsOf(cloud.workers.get("agw-t-vault")).SECRET_VAULT_MODE, "kms");
  assert.deepEqual(secretNames(cloud.workers.get("agw-t-vault")), ["SECRET_VAULT_KMS_TOKEN", "SECRET_VAULT_KMS_URL"]);
  assert.deepEqual(secretNames(cloud.workers.get("agw-t")).filter((name) => name.startsWith("SECRET_VAULT_")), []);
  assert.ok(!(await everyFile(d.home)).includes("kms-token-SENTINEL"));
});

test("setup never takes over a Worker it did not start", async (t) => {
  const cloud = fakeCloud({ "agw-t-relay": [] });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d), hasCode("worker_name_collision"));
  assert.equal(cloud.runs.length, 0);
});

test("a setup that stopped halfway resumes: the vault keeps its key, the gateway gets its secrets once", async (t) => {
  let fail = true;
  const cloud = fakeCloud({}, { failOn: (run) => fail && run.args[0] === "deploy" && run.config?.name === "agw-t" });
  const d = await deps(t, cloud.cf, await artifact(t));
  await assert.rejects(deploymentSetup(ctx, setupFlags(), d));
  const firstKey = cloud.runs[0]!.secretValues![0];
  fail = false;
  const resumed = await deploymentSetup(ctx, setupFlags(), d);
  assert.equal(resumed.installed, true);
  const after = cloud.runs.slice(3);
  assert.deepEqual(after.map(kind), ["deploy agw-t-vault", "d1 migrations apply agw-t", "deploy agw-t", "deploy agw-t-relay"]);
  // The vault already holds its key: deployed again without one, so it is never replaced.
  assert.equal(after[0]!.secrets, undefined);
  assert.deepEqual(after[2]!.secrets, ["BETTER_AUTH_SECRET", "JWT_SECRET", "RELAY_TICKET_PRIVATE_KEY"]);
  assert.ok((await readFile(resumed.vaultKeyFile!, "utf8")).includes(firstKey!));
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

/** Three deployed v2 Workers, as a setup leaves them. */
async function installed(t: TestContext, mode: "local" | "kms" = "local") {
  const cloud = fakeCloud();
  const release = await artifact(t);
  const d = await deps(t, cloud.cf, release);
  await deploymentSetup(ctx, setupFlags(mode === "kms" ? { "vault-mode": "kms", "kms-url": "https://kms.example.com" } : {}), d);
  return Object.fromEntries(cloud.workers);
}

test("an update deploys all three in order, with no secrets, keeping each Worker's variables and custom domains", async (t) => {
  for (const mode of ["local", "kms"] as const) {
    const workers = await installed(t, mode);
    const before = Object.fromEntries(Object.entries(workers).map(([name, bindings]) => [name, varsOf(bindings)]));
    // Set in the dashboard after setup: kept.
    workers["agw-t"]!.push({ name: "ALLOWED_REGISTRATION_EMAILS", type: "plain_text", text: "*" });
    const cloud = fakeCloud(workers, { domains: [{ hostname: "ai.example.com", service: "agw-t" }] });
    const d = await deps(t, cloud.cf, await artifact(t));
    const result = await deploymentUpdate(ctx, { name: "agw-t", yes: true, "no-input": true }, d);
    assert.equal(result.updated, true);
    assert.equal(result.vaultMode, mode);
    assert.deepEqual(cloud.runs.map(kind), ["deploy agw-t-vault", "d1 migrations apply agw-t", "deploy agw-t", "deploy agw-t-relay"]);
    assert.ok(cloud.runs.every((run) => run.secrets === undefined));
    assert.deepEqual(cloud.runs[2]!.config!.routes, [{ pattern: "ai.example.com", custom_domain: true }]);
    assert.equal(varsOf(cloud.workers.get("agw-t")).ALLOWED_REGISTRATION_EMAILS, "*");
    assert.deepEqual(varsOf(cloud.workers.get("agw-t-vault")), before["agw-t-vault"]);
    assert.deepEqual(varsOf(cloud.workers.get("agw-t-relay")), before["agw-t-relay"]);
  }
});

test("an update never deploys over a v1 gateway, or over a gateway that holds a vault secret (plan section 9.1)", async (t) => {
  // A v1 gateway: no VAULT binding, and the vault key among its own secrets.
  const v1 = fakeCloud({ "app-ai-gateway": [{ name: "DB", type: "d1", id: "db" }, { name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" }] });
  await assert.rejects(deploymentUpdate(ctx, { name: "app-ai-gateway", yes: true }, await deps(t, v1.cf, await artifact(t))), hasCode("not_v2_gateway"));
  assert.equal(v1.runs.length, 0);
  // A v2 gateway that still holds one (from before the vault Worker): Wrangler would keep it through the deploy.
  const workers = await installed(t);
  workers["agw-t"]!.push({ name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" });
  const held = fakeCloud(workers);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, held.cf, await artifact(t))), (error: { code?: string; details?: { problems?: string } }) => {
    assert.equal(error.code, "deployment_secrets");
    assert.match(error.details?.problems ?? "", /only the vault Worker may/u);
    return true;
  });
  assert.equal(held.runs.length, 0);
  // A kms vault holding a local key.
  const kms = await installed(t, "kms");
  kms["agw-t-vault"]!.push({ name: "SECRET_VAULT_LOCAL_KEK_V1", type: "secret_text" });
  const local = fakeCloud(kms);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, local.cf, await artifact(t))), hasCode("deployment_secrets"));
  assert.equal(local.runs.length, 0);
});

test("an update refuses a binding it would drop, and a release it cannot update from", async (t) => {
  const workers = await installed(t);
  workers["agw-t"]!.push({ name: "BILLING", type: "service", service: "billing" });
  const custom = fakeCloud(workers);
  await assert.rejects(deploymentUpdate(ctx, { name: "agw-t", yes: true }, await deps(t, custom.cf, await artifact(t))), hasCode("deployment_binding_unsupported"));
  assert.equal(custom.runs.length, 0);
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
  const { wranglerEnvironment } = await import("../src/cloudflare.ts");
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
