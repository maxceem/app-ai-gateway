/**
 * Step 7b-3: reading usage back through the management API and its tools.
 * Month totals add `usage_day` and `usage_month`; days and breakdowns read the
 * day totals or the charges; charges page newest first; every read is bound
 * to the caller's account.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { QueryBudget } from "../src/core/query-budget.ts";
import { LEDGER_CALL_DEADLINE_MS, type LedgerStatement } from "../src/ledger/database.ts";
import { runUsageRetention } from "../src/ledger/retention.ts";
import type { CliTool } from "../src/contracts/cli.ts";
import { humanToolResult } from "../cli/src/tool-output.ts";
import { plain } from "../cli/src/style.ts";
import { ACCOUNT_ID, clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey, ledger } from "./helpers.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

const ORIGIN = "https://gateway.test";
const OTHER_ACCOUNT = "acc_other_usage";

async function request(key: string, method: string, path: string, body?: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function createApp(key: string): Promise<string> {
  const { status, body } = await request(key, "POST", "/v2/admin/apps", {
    name: "Usage",
    config: { authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } }, routing: { providers: {} } },
  });
  expect(status).toBe(201);
  return body.app.id as string;
}

let counter = 0;

interface Seed {
  appId: string;
  usedAt: number;
  accountId?: string;
  id?: string;
  kind?: "attempt" | "slice" | "estimate" | "correction";
  ownerType?: "call" | "session" | "job";
  ownerId?: string;
  correctsChargeId?: string;
  correctionKind?: "units" | "dollars" | "pricing";
  trace?: string;
  user?: string | null;
  provider?: string;
  connection?: string | null;
  model?: string | null;
  status?: string;
  cost?: number | null;
  priceSource?: string;
  measured?: string;
  providerEndpoint?: string;
  /** The Custom Endpoint the charge came through, written to the `custom_endpoint` column. */
  customEndpoint?: string;
  input?: number;
  output?: number;
  sessionMs?: number | null;
  unit?: string;
}

/** A charge written straight to the ledger table; the rollup trigger fills `usage_day`. */
async function seed(values: Seed): Promise<string> {
  counter += 1;
  const id = values.id ?? `ch_${String(counter).padStart(4, "0")}_${crypto.randomUUID().slice(0, 6)}`;
  const kind = values.kind ?? "attempt";
  await ledger(values.accountId ?? ACCOUNT_ID).prepare(
    `INSERT INTO charge (id, kind, account_id, app_id, end_user_id, owner_type, owner_id, provider_type, provider_connection_id,
       provider_endpoint, model, status, cost_nano, measured, price_source, input_tokens, output_tokens, session_ms, measures_json,
       correction_kind, corrects_charge_id, client_trace_id, used_at, usage_day, written_at, unit, custom_endpoint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      kind,
      values.accountId ?? ACCOUNT_ID,
      values.appId,
      values.user ?? null,
      values.ownerType ?? (kind === "slice" ? "session" : "call"),
      values.ownerId ?? `owner_${counter}`,
      values.provider ?? "openai",
      values.connection ?? null,
      values.providerEndpoint ?? "POST /v1/chat/completions",
      values.model === undefined ? "gpt-4o-mini" : values.model,
      values.status ?? "ok",
      values.cost === undefined ? 1_000 : values.cost,
      values.measured ?? "complete",
      values.priceSource ?? "list_rate",
      values.input ?? 10,
      values.output ?? 2,
      kind === "slice" ? (values.sessionMs ?? 60_000) : null,
      kind === "correction" ? (values.correctionKind ?? "units") : null,
      values.correctsChargeId ?? null,
      values.trace ?? null,
      values.usedAt,
      new Date(values.usedAt).toISOString().slice(0, 10),
      values.usedAt,
      values.unit ?? null,
      values.customEndpoint ?? null,
    )
    .run();
  return id;
}

/** A month total as the nightly fold leaves it (`../src/ledger/retention.ts`). */
async function monthRow(appId: string, month: string, values: { charges: number; cost: number; accountId?: string; failed?: boolean }) {
  await ledger(values.accountId ?? ACCOUNT_ID).prepare(
    `INSERT INTO usage_month (account_id, app_id, month, provider_type, provider_connection_id, model, outcome, unit, charges, cost_nano, input_tokens)
     VALUES (?, ?, ?, 'openai', '', 'gpt-4o-mini', ?, '', ?, ?, 100)`,
  )
    .bind(values.accountId ?? ACCOUNT_ID, appId, month, values.failed ? "failed" : "ok", values.charges, values.cost)
    .run();
}

/** An account of a test's own, for a test that asserts a whole account's totals. */
const ownAccount = () => `acc_own_${crypto.randomUUID().slice(0, 8)}`;

const at = (day: string, ms = 0) => Date.parse(`${day}T12:00:00Z`) + ms;

describe("month totals", () => {
  it("add a month's folded total to the days of it still kept, for an app and for the whole account", async () => {
    // Its own account: the whole account's totals are asserted exactly, and every
    // test in this file shares the database.
    const accountId = ownAccount();
    const key = await seedManagementKey({ accountId });
    const appId = await createApp(key);
    const gone = `gone-${crypto.randomUUID().slice(0, 8)}`;
    // March 2025: part already folded into its month total, part still in day totals.
    await monthRow(appId, "2025-03", { charges: 40, cost: 40_000, accountId });
    await seed({ appId, accountId, usedAt: at("2025-03-30"), cost: 2_000 });
    await seed({ appId, accountId, usedAt: at("2025-03-31"), cost: null, status: "timeout" });
    await seed({ appId, accountId, usedAt: at("2025-03-31", 1), cost: 500, priceSource: "unresolved" });
    // A correction changes the cost, never the count.
    await seed({ appId, accountId, usedAt: at("2025-03-31", 2), kind: "correction", cost: -300 });
    // Outside the month, and in another account's app with the same id.
    await seed({ appId, accountId, usedAt: at("2025-04-01"), cost: 7_000 });
    await seed({ appId, usedAt: at("2025-03-15"), cost: 9_000_000, accountId: OTHER_ACCOUNT });
    // A deleted app keeps its usage in the account's month.
    await seed({ appId: gone, accountId, usedAt: at("2025-03-10"), cost: 10_000 });

    const app = await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-03`);
    expect(app.status).toBe(200);
    expect(app.body).toEqual({
      app_id: appId,
      month: "2025-03",
      // Its oldest usage is the folded March total.
      first_usage_day: "2025-03",
      charges: 43,
      failed: 1,
      unpriced: 1,
      cost_nano: 42_200,
      cost_usd: 0.0000422,
      input_tokens: 100 + 40,
      cached_input_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 8,
      session_ms: 0,
    });

    const account = await request(key, "GET", "/v2/admin/usage?month=2025-03");
    expect(account.status).toBe(200);
    expect(account.body.totals).toMatchObject({ charges: 44, cost_nano: 52_200 });
    // Largest cost first.
    expect(account.body.apps).toEqual([
      expect.objectContaining({ app_id: appId, name: "Usage", deleted: false, charges: 43, cost_nano: 42_200 }),
      expect.objectContaining({ app_id: gone, name: null, deleted: true, charges: 1, cost_nano: 10_000 }),
    ]);
    // The oldest usage kept is a month total, which sorts before the days of its month.
    expect(account.body.first_usage_day <= "2025-03").toBe(true);
  });

  it("name an app's first usage kept, from its day or month totals, long after its charges are gone (Sol 7b-6)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-06`)).body.first_usage_day).toBeNull();
    await seed({ appId, usedAt: at("2025-06-03") });
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-06`)).body.first_usage_day).toBe("2025-06-03");
    // A month folded long ago is older still; the charges themselves may be gone.
    await ledger().prepare("DELETE FROM charge WHERE app_id = ?").bind(appId).run();
    await monthRow(appId, "2024-01", { charges: 1, cost: 10 });
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-06`)).body.first_usage_day).toBe("2024-01");
  });
});

describe("days and breakdowns", () => {
  it("group the day totals by day and provider, and by one dimension", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    const connection = await request(key, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: "sk-live-secret-abcd" });
    const connectionId = connection.body.provider.id as string;
    await seed({ appId, usedAt: at("2025-05-01"), cost: 1_000, connection: connectionId, user: "u1" });
    await seed({ appId, usedAt: at("2025-05-01", 1), cost: 3_000, provider: "anthropic", model: "claude", user: "u2", providerEndpoint: "POST /v1/messages", customEndpoint: "chat" });
    await seed({ appId, usedAt: at("2025-05-02"), cost: null, status: "provider_error", connection: connectionId, user: "u1" });
    await seed({ appId, usedAt: at("2025-05-02", 1), kind: "slice", cost: 500, model: null, user: "u1", sessionMs: 90_000 });

    const days = await request(key, "GET", `/v2/admin/apps/${appId}/usage/timeseries?from=2025-05-01&to=2025-05-03`);
    expect(days.status).toBe(200);
    expect(days.body.buckets.map((row: any) => [row.day, row.provider_type, row.charges, row.failed, row.cost_nano])).toEqual([
      ["2025-05-01", "anthropic", 1, 0, 3_000],
      ["2025-05-01", "openai", 1, 0, 1_000],
      ["2025-05-02", "openai", 2, 1, 500],
    ]);
    expect(days.body.buckets[2].session_ms).toBe(90_000);

    const byModel = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=model`);
    expect(byModel.body.rows.map((row: any) => [row.key, row.charges, row.cost_nano])).toEqual([
      ["claude", 1, 3_000],
      ["gpt-4o-mini", 2, 1_000],
      [null, 1, 500],
    ]);
    const byConnection = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=connection`);
    expect(byConnection.body.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: connectionId, label: slug, charges: 2, failed: 1 }),
        expect.objectContaining({ key: null, label: null, charges: 2 }),
      ]),
    );
    const byStatus = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=status`);
    expect(byStatus.body.rows.map((row: any) => [row.key, row.charges])).toEqual([["ok", 3], ["failed", 1]]);
    // From the charges themselves.
    const byUser = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=user&limit=1`);
    expect(byUser.body.rows).toEqual([expect.objectContaining({ key: "u2", charges: 1, cost_nano: 3_000 })]);
    // One row for each provider endpoint on each connection: the same text on two connections stays two rows.
    const byEndpoint = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=provider_endpoint`);
    expect(byEndpoint.body.rows.map((row: any) => [row.provider_type, row.connection, row.key, row.charges]).sort()).toEqual([
      ["anthropic", null, "POST /v1/messages", 1],
      ["openai", null, "POST /v1/chat/completions", 1],
      ["openai", connectionId, "POST /v1/chat/completions", 2],
    ]);
    const byCustomEndpoint = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-05-01&to=2025-05-03&by=custom_endpoint`);
    expect(byCustomEndpoint.body.rows.map((row: any) => [row.key, row.charges])).toEqual([["chat", 1], [null, 3]]);
  });

  it("refuses a range out of order or longer than 400 days", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage/timeseries?from=2025-05-02&to=2025-05-01`)).status).toBe(400);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage/timeseries?from=2024-01-01&to=2025-05-01`)).status).toBe(400);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?by=nothing`)).status).toBe(400);
    const defaults = await request(key, "GET", `/v2/admin/apps/${appId}/usage/timeseries`);
    expect(defaults.status).toBe(200);
    expect(Date.parse(defaults.body.to) - Date.parse(defaults.body.from)).toBe(29 * 86_400_000);
  });
});

describe("charges", () => {
  it("page newest first through equal times, with corrections as their own rows", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const same = at("2025-06-01");
    const original = await seed({ appId, usedAt: same, id: "ch_b", cost: 1_000, ownerId: "call_1", customEndpoint: "chat" });
    await seed({ appId, usedAt: same, id: "ch_a", kind: "correction", cost: -250, ownerId: "call_1", correctsChargeId: original });
    await seed({ appId, usedAt: same, id: "ch_c", cost: null, status: "timeout", ownerId: "call_2" });
    await seed({ appId, usedAt: same - 1, id: "ch_d", ownerId: "call_3", priceSource: "unresolved" });

    const first = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body.charges.map((row: any) => row.id)).toEqual(["ch_c", "ch_b"]);
    expect(first.body.charges[0]).toMatchObject({ status: "timeout", cost_nano: null, cost_usd: null, used_at: new Date(same).toISOString(), custom_endpoint: null });
    expect(first.body.charges[1]).toMatchObject({ id: "ch_b", custom_endpoint: "chat" });
    const second = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=2&before=${encodeURIComponent(first.body.next_before)}`);
    expect(second.body.charges.map((row: any) => row.id)).toEqual(["ch_a", "ch_d"]);
    expect(second.body.charges[0]).toMatchObject({ kind: "correction", corrects_charge_id: "ch_b", cost_nano: -250 });
    // The last page hands out no cursor to an empty one (Sol 7b-6).
    expect(second.body.next_before).toBeNull();

    // Filters with no index of their own read inside a range (by default the last 30 days).
    const june = "from=2025-05-31&to=2025-06-01";
    const failed = await request(key, "GET", `/v2/admin/apps/${appId}/charges?status=failed&${june}`);
    expect(failed.body.charges.map((row: any) => row.id)).toEqual(["ch_c"]);
    const owner = await request(key, "GET", `/v2/admin/apps/${appId}/charges?owner=call_1`);
    expect(owner.body.charges.map((row: any) => row.id)).toEqual(["ch_b", "ch_a"]);
    const unpriced = await request(key, "GET", `/v2/admin/apps/${appId}/charges?price_source=unresolved&${june}`);
    expect(unpriced.body.charges.map((row: any) => row.id)).toEqual(["ch_d"]);
    const range = await request(key, "GET", `/v2/admin/apps/${appId}/charges?from=2025-06-02&to=2025-06-03`);
    expect(range.body.charges).toEqual([]);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/charges?before=nonsense`)).status).toBe(400);
  });

  it("name each charge's model author, from the price list, an aggregator's namespace or the provider (as v1)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const day = at("2025-06-01");
    await seed({ appId, usedAt: day, id: "author_listed", provider: "together", model: "deepseek-ai/DeepSeek-V4.1-Flash" });
    await seed({ appId, usedAt: day + 1, id: "author_namespace", provider: "openrouter", model: "meta-llama/llama-4-maverick" });
    await seed({ appId, usedAt: day + 2, id: "author_type", provider: "openai", model: "gpt-unknown-preview" });
    await seed({ appId, usedAt: day + 3, id: "author_unknown", provider: "openrouter", model: "someone/model" });
    await seed({ appId, usedAt: day + 4, id: "author_custom", provider: "custom", model: "my-model" });
    await seed({ appId, usedAt: day + 5, id: "author_proto", provider: "openrouter", model: "__proto__/model" });
    await seed({ appId, usedAt: day + 6, id: "author_constructor", provider: "openrouter", model: "constructor/model" });
    await seed({ appId, usedAt: day + 7, id: "author_vercel_xai", provider: "vercel", model: "spacexai/grok-4" });
    const read = await request(key, "GET", `/v2/admin/apps/${appId}/charges?from=2025-06-01&to=2025-06-01`);
    expect(read.status).toBe(200);
    const authors = Object.fromEntries(read.body.charges.map((row: any) => [row.id, row.model_author]));
    expect(authors).toEqual({
      author_listed: "DeepSeek",
      author_namespace: "Meta",
      author_type: "OpenAI",
      author_unknown: null,
      author_custom: null,
      author_proto: null,
      author_constructor: null,
      author_vercel_xai: "xAI",
    });
  });

  it("know the author of every namespace a gateway provider declares, so none comes back null", async () => {
    const { BUILT_IN_PROVIDERS } = await import("../src/providers/index.ts");
    const { modelAuthor } = await import("../src/providers/model-author.ts");
    const missing: string[] = [];
    for (const provider of Object.values(BUILT_IN_PROVIDERS)) {
      for (const namespace of Object.keys(provider.modelNamespaces ?? {})) {
        if (modelAuthor(provider.type, `${namespace}/a-model-no-list-names`) === null) missing.push(`${provider.type}: ${namespace}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("hand out a cursor only when an older charge exists: none after exactly a full page (Sol 7b-6)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    for (let index = 0; index < 25; index += 1) await seed({ appId, usedAt: at("2025-06-01") + index });
    const full = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=25`);
    expect(full.body.charges).toHaveLength(25);
    expect(full.body.next_before).toBeNull();
    await seed({ appId, usedAt: at("2025-05-31") });
    const first = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=25`);
    expect(first.body.charges).toHaveLength(25);
    expect(first.body.next_before).not.toBeNull();
    const rest = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=25&before=${encodeURIComponent(first.body.next_before)}`);
    expect(rest.body.charges).toHaveLength(1);
    expect(rest.body.next_before).toBeNull();
  });

  it("show the jobs whose estimate was never settled", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    // The job list reads the last 89 days, from now.
    const daysAgo = (days: number) => Date.now() - days * 86_400_000;
    const settledEstimate = await seed({ appId, usedAt: daysAgo(3), kind: "estimate", ownerType: "job", ownerId: "job_settled", provider: "fal" });
    await seed({ appId, usedAt: daysAgo(3), id: "settle:job:job_settled", kind: "correction", ownerType: "job", ownerId: "job_settled", correctsChargeId: settledEstimate, provider: "fal" });
    await seed({ appId, usedAt: daysAgo(2), kind: "estimate", ownerType: "job", ownerId: "job_late", provider: "fal" });
    // Past the window: retention deleted its settlement and has not reached its estimate yet.
    // It must not show as unsettled, with its estimate as its total (Sol 7b-3 round 1).
    await seed({ appId, usedAt: daysAgo(90), kind: "estimate", ownerType: "job", ownerId: "job_retiring", provider: "fal" });

    const unsettled = await request(key, "GET", `/v2/admin/apps/${appId}/jobs?settled=false`);
    expect(unsettled.status).toBe(200);
    expect(unsettled.body).toMatchObject({ total: 1, jobs: [{ id: "job_late", state: "estimate_kept" }] });
    const settled = await request(key, "GET", `/v2/admin/apps/${appId}/jobs?settled=true`);
    expect(settled.body).toMatchObject({ total: 1, jobs: [{ id: "job_settled", state: "settled" }] });
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/jobs`)).body.total).toBe(2);
  });
});

describe("unpriced", () => {
  it("counts a charge as unpriced until a pricing correction prices it, in the totals and from the charges (Sol 7b-3 round 1)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const unresolved = await seed({ appId, usedAt: at("2025-10-02"), cost: null, priceSource: "unresolved", user: "u1" });
    await seed({ appId, usedAt: at("2025-10-02"), cost: null, priceSource: "not_priced", user: "u1" });
    const before = await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-10`);
    expect(before.body).toMatchObject({ charges: 2, unpriced: 2, cost_nano: 0 });
    // The pricing correction lands under the price's unit, on the charge's day.
    await seed({ appId, usedAt: at("2025-10-02"), kind: "correction", correctionKind: "pricing", correctsChargeId: unresolved, cost: 4_000, user: "u1" });
    const after = await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-10`);
    expect(after.body).toMatchObject({ charges: 2, unpriced: 1, cost_nano: 4_000 });
    const fromCharges = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-10-01&to=2025-10-31&by=user`);
    expect(fromCharges.body.rows).toEqual([expect.objectContaining({ key: "u1", charges: 2, unpriced: 1, cost_nano: 4_000 })]);
  });

  it("counts a job estimate settled in dollars as priced, once, however many corrections follow (Fable 7b-3)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const job = `job_${crypto.randomUUID().slice(0, 8)}`;
    const estimate = await seed({ appId, usedAt: at("2025-11-03"), kind: "estimate", ownerType: "job", ownerId: job, cost: null, priceSource: "unresolved", user: "u1" });
    const usage = async () => (await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-11`)).body;
    expect(await usage()).toMatchObject({ charges: 1, unpriced: 1 });
    await seed({ appId, usedAt: at("2025-11-03"), kind: "correction", ownerType: "job", ownerId: job, correctionKind: "dollars", correctsChargeId: estimate, cost: 700, user: "u1" });
    expect(await usage()).toMatchObject({ charges: 1, unpriced: 0, cost_nano: 700 });
    // A second correction of the same charge prices nothing more.
    await seed({ appId, usedAt: at("2025-11-03"), kind: "correction", ownerType: "job", ownerId: job, correctionKind: "pricing", correctsChargeId: estimate, cost: 50, user: "u1" });
    expect(await usage()).toMatchObject({ charges: 1, unpriced: 0, cost_nano: 750 });
    const fromCharges = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?from=2025-11-01&to=2025-11-30&by=user`);
    expect(fromCharges.body.rows).toEqual([expect.objectContaining({ key: "u1", charges: 1, unpriced: 0, cost_nano: 750 })]);
  });
});

describe("dates", () => {
  it("refuse days and months the calendar has not, and years outside 1970 to 2999 (Sol 7b-3 round 1)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const status = async (path: string) => (await request(key, "GET", `/v2/admin/apps/${appId}/${path}`)).status;
    expect(await status("charges?from=2025-02-01&to=2025-02-29")).toBe(400);
    expect(await status("usage/breakdown?by=user&from=2025-04-31&to=2025-05-01")).toBe(400);
    expect(await status("usage/timeseries?from=2024-02-29&to=2024-03-01")).toBe(200);
    expect(await status("usage?month=2025-13")).toBe(400);
    expect(await status("usage?month=1969-12")).toBe(400);
    expect(await status("usage?month=0099-01")).toBe(400);
    expect(await status("usage?month=3000-01")).toBe(400);
    expect(await status("usage?month=2999-12")).toBe(200);
    expect(await status("usage/timeseries?from=2999-12-31&to=2999-12-31")).toBe(200);
    // A defaulted start never falls before the first accepted day (Neon 7b-3 round 1).
    const early = await request(key, "GET", `/v2/admin/apps/${appId}/usage/timeseries?to=1970-01-10`);
    expect(early.status).toBe(200);
    expect(early.body).toMatchObject({ from: "1970-01-01", to: "1970-01-10" });
  });

  it("count a charge at midnight UTC on its own day, in the totals and in the charges", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    await seed({ appId, usedAt: Date.parse("2025-11-30T23:59:59.999Z"), id: "ch_last" });
    await seed({ appId, usedAt: Date.parse("2025-12-01T00:00:00.000Z"), id: "ch_first" });
    const november = await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-11`);
    expect(november.body.charges).toBe(1);
    const december = await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2025-12`);
    expect(december.body.charges).toBe(1);
    const lastDay = await request(key, "GET", `/v2/admin/apps/${appId}/charges?from=2025-11-30&to=2025-11-30`);
    expect(lastDay.body.charges.map((row: any) => row.id)).toEqual(["ch_last"]);
    const byUser = await request(key, "GET", `/v2/admin/apps/${appId}/usage/breakdown?by=provider_endpoint&from=2025-12-01&to=2025-12-01`);
    expect(byUser.body.rows).toEqual([expect.objectContaining({ charges: 1 })]);
  });

  it("limit a breakdown from the charges to 31 days, and one from the day totals to 400", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const status = async (path: string) => (await request(key, "GET", `/v2/admin/apps/${appId}/${path}`)).status;
    expect(await status("usage/breakdown?by=user&from=2025-01-01&to=2025-01-31")).toBe(200);
    expect(await status("usage/breakdown?by=user&from=2025-01-01&to=2025-02-01")).toBe(400);
    expect(await status("usage/breakdown?by=model&from=2025-01-01&to=2025-02-01")).toBe(200);
  });
});

describe("a slow ledger", () => {
  it("answers 503 deadline_exceeded with Retry-After when the account's ledger does not answer in time (step 8f)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stalled = { ...env, ACCOUNT_LEDGER: { idFromName: (name: string) => name, get: () => ({ query: () => new Promise(() => undefined) }) } } as unknown as Env;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = createExecutionContext();
    const answering = worker.fetch(
      new Request(`${ORIGIN}/v2/admin/apps/${appId}/usage`, { headers: { authorization: `Bearer ${key}` } }),
      stalled,
      ctx,
    );
    await vi.advanceTimersByTimeAsync(LEDGER_CALL_DEADLINE_MS);
    vi.useRealTimers();
    const response = await answering;
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).not.toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "service_unavailable" } });
  });
});

describe("query plans", () => {
  /** The plan of the charge query a request really sends, with its real parameters. */
  async function planOf(send: () => Promise<unknown>): Promise<string> {
    // The charge query is sent to the account's ledger object: catch it on its way there.
    const get = env.ACCOUNT_LEDGER.get.bind(env.ACCOUNT_LEDGER);
    let sent: LedgerStatement | undefined;
    const spy = vi.spyOn(env.ACCOUNT_LEDGER, "get").mockImplementation((id, options) => {
      const stub = get(id, options);
      return new Proxy(stub, {
        get(target, property) {
          if (property !== "query") return Reflect.get(target, property);
          return (statements: LedgerStatement[], transaction: boolean) => {
            for (const statement of statements) {
              if (/\bFROM charge\b/u.test(statement.sql)) sent = statement;
            }
            return target.query(statements, transaction);
          };
        },
      });
    });
    try {
      await send();
    } finally {
      spy.mockRestore();
    }
    expect(sent, "no charge query was sent").toBeDefined();
    const { results } = await ledger().prepare(`EXPLAIN QUERY PLAN ${sent!.sql}`).bind(...sent!.params).all<{ detail: string }>();
    return results.map((row) => row.detail).join("\n");
  }

  it("reads an app's charges, a deep page, a trace, an owner and a breakdown through their indexes (Sol 7b-3 round 1)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    await seed({ appId, usedAt: at("2024-09-02"), trace: "trace-1", ownerId: "call_plan" });
    await seed({ appId, usedAt: at("2024-09-01") });
    const get = (path: string) => () => request(key, "GET", `/v2/admin/apps/${appId}/${path}`);

    const page = await planOf(get("charges?limit=1"));
    expect(page).toContain("charge_app_account_used");
    expect(page).not.toContain("TEMP B-TREE");
    const deep = await planOf(get(`charges?limit=1&before=${encodeURIComponent(`${at("2024-09-02")}.zzz`)}`));
    expect(deep).toMatch(/charge_app_account_used \(app_id=\? AND account_id=\? AND \(used_at,id\)<\(\?,\?\)\)/u);
    // A trace has no index of its own: it is looked for inside its range, by the app's index.
    expect(await planOf(get("charges?trace=trace-1&from=2024-09-01&to=2024-09-30"))).toContain("charge_app_account_used");
    // A user's charges come from the user index, not a walk through the app's (Fable 7b-3).
    await seed({ appId, usedAt: at("2024-09-02"), user: "rare-user" });
    expect(await planOf(get("charges?user=rare-user"))).toContain("charge_app_user_used");
    expect(await planOf(get("charges?owner=call_plan"))).toContain("charge_owner");
    expect(await planOf(get("usage/breakdown?by=user&from=2024-09-01&to=2024-09-30"))).toContain("charge_app_account_used");
  });
});

describe("isolation", () => {
  it("keeps two accounts' totals apart when an app id comes back in another account on the same day (Sol 7b-3 round 1)", async () => {
    const key = await seedManagementKey();
    const other = await seedHuman();
    const appId = `reused-${crypto.randomUUID().slice(0, 8)}`;
    // The first account's app was deleted; the same id now belongs to another account.
    await seed({ appId, usedAt: at("2025-07-10"), cost: 100 });
    await env.DB.prepare(
      "INSERT INTO app (id, account_id, name, config_json, revision, status, created_at, updated_at) VALUES (?, ?, 'Theirs', '{}', 1, 'active', 0, 0)",
    )
      .bind(appId, other.accountId)
      .run();
    await seed({ appId, usedAt: at("2025-07-10", 1), cost: 200, accountId: other.accountId });
    // Each account's totals are in its own ledger.
    const totals = async (accountId: string) =>
      (await ledger(accountId).prepare("SELECT account_id, charges, cost_nano FROM usage_day WHERE app_id = ?").bind(appId).all()).results;
    const rows = { results: [...(await totals(ACCOUNT_ID)), ...(await totals(other.accountId))] };
    expect(rows.results).toEqual([
      { account_id: ACCOUNT_ID, charges: 1, cost_nano: 100 },
      { account_id: other.accountId, charges: 1, cost_nano: 200 },
    ]);
    const mine = await request(key, "GET", "/v2/admin/usage?month=2025-07");
    expect(mine.body.apps.filter((row: any) => row.app_id === appId)).toEqual([expect.objectContaining({ deleted: true, charges: 1, cost_nano: 100 })]);
  });

  it("never pages into another account's app with a page position from one's own", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    await seed({ appId, usedAt: at("2025-08-02"), id: "ch_mine_2" });
    await seed({ appId, usedAt: at("2025-08-01"), id: "ch_mine_1" });
    const other = await seedHuman();
    const foreign = `foreign-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare(
      "INSERT INTO app (id, account_id, name, config_json, revision, status, created_at, updated_at) VALUES (?, ?, 'Theirs', '{}', 1, 'active', 0, 0)",
    )
      .bind(foreign, other.accountId)
      .run();
    await seed({ appId: foreign, usedAt: at("2025-07-31"), accountId: other.accountId });
    const first = await request(key, "GET", `/v2/admin/apps/${appId}/charges?limit=1`);
    const before = encodeURIComponent(first.body.next_before);
    expect((await request(key, "GET", `/v2/admin/apps/${foreign}/charges?before=${before}`)).status).toBe(404);
    const next = await request(key, "GET", `/v2/admin/apps/${appId}/charges?before=${before}`);
    expect(next.body.charges.map((row: any) => row.id)).toEqual(["ch_mine_1"]);
  });

  it("answers 404 for another account's app, and leaves its usage out", async () => {
    const key = await seedManagementKey();
    const other = await seedHuman();
    const foreign = `foreign-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare(
      "INSERT INTO app (id, account_id, name, config_json, revision, status, created_at, updated_at) VALUES (?, ?, 'Theirs', '{}', 1, 'active', 0, 0)",
    )
      .bind(foreign, other.accountId)
      .run();
    await seed({ appId: foreign, usedAt: at("2025-08-01"), accountId: other.accountId, cost: 5_000 });
    for (const path of ["usage", "usage/timeseries", "usage/breakdown", "charges", "jobs"]) {
      expect((await request(key, "GET", `/v2/admin/apps/${foreign}/${path}`)).status, path).toBe(404);
    }
    const account = await request(key, "GET", "/v2/admin/usage?month=2025-08");
    expect(account.body.apps.map((row: any) => row.app_id)).not.toContain(foreign);
  });
});

describe("tools", () => {
  // `mcp.test.ts` ("works with a CLI or MCP sign-in") reads an app's and the account's usage and charges through the tools.
  it("show each provider endpoint row's connection in agw's table, so one endpoint on two connections reads as two rows of their own", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    for (const connection of ["conn_usage_first", "conn_usage_second"]) await seed({ appId, usedAt: at("2025-09-04"), connection });
    // Drawn as agw draws it: the gateway's own view of the tool, through agw's own table.
    const tools = (await request(key, "GET", "/v2/cli/tools")).body.tools as CliTool[];
    const called = await request(key, "POST", "/v2/cli/tools/get_usage_breakdown", { app: appId, by: "provider_endpoint", from: "2025-09-04", to: "2025-09-04" });
    expect(called.status).toBe(200);
    const drawn = humanToolResult(tools.find((tool) => tool.name === "get_usage_breakdown")!, called.body.summary, called.body.result, tools, plain);
    expect(drawn).toContain("conn_usage_first");
    expect(drawn).toContain("conn_usage_second");
  });

  it("read the whole account's usage when the app is an explicit null, as a missing one does (Neon 7b-3 round 1)", async () => {
    // Its own account: the whole account's apps are asserted exactly.
    const accountId = ownAccount();
    const key = await seedManagementKey({ accountId });
    const appId = await createApp(key);
    await seed({ appId, accountId, usedAt: at("2025-09-03"), cost: 1_500_000 });
    const nullApp = await request(key, "POST", "/v2/cli/tools/get_usage", { app: null, month: "2025-09" });
    expect(nullApp.status).toBe(200);
    expect(nullApp.body.result.apps).toEqual([expect.objectContaining({ app_id: appId })]);
  });
});

describe("filters with no index", () => {
  it("read a trace inside at most 31 days, since a trace id has no index of its own (Fable 7b-3)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    await seed({ appId, usedAt: at("2020-08-05"), trace: "t-1" });
    const get = (query: string) => request(key, "GET", `/v2/admin/apps/${appId}/charges?${query}`);
    // No range: the last 30 days, where a charge from 2020 never is, whatever day the test runs.
    expect(await get("trace=t-1")).toMatchObject({ status: 200, body: { charges: [] } });
    expect((await get("trace=t-1&from=2020-08-01")).status).toBe(400);
    expect((await get("trace=t-1&from=2020-07-01&to=2020-08-05")).status).toBe(400);
    const found = await get("trace=t-1&from=2020-08-01&to=2020-08-31");
    expect(found.status).toBe(200);
    expect(found.body.charges).toHaveLength(1);
  });

  it("read a model, status or install inside the last 30 days by default and at most 31, unless a user narrows them (Neon 7b-3 round 1)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    const today = new Date().toISOString().slice(0, 10);
    const recent = await seed({ appId, usedAt: Date.now() - 2 * 86_400_000, model: "m-rare", user: "u-rare" });
    const old = await seed({ appId, usedAt: Date.now() - 45 * 86_400_000, model: "m-rare", user: "u-rare" });
    const ids = async (query: string) => {
      const response = await request(key, "GET", `/v2/admin/apps/${appId}/charges?${query}`);
      expect(response.status).toBe(200);
      return response.body.charges.map((row: any) => row.id);
    };
    expect(await ids("model=m-rare")).toEqual([recent]);
    const wide = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/charges?model=m-rare&from=${wide}&to=${today}`)).status).toBe(400);
    expect((await request(key, "GET", `/v2/admin/apps/${appId}/charges?status=failed&from=${wide}`)).status).toBe(400);
    // A user has its own index: no cap, and by default every charge kept.
    expect(await ids("model=m-rare&user=u-rare")).toEqual([recent, old]);
    expect(await ids(`model=m-rare&user=u-rare&from=${wide}&to=${today}`)).toEqual([recent, old]);
  });
});

describe("month totals after the nightly fold", () => {
  it("read the same before and after the real fold moves the month's days into its total (Fable 7b-3)", async () => {
    const key = await seedManagementKey();
    const appId = await createApp(key);
    await seed({ appId, usedAt: at("2024-02-03"), cost: 1_000 });
    await seed({ appId, usedAt: at("2024-02-20"), cost: 2_500, status: "timeout" });
    await seed({ appId, usedAt: at("2024-02-29"), cost: null, priceSource: "unresolved" });
    const read = async () => (await request(key, "GET", `/v2/admin/apps/${appId}/usage?month=2024-02`)).body;
    const before = await read();
    expect(before).toMatchObject({ charges: 3, failed: 1, unpriced: 1, cost_nano: 3_500 });
    // Well past 400 days: the fold moves February 2024's days into its month total.
    await runUsageRetention(ledger(), Date.parse("2026-06-01T12:00:00Z"), new QueryBudget(1_000));
    const days = await ledger().prepare("SELECT COUNT(*) AS n FROM usage_day WHERE account_id = ? AND app_id = ?").bind(ACCOUNT_ID, appId).first("n");
    expect(days).toBe(0);
    // The totals read the same; the first day kept is now the month's, the only form left.
    expect(await read()).toEqual({ ...before, first_usage_day: "2024-02" });
  });
});
