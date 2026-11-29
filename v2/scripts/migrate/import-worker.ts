/**
 * The migration's import Worker: a small Worker the migration script
 * (`../migrate.ts`) deploys for one run and deletes when the run ends. It
 * is never part of the gateway, and the gateway never calls it.
 *
 * Two things can only be written from inside Cloudflare, so it does them:
 *
 * - `POST /ledger`: one account's history, into that account's ledger
 *   object, through the object's `query` with the ledger's import statements
 *   in one transaction (`../../src/ledger/import.ts`). It answers how many
 *   rows were really written: a row already there is skipped. The time the
 *   run's charge cutoff stays safe until is set once, at deploy
 *   (`CUTOFF_SAFE_UNTIL`), and checked inside the ledger's transaction too;
 *   after it, the Worker writes nothing and answers `cutoff_expired`.
 * - `POST /v1-apps`: the app ids v1's bucket holds a folder for, a page at
 *   a time, so deleted apps' ids can be retired too.
 * - `POST /conversations`: copies a page of one app's stored conversations
 *   from v1's bucket into v2's, under `conversations/<account>~<app>/`, and
 *   answers where to go on. A batch that spans UTC midnight is split by day
 *   (v2 keeps one UTC day per batch); every other object is copied as it is.
 *   An object already in v2 is skipped, so a second run copies only what is
 *   new.
 *
 * Every request needs `Authorization: Bearer <IMPORT_TOKEN>`, a random token
 * the script makes for the run and uploads as this Worker's only secret.
 * Without it set, every request is refused.
 *
 * Bindings, written by the script: `ACCOUNT_LEDGER` (the v2 Worker's
 * `AccountLedger`, by its script name), `CONVERSATIONS` (v2's bucket) and
 * `V1_CONVERSATIONS` (v1's), both only when there are conversations to copy,
 * and `LEDGER_LOCATION_HINT` as the v2 Worker has it.
 */
import { appPrefix, batchKey, recordDay } from "../../src/conversations/storage.ts";
import { DEADLINE_FAILURE, importedCounts, importStatements, type LedgerImport } from "../../src/ledger/import.ts";
import type { LedgerResult, LedgerStatement } from "../../src/ledger/database.ts";

/** The ledger object, as this Worker calls it: only its `query`. */
interface LedgerStub {
  query(statements: LedgerStatement[], transaction: boolean): Promise<LedgerResult[]>;
}

export interface ImportEnv {
  readonly IMPORT_TOKEN?: string;
  readonly ACCOUNT_LEDGER: DurableObjectNamespace;
  readonly CONVERSATIONS?: R2Bucket;
  readonly V1_CONVERSATIONS?: R2Bucket;
  readonly LEDGER_LOCATION_HINT?: string;
  /** Until when (epoch ms) the run's charge cutoff is safe: set once, at deploy. No ledger write after it. */
  readonly CUTOFF_SAFE_UNTIL?: string;
  /** The run this Worker was deployed by, so its clean-up can tell it is its own. */
  readonly IMPORT_RUN_ID?: string;
}

/** Objects one `/conversations` call copies at most: three requests each stays under every plan's limit of requests per call. */
export const OBJECTS_PER_CALL = 15;

const LOCATION_HINTS: ReadonlySet<string> = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);

/** v1's file names under an app's folder (v1's `CONVERSATION_FILE_NAME`): a batch, or media by content. */
const V1_BATCH = /^(\d{4}-\d{2}-\d{2})\/\d{6}-([a-z0-9]{8,32})\.jsonl\.gz$/u;
const V1_MEDIA = /^\d{4}-\d{2}-\d{2}\/media\/[0-9a-f]{64}\.[a-z0-9]{1,5}$/u;

async function authorized(request: Request, env: ImportEnv): Promise<boolean> {
  const token = env.IMPORT_TOKEN;
  const header = request.headers.get("authorization") ?? "";
  if (token === undefined || token.length < 32 || !header.startsWith("Bearer ")) return false;
  // Compared as digests, every byte, so the time taken says nothing about the token.
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [given, expected] = await Promise.all([digest(header.slice("Bearer ".length)), digest(token)]);
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= given[index]! ^ expected[index]!;
  return difference === 0;
}

function ledgerStub(env: ImportEnv, accountId: string): LedgerStub {
  const id = env.ACCOUNT_LEDGER.idFromName(accountId);
  const hint = env.LEDGER_LOCATION_HINT;
  const stub = hint !== undefined && LOCATION_HINTS.has(hint) ? env.ACCOUNT_LEDGER.get(id, { locationHint: hint as DurableObjectLocationHint }) : env.ACCOUNT_LEDGER.get(id);
  return stub as unknown as LedgerStub;
}

async function importLedger(env: ImportEnv, batch: LedgerImport): Promise<Response> {
  // The run's charge cutoff is safe only until then (`cutoffSafeUntil`), set at deploy: past it, the script takes a new one.
  const deadline = Number(env.CUTOFF_SAFE_UNTIL);
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return Response.json({ code: "cutoff_expired" }, { status: 409 });
  if (typeof batch?.accountId !== "string" || batch.accountId === "") return Response.json({ code: "account_required" }, { status: 400 });
  let built;
  try {
    // Checked again inside the ledger's transaction, before any row.
    built = importStatements(batch, deadline);
  } catch {
    return Response.json({ code: "row_refused" }, { status: 400 });
  }
  let results;
  try {
    results = await ledgerStub(env, batch.accountId).query(built.statements, true);
  } catch (error) {
    if (DEADLINE_FAILURE.test(error instanceof Error ? error.message : "")) return Response.json({ code: "cutoff_expired" }, { status: 409 });
    throw error;
  }
  return Response.json({ written: importedCounts(built.kinds, results.map((result) => result.changes)) });
}

async function gunzipText(bytes: ArrayBuffer): Promise<string> {
  return new Response(new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"))).text();
}

async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

/** A record line's UTC day and time, or null when it cannot be read. */
function recordTime(line: string): string | null {
  try {
    const createdAt = (JSON.parse(line) as { created_at?: unknown }).created_at;
    return typeof createdAt === "string" && !Number.isNaN(Date.parse(createdAt)) ? createdAt : null;
  } catch {
    return null;
  }
}

export interface CopyAnswer {
  readonly cursor: string | null;
  readonly copied: number;
  readonly skipped: number;
  readonly split: number;
  readonly unreadable: number;
  readonly unexpected: number;
}

async function copyConversations(env: ImportEnv, input: { appId?: unknown; accountId?: unknown; cursor?: unknown }): Promise<Response> {
  const { V1_CONVERSATIONS: v1, CONVERSATIONS: v2 } = env;
  if (v1 === undefined || v2 === undefined) return Response.json({ code: "no_buckets" }, { status: 400 });
  if (typeof input.appId !== "string" || typeof input.accountId !== "string") return Response.json({ code: "app_required" }, { status: 400 });
  const from = `conversations/${input.appId}/`;
  let to: string;
  try {
    to = appPrefix(input.accountId, input.appId);
  } catch {
    return Response.json({ code: "app_refused" }, { status: 400 });
  }
  const listed = await v1.list({ prefix: from, limit: OBJECTS_PER_CALL, ...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}) });
  let copied = 0;
  let skipped = 0;
  let split = 0;
  let unreadable = 0;
  let unexpected = 0;
  const putOnce = async (key: string, body: ArrayBuffer | ReadableStream, options: R2PutOptions): Promise<void> => {
    if ((await v2.head(key)) !== null) {
      skipped += 1;
      return;
    }
    await v2.put(key, body, options);
    copied += 1;
  };
  for (const listedObject of listed.objects) {
    const name = listedObject.key.slice(from.length);
    const batch = V1_BATCH.exec(name);
    if (batch === null && !V1_MEDIA.test(name)) {
      // Not something v1 writes there: left where it is, and counted.
      unexpected += 1;
      continue;
    }
    if (batch === null) {
      if ((await v2.head(`${to}${name}`)) !== null) {
        skipped += 1;
        continue;
      }
      const object = await v1.get(listedObject.key);
      if (object === null) continue;
      await v2.put(`${to}${name}`, object.body.pipeThrough(new FixedLengthStream(object.size)), { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata });
      copied += 1;
      continue;
    }
    const [, keyDay, batchId] = batch as unknown as [string, string, string];
    const object = await v1.get(listedObject.key);
    if (object === null) continue;
    const bytes = await object.arrayBuffer();
    let text: string;
    try {
      text = await gunzipText(bytes);
    } catch {
      unreadable += 1;
      continue;
    }
    // Each record under its own UTC day; a line whose time cannot be read stays under the batch's day.
    const byDay = new Map<string, { lines: string[]; first: string | null }>();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const at = recordTime(line);
      const day = at === null ? keyDay : recordDay(at);
      const group = byDay.get(day) ?? byDay.set(day, { lines: [], first: null }).get(day)!;
      group.lines.push(line);
      if (at !== null && (group.first === null || at < group.first)) group.first = at;
    }
    if (byDay.size <= 1 && (byDay.size === 0 || byDay.has(keyDay))) {
      await putOnce(`${to}${name}`, bytes, { httpMetadata: object.httpMetadata, customMetadata: object.customMetadata });
      continue;
    }
    split += 1;
    for (const [day, group] of byDay) {
      // The same names on every run, so a second run finds them: v1's batch id, with the day added for the parts of other days.
      const id = day === keyDay ? batchId : `${batchId}${day.replaceAll("-", "")}`.slice(0, 32);
      const key = day === keyDay && group.first === null ? `${to}${name}` : batchKey(input.accountId, input.appId, group.first ?? `${day}T00:00:00Z`, id);
      await putOnce(key, await gzip(`${group.lines.join("\n")}\n`), { httpMetadata: { contentType: "application/gzip" }, customMetadata: { records: String(group.lines.length) } });
    }
  }
  const answer: CopyAnswer = { cursor: listed.truncated ? listed.cursor : null, copied, skipped, split, unreadable, unexpected };
  return Response.json(answer);
}

/** A v1 app id, as v1 makes every one: a lower-case stem, `-`, and twelve characters of Crockford's base32 (v1's `generatedAppId`). */
export const V1_APP_ID = /^(?=.{14,63}$)[a-z0-9]+(?:-[a-z0-9]+)*-[0-9abcdefghjkmnpqrstvwxyz]{12}$/u;

/** The app ids v1's bucket has a folder for, a page at a time; any other folder is only counted. */
async function v1Apps(env: ImportEnv, input: { cursor?: unknown }): Promise<Response> {
  if (env.V1_CONVERSATIONS === undefined) return Response.json({ code: "no_buckets" }, { status: 400 });
  const listed = await env.V1_CONVERSATIONS.list({ prefix: "conversations/", delimiter: "/", limit: 1000, ...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}) });
  const names = listed.delimitedPrefixes.map((prefix) => prefix.slice("conversations/".length, -1));
  const apps = names.filter((id) => V1_APP_ID.test(id));
  return Response.json({ apps, other: names.length - apps.length, cursor: listed.truncated ? listed.cursor : null });
}

/** The Worker's one handler, exported for tests. */
export async function handleImport(request: Request, env: ImportEnv): Promise<Response> {
  if (!(await authorized(request, env))) return Response.json({ code: "unauthorized" }, { status: 401 });
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") return Response.json({ ok: true, conversations: env.CONVERSATIONS !== undefined && env.V1_CONVERSATIONS !== undefined });
  if (request.method !== "POST") return Response.json({ code: "not_found" }, { status: 404 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ code: "not_json" }, { status: 400 });
  }
  if (pathname === "/ledger") return importLedger(env, body as LedgerImport);
  if (pathname === "/conversations") return copyConversations(env, body as Record<string, unknown>);
  if (pathname === "/v1-apps") return v1Apps(env, body as Record<string, unknown>);
  return Response.json({ code: "not_found" }, { status: 404 });
}

export default { fetch: handleImport };
