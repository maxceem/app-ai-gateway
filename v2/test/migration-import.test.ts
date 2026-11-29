/**
 * The migration's way into a deployment (plan 9.1, step 13): the ledger's
 * import statements run inside a real ledger object, and the import Worker's
 * handler (`scripts/migrate/import-worker.ts`) with this test Worker's
 * bindings. v1's and v2's conversation buckets are the one test bucket here:
 * v1's keys (`conversations/<app>/`) and v2's (`conversations/<account>~<app>/`)
 * never share a prefix.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ledgerObject } from "../src/ledger/database.ts";
import { CHARGE_IMPORT_COLUMNS, importStatements, ROLLUP_MARK, type ImportRow } from "../src/ledger/import.ts";
import { handleImport, OBJECTS_PER_CALL, type ImportEnv } from "../scripts/migrate/import-worker.ts";
import { ledger } from "./helpers.ts";

const DAY_MS = 86_400_000;
const conversations = (): R2Bucket => (env as unknown as { CONVERSATIONS: R2Bucket }).CONVERSATIONS;

function charge(accountId: string, id: string, usedAt: number, costNano: number): ImportRow {
  const row: Record<string, string | number | null> = Object.fromEntries(CHARGE_IMPORT_COLUMNS.map((column) => [column, null]));
  return {
    ...row,
    id,
    kind: "attempt",
    account_id: accountId,
    app_id: "app_import",
    end_user_id: "user-1",
    owner_type: "call",
    owner_id: id,
    provider_type: "openai",
    provider_connection_id: "conn_1",
    operation: "openai.responses",
    model: "gpt-test",
    status: "ok",
    cost_nano: costNano,
    measured: "complete",
    price_source: "list_rate",
    price_is_estimate: 0,
    input_tokens: 10,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 5,
    unit: "tokens",
    units: 15,
    measures_json: "{}",
    used_at: usedAt,
    usage_day: new Date(usedAt).toISOString().slice(0, 10),
    written_at: usedAt,
  };
}

function dayTotal(accountId: string, day: string, costNano: number): ImportRow {
  return {
    account_id: accountId, app_id: "app_import", day, provider_type: "openai", provider_connection_id: "", model: "gpt-test", outcome: "ok", unit: "",
    charges: 3, unpriced_charges: 0, cost_nano: costNano, input_tokens: 30, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 15, units: 0, session_ms: 0,
  };
}

async function runImport(accountId: string, batch: Parameters<typeof importStatements>[0]): Promise<number[]> {
  const { statements } = importStatements(batch, Date.now());
  const results: { changes: number }[] = await ledgerObject(env, accountId).query(statements, true);
  return results.map((result) => result.changes);
}

describe("the ledger's import", () => {
  it("takes a charge 89 days old, which the late-booking rule refuses, and counts a repeat once", async () => {
    const account = "acc_import_old";
    const usedAt = Date.now() - 89 * DAY_MS;
    const first = await runImport(account, { accountId: account, charges: [charge(account, "ev_old", usedAt, 1_500)] });
    expect(first[0]).toBeGreaterThan(0);
    // The same charge again, as a second run sends it: skipped, and the rollup not counted twice.
    expect(await runImport(account, { accountId: account, charges: [charge(account, "ev_old", usedAt, 1_500)] })).toEqual([0]);
    const day = await ledger(account).prepare("SELECT charges, cost_nano FROM usage_day WHERE app_id = 'app_import'").first<{ charges: number; cost_nano: number }>();
    expect(day).toEqual({ charges: 1, cost_nano: 1_500 });
    const budget = await ledger(account).prepare("SELECT SUM(cost_nano) AS cost FROM budget_day WHERE scope = 'user'").first<{ cost: number }>();
    expect(budget?.cost).toBe(1_500);
  });

  it("adds v1's day totals once per account, ever, and writes the mark even with none", async () => {
    const account = "acc_import_totals";
    await runImport(account, { accountId: account, charges: [charge(account, "ev_t1", Date.UTC(2026, 5, 1, 12), 100)] });
    await runImport(account, { accountId: account, dayTotals: [dayTotal(account, "2026-06-01", 900), dayTotal(account, "2026-05-31", 50)] });
    // A second run sends v1's totals again: the mark keeps them out.
    const again = await runImport(account, { accountId: account, dayTotals: [dayTotal(account, "2026-06-01", 900)] });
    expect(again).toEqual([0, 0]);
    const rows = (await ledger(account).prepare("SELECT day, SUM(charges) AS charges, SUM(cost_nano) AS cost_nano FROM usage_day GROUP BY day ORDER BY day").all()).results;
    // The day with both a charge and a v1 total holds their sum: the two parts never overlap (table map 3.3).
    expect(rows).toEqual([
      { day: "2026-05-31", charges: 3, cost_nano: 50 },
      { day: "2026-06-01", charges: 4, cost_nano: 1_000 },
    ]);
    const empty = "acc_import_no_totals";
    await runImport(empty, { accountId: empty, dayTotals: [] });
    expect(await ledger(empty).prepare("SELECT 1 AS one FROM usage_day").first()).toBeNull();
    await runImport(empty, { accountId: empty, dayTotals: [dayTotal(empty, "2026-06-01", 900)] });
    expect(await ledger(empty).prepare("SELECT 1 AS one FROM usage_day").first()).toBeNull();
    await expect(
      ledgerObject(env, empty).query([{ sql: "SELECT value FROM ledger_meta WHERE key = ?", params: [ROLLUP_MARK] }], false),
    ).resolves.toHaveLength(1);
  });

  it("refuses a row of another account, or a column the ledger lacks, before anything is sent", () => {
    expect(() => importStatements({ accountId: "acc_a", charges: [charge("acc_b", "ev_x", Date.now(), 1)] }, Date.now())).toThrow(/another account/u);
    expect(() => importStatements({ accountId: "acc_a", charges: [{ ...charge("acc_a", "ev_x", Date.now(), 1), cost_usd: 1 }] }, Date.now())).toThrow(/columns the ledger lacks: cost_usd/u);
  });

  it("rolls the whole batch back when one row breaks a check", async () => {
    const account = "acc_import_atomic";
    const bad = { ...charge(account, "ev_bad", Date.now(), 1), measured: "guessed" };
    await expect(runImport(account, { accountId: account, charges: [charge(account, "ev_good", Date.now(), 1), bad] })).rejects.toThrow();
    expect(await ledger(account).prepare("SELECT COUNT(*) AS n FROM charge").first("n")).toBe(0);
  });
});

const TOKEN = "t".repeat(43);
const importEnv = (): ImportEnv => ({ IMPORT_TOKEN: TOKEN, ACCOUNT_LEDGER: env.ACCOUNT_LEDGER, CONVERSATIONS: conversations(), V1_CONVERSATIONS: conversations() });
const post = (path: string, body: unknown, token = TOKEN) =>
  handleImport(new Request(`https://import.example.test${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), importEnv());

async function gzipLines(lines: readonly object[]): Promise<ArrayBuffer> {
  return new Response(new Blob([`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}
async function gunzipLines(object: R2ObjectBody): Promise<{ created_at: string }[]> {
  const text = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { created_at: string });
}

describe("the import Worker", () => {
  it("refuses a request without the run's token, and every request when it has none", async () => {
    expect((await post("/ledger", { accountId: "acc_x" }, "wrong")).status).toBe(401);
    const unset = await handleImport(new Request("https://import.example.test/health", { headers: { authorization: `Bearer ${TOKEN}` } }), { ...importEnv(), IMPORT_TOKEN: undefined });
    expect(unset.status).toBe(401);
  });

  it("writes an account's history into its ledger and says how many rows were new", async () => {
    const account = "acc_worker";
    const body = { accountId: account, charges: [charge(account, "ev_w1", Date.now() - 40 * DAY_MS, 7)], dayTotals: [] };
    const first = (await (await post("/ledger", body)).json()) as { written: Record<string, number> };
    expect(first.written).toEqual({ charge: 1, rejection: 0, auth_event: 0, day_total: 0, mark: 1 });
    const second = (await (await post("/ledger", body)).json()) as { written: Record<string, number> };
    expect(second.written).toEqual({ charge: 0, rejection: 0, auth_event: 0, day_total: 0, mark: 0 });
    expect((await post("/ledger", { accountId: account, charges: [charge("acc_other", "ev_w2", Date.now(), 1)] })).status).toBe(400);
  });

  it("copies an app's conversations under its account, splits a batch that spans UTC midnight, and skips what is there", async () => {
    const bucket = conversations();
    const app = "app_conv";
    const v1 = `conversations/${app}/`;
    const media = `2026-10-02/media/${"a".repeat(64)}.png`;
    await bucket.put(`${v1}${media}`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/png" } });
    const oneDay = await gzipLines([{ eventId: "e1", created_at: "2026-10-01T10:00:00.000Z" }]);
    await bucket.put(`${v1}2026-10-01/100000-aaaaaaaaaaaaaaaa.jsonl.gz`, oneDay);
    await bucket.put(
      `${v1}2026-10-01/235900-bbbbbbbbbbbbbbbb.jsonl.gz`,
      await gzipLines([
        { eventId: "e2", created_at: "2026-10-01T23:59:00.000Z" },
        { eventId: "e3", created_at: "2026-10-02T00:01:30.000Z", request: `agw-media:${media}` },
      ]),
    );
    await bucket.put(`${v1}stray.txt`, "x");
    const answer = (await (await post("/conversations", { appId: app, accountId: "acc_conv", cursor: null })).json()) as Record<string, unknown>;
    expect(answer).toMatchObject({ cursor: null, copied: 4, skipped: 0, split: 1, unreadable: 0, unexpected: 1 });
    const v2 = `conversations/acc_conv~${app}/`;
    const keys = (await bucket.list({ prefix: v2 })).objects.map((object: R2Object) => object.key.slice(v2.length)).sort();
    expect(keys).toEqual([
      "2026-10-01/100000-aaaaaaaaaaaaaaaa.jsonl.gz",
      "2026-10-01/235900-bbbbbbbbbbbbbbbb.jsonl.gz",
      "2026-10-02/000130-bbbbbbbbbbbbbbbb20261002.jsonl.gz",
      media,
    ]);
    // A one-day batch is copied byte for byte; each part of a split one holds only its day's records.
    expect(new Uint8Array(await (await bucket.get(`${v2}2026-10-01/100000-aaaaaaaaaaaaaaaa.jsonl.gz`))!.arrayBuffer())).toEqual(new Uint8Array(oneDay));
    expect((await gunzipLines((await bucket.get(`${v2}2026-10-01/235900-bbbbbbbbbbbbbbbb.jsonl.gz`))!)).map((line) => line.created_at)).toEqual(["2026-10-01T23:59:00.000Z"]);
    expect((await gunzipLines((await bucket.get(`${v2}2026-10-02/000130-bbbbbbbbbbbbbbbb20261002.jsonl.gz`))!)).map((line) => line.created_at)).toEqual(["2026-10-02T00:01:30.000Z"]);
    expect((await bucket.get(`${v2}${media}`))?.httpMetadata?.contentType).toBe("image/png");
    // A second run finds every name it would write.
    const again = (await (await post("/conversations", { appId: app, accountId: "acc_conv", cursor: null })).json()) as Record<string, unknown>;
    expect(again).toMatchObject({ copied: 0, skipped: 4, split: 1 });
  });

  it("goes on page by page", async () => {
    const bucket = conversations();
    const app = "app_pages";
    for (let n = 0; n < OBJECTS_PER_CALL + 2; n += 1) {
      await bucket.put(`conversations/${app}/2026-10-03/media/${n.toString(16).padStart(64, "0")}.bin`, new Uint8Array([n]));
    }
    let cursor: string | null = null;
    let copied = 0;
    let calls = 0;
    do {
      const answer = (await (await post("/conversations", { appId: app, accountId: "acc_pages", cursor })).json()) as { cursor: string | null; copied: number };
      copied += answer.copied;
      cursor = answer.cursor;
      calls += 1;
    } while (cursor !== null);
    expect(copied).toBe(OBJECTS_PER_CALL + 2);
    expect(calls).toBe(2);
  });
});
