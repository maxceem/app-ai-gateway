/**
 * An app's passthrough endpoints (plan section 4.5): endpoints the gateway
 * does not support, which one app sends to one provider as they are
 * (`routing.providers.<slug>.passthrough`). Each app lists its own, so an
 * endpoint one app needs never opens on another.
 *
 * Saving is strict, and judges only what it adds (`checkAppPassthrough`):
 *
 * - each path is a template whose parts in braces match one segment, and no
 *   two endpoints of one list match the same requests;
 * - its field settings each name a field once (`checkedFields`);
 * - an endpoint not listed before follows the named-part rule
 *   (`namedPartProblem`), and may not overlap one of the provider's own
 *   endpoints (`overlapProblem`). Passthrough endpoints are matched first, so
 *   an overlap would take a supported endpoint's requests unmetered, or a
 *   custom provider's priced endpoint's requests for free;
 * - an endpoint first listed with no field settings of its own gets the
 *   provider's suggested safe defaults (`suggestedPaths`). Removed later,
 *   they stay removed.
 *
 * An endpoint listed before is not judged again, so a later release that
 * supports it never stops an old app being saved. When the provider changes
 * in a way that moves its own endpoints, every app's endpoints on it are
 * judged for overlap again (`checkAppsPassthrough`).
 */
import type { z } from "zod";
import type { FieldSettingSchema, PassthroughEndpoint } from "../contracts/app-config.ts";
import { GatewayError } from "../core/errors.ts";
import { describeConnection, readCloudflareGateway } from "../providers/connections.ts";
import { CUSTOM_PROVIDER_TYPE, knownHostOwner } from "../providers/custom.ts";
import { builtInProvider } from "../providers/index.ts";
import {
  apiPrefixesOf,
  compilePassthrough,
  listingShape,
  listingsMeet,
  namedPartProblem,
  ProviderMatcher,
  upstreamRoute,
  type CompiledPassthrough,
  type PassthroughPath,
  type UpstreamRoute,
} from "../providers/matcher.ts";
import type { FieldSetting, ProviderDescription } from "../providers/operation.ts";
import { readCustomAuth, readPassthrough } from "../providers/passthrough.ts";
import { TemplateError } from "../providers/path.ts";

/** The most seconds a `time_from_now` value may hold: 30 days. */
const MAX_SECONDS_FROM_NOW = 30 * 24 * 60 * 60;
/** Field names a JavaScript object treats specially (`set_fields`). */
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** A field setting as it is stored: without the label and reason an answer adds. */
export function settingOf(field: FieldSetting): FieldSetting {
  return {
    in: field.in,
    name: field.name,
    value: field.value,
    ...(field.as !== undefined ? { as: field.as } : {}),
    ...(field.aliases !== undefined ? { aliases: field.aliases } : {}),
  };
}

/** A field setting as an app's configuration stores it. */
function storedSetting(field: FieldSetting): z.output<typeof FieldSettingSchema> {
  const { aliases, ...rest } = field;
  return { ...rest, ...(aliases !== undefined ? { aliases: [...aliases] } : {}) };
}

/** Field settings, checked: each names a field once, and its value fits where it goes. */
export function checkedFields(
  asked: readonly z.output<typeof FieldSettingSchema>[] | undefined,
  where: string,
  method: string,
): FieldSetting[] | undefined {
  if (asked === undefined) return undefined;
  const seen = new Set<string>();
  // Every body field name set so far, with its settings index: a parent and its child would overwrite each other.
  const bodyNames: { readonly path: readonly string[]; readonly name: string }[] = [];
  return asked.map((field, index) => {
    const at = `${where}.set_fields.${index}`;
    if (!Object.hasOwn(field, "value") || field.value === undefined) throw new GatewayError(400, "invalid_request", `${at}.value: a value is needed`);
    // A GET is sent with no body, so a body field could never reach the provider.
    if (field.in === "body" && (method === "GET" || method === "HEAD")) {
      throw new GatewayError(400, "invalid_request", `${at}.in: a ${method} request has no body; set a query parameter instead`);
    }
    const names = [field.name, ...(field.aliases ?? [])];
    for (const name of names) {
      const key = `${field.in}:${name}`;
      if (seen.has(key)) throw new GatewayError(400, "invalid_request", `${at}: ${name} is set twice`);
      seen.add(key);
      if (field.in === "body" && name.split(".").includes("")) throw new GatewayError(400, "invalid_request", `${at}: ${name} is not a field name`);
      // Names a JavaScript object treats specially never reach a body as a plain field.
      if (field.in === "body" && name.split(".").some((piece) => RESERVED_FIELD_NAMES.has(piece))) {
        throw new GatewayError(400, "invalid_request", `${at}: ${name} uses a reserved name (__proto__, constructor or prototype)`);
      }
    }
    if (field.in === "body") {
      for (const name of names) {
        const path = name.split(".");
        const clash = bodyNames.find((other) => {
          const shorter = Math.min(other.path.length, path.length);
          return other.path.slice(0, shorter).every((piece, depth) => piece === path[depth]);
        });
        if (clash !== undefined) {
          throw new GatewayError(400, "invalid_request", `${at}: ${name} and ${clash.name} are the same field or one holds the other; set one of them`);
        }
        // Checked against the setting's own other names and aliases too, not only earlier settings'.
        bodyNames.push({ path, name });
      }
    }
    if (field.as === "time_from_now") {
      if (!Number.isSafeInteger(field.value) || (field.value as number) < 0 || (field.value as number) > MAX_SECONDS_FROM_NOW) {
        throw new GatewayError(400, "invalid_request", `${at}.value: a time from now is a whole number of seconds, from 0 to ${MAX_SECONDS_FROM_NOW}`);
      }
    } else if (field.in === "query" && typeof field.value !== "string") {
      throw new GatewayError(400, "invalid_request", `${at}.value: a query parameter's value is a string`);
    }
    if (JSON.stringify(field.value).length > 4096) throw new GatewayError(400, "invalid_request", `${at}.value: the value is too large`);
    return settingOf(field as FieldSetting);
  });
}

/**
 * The provider an app's passthrough endpoints are judged against: a built-in
 * one on the connection's route, or a custom one with its own endpoints.
 */
export type PassthroughTarget =
  | {
      readonly kind: "builtIn";
      readonly description: ProviderDescription;
      readonly baseUrl: string | null;
      readonly cloudflareGateway: object | null;
    }
  | {
      readonly kind: "custom";
      /** Its API-style endpoints, as operations (`customDescription`). */
      readonly description: ProviderDescription;
      readonly baseUrl: string;
      /** Everything it lists: its plain endpoints are judged too. */
      readonly paths: readonly PassthroughPath[];
    };

/** A stored connection, as far as an app's passthrough endpoints are judged against it. */
export interface PassthroughConnectionRow {
  readonly type: string;
  readonly base_url: string | null;
  readonly passthrough_json: string | null;
  readonly cloudflare_gateway_json: string | null;
}

/** The target a stored connection is (`PassthroughTarget`), or null for a type this build does not know. */
export function passthroughTarget(row: PassthroughConnectionRow): PassthroughTarget | null {
  if (row.type === CUSTOM_PROVIDER_TYPE) {
    const paths = readPassthrough(row.passthrough_json);
    const description = describeConnection({ type: row.type, baseUrl: row.base_url, passthrough: paths, customAuth: readCustomAuth(row.passthrough_json) });
    return description === null || row.base_url === null ? null : { kind: "custom", description, baseUrl: row.base_url, paths };
  }
  const description = builtInProvider(row.type);
  return description === null ? null : { kind: "builtIn", description, baseUrl: row.base_url, cloudflareGateway: readCloudflareGateway(row.cloudflare_gateway_json) };
}

/** What a target judges with, built once per target. */
interface Judge {
  readonly target: PassthroughTarget;
  readonly matcher: ProviderMatcher;
  readonly route: UpstreamRoute;
  /** A custom provider's plain HTTP endpoints. */
  readonly plain: readonly CompiledPassthrough[];
  /** The known provider whose host a custom provider is on, with its route. */
  readonly owner: { readonly description: ProviderDescription; readonly matcher: ProviderMatcher; readonly route: UpstreamRoute } | null;
}

function judgeOf(target: PassthroughTarget): Judge {
  const matcher = new ProviderMatcher(target.description);
  if (target.kind === "builtIn") {
    return { target, matcher, route: upstreamRoute(target.description, target), plain: [], owner: null };
  }
  // The WebSocket endpoint is left out on purpose: only a live session reaches it, never an app's HTTP endpoint at its address.
  const plain = target.paths.flatMap((listed) => {
    if (listed.style !== undefined || listed.websocket === true) return [];
    try {
      return compilePassthrough([listed]);
    } catch {
      return [];
    }
  });
  const ownerDescription = knownHostOwner(target.baseUrl);
  return {
    target,
    matcher,
    route: upstreamRoute(target.description, { baseUrl: target.baseUrl, cloudflareGateway: null }),
    plain,
    owner:
      ownerDescription === null
        ? null
        : {
            description: ownerDescription,
            matcher: new ProviderMatcher(ownerDescription),
            route: upstreamRoute(ownerDescription, { baseUrl: target.baseUrl, cloudflareGateway: null }),
          },
  };
}

/**
 * Why an app's passthrough endpoint may not be listed on the target, or null:
 * it could take the requests of one of the provider's own endpoints. Said
 * after the endpoint's method and path.
 */
function overlapProblem(judge: Judge, compiled: CompiledPassthrough): string | null {
  const operation = judge.matcher.overlappingOperation(compiled, judge.route);
  if (judge.target.kind === "builtIn") {
    return operation === null ? null : `is the ${operation} endpoint, which the gateway supports; allow it under supported endpoints instead`;
  }
  const description = judge.target.description;
  const declared = operation === null ? undefined : description.operations.find((one) => one.name === operation);
  const theirs = declared !== undefined ? `${declared.match.method} ${declared.match.path}` : judge.plain.find((one) => listingsMeet(compiled, one))?.listed;
  if (theirs !== undefined) {
    const named = typeof theirs === "string" ? theirs : `${theirs.method} ${theirs.path}`;
    return `can match the requests of this provider's endpoint ${named}; allow that under supported endpoints instead`;
  }
  const owner = judge.owner;
  const owned = owner === null ? null : owner.matcher.overlappingOperation(compiled, owner.route);
  if (owned !== null) return `is ${owner!.description.label}'s ${owned} endpoint, which the gateway supports; use a ${owner!.description.label} provider for it`;
  return null;
}

/** An endpoint compiled as the matcher reads it, or null when it no longer compiles. */
function compiledOf(entry: { readonly method: PassthroughPath["method"]; readonly path: string }): CompiledPassthrough | null {
  try {
    return compilePassthrough([{ method: entry.method, path: entry.path }])[0]!;
  } catch (error) {
    if (error instanceof TemplateError) return null;
    throw error;
  }
}

/** A stored list by shape (`listingShape`), with each endpoint's stored field settings, read loosely: it was valid when saved. */
function storedShapes(stored: unknown): Map<string, unknown> {
  const shapes = new Map<string, unknown>();
  if (!Array.isArray(stored)) return shapes;
  for (const entry of stored as unknown[]) {
    const { method, path, set_fields: setFields } = (entry ?? {}) as { method?: unknown; path?: unknown; set_fields?: unknown };
    if (typeof method !== "string" || typeof path !== "string") continue;
    const compiled = compiledOf({ method: method as PassthroughPath["method"], path });
    if (compiled !== null) shapes.set(listingShape(method, compiled.template), setFields);
  }
  return shapes;
}

/**
 * An app's passthrough list on one connection, checked as the module says,
 * and returned as it is stored: safe defaults written in, field settings
 * without what an answer adds, and an empty `set_fields` left out.
 *
 * - `stored` is the list the app has saved: an endpoint of the same shape
 *   is not first listed, so it gets no safe defaults again. Sent without
 *   `set_fields`, it keeps the ones it has; `set_fields: []` clears them.
 * - `judged` is the list already judged against the provider: an endpoint of
 *   the same shape is not judged again. It is empty when a disabled app is
 *   turned on, so every endpoint is judged then.
 * - An endpoint exactly as stored keeps its field settings unchecked, and
 *   keeps saving even if its path no longer compiles.
 */
export function checkAppPassthrough(
  target: PassthroughTarget,
  asked: readonly PassthroughEndpoint[],
  stored: unknown,
  judged: unknown,
  where: string,
): PassthroughEndpoint[] {
  const kept = storedShapes(stored);
  const known = storedShapes(judged);
  const storedJson = new Set(Array.isArray(stored) ? (stored as unknown[]).map((entry) => JSON.stringify(entry)) : []);
  let judge: Judge | null = null;
  const seen = new Set<string>();
  return asked.map((entry, index) => {
    const at = `${where}.${index}`;
    const key = `${entry.method} ${entry.path}`;
    const unchanged = storedJson.has(JSON.stringify(entry));
    let compiled: CompiledPassthrough;
    try {
      compiled = compilePassthrough([{ method: entry.method, path: entry.path }])[0]!;
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      // One saved before keeps saving: a stricter rule in a later release never stops a save.
      if (unchanged) return entry;
      throw new GatewayError(400, "invalid_request", `${at}.path: ${error.message}`);
    }
    const shape = listingShape(entry.method, compiled.template);
    if (seen.has(shape)) throw new GatewayError(400, "invalid_request", `${at}: ${key} matches the same requests as another passthrough endpoint`);
    seen.add(shape);
    const fields = unchanged ? entry.set_fields?.map((field) => settingOf(field as FieldSetting)) : checkedFields(entry.set_fields, at, entry.method);
    if (!kept.has(shape)) {
      const prefixes = target.kind === "custom" ? [] : apiPrefixesOf(target.description);
      const problem = namedPartProblem(compiled.template, prefixes);
      if (problem !== null) throw new GatewayError(400, "invalid_request", `${at}.path: ${problem}`);
    }
    if (!known.has(shape)) {
      judge ??= judgeOf(target);
      const overlap = overlapProblem(judge, compiled);
      if (overlap !== null) throw new GatewayError(400, "invalid_request", `${at}.path: ${key} ${overlap}`);
    }
    // Kept and sent without settings: it keeps its own, so resending a list never drops a safe default.
    if (fields === undefined && kept.has(shape)) {
      const own = kept.get(shape);
      return { method: entry.method, path: entry.path, ...(Array.isArray(own) && own.length > 0 ? { set_fields: own as PassthroughEndpoint["set_fields"] } : {}) };
    }
    // First listed with no settings of its own: the provider's safe defaults, written in so the customer sees them.
    let set = fields;
    if (set === undefined && !kept.has(shape) && target.kind === "builtIn") {
      judge ??= judgeOf(target);
      set = judge.matcher.suggestionFor(compiled, judge.route)?.fields.map(settingOf);
    }
    return { method: entry.method, path: entry.path, ...(set !== undefined && set.length > 0 ? { set_fields: set.map(storedSetting) } : {}) };
  });
}

/**
 * The first of `entries` (an app's stored list, read loosely) that now
 * overlaps one of the target's own endpoints, with why, or null. For a
 * provider change: overlap is the only thing it can change.
 */
export function passthroughOverlap(target: PassthroughTarget, entries: unknown): { readonly endpoint: string; readonly problem: string } | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const judge = judgeOf(target);
  for (const entry of entries as unknown[]) {
    const { method, path } = (entry ?? {}) as { method?: unknown; path?: unknown };
    if (typeof method !== "string" || typeof path !== "string") continue;
    const compiled = compiledOf({ method: method as PassthroughPath["method"], path });
    if (compiled === null) continue;
    const problem = overlapProblem(judge, compiled);
    if (problem !== null) return { endpoint: `${method} ${path}`, problem };
  }
  return null;
}

/** An account's apps as a connection save judges them. */
export type AccountApps = () => Promise<readonly { readonly name: string; readonly status: string; readonly config_json: string }[]>;

/** An account's apps, read once however many checks of one save ask for them. */
export function accountApps(db: D1Database, accountId: string): AccountApps {
  let read: ReturnType<AccountApps> | undefined;
  return () =>
    (read ??= db
      .prepare("SELECT name, status, config_json FROM app WHERE account_id = ?")
      .bind(accountId)
      .all<{ name: string; status: string; config_json: string }>()
      .then(({ results }) => results));
}

/**
 * A connection is about to change in a way that moves its own endpoints (its
 * route, or a custom provider's endpoints or base URL), or to be created on a
 * slug apps already name. Every active app's passthrough endpoints on it are
 * judged for overlap, with one read of the account's apps. A disabled app is
 * judged in full when it is turned on again, as for prices
 * (`checkConnectionChange`).
 */
export async function checkAppsPassthrough(
  db: D1Database,
  accountId: string,
  slug: string,
  target: PassthroughTarget,
  apps: AccountApps = accountApps(db, accountId),
): Promise<void> {
  for (const app of await apps()) {
    if (app.status !== "active") continue;
    let entries: unknown;
    try {
      const config = JSON.parse(app.config_json) as { routing?: { providers?: Record<string, { passthrough?: unknown }> } };
      const providers = config.routing?.providers ?? {};
      entries = Object.hasOwn(providers, slug) ? providers[slug]?.passthrough : undefined;
    } catch {
      continue;
    }
    const found = passthroughOverlap(target, entries);
    if (found === null) continue;
    throw new GatewayError(
      400,
      "invalid_request",
      `The app ${app.name} lists the passthrough endpoint ${found.endpoint} on ${slug}. After this change it ${found.problem}. Remove it from the app first`,
      undefined,
      { data: { app: app.name, slug, endpoint: found.endpoint } },
    );
  }
}
