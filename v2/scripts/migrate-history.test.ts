/**
 * The whole migration on made-up v1 data shaped like production
 * (`v2-prep/production-shapes-2026-11-25.md`): OpenAI direct and through
 * Cloudflare AI Gateway and Vercel AI Gateway, OpenRouter, Gemini and xAI
 * through Cloudflare, one custom price, apps that allow all providers or
 * pick some, one-model lists, plain passthrough paths (two with `clamp` or
 * `fixed_model`), OpenAI Responses and transcription endpoints, API keys and
 * App Attest, and 90 days of history. No test reaches a deployment: the
 * ledger is a fresh one built from v2's own schema (`emptyLedgerDatabase`),
 * and v2's D1 a fresh one built from v2's migrations.
 *
 * Covered here: the history half (usage labels, the service-mode estimate,
 * events, end users, v1's day totals), the second run's idempotence, the
 * provider-key round trip in every vault mode pair (cf-kms is a stand-in on
 * this machine), each passthrough case of plan 9.1, and the dry run.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readCloudflareGateway, sealedCredentials, type ConnectionRecord } from "../src/providers/connections.ts";
import { open } from "../vault/src/seal.js";
import { secretVault } from "../src/vault/index.ts";
import { VAULT_SERVICE } from "../src/vault/types.ts";
import type { AppConfig } from "../src/contracts/app-config.ts";
import type { LedgerImport } from "../src/ledger/import.ts";
import { chargeOf, costNano, cutoffSafeUntil, planHistory, V2_KEEPS_CHARGES_DAYS, type HistoryTarget } from "./migrate/history.ts";
import { accountGuardStatement, checkAgainstV2, firstRunSettings, sqliteCode, emptyLedgerDatabase, emptyV2Database, endUserStatements, GUARD_FAILURE, importLocally, insertStatements, printedReport, printedSubject, retireStatements } from "./migrate/output.ts";
import { importWorkerName, v2Database } from "./migrate/apply.ts";
import { migrateSettings, type MigrationResult, type Row } from "./migrate/settings.ts";
import { loadV1Export, readV1Settings, type V1UsageEvent } from "./migrate/v1-rows.ts";
import { vaultFailure, vaultResealer } from "./migrate/vault.ts";

const V2_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const V1_MIGRATIONS = join(V2_DIR, "..", "migrations");
const V2_MIGRATIONS = join(V2_DIR, "migrations");
/** The real time, as the script fixes it when it starts: its dry run here reads the same fixture. */
const NOW = new Date();
const DAY_MS = 86_400_000;
const daysAgo = (days: number, at = NOW) => new Date(at.getTime() - days * DAY_MS).toISOString();

const kek = () => randomBytes(32).toString("base64");
const LOCAL_V1 = { SECRET_VAULT_MODE: "local", SECRET_VAULT_LOCAL_KEK_V1: kek() };
const LOCAL_V2 = { SECRET_VAULT_MODE: "local", SECRET_VAULT_LOCAL_KEK_V1: kek(), SECRET_VAULT_LOCAL_KEK_V3: kek(), SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION: "3" };

/** Made-up keys, made for each run: never real ones. */
const KEY = { openai: `sk-test-${randomUUID()}`, router: `sk-or-test-${randomUUID()}` };
const CF_TOKEN = `cf-test-${randomUUID()}`;
const CF_TOKEN_3 = `cf-test-${randomUUID()}`;
const VERCEL_TOKEN = `vercel-test-${randomUUID()}`;

const sql = (value: unknown): string => (value === null ? "NULL" : typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`);
const insert = (table: string, row: Record<string, unknown>): string =>
  `INSERT INTO "${table}" (${Object.keys(row).map((column) => `"${column}"`).join(",")}) VALUES(${Object.values(row).map(sql).join(",")});`;

const unlimited = { requests: { per_minute: null, per_day: null }, spending: { monthly_usd: null } };
function v1App(authentication: object, selected: Record<string, object> | "all", extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    authentication,
    routing: { providers: selected === "all" ? { mode: "all" } : { mode: "selected", selected }, model_rewrites: {} },
    limits: { per_user: unlimited, per_app: unlimited },
    endpoints: {},
    conversations: { store: false, keep: { images: true, audio: true, files: true }, retention_days: 180 },
    ...extra,
  });
}
const apiKey = (endUser: object) => ({ type: "api_key", end_user: endUser });
const attest = { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.demo", environments: ["production"], verify_on: "every_request" } };

/** One v1 usage event, with v1's defaults for what it leaves out. */
function usage(id: string, fields: Partial<V1UsageEvent> & { app_id: string; organization_id: string }): string {
  return insert("app_usage_event", {
    event_id: id,
    provider_type: "openai",
    provider_id: "p1_openai",
    provider_slug: "openai",
    model: "gpt-6.2-sol",
    route: "openai/v1/responses",
    status: "ok",
    input_tokens: 100,
    output_tokens: 50,
    cost_usd: 0.0021,
    cost_source: "computed",
    created_at: daysAgo(3),
    ...fields,
  });
}

interface Fixture {
  readonly settings: Promise<string>[];
  readonly history: string[];
}

/** The v1 data, shaped like production's settings, with history. */
function fixture(seal: (secret: string, context: Record<string, string>) => Promise<string>): Fixture {
  const provider = (id: string, organization: string, slug: string, type: string, extra: Record<string, unknown> = {}, secret?: string) =>
    (async () =>
      insert("provider", {
        id, organization_id: organization, type, slug, name: slug,
        secret_blob: secret === undefined ? null : await seal(secret, { organizationId: organization, providerId: id, providerType: type, baseUrl: "" }),
        secret_hint: secret === undefined ? null : "sk-…test", base_url: null, created_by: `u_${organization}`, ...extra,
      }))();
  const gateway = (id: string, organization: string, type: string, config: object, secret: string) =>
    (async () => insert("provider_gateway", { id, organization_id: organization, type, name: id, config_json: JSON.stringify(config), secret_blob: await seal(secret, { organizationId: organization, providerGatewayId: id }), secret_hint: "…test", created_by: `u_${organization}` }))();
  const settings: Promise<string>[] = [];
  const plain = (value: string) => settings.push(Promise.resolve(value));
  for (const org of ["org_1", "org_2", "org_3", "org_4"]) {
    plain(insert("mgmt_user", { id: `u_${org}`, name: "Owner", email: `${org}@example.test`, kind: "human", email_verified: 1, image: null, created_at: 1_700_000_000_000, updated_at: 1_700_000_000_000 }));
    plain(insert("mgmt_organization", { id: org, name: `Account ${org}`, expires_at: null, created_by_user_id: `u_${org}`, created_at: "2026-09-20 00:00:00", updated_at: "2026-09-20 00:00:00" }));
    plain(insert("mgmt_organization_user", { id: `m_${org}`, organization_id: org, user_id: `u_${org}`, role: "owner", status: "active", joined_at: "2026-09-20 00:00:00", last_active_at: null }));
  }
  plain(insert("mgmt_user", { id: "u_tmp", name: "CLI", email: null, kind: "service", email_verified: 0, image: null, created_at: 1, updated_at: 1 }));
  plain(insert("mgmt_organization", { id: "org_tmp", name: "Temporary", expires_at: "2026-11-01 00:00:00", created_by_user_id: "u_tmp", created_at: "2026-10-25 00:00:00", updated_at: "2026-10-25 00:00:00" }));
  settings.push(gateway("g_cf1", "org_1", "cf_aig", { accountId: "cfacc1", gatewayId: "gw1" }, CF_TOKEN));
  settings.push(gateway("g_cf3", "org_3", "cf_aig", { accountId: "cfacc3", gatewayId: "gw3" }, CF_TOKEN_3));
  settings.push(gateway("g_vercel4", "org_4", "vercel", {}, VERCEL_TOKEN));
  // The one custom price.
  settings.push(provider("p1_openai", "org_1", "openai", "openai", { pricing_json: JSON.stringify({ "gpt-tuned": { input: 1, output: 4 } }) }, KEY.openai));
  settings.push(provider("p1_openai_cf", "org_1", "openai-edge", "openai", { provider_gateway_id: "g_cf1" }));
  settings.push(provider("p2_router", "org_2", "openrouter", "openrouter", {}, KEY.router));
  settings.push(provider("p3_gemini", "org_3", "gemini", "gemini", { provider_gateway_id: "g_cf3" }));
  settings.push(provider("p3_xai", "org_3", "xai", "xai", { provider_gateway_id: "g_cf3" }));
  settings.push(provider("p4_vercel", "org_4", "openai", "openai", { provider_gateway_id: "g_vercel4" }));
  const endpoints = {
    endpoints: {
      think: { provider: "openai", model: "gpt-6.2-sol", kind: "text", api_style: "responses", params: { reasoning: { effort: "low" } } },
      ponder: { provider: "openai", model: "gpt-6.2-sol", kind: "text", api_style: "responses", params: { reasoning: { effort: "high" } } },
      listen: { provider: "openai", model: "gpt-4o-transcribe", kind: "transcription", api_style: "audio_transcription" },
    },
  };
  plain(insert("app", { id: "app1", organization_id: "org_1", name: "Chat", auth_type: "api_key", config_json: v1App(apiKey({ source: "header", header: "x-end-user-id" }), "all", endpoints), created_at: "2026-09-21 00:00:00", updated_at: "2026-09-21 00:00:00" }));
  // Plain passthrough paths, and two paths with clamp or fixed_model.
  plain(insert("app", {
    id: "app2", organization_id: "org_1", name: "iOS", auth_type: "apple_app_attest", created_at: "2026-09-21 00:00:00", updated_at: "2026-09-21 00:00:00",
    config_json: v1App(attest, { openai: { allowed_paths: [{ path: "v1/chat/completions", clamp: "openai" }, { path: "v1/responses", fixed_model: "gpt-6.2-sol" }, { path: "v1/files", methods: ["GET", "POST"] }, "v1/uploads", "v1/realtime/client_secrets"], allowed_models: [] } }),
  }));
  plain(insert("app", { id: "app3", organization_id: "org_1", name: "Batch", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "none" }), { openai: { allowed_paths: ["v1/batches", "v1/batches/cancel"], allowed_models: [] } }) }));
  plain(insert("app", { id: "app4", organization_id: "org_2", name: "Router", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "issuer", issuer: { jwks_url: "https://issuer.example.test/jwks.json", issuer: "https://issuer.example.test", audience: "project-1", user_id_claim: "sub", required_claims: [], max_token_lifetime_seconds: 3600 } }), { openrouter: { allowed_paths: [], allowed_models: ["openai/gpt-6.2-sol"] } }) }));
  plain(insert("app", { id: "app5", organization_id: "org_3", name: "Edge", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "none" }), { gemini: { allowed_paths: [], allowed_models: [] }, xai: { allowed_paths: [], allowed_models: [] } }) }));
  plain(insert("app", { id: "app6", organization_id: "org_4", name: "Vercel", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "none" }), { openai: { allowed_paths: [], allowed_models: ["gpt-6.2-sol"] } }) }));
  plain(insert("app", { id: "app_tmp", organization_id: "org_tmp", name: "Temp", auth_type: "api_key", created_at: "2026-10-25 00:00:00", updated_at: "2026-10-25 00:00:00", config_json: v1App(apiKey({ source: "none" }), "all") }));
  plain(insert("app_attest_key", { app_id: "app2", key_id: "kid1", public_key: "pk1", environment: "production", user_id: null, created_at: "2026-10-01 00:00:00", last_seen_at: "2026-11-01 00:00:00" }));

  const history = [
    insert("app_user", { app_id: "app1", id: "end-a", status: "active", created_at: "2026-10-01 00:00:00", last_seen_at: "2026-11-30 10:00:00" }),
    insert("app_user", { app_id: "app1", id: "end-b", status: "blocked", created_at: "2026-10-01 00:00:00" }),
    insert("app_user", { app_id: "app4", id: "issuer-1", status: "active", created_at: "2026-10-01 00:00:00", claim_pending_since: "2026-11-29 12:00:00" }),
    insert("app_user", { app_id: "app_tmp", id: "tmp-user", status: "active", created_at: "2026-10-26 00:00:00" }),
    // Usage, by cost source (table map 3.2).
    usage("ev_reported", { app_id: "app1", organization_id: "org_1", user_id: "end-a", cost_source: "reported", reported_cost_usd: 0.0021 } as never),
    usage("ev_custom", { app_id: "app1", organization_id: "org_1", model: "gpt-tuned", cost_usd: 0.0003 }),
    usage("ev_list", { app_id: "app1", organization_id: "org_1", user_id: "end-a", endpoint_slug: "think", app_version: "1.4.2 (45)" }),
    usage("ev_flex", { app_id: "app1", organization_id: "org_1", cost_source: "estimated", service_mode: "flex", cost_usd: 0.001 }),
    usage("ev_unresolved", { app_id: "app1", organization_id: "org_1", cost_source: "unresolved", cost_usd: 0 }),
    // v1 counted this one in budgets: its cost stays.
    usage("ev_unresolved_paid", { app_id: "app1", organization_id: "org_1", cost_source: "unresolved", cost_usd: 0.0005 }),
    usage("ev_pass", { app_id: "app2", organization_id: "org_1", install_id: "install-1", route: "openai/v1/files", model: "", cost_source: null, cost_usd: 0, input_tokens: 0, output_tokens: 0 }),
    usage("ev_aborted", { app_id: "app1", organization_id: "org_1", client_aborted: 1, app_version: "beta build" }),
    usage("ev_429", { app_id: "app1", organization_id: "org_1", status: "provider_error", error: "429 rate_limit_exceeded", cost_usd: 0, input_tokens: 0, output_tokens: 0 }),
    usage("ev_timeout", { app_id: "app1", organization_id: "org_1", status: "provider_error", error: "timeout", cost_usd: 0, input_tokens: 0, output_tokens: 0 }),
    usage("ev_tiny", { app_id: "app1", organization_id: "org_1", cost_usd: 0.000000000001 }),
    usage("ev_cheap", { app_id: "app1", organization_id: "org_1", cost_usd: 0.0000004, created_at: `${daysAgo(4).slice(0, 10)} 23:59:59` }),
    usage("ev_old", { app_id: "app1", organization_id: "org_1", created_at: daysAgo(85) }),
    usage("ev_router", { app_id: "app4", organization_id: "org_2", provider_type: "openrouter", provider_id: "p2_router", provider_slug: "openrouter", model: "openai/gpt-6.2-sol", route: "openrouter/v1/chat/completions", user_id: "issuer-1", cost_source: "reported" }),
    usage("ev_gemini", { app_id: "app5", organization_id: "org_3", provider_type: "gemini", provider_id: "p3_gemini", provider_slug: "gemini", model: "gemini-2.5-flash", route: "gemini/v1beta/models/gemini-2.5-flash:generateContent" }),
    usage("ev_vercel", { app_id: "app6", organization_id: "org_4", provider_id: "p4_vercel", route: "openai/v1/chat/completions" }),
    // A deleted app's usage stays with its account; an unclaimed account's has no owner.
    usage("ev_gone", { app_id: "gone", organization_id: "org_1" }),
    usage("ev_tmp", { app_id: "app_tmp", organization_id: "org_tmp" }),
    // Refusals and sign-ins.
    insert("app_rejection_event", { event_id: "rj_endpoint", app_id: "app1", reason: "endpoint_not_found", provider_slug: "think", model: "gpt-6.2-sol", route: null, endpoint_slug: "think", app_version: "1.4.2", created_at: daysAgo(2) }),
    insert("app_rejection_event", { event_id: "rj_pasted", app_id: "app1", reason: "model_not_allowed", provider_slug: "openai", model: "sk-pasted-by-mistake", route: "openai/v1/responses", created_at: daysAgo(2) }),
    insert("app_rejection_event", { event_id: "rj_known", app_id: "app1", reason: "blocked_user", scope: "user", user_id: "end-b", provider_slug: "openai", model: "gpt-tuned", route: "openai/v1/responses", created_at: daysAgo(2) }),
    insert("app_rejection_event", { event_id: "rj_ghost", app_id: "app1", reason: "provider_not_configured", provider_slug: "my-secret-name", model: "gpt-6.2-sol", created_at: daysAgo(2) }),
    // A name that is not an own endpoint, though every object has it.
    insert("app_rejection_event", { event_id: "rj_proto", app_id: "app1", reason: "endpoint_not_found", provider_slug: "constructor", model: null, created_at: daysAgo(2) }),
    insert("app_rejection_event", { event_id: "rj_style", app_id: "app5", reason: "api_style_not_supported", provider_slug: "gemini", model: null, route: "gemini/v1/messages", created_at: daysAgo(2) }),
    insert("app_rejection_event", { event_id: "rj_gone", app_id: "gone", reason: "blocked_user", created_at: daysAgo(2) }),
    insert("app_auth_event", { event_id: "au_ok", app_id: "app2", user_id: "install-1", event: "token_exchange", auth_method: "attest", outcome: "ok", app_version: "2.0.0", client_sdk: "app-ai-gateway-swift/1.4.0", latency_ms: 40, created_at: daysAgo(1) }),
    insert("app_auth_event", { event_id: "au_claim", app_id: "app4", user_id: "issuer-1", event: "token_exchange", auth_method: "api_key", outcome: "ok", claim_delay_ms: 1500, created_at: daysAgo(1) }),
    insert("app_auth_event", { event_id: "au_tmp", app_id: "app_tmp", event: "token_exchange", outcome: "ok", created_at: daysAgo(1) }),
    // v1's totals for days whose events it has already deleted, and a month total.
    insert("app_usage_rollup", { grain: "day", bucket: "2026-08-20", app_id: "app1", organization_id: "org_1", model: "gpt-6.2-sol", provider_type: "openai", status: "ok", requests: 40, input_tokens: 4000, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 2000, cost_usd: 0.084 }),
    insert("app_usage_rollup", { grain: "month", bucket: "2025-01", app_id: "app1", organization_id: "org_1", model: "gpt-6.2-sol", provider_type: "openai", status: "ok", requests: 1, input_tokens: 1, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 1, cost_usd: 0.01 }),
  ];
  return { settings, history };
}

const schema = () => readdirSync(V1_MIGRATIONS).filter((name) => name.endsWith(".sql")).sort().map((name) => readFileSync(join(V1_MIGRATIONS, name), "utf8"));

async function v1Export(seal: (secret: string, context: Record<string, string>) => Promise<string>, extraHistory: string[] = [], drop: string[] = []): Promise<string> {
  const { settings, history } = fixture(seal);
  const kept = history.filter((line) => !drop.some((id) => line.includes(`'${id}'`)));
  return [...schema(), "DELETE FROM account_activation;", ...(await Promise.all(settings)), ...kept, ...extraHistory].join("\n");
}

const sealLocal = (env: Record<string, string>) => (secret: string, context: Record<string, string>) => secretVault(env).encryptSecret(secret, { ...context, service: VAULT_SERVICE });

/** A first run, as the script runs it without writing: settings, then history, every row tried. */
async function firstRun(exportSql: string, v1Vault: Record<string, string> = LOCAL_V1, v2Vault: Record<string, string> = LOCAL_V2) {
  const db = loadV1Export(exportSql);
  const v1 = readV1Settings(db);
  const result = await migrateSettings(v1, { now: NOW, reseal: vaultResealer(v1Vault, v2Vault) });
  const target: HistoryTarget = {
    accounts: new Set(result.rows.mgmt_organization.map((row) => row.id as string)),
    apps: new Map([...result.apps].map(([id, app]) => [id, { accountId: app.accountId, config: app.config }])),
    connections: connectionsOf(result.rows.provider_connection),
  };
  const history = planHistory(db, { v1Apps: v1.apps, v1Providers: v1.providers }, target, NOW);
  return { db, v1, result, history };
}

function connectionsOf(rows: readonly Row[]): HistoryTarget["connections"] {
  const map = new Map<string, Map<string, { type: string; rates_json: string | null }>>();
  for (const row of rows) (map.get(row.account_id as string) ?? map.set(row.account_id as string, new Map()).get(row.account_id as string)!).set(row.slug as string, { type: row.type as string, rates_json: row.rates_json as string | null });
  return map;
}

/** Imports a run's ledger batches into per-account ledgers, as the import Worker does into each account's object. */
function importAll(ledgers: Map<string, DatabaseSync>, batches: Iterable<LedgerImport>): Record<string, number> {
  const written: Record<string, number> = { charge: 0, rejection: 0, auth_event: 0 };
  for (const batch of batches) {
    const db = ledgers.get(batch.accountId) ?? ledgers.set(batch.accountId, emptyLedgerDatabase()).get(batch.accountId)!;
    for (const [kind, n] of Object.entries(importLocally(db, batch))) written[kind]! += n;
  }
  return written;
}

const charges = (ledgers: Map<string, DatabaseSync>, account: string) =>
  ledgers.get(account)!.prepare("SELECT * FROM charge ORDER BY id").all() as Record<string, unknown>[];
const chargeRow = (ledgers: Map<string, DatabaseSync>, id: string) => [...ledgers.values()].flatMap((db) => db.prepare("SELECT * FROM charge WHERE id = ?").all(id) as Record<string, unknown>[])[0];

let exportSql: string;
let run1: Awaited<ReturnType<typeof firstRun>>;
const ledgers = new Map<string, DatabaseSync>();
let firstWritten: Record<string, number>;

before(async () => {
  exportSql = await v1Export(sealLocal(LOCAL_V1));
  run1 = await firstRun(exportSql);
  firstWritten = importAll(ledgers, run1.history.ledger());
});

// ---------------------------------------------------------------- the first run

test("a production-shaped first run fits v2's D1 and a fresh ledger, and moves every account's history", async () => {
  const judged = await checkAgainstV2(run1.result, [...insertStatements(run1.result.rows), ...endUserStatements(run1.history.endUsers)], V2_MIGRATIONS);
  assert.deepEqual(judged.filter((line) => line.code !== "app_save_refused"), []);
  assert.deepEqual([...run1.result.apps.keys()].sort(), ["app1", "app2", "app3", "app4", "app5", "app6"]);
  assert.deepEqual(firstWritten, { charge: 17, rejection: 6, auth_event: 2 });
  assert.deepEqual([...ledgers.keys()].sort(), ["org_1", "org_2", "org_3", "org_4"]);
  // The unclaimed account's history has no owner in v2.
  const leftOut = run1.history.report().filter((line) => line.kind === "left_out").map((line) => `${line.code} ${line.subject}`).sort();
  assert.deepEqual(leftOut, ["history_account_missing account org_tmp", "history_app_missing app app_tmp", "history_app_missing app gone", "rollup_left_out v1 day totals"]);
  // v1's day totals are counted, not moved: they hold only usage older than the cutoff.
  assert.match(run1.history.report().find((line) => line.code === "rollup_left_out")!.what, /\(2 rows\)/u);
  for (const db of ledgers.values()) assert.equal((db.prepare("SELECT COUNT(*) AS n FROM usage_day WHERE day = '2026-08-20'").get() as { n: number }).n, 0);
});

test("each rollup equals the sum of its charges, and budget totals rebuild from them (table map 3.1, 3.3)", () => {
  for (const [account, db] of ledgers) {
    const fromCharges = db.prepare("SELECT COALESCE(SUM(cost_nano), 0) AS cost, COUNT(*) AS n FROM charge").get() as { cost: number; n: number };
    const fromDays = db.prepare("SELECT COALESCE(SUM(cost_nano), 0) AS cost, COALESCE(SUM(charges), 0) AS n FROM usage_day").get() as { cost: number; n: number };
    assert.deepEqual({ ...fromDays }, { ...fromCharges }, account);
  }
  const user = ledgers.get("org_1")!.prepare("SELECT SUM(cost_nano) AS cost FROM budget_day WHERE scope = 'user' AND scope_id = 'end-a'").get() as { cost: number };
  assert.equal(user.cost, costNano(0.0021) * 2);
});

test("usage keeps v1's labels as the table map says (section 3.2)", () => {
  const labels = (id: string) => {
    const row = chargeRow(ledgers, id)!;
    return { measured: row.measured, price_source: row.price_source, estimate: row.price_is_estimate, cost: row.cost_nano, status: row.status };
  };
  assert.deepEqual(labels("ev_reported"), { measured: "complete", price_source: "provider_usd", estimate: 0, cost: 2_100_000, status: "ok" });
  // The model the connection had its own price for: customer_rate, a guess the report names.
  assert.deepEqual(labels("ev_custom"), { measured: "complete", price_source: "customer_rate", estimate: 0, cost: 300_000, status: "ok" });
  assert.deepEqual(labels("ev_list"), { measured: "complete", price_source: "list_rate", estimate: 0, cost: 2_100_000, status: "ok" });
  assert.deepEqual(labels("ev_unresolved"), { measured: "partial", price_source: "unresolved", estimate: 0, cost: null, status: "ok" });
  // An unresolved charge v1 still counted in budgets keeps its cost (Fable 4 on #289).
  assert.deepEqual(labels("ev_unresolved_paid"), { measured: "partial", price_source: "unresolved", estimate: 0, cost: 500_000, status: "ok" });
  assert.deepEqual(labels("ev_pass"), { measured: "complete", price_source: "not_priced", estimate: 0, cost: null, status: "ok" });
  assert.deepEqual(labels("ev_aborted"), { measured: "partial", price_source: "list_rate", estimate: 0, cost: 2_100_000, status: "client_aborted" });
  const failed = chargeRow(ledgers, "ev_429")!;
  assert.deepEqual([failed.status, failed.http_status, failed.error_code], ["provider_error", 429, "rate_limit_exceeded"]);
  assert.equal(chargeRow(ledgers, "ev_timeout")!.status, "timeout");
  assert.ok(run1.history.report().some((line) => line.code === "charge_customer_rate_guess" && line.subject === "account org_1"));
  // No migrated charge has open work: the sweep never prices old history again.
  assert.equal((ledgers.get("org_1")!.prepare("SELECT COUNT(*) AS n FROM open_work").get() as { n: number }).n, 0);
});

test("v1's service-mode estimate is kept as v2 marks it: price_is_estimate, with the mode as a price key", () => {
  const flex = chargeRow(ledgers, "ev_flex")!;
  assert.deepEqual([flex.price_source, flex.measured, flex.price_is_estimate, flex.cost_nano], ["list_rate", "complete", 1, 1_000_000]);
  assert.equal(JSON.parse(flex.measures_json as string).service_mode, "flex");
  assert.ok(run1.history.report().some((line) => line.code === "charge_estimate_kept"));
});

test("costs move once to nano-dollars, a paid one never free; ids, times and identities are kept", () => {
  assert.equal(chargeRow(ledgers, "ev_tiny")!.cost_nano, 1);
  assert.equal(chargeRow(ledgers, "ev_cheap")!.cost_nano, 400);
  // SQLite's own time format reads as UTC: the day is v1's day.
  assert.equal(chargeRow(ledgers, "ev_cheap")!.usage_day, daysAgo(4).slice(0, 10));
  const list = chargeRow(ledgers, "ev_list")!;
  assert.deepEqual([list.owner_type, list.owner_id, list.custom_endpoint, list.end_user_id, list.app_version, list.provider_endpoint], ["call", "ev_list", "think", "end-a", "1.4.2 (45)", "POST /v1/responses"]);
  assert.equal(list.written_at, list.used_at, "v1's one time is both the usage time and the write time");
  // A version v2 would not store is not stored; a passthrough call names no provider endpoint.
  assert.equal(chargeRow(ledgers, "ev_aborted")!.app_version, null);
  assert.equal(chargeRow(ledgers, "ev_pass")!.provider_endpoint, null);
  assert.equal(chargeRow(ledgers, "ev_gemini")!.provider_endpoint, "POST /v1beta/models/{model}:generateContent");
  assert.equal(chargeRow(ledgers, "ev_gone")!.app_id, "gone");
});

test("refusals keep a model or provider only where v2 knows it, else unrecognized; reasons take v2's names (7b-4)", () => {
  const rejection = (id: string) => [...ledgers.values()].flatMap((db) => db.prepare("SELECT * FROM app_rejection_event WHERE id = ?").all(id) as Record<string, unknown>[])[0];
  assert.deepEqual([rejection("rj_endpoint")!.reason, rejection("rj_endpoint")!.provider_slug, rejection("rj_endpoint")!.account_id], ["endpoint_not_found", "think", "org_1"]);
  assert.equal(rejection("rj_pasted")!.model, "unrecognized");
  assert.equal(rejection("rj_known")!.model, "gpt-tuned", "a model with the connection's own price is known");
  assert.deepEqual([rejection("rj_ghost")!.provider_slug, rejection("rj_ghost")!.model], ["unrecognized", "unrecognized"]);
  assert.equal(rejection("rj_style")!.reason, "path_not_allowed");
  assert.equal(rejection("rj_proto")!.provider_slug, "unrecognized", "an inherited name is no endpoint (Gemini Neon 6 on #289)");
  assert.equal(rejection("rj_gone"), undefined, "an app not in v2 has no owner for its diagnostics");
  const auth = ledgers.get("org_1")!.prepare("SELECT * FROM app_auth_event WHERE id = 'au_ok'").get() as Record<string, unknown>;
  assert.deepEqual([auth.account_id, auth.client_sdk, auth.app_version, auth.latency_ms], ["org_1", "app-ai-gateway-swift/1.4.0", "2.0.0", 40]);
  assert.equal((ledgers.get("org_2")!.prepare("SELECT claim_delay_ms FROM app_auth_event WHERE id = 'au_claim'").get() as { claim_delay_ms: number }).claim_delay_ms, 1500);
});

test("end users move with their status and claim wait; a blocked one stays blocked", () => {
  const users = Object.fromEntries(run1.history.endUsers.map((user) => [`${user.app_id}/${user.id}`, user]));
  assert.deepEqual(Object.keys(users).sort(), ["app1/end-a", "app1/end-b", "app4/issuer-1"]);
  assert.equal(users["app1/end-b"]!.status, "blocked");
  assert.equal(users["app4/issuer-1"]!.claim_pending_since, Date.parse("2026-11-29T12:00:00Z"));
});

test("moved accounts start with split keys off, and keep their App Attest keys and retired ids", async () => {
  const db = emptyV2Database(V2_MIGRATIONS);
  for (const statement of [...insertStatements(run1.result.rows), ...endUserStatements(run1.history.endUsers)]) db.exec(statement.sql);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM account_key_root").get() as { n: number }).n, 0);
  // Not on by default either: that is only for accounts the gateway creates.
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM account_split_keys_default").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM key_slot").get() as { n: number }).n, 0);
  assert.deepEqual(db.prepare("SELECT key_id FROM app_attest_key").all().map((row) => row.key_id), ["kid1"]);
  assert.deepEqual(db.prepare("SELECT id FROM retired_app_id ORDER BY id").all().map((row) => row.id), ["app_tmp", "gone"]);
  assert.equal((db.prepare("SELECT status FROM app_end_user WHERE id = 'end-b'").get() as { status: string }).status, "blocked");
});

// ---------------------------------------------------------------- the second run

/** v2's D1 after the first run, then changed in v2 since. */
function v2AfterFirstRun(): DatabaseSync {
  const db = emptyV2Database(V2_MIGRATIONS);
  for (const statement of [...insertStatements(run1.result.rows), ...endUserStatements(run1.history.endUsers)]) db.exec(statement.sql);
  db.exec("UPDATE app_end_user SET status = 'active' WHERE id = 'end-b'");
  db.exec("UPDATE app SET name = 'Renamed in v2' WHERE id = 'app1'");
  return db;
}

/** What `readV2Target` reads, from a local copy of v2's D1. */
function targetOf(db: DatabaseSync): HistoryTarget {
  const apps = new Map<string, { accountId: string; config: AppConfig | null }>();
  for (const row of db.prepare("SELECT id, account_id, config_json FROM app").all() as { id: string; account_id: string; config_json: string }[]) apps.set(row.id, { accountId: row.account_id, config: JSON.parse(row.config_json) as AppConfig });
  return {
    accounts: new Set(db.prepare("SELECT id FROM mgmt_organization").all().map((row) => row.id as string)),
    apps,
    connections: connectionsOf(db.prepare("SELECT account_id, slug, type, rates_json FROM provider_connection").all() as Row[]),
  };
}

test("the second run adds only what is new: ids are kept, nothing counts twice, and newer v2 settings stay", async () => {
  const later = new Date(NOW.getTime() + 30 * DAY_MS);
  // v1 at shutdown: new usage, a new end user, and ev_old compacted into v1's day totals.
  const shutdownExport = await v1Export(sealLocal(LOCAL_V1), [
    usage("ev_new", { app_id: "app1", organization_id: "org_1", user_id: "end-a", created_at: daysAgo(1, later) }),
    insert("app_user", { app_id: "app1", id: "end-c", status: "active", created_at: daysAgo(2, later) }),
    insert("app_usage_rollup", { grain: "day", bucket: daysAgo(85).slice(0, 10), app_id: "app1", organization_id: "org_1", model: "gpt-6.2-sol", provider_type: "openai", status: "ok", requests: 1, input_tokens: 100, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50, cost_usd: 0.0021 }),
  ], ["ev_old"]);
  const v2 = v2AfterFirstRun();
  const before = Object.fromEntries([...ledgers].map(([account, db]) => [account, db.prepare("SELECT SUM(cost_nano) AS cost, SUM(charges) AS n FROM usage_day").get()]));
  const run = (at: Date) => {
    const db = loadV1Export(shutdownExport);
    const v1 = readV1Settings(db);
    return planHistory(db, { v1Apps: v1.apps, v1Providers: v1.providers }, targetOf(v2), at);
  };
  const second = run(later);
  for (const statement of endUserStatements(second.endUsers)) v2.exec(statement.sql);
  const written = importAll(ledgers, second.ledger());
  assert.deepEqual(written, { charge: 1, rejection: 0, auth_event: 0 });
  // The status set in v2 stays; the new end user is added; the newer app name is untouched.
  assert.equal((v2.prepare("SELECT status FROM app_end_user WHERE id = 'end-b'").get() as { status: string }).status, "active");
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM app_end_user WHERE id = 'end-c'").get() as { n: number }).n, 1);
  assert.equal((v2.prepare("SELECT name FROM app WHERE id = 'app1'").get() as { name: string }).name, "Renamed in v2");
  // Only the new charge was added to the rollups: v1's new day total for ev_old's day is not added.
  const now = { ...ledgers.get("org_1")!.prepare("SELECT SUM(cost_nano) AS cost, SUM(charges) AS n FROM usage_day").get() } as { cost: number; n: number };
  const was = before.org_1 as { cost: number; n: number };
  assert.deepEqual(now, { cost: was.cost + costNano(0.0021), n: was.n + 1 });
  // Run again: nothing more.
  assert.deepEqual(importAll(ledgers, run(later).ledger()), { charge: 0, rejection: 0, auth_event: 0 });
  for (const account of ledgers.keys()) assert.equal(new Set(charges(ledgers, account).map((row) => row.id)).size, charges(ledgers, account).length);
});

test("every run skips a charge older than 89 days, which v2 may delete during it, and counts it (Sol, Fable, Gemini Neon on #289)", () => {
  const ids = (at: Date) => {
    const db = loadV1Export(exportSql);
    const v1 = readV1Settings(db);
    const plan = planHistory(db, { v1Apps: v1.apps, v1Providers: v1.providers }, targetOf(v2AfterFirstRun()), at);
    return { ids: [...plan.ledger()].flatMap((batch) => (batch.charges ?? []).map((row) => row.id)), report: plan.report() };
  };
  assert.ok(ids(NOW).ids.includes("ev_old"), "85 days old: copied");
  const later = ids(new Date(NOW.getTime() + 5 * DAY_MS));
  assert.ok(!later.ids.includes("ev_old"), "90 days old by then: skipped");
  assert.ok(later.report.some((line) => line.code === "charge_too_old" && line.subject === "account org_1" && /\(1 row\)/u.test(line.what)));
  assert.equal(V2_KEEPS_CHARGES_DAYS - 1, 89);
});

test("v2's charge retention agrees with the second run's cutoff", () => {
  const retention = readFileSync(join(V2_DIR, "src", "ledger", "retention.ts"), "utf8");
  assert.equal(Number(/export const USAGE_DETAIL_RETENTION_DAYS = (\d+);/u.exec(retention)?.[1]), V2_KEEPS_CHARGES_DAYS);
});

test("an event whose route is no provider endpoint records none, and is reported", () => {
  const built = chargeOf({ event_id: "x", app_id: "a", organization_id: "o", user_id: null, api_key_id: null, install_id: null, apple_account_id: null, provider_type: "openai", provider_id: null, provider_slug: "openai", model: "m", route: "openai/v9/unknown", endpoint_slug: null, input_tokens: 1, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 1, modality_tokens: null, token_variants: null, service_mode: null, cost_usd: 0.01, cost_source: "computed", app_version: null, auth_method: "api_key", status: "ok", error: null, client_aborted: null, latency_ms: 5, client_trace_id: null, created_at: "2026-11-01T00:00:00Z" }, new Map());
  assert.ok("charge" in built);
  assert.equal(built.charge.provider_endpoint, null);
  assert.deepEqual(built.codes, ["charge_provider_endpoint_unrecognized"]);
  // A v1 passthrough call (no cost source) records none too, and is not reported: it never had one.
  const event = { event_id: "x", app_id: "a", organization_id: "o", user_id: null, api_key_id: null, install_id: null, apple_account_id: null, provider_type: "openai", provider_id: null, provider_slug: "openai", model: "m", route: "openai/v9/unknown", endpoint_slug: null, input_tokens: 1, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 1, modality_tokens: null, token_variants: null, service_mode: null, cost_usd: 0.01, cost_source: "computed", app_version: null, auth_method: "api_key", status: "ok", error: null, client_aborted: null, latency_ms: 5, client_trace_id: null, created_at: "2026-11-01T00:00:00Z" };
  const passthrough = chargeOf({ ...event, route: "openai/v1/files", cost_source: null, cost_usd: 0 }, new Map());
  assert.ok("charge" in passthrough);
  assert.deepEqual([passthrough.charge.provider_endpoint, passthrough.codes], [null, []]);
  // Even on a path a declaration matches: v1 kept no method, and passthrough allowed any.
  const overlapping = chargeOf({ ...event, provider_type: "deepgram", provider_slug: "deepgram", route: "deepgram/v1/listen", cost_source: null, cost_usd: 0 }, new Map());
  assert.ok("charge" in overlapping);
  assert.deepEqual([overlapping.charge.provider_endpoint, overlapping.codes], [null, []]);
});

// ---------------------------------------------------------------- provider keys in every vault mode

/** A cf-kms stand-in on this machine: data keys by wrapped id, each opened only with the context it was made for. */
function fakeKms(): Promise<{ url: string; server: Server; calls: () => number }> {
  const keys = new Map<string, { key: string; context: string }>();
  let calls = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      calls += 1;
      const input = JSON.parse(body) as { encryptionContext: Record<string, string>; wrappedKey?: string };
      const context = JSON.stringify(Object.entries(input.encryptionContext).sort());
      const send = (status: number, value: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url?.endsWith("/v1/generate-data-key")) {
        const wrappedKey = randomBytes(18).toString("base64url");
        const key = randomBytes(32).toString("base64url");
        keys.set(wrappedKey, { key, context });
        return send(200, { plaintextKey: key, wrappedKey, kekVersion: 1 });
      }
      const found = keys.get(input.wrappedKey ?? "");
      if (request.url?.endsWith("/v1/decrypt") && found !== undefined && found.context === context) return send(200, { plaintextKey: found.key, kekVersion: 1 });
      return send(400, { error: { code: "decrypt_failed" } });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server, calls: () => calls })));
}

const servers: Server[] = [];
after(() => {
  for (const server of servers) server.close();
});

/** A moved connection's key and Cloudflare token, opened by the vault Worker's own module as a live request opens them. */
async function opened(result: MigrationResult, id: string, v2Vault: Record<string, string>) {
  const moved = result.rows.provider_connection.find((row) => row.id === id)!;
  const record = { id: moved.id, accountId: moved.account_id, type: moved.type, slug: moved.slug, baseUrl: moved.base_url, secretBlob: moved.secret_blob, cloudflareGateway: readCloudflareGateway(moved.cloudflare_gateway_json) } as unknown as ConnectionRecord;
  const sealed = sealedCredentials(record);
  return {
    key: sealed.providerKey === null ? null : await open(v2Vault, "providerKey", sealed.providerKey.identity, sealed.providerKey.blob),
    token: sealed.cloudflareToken === null ? null : await open(v2Vault, "cloudflareGatewayToken", sealed.cloudflareToken.identity, sealed.cloudflareToken.blob),
  };
}

test("provider keys and gateway tokens open in v2 after the move, for each pair of vault modes (local and cf-kms)", async () => {
  const kms1 = await fakeKms();
  const kms2 = await fakeKms();
  servers.push(kms1.server, kms2.server);
  const KMS_V1 = { SECRET_VAULT_MODE: "kms", SECRET_VAULT_KMS_URL: kms1.url, SECRET_VAULT_KMS_TOKEN: `kms-test-${randomUUID()}` };
  const KMS_V2 = { SECRET_VAULT_MODE: "kms", SECRET_VAULT_KMS_URL: kms2.url, SECRET_VAULT_KMS_TOKEN: `kms-test-${randomUUID()}` };
  for (const [from, to] of [[LOCAL_V1, LOCAL_V2], [LOCAL_V1, KMS_V2], [KMS_V1, KMS_V2], [KMS_V1, LOCAL_V2]] as const) {
    const { result } = await firstRun(await v1Export(sealLocal(from)), from, to);
    const label = `${from.SECRET_VAULT_MODE} to ${to.SECRET_VAULT_MODE}`;
    assert.deepEqual(await opened(result, "p1_openai", to), { key: KEY.openai, token: null }, label);
    assert.deepEqual(await opened(result, "p2_router", to), { key: KEY.router, token: null }, label);
    // Through Cloudflare: the gateway's token, sealed for this connection and that gateway; the keys stay in Cloudflare.
    assert.deepEqual(await opened(result, "p1_openai_cf", to), { key: null, token: CF_TOKEN }, label);
    assert.deepEqual(await opened(result, "p3_xai", to), { key: null, token: CF_TOKEN_3 }, label);
    // Through Vercel: the gateway's token is the connection's key.
    assert.deepEqual(await opened(result, "p4_vercel", to), { key: VERCEL_TOKEN, token: null }, label);
    for (const row of result.rows.provider_connection) {
      for (const secret of [KEY.openai, KEY.router, CF_TOKEN, CF_TOKEN_3, VERCEL_TOKEN]) assert.ok(!JSON.stringify(row).includes(secret), `${label}: no plain secret in ${row.id}`);
      if (row.secret_blob !== null) assert.match(row.secret_blob as string, to.SECRET_VAULT_MODE === "kms" ? /^cfkms-env1\./u : /^local1\./u, label);
    }
  }
  assert.ok(kms1.calls() > 0 && kms2.calls() > 0, "both cf-kms services were called");
});

// ---------------------------------------------------------------- passthrough (plan 9.1)

test("each passthrough case of plan 9.1 has its outcome, with its code in the report", async () => {
  const report = run1.result.report;
  const config = (id: string) => run1.result.apps.get(id)!.config;
  const codes = (subject: string) => report.filter((line) => line.subject.startsWith(subject)).map((line) => line.code);
  // 1. Two apps on one connection list different paths: each keeps its own passthrough endpoints, and the connection lists none.
  const openai = run1.result.rows.provider_connection.find((row) => row.id === "p1_openai")!;
  assert.equal(openai.passthrough_json, null);
  const endpoints = (id: string) => (config(id).routing.providers.openai!.passthrough ?? []).map((one) => `${one.method} ${one.path}`);
  assert.deepEqual(endpoints("app2"), ["GET v1/files", "POST v1/files", "POST v1/uploads", "POST v1/realtime/client_secrets"]);
  assert.ok(!config("app2").routing.providers.openai!.provider_endpoints!.includes("passthrough"));
  // app3 had passthrough paths only: it gets no operation, only its own endpoints.
  assert.deepEqual(config("app3").routing.providers.openai!.provider_endpoints, []);
  assert.deepEqual(endpoints("app3"), ["POST v1/batches", "POST v1/batches/cancel"]);
  // app1 allows every connection, which v2 keeps (all_providers): it reaches everything each one offers, but never another app's passthrough endpoints.
  assert.equal(config("app1").routing.all_providers, true);
  assert.deepEqual(config("app1").routing.providers, {});
  assert.ok(report.some((line) => line.subject.startsWith("app app1") && line.code === "all_mode" && /never includes passthrough endpoints/u.test(line.what)));
  // 2. A live-session token path gets the safe defaults a new endpoint gets, in the app's own settings.
  assert.ok(codes("app app2").includes("safe_defaults"));
  assert.ok(config("app2").routing.providers.openai!.passthrough!.find((one) => one.path === "v1/realtime/client_secrets")!.set_fields!.length > 0);
  // 4. A listed path a declared operation serves becomes that operation, with its clamp and fixed model reported.
  assert.ok(config("app2").routing.providers.openai!.provider_endpoints!.some((name) => name.startsWith("POST /v1/chat/completions")));
  assert.ok(codes("app app2").includes("fixed_model"));

  // 3, 5 and 6 are shapes production does not have (production-shapes: all paths plain, no custom base URLs). They are left out and reported, never moved silently.
  const shapes = await firstRun(
    (await v1Export(sealLocal(LOCAL_V1))).replace(
      "DELETE FROM account_activation;",
      [
        "DELETE FROM account_activation;",
        insert("app", { id: "app_shapes", organization_id: "org_2", name: "Shapes", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "none" }), { openrouter: { allowed_paths: [{ path: "v1/assets/{model}", methods: ["GET"] }, { path: "v1/{a}{b}", methods: ["GET"] }, { path: "v1/files/{id}/parts/{id}", methods: ["GET"] }, { path: "v1/fi les", methods: ["GET"] }, "v1/messages"], allowed_models: [] } }) }),
      ].join("\n"),
    ),
  );
  const shaped = shapes.result.report.filter((line) => line.subject === "app app_shapes").map((line) => line.code).sort();
  // 3. A named part v2 would read as a wildcard; 5. a path v2 cannot store; and another provider's API on the connection.
  for (const code of ["path_template", "path_literal_part", "passthrough_refused", "path_other_provider"] as const) assert.ok(shaped.includes(code), `${code} in ${shaped.join(", ")}`);
  assert.equal(shapes.result.apps.get("app_shapes")!.config.routing.providers.openrouter, undefined, "nothing of the route could move, and the report says so");
  assert.ok(shaped.includes("route_empty"));
});

test("6. a base URL on another provider's host never becomes that type's connection; a Cloudflare one becomes the Cloudflare setting", async () => {
  const exported = (await v1Export(sealLocal(LOCAL_V1)))
    .replace("DELETE FROM account_activation;", [
      "DELETE FROM account_activation;",
      insert("provider", { id: "p_wrong", organization_id: "org_2", type: "openai", slug: "wrong", name: "wrong", secret_blob: await sealLocal(LOCAL_V1)(KEY.openai, { organizationId: "org_2", providerId: "p_wrong", providerType: "openai", baseUrl: "https://api.anthropic.com/v1/" }), secret_hint: "…", base_url: "https://api.anthropic.com/v1/", created_by: "u_org_2" }),
      insert("provider", { id: "p_proxy", organization_id: "org_2", type: "openai", slug: "proxy", name: "proxy", secret_blob: await sealLocal(LOCAL_V1)(KEY.openai, { organizationId: "org_2", providerId: "p_proxy", providerType: "openai", baseUrl: "https://llm-proxy.example.com/openai/" }), secret_hint: "…", base_url: "https://llm-proxy.example.com/openai/", created_by: "u_org_2" }),
      insert("provider", { id: "p_cfbase", organization_id: "org_1", type: "openai", slug: "cfbase", name: "cfbase", secret_blob: await sealLocal(LOCAL_V1)(KEY.openai, { organizationId: "org_1", providerId: "p_cfbase", providerType: "openai", baseUrl: "https://gateway.ai.cloudflare.com/v1/cfacc1/gw1/openai/" }), secret_hint: "…", base_url: "https://gateway.ai.cloudflare.com/v1/cfacc1/gw1/openai/", created_by: "u_org_1" }),
      insert("app", { id: "app_proxy", organization_id: "org_2", name: "Proxy", auth_type: "api_key", created_at: "2026-09-22 00:00:00", updated_at: "2026-09-22 00:00:00", config_json: v1App(apiKey({ source: "none" }), { proxy: { allowed_paths: [], allowed_models: [] } }) }),
    ].join("\n"));
  const { result } = await firstRun(exported);
  const code = (subject: string) => result.report.filter((line) => line.subject.startsWith(subject)).map((line) => line.code);
  assert.ok(code("connection wrong (p_wrong)").includes("base_url_other_provider"));
  assert.equal(result.rows.provider_connection.find((row) => row.id === "p_wrong"), undefined);
  const cf = result.rows.provider_connection.find((row) => row.id === "p_cfbase")!;
  assert.deepEqual([cf.type, cf.base_url, JSON.parse(cf.cloudflare_gateway_json as string).gateway_id], ["openai", null, "gw1"]);
  // The report of API styles v2 no longer serves on a connection (step 3a): v1 sent every style to a proxy base URL.
  assert.ok(code("app app_proxy").includes("style_lost"));
});

// ---------------------------------------------------------------- the dry run

test("a dry run writes nothing and prints counts, reasons and ids only: no key, setting or other customer data", () => {
  const folder = mkdtempSync(join(tmpdir(), "agw-migrate-dry-"));
  const vars = (env: Record<string, string>) => Object.entries(env).map(([name, value]) => `${name}=${value}`).join("\n");
  writeFileSync(join(folder, "v1.vars"), vars(LOCAL_V1), { mode: 0o600 });
  writeFileSync(join(folder, "v2.vars"), vars(LOCAL_V2), { mode: 0o600 });
  writeFileSync(join(folder, "export.sql"), exportSql);
  const temporary = mkdtempSync(join(tmpdir(), "agw-migrate-tmp-"));
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(V2_DIR, "scripts", "migrate.ts"), "--from", "export.sql", "--dry-run", "--v1-vault", "v1.vars", "--v2-vault", "v2.vars"],
    { cwd: folder, encoding: "utf8", env: { ...process.env, INIT_CWD: folder, TMPDIR: temporary } },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readdirSync(folder).sort(), ["export.sql", "v1.vars", "v2.vars"], "nothing was written");
  assert.deepEqual(readdirSync(temporary), [], "the copy of the export is deleted");
  assert.match(run.stdout, /Dry run: nothing was written/u);
  assert.match(run.stdout, /charge\s+17\n/u);
  assert.match(run.stdout, /provider_connection\s+6\n/u);
  assert.match(run.stdout, /Needs your attention \(\d+\):/u);
  assert.match(run.stdout, /\[fixed_model\]\n\s+app app2/u);
  assert.match(run.stdout, /connection p4_vercel of account org_4/u);
  const customerData = [
    ...Object.values(KEY), CF_TOKEN, CF_TOKEN_3, VERCEL_TOKEN, LOCAL_V1.SECRET_VAULT_LOCAL_KEK_V1, LOCAL_V2.SECRET_VAULT_LOCAL_KEK_V3,
    "example.test", "Account org", "openai-edge", "gpt-6.2-sol", "gpt-tuned", "v1/files", "v1/batches", "gateway.ai.cloudflare.com", "cfacc1", "gw1", "end-a", "install-1", "sk-pasted", "my-secret-name",
  ];
  for (const value of customerData) assert.ok(!run.stdout.includes(value) && !run.stderr.includes(value), `printed ${value}`);
});

test("a printed subject names a connection by id, never by its name", () => {
  assert.equal(printedSubject("connection my-openai (p_1) of account org_1"), "connection p_1 of account org_1");
  assert.equal(printedSubject("app app_1"), "app app_1");
  const printed = printedReport("Title", [["charge", 3]], [{ kind: "left_out", code: "base_url_refused", subject: "connection my-proxy (p_2) of account org_1", what: "v2 does not take https://secret.example.com/" }]);
  assert.ok(!printed.includes("my-proxy") && !printed.includes("secret.example.com"));
  assert.match(printed, /\[base_url_refused\]\n {4}connection p_2 of account org_1/u);
});

// ---------------------------------------------------------------- resuming, and the guard (review of #289)

/** The first run's D1 import as the script writes it: the guard, the settings and the end users, then retired ids. */
const firstRunFile = (extraRetired: readonly string[] = []) => [
  accountGuardStatement([]),
  ...insertStatements(run1.result.rows),
  ...endUserStatements(run1.history.endUsers),
  ...retireStatements(extraRetired, NOW.getTime()),
];
/** Runs statements as one import, as `wrangler d1 execute --file` does: all or nothing. */
function importFile(db: DatabaseSync, statements: readonly { sql: string }[]): void {
  db.exec("BEGIN");
  try {
    for (const statement of statements) db.exec(statement.sql);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
const accountsIn = (db: DatabaseSync) => db.prepare("SELECT id FROM mgmt_organization").all().map((row) => row.id as string);
const moved = () => new Set(run1.result.rows.mgmt_organization.map((row) => row.id as string));

test("a first run whose settings landed skips them when run again: an app deleted in v2 since stays deleted (Sol P1 on #289, round 2)", () => {
  const v2 = emptyV2Database(V2_MIGRATIONS);
  assert.equal(firstRunSettings(accountsIn(v2), moved()), "write");
  importFile(v2, firstRunFile(["deleted-7k3m9p2q4r5s"]));
  // The end users went in with the apps, blocked ones blocked (Sol P1 on #289).
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM app_end_user WHERE status = 'blocked'").get() as { n: number }).n, 1);
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM retired_app_id WHERE id = 'deleted-7k3m9p2q4r5s'").get() as { n: number }).n, 1);
  // Deleted in v2 between the two runs.
  v2.exec("DELETE FROM app_end_user WHERE app_id = 'app3'; DELETE FROM app_key WHERE app_id = 'app3'; DELETE FROM app WHERE id = 'app3'");
  // Run again: every account is there, so the settings landed whole, and none of it is written again.
  assert.equal(firstRunSettings(accountsIn(v2), moved()), "done");
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM app WHERE id = 'app3'").get() as { n: number }).n, 0, "app3 stays deleted");
  // Writing them anyway would bring app3 back: the reason to skip.
  assert.throws(() => importFile(v2, firstRunFile()), GUARD_FAILURE);
});

test("a first run whose settings landed writes its end users again, each skipped where v2 has one (Sol P1 on #289, rounds 3 and 4)", () => {
  const v2 = emptyV2Database(V2_MIGRATIONS);
  // What the step 8 script wrote: the settings, and no end users. Then an end user signed in to v2.
  importFile(v2, [accountGuardStatement([]), ...insertStatements(run1.result.rows)]);
  v2.exec("INSERT INTO app_end_user (app_id, id, status, created_at, last_seen_at) VALUES ('app1', 'end-a', 'active', 1, 42)");
  v2.exec("DELETE FROM app_key WHERE app_id = 'app4'; DELETE FROM app WHERE id = 'app4'");
  assert.equal(firstRunSettings(accountsIn(v2), moved()), "done");
  // What the script writes then: the end users of apps v2 still holds, each skipped where there.
  const apps = new Set(v2.prepare("SELECT id FROM app").all().map((row) => row.id as string));
  importFile(v2, endUserStatements(run1.history.endUsers.filter((user) => apps.has(user.app_id as string))));
  const user = (id: string) => v2.prepare("SELECT status, last_seen_at FROM app_end_user WHERE id = ?").get(id) as { status: string; last_seen_at: number } | undefined;
  assert.equal(user("end-b")!.status, "blocked", "a blocked v1 user missing from v2 is blocked now");
  assert.deepEqual({ ...user("end-a") }, { status: "active", last_seen_at: 42 }, "the user already in v2 keeps v2's row");
  assert.equal(user("issuer-1"), undefined, "no end user of an app deleted in v2");
});

test("the v2 config must name its DB binding's database and id before anything remote", () => {
  assert.throws(() => v2Database({ name: "agw-t" }), /no DB binding with a database name and id/u);
  assert.throws(() => v2Database({ name: "agw-t", d1_databases: [{ binding: "DB", database_name: "x" }] }), /no DB binding/u);
  assert.deepEqual(v2Database({ name: "agw-t", d1_databases: [{ binding: "DB", database_name: "x", database_id: "id-1" }] }), { name: "x", id: "id-1" });
  // `wrangler d1 execute DB` takes the first entry whose binding or name is DB: two of them is refused (Sol P2 on #289, round 4).
  assert.throws(
    () => v2Database({ name: "agw-t", d1_databases: [{ binding: "OTHER", database_name: "DB", database_id: "id-2" }, { binding: "DB", database_name: "x", database_id: "id-1" }] }),
    /more than one database whose binding or name is DB/u,
  );
});

test("bad arguments and missing files are named in fixed words, never echoed (Sol P3 on #289, round 3)", () => {
  const folder = mkdtempSync(join(tmpdir(), "agw-migrate-args-"));
  const script = join(V2_DIR, "scripts", "migrate.ts");
  const runIt = (args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], { cwd: folder, encoding: "utf8", env: { ...process.env, INIT_CWD: folder } });
  const bad = runIt(["--from", "x.sql", "--dry-run", "--sk-made-up-secret"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^The arguments are not right\./u);
  assert.ok(!bad.stderr.includes("sk-made-up-secret"));
  const missing = runIt(["--from", "x.sql", "--dry-run", "--v1-vault", "secret-named-file.vars", "--v2-vault", "other.vars"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /A vault file does not work: a file given cannot be read \(ENOENT\)/u);
  assert.ok(!missing.stderr.includes("secret-named-file"));
});

test("a first run is refused when v2 holds an account it does not move, or only some of its accounts", () => {
  const ids = moved();
  assert.deepEqual(firstRunSettings([...ids, "org_signed_up"], ids), { refused: "v2 holds 1 account(s) this export does not move" });
  const some = firstRunSettings([[...ids][0]!], ids);
  assert.ok(typeof some === "object" && /holds 1 of the 4 accounts/u.test(some.refused));
});

test("the guard aborts the whole first-run import when v2 holds any account by then (Sol 5 on #289)", () => {
  const v2 = emptyV2Database(V2_MIGRATIONS);
  v2.exec("INSERT INTO mgmt_user (id, name, email, kind, email_verified, created_at, updated_at) VALUES ('u_new', 'New', 'new@example.test', 'human', 1, 1, 1)");
  v2.exec("INSERT INTO mgmt_organization (id, name, created_by_user_id, created_at, updated_at) VALUES ('org_signed_up', 'New', 'u_new', '2026-12-01', '2026-12-01')");
  assert.throws(() => importFile(v2, firstRunFile()), GUARD_FAILURE);
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM app").get() as { n: number }).n, 0, "nothing of the import stayed");
  assert.equal((v2.prepare("SELECT COUNT(*) AS n FROM retired_app_id").get() as { n: number }).n, 0);
});

test("a run's charge cutoff is safe until the second UTC midnight after it starts", () => {
  assert.equal(cutoffSafeUntil(new Date("2026-12-01T23:59:00Z")), Date.parse("2026-12-03T00:00:00Z"));
  assert.equal(cutoffSafeUntil(new Date("2026-12-01T00:00:00Z")), Date.parse("2026-12-03T00:00:00Z"));
});

test("an error SQLite raises is printed as a fixed code, never its words", () => {
  const db = emptyV2Database(V2_MIGRATIONS);
  let caught: unknown;
  try {
    db.exec("INSERT INTO retired_app_id (id, retired_at) VALUES ('secret-looking-value', NULL)");
  } catch (error) {
    caught = error;
  }
  assert.equal(sqliteCode(caught), "not_null_constraint");
  assert.equal(sqliteCode(new Error("near \"sk-live\": syntax error")), "sqlite_error");
});

test("the import Worker gets a name of its own for each run, never the v2 Worker's (Gemini Neon 4, Sol round 2 on #289)", () => {
  assert.equal(importWorkerName("agw-test-v2", "abcd1234"), "agw-test-v2-import-abcd1234");
  assert.notEqual(importWorkerName("agw-test-v2"), importWorkerName("agw-test-v2"), "a random part per run");
  const long = `${"a".repeat(45)}-v2-x-`;
  assert.ok(importWorkerName(long, "abcd1234").length <= 63);
  assert.ok(!importWorkerName(long, "abcd1234").includes("--"));
  // 63 characters ending in the same tail: cutting it and adding the tail gives the same name back.
  const clash = `${"b".repeat(47)}-import-abcd1234`;
  assert.equal(clash.length, 63);
  assert.throws(() => importWorkerName(clash, "abcd1234"), /would be the v2 Worker's own/u);
});

test("a vault failure is printed as fixed text: a cf-kms code only from the known list, never a service's own words (Sol 8 on #289)", () => {
  assert.equal(vaultFailure(Object.assign(new Error("cf-kms: timeout"), { code: "timeout" })), "cf-kms answered timeout");
  assert.equal(vaultFailure(Object.assign(new Error("x"), { code: "key sk-live-123 refused" })), "cf-kms answered an error");
  assert.equal(vaultFailure(new TypeError("fetch failed: https://kms.example.test?token=abc")), "the cf-kms service could not be reached");
  assert.equal(vaultFailure(new Error("upstream said: secret-value")), "an unexpected error");
  const fixed = new Error("invalid local blob");
  fixed.name = "SecretVaultBlobError";
  assert.equal(vaultFailure(fixed), "invalid local blob");
});

test("--apply copies conversations only when told where they are, or told not to (Sol 7, Fable 1 on #289)", () => {
  const folder = mkdtempSync(join(tmpdir(), "agw-migrate-apply-"));
  const script = join(V2_DIR, "scripts", "migrate.ts");
  const runIt = (extra: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", script, "--from", "export.sql", "--out", "out", "--apply", "-c", "missing.jsonc", "--v1-vault", "v1.vars", "--v2-vault", "v2.vars", ...extra], { cwd: folder, encoding: "utf8", env: { ...process.env, INIT_CWD: folder } });
  for (const extra of [[], ["--v1-bucket", "b", "--no-conversations"]]) {
    const run = runIt(extra);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--apply needs --v1-bucket <name> to copy stored conversations, or --no-conversations/u);
  }
  assert.deepEqual(readdirSync(folder), [], "nothing was read or written");
});

test("--apply is refused when v1's conversation bucket is v2's own (Sol P1 on #289, round 2)", () => {
  const folder = mkdtempSync(join(tmpdir(), "agw-migrate-bucket-"));
  const vars = (env: Record<string, string>) => Object.entries(env).map(([name, value]) => `${name}=${value}`).join("\n");
  writeFileSync(join(folder, "v1.vars"), vars(LOCAL_V1), { mode: 0o600 });
  writeFileSync(join(folder, "v2.vars"), vars(LOCAL_V2), { mode: 0o600 });
  writeFileSync(join(folder, "wrangler.json"), JSON.stringify({ name: "agw-t-bucket", main: "x.ts", compatibility_date: "2026-07-24", r2_buckets: [{ binding: "CONVERSATIONS", bucket_name: "shared-bucket" }], d1_databases: [{ binding: "DB", database_name: "agw-t-db", database_id: "00000000-0000-0000-0000-000000000000" }] }));
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(V2_DIR, "scripts", "migrate.ts"), "--from", "export.sql", "--out", "out", "--apply", "-c", "wrangler.json", "--v1-bucket", "shared-bucket", "--v1-vault", "v1.vars", "--v2-vault", "v2.vars"],
    { cwd: folder, encoding: "utf8", env: { ...process.env, INIT_CWD: folder } },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--v1-bucket is v2's own conversation bucket/u);
  assert.deepEqual(readdirSync(folder).sort(), ["v1.vars", "v2.vars", "wrangler.json"], "nothing was written");
});
