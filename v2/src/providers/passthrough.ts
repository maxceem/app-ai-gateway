/**
 * Passthrough endpoints (plan section 4.5): endpoints the gateway does not
 * support, sent to the provider as they are.
 *
 * - An app lists its own, per provider (`routing.providers.<slug>.passthrough`,
 *   checked when saved in `../admin/app-passthrough.ts`). They have no price:
 *   their requests are charged `not_priced`. Leaving `operations` out, or
 *   `all_providers`, never reaches them.
 * - A custom provider (`./custom.ts`) lists its own plain endpoints on the
 *   connection, stored in `provider_connection.passthrough_json` as
 *   `{ "paths": [{ "method", "path", "price_nano"?, "style"?, "set_fields"?, "websocket"?, "per_minute_nano"? }], "auth"? }`,
 *   with how its key is sent in `auth` (`{ "header", "format" }`). A plain
 *   endpoint may have a flat price per request; an endpoint may name an API
 *   style, or be its one WebSocket endpoint, a live session with its price
 *   per minute (`WEBSOCKET_OPERATION`). An app reaches its plain and
 *   WebSocket endpoints through the operation `custom.paths`. A built-in
 *   connection lists none: any it stored before is ignored.
 * - A request is forwarded as it is, with the provider's key in its header,
 *   and charged as one call of the `passthrough` operation: a custom
 *   provider's flat price for each answer the provider accepts, or
 *   `not_priced` without one. A `not_priced` call counts toward request
 *   limits and the plan allowance, never toward spending limits.
 * - An endpoint may set request fields over what the app sends
 *   (`set_fields`, plan section 4.5, "Safe defaults"). For an endpoint the
 *   provider suggests values for (`suggestedPaths`), saving writes them in
 *   when it is first listed; the customer may change or remove them.
 * - An endpoint that mints a secret for a live session (a suggested path
 *   marked `liveToken`, plan D4) is charged as a `live_token` call, so it can
 *   be shown as not metered and not capped. Its request and answer are never
 *   cached (`../proxy/serve.ts`).
 *
 * Migration (plan section 9.1): a v1 app's listed path moves to that app's
 * own list, with the safe defaults a new listing gets.
 */
import { errorFacts } from "../core/error-facts.ts";
import { log } from "../core/log.ts";
import { compilePassthrough, type CompiledPassthrough, type PassthroughPath } from "./matcher.ts";
import { deleteAt, writeAt } from "../proxy/request-fields.ts";
import type { FieldSetting, HttpMethod, ProviderEndpointDeclaration, ProviderAuth } from "./operation.ts";

/** The operation name every passthrough request's charge carries. */
export const PASSTHROUGH = "passthrough";

/**
 * The operation every passthrough request is charged as: one request, with
 * no model. Its price comes from the listed path (`resolvePassthrough`,
 * `../pricing/billability.ts`), never from a price list.
 */
export const PASSTHROUGH_OPERATION: ProviderEndpointDeclaration = {
  name: PASSTHROUGH,
  // Never matched by this: each listed path is matched on its own.
  match: { method: "POST", path: PASSTHROUGH },
  lifecycle: "call",
  transport: "http",
  model: { in: "fixed", model: "" },
  meter: { kind: "request_count" },
};

/** The operation name a live-session token mint's charges carry (plan D4). */
export const LIVE_TOKEN = "live_token";

/** The operation a mint through a live-session token path is charged as: a passthrough call by another name. */
export const LIVE_TOKEN_OPERATION: ProviderEndpointDeclaration = { ...PASSTHROUGH_OPERATION, name: LIVE_TOKEN };

/** The operation name a custom provider's listed WebSocket path is charged as (plan D4, D10). */
export const WEBSOCKET = "websocket";

/**
 * The operation a session on a custom provider's listed WebSocket path is (plan D4, D10): the generic
 * adapter. The relay forwards its frames as they are and reads none of them, so it is billed by its
 * connection time alone, at the listing's per-minute rate (`resolveWebsocket`, `../pricing/billability.ts`).
 * Like any listed path it has no model, and an app reaches it by allowing `custom.paths`. Its query is the
 * session's options, sent on without credential fields.
 */
export const WEBSOCKET_OPERATION: ProviderEndpointDeclaration = {
  name: WEBSOCKET,
  // Never matched by this: the listed path is matched on its own.
  match: { method: "GET", path: WEBSOCKET },
  lifecycle: "session",
  transport: "websocket",
  model: { in: "fixed", model: "" },
  meter: { kind: "wall_clock" },
  session: { slot: "conversational", mode: "relayed", queryOptions: true },
};

export function isPassthrough(operation: ProviderEndpointDeclaration): boolean {
  return operation === PASSTHROUGH_OPERATION || operation === LIVE_TOKEN_OPERATION;
}

export const PASSTHROUGH_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** A connection's listed paths, and a custom provider's key header, as stored. Null for neither. */
export function storedPassthrough(paths: readonly PassthroughPath[], auth: ProviderAuth | null = null): string | null {
  if (paths.length === 0 && auth === null) return null;
  return JSON.stringify({
    paths: paths.map((listed) => ({
      method: listed.method,
      path: listed.path,
      ...(listed.priceNano !== undefined ? { price_nano: listed.priceNano } : {}),
      ...(listed.style !== undefined ? { style: listed.style } : {}),
      ...(listed.setFields !== undefined && listed.setFields.length > 0 ? { set_fields: listed.setFields.map(storedField) } : {}),
      ...(listed.websocket === true ? { websocket: true, per_minute_nano: listed.perMinuteNano } : {}),
    })),
    ...(auth === null ? {} : { auth: { header: auth.header, format: auth.format } }),
  });
}

/** A field setting as stored: the API's spelling. */
function storedField(field: FieldSetting): Record<string, unknown> {
  return {
    in: field.in,
    name: field.name,
    value: field.value,
    ...(field.as !== undefined ? { as: field.as } : {}),
    ...(field.aliases !== undefined && field.aliases.length > 0 ? { aliases: field.aliases } : {}),
  };
}

/** A stored field setting, read loosely, or null when it does not read. */
function readField(entry: unknown): FieldSetting | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { in: where, name, value, as, aliases } = entry as Record<string, unknown>;
  if ((where !== "body" && where !== "query") || typeof name !== "string" || !Object.hasOwn(entry, "value")) return null;
  return {
    in: where,
    name,
    value,
    ...(as === "time_from_now" ? { as } : {}),
    ...(Array.isArray(aliases) ? { aliases: aliases.filter((alias): alias is string => typeof alias === "string") } : {}),
  };
}

/** A stored `passthrough_json` as a value, or null when there is none or it does not read (logged). */
function storedValue(stored: unknown): Record<string, unknown> | null {
  if (stored === null || stored === undefined) return null;
  let value: unknown = stored;
  if (typeof stored === "string") {
    try {
      value = JSON.parse(stored) as unknown;
    } catch (error) {
      log("error", "passthrough_unreadable", { error: errorFacts(error) });
      return null;
    }
  }
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** A custom provider's stored key header and format, or null when there is none or it does not read. */
export function readCustomAuth(stored: unknown): ProviderAuth | null {
  const auth = storedValue(stored)?.auth;
  if (typeof auth !== "object" || auth === null) return null;
  const { header, format } = auth as Record<string, unknown>;
  return typeof header === "string" && typeof format === "string" ? { header, format } : null;
}

/**
 * A stored `passthrough_json`, read loosely: it was checked when saved. An
 * entry that does not read is left out and logged, so the rest still work.
 */
export function readPassthrough(stored: unknown): readonly PassthroughPath[] {
  const paths = storedValue(stored)?.paths;
  if (!Array.isArray(paths)) return [];
  const read: PassthroughPath[] = [];
  for (const entry of paths as unknown[]) {
    const { method, path, price_nano: priceNano, style, set_fields: setFields, websocket, per_minute_nano: perMinuteNano } = (entry ?? {}) as Record<string, unknown>;
    if (typeof method !== "string" || !(PASSTHROUGH_METHODS as readonly string[]).includes(method) || typeof path !== "string") {
      log("error", "passthrough_unreadable", { reason: "entry" });
      continue;
    }
    // A WebSocket path is never read without its price: one with none was never saved, and would bill nothing.
    if (websocket === true && typeof perMinuteNano !== "number") {
      log("error", "passthrough_unreadable", { reason: "websocket_price" });
      continue;
    }
    read.push({
      method: method as HttpMethod,
      path,
      ...(typeof priceNano === "number" ? { priceNano } : {}),
      ...(typeof style === "string" ? { style } : {}),
      ...(Array.isArray(setFields)
        ? {
            setFields: setFields.flatMap((field) => {
              const one = readField(field);
              // Its request then goes without this setting: a default the customer expects is missing.
              if (one === null) log("warn", "passthrough_unreadable", { reason: "field" });
              return one ?? [];
            }),
          }
        : {}),
      ...(websocket === true ? { websocket: true as const, perMinuteNano: perMinuteNano as number } : {}),
    });
  }
  return read;
}

const COMPILED = new WeakMap<readonly PassthroughPath[], readonly CompiledPassthrough[]>();
const COMPILED_WEBSOCKET = new WeakMap<readonly PassthroughPath[], readonly CompiledPassthrough[]>();

/**
 * A connection's listed paths of one kind, compiled once per loaded list. A path that no longer compiles is
 * left out and logged: it was checked when saved, so only a stricter rule in a later release could do this.
 */
function compiledOnce(
  cache: WeakMap<readonly PassthroughPath[], readonly CompiledPassthrough[]>,
  paths: readonly PassthroughPath[],
  kept: (listed: PassthroughPath) => boolean,
): readonly CompiledPassthrough[] {
  const cached = cache.get(paths);
  if (cached !== undefined) return cached;
  const compiled = paths.flatMap((listed) => {
    if (!kept(listed)) return [];
    try {
      return compilePassthrough([listed]);
    } catch (error) {
      log("error", "passthrough_path_unusable", { error: errorFacts(error) });
      return [];
    }
  });
  cache.set(paths, compiled);
  return compiled;
}

/**
 * A connection's listed passthrough paths, the ones an HTTP request reaches. A path that names an API
 * style is an operation of a custom provider (`./custom.ts`), and a WebSocket path is a live session
 * (`compiledWebsocket`): neither is one of these.
 */
export function compiledPassthrough(paths: readonly PassthroughPath[]): readonly CompiledPassthrough[] {
  return compiledOnce(COMPILED, paths, (listed) => listed.style === undefined && listed.websocket !== true);
}

const COMPILED_APP = new WeakMap<readonly AppPassthroughEntry[], readonly CompiledPassthrough[]>();

/** One passthrough endpoint as an app's stored configuration lists it (`PassthroughEndpointSchema`). */
export interface AppPassthroughEntry {
  readonly method: HttpMethod;
  readonly path: string;
  readonly set_fields?: readonly FieldSetting[] | undefined;
}

/**
 * An app's own passthrough endpoints on one connection, compiled once per
 * loaded app record: the list is the one the record holds, so the cache key
 * lives as long as the record. An endpoint that no longer compiles is left out
 * and logged, never failing the app.
 */
export function compiledAppPassthrough(entries: readonly AppPassthroughEntry[] | undefined): readonly CompiledPassthrough[] {
  if (entries === undefined || entries.length === 0) return [];
  const cached = COMPILED_APP.get(entries);
  if (cached !== undefined) return cached;
  const compiled = entries.flatMap((entry) => {
    const listed: PassthroughPath = {
      method: entry.method,
      path: entry.path,
      ...(entry.set_fields !== undefined && entry.set_fields.length > 0 ? { setFields: entry.set_fields } : {}),
    };
    try {
      return compilePassthrough([listed]);
    } catch (error) {
      log("error", "passthrough_path_unusable", { error: errorFacts(error) });
      return [];
    }
  });
  COMPILED_APP.set(entries, compiled);
  return compiled;
}

/** A custom provider's listed WebSocket path, the one a live session reaches (`WEBSOCKET_OPERATION`). */
export function compiledWebsocket(paths: readonly PassthroughPath[]): readonly CompiledPassthrough[] {
  return compiledOnce(COMPILED_WEBSOCKET, paths, (listed) => listed.websocket === true);
}

/**
 * A request with a listing's field settings applied (`set_fields`), over
 * whatever the app sent:
 *
 * - each body field's every spelling (`aliases`) is removed and its `name`
 *   written, nested parents created as needed, so the provider reads one
 *   value. An empty body, or JSON `null`, becomes an object of the settings
 *   alone. A body that is not a JSON object cannot carry them: `unreadable`,
 *   and the gateway refuses to send it rather than send it without them.
 * - each query parameter, and its aliases, holds only the setting's value.
 *
 * `same` when the listing sets no body field.
 */
export function applyFieldSettings(
  settings: readonly FieldSetting[],
  bytes: Uint8Array,
  search: string,
  now: number,
): { readonly body: { readonly kind: "same" } | { readonly kind: "set"; readonly bytes: Uint8Array } | { readonly kind: "unreadable" }; readonly search: string } {
  const query = settings.filter((setting) => setting.in === "query");
  let nextSearch = search;
  if (query.length > 0) {
    const params = new URLSearchParams(search);
    for (const setting of query) {
      for (const alias of setting.aliases ?? []) params.delete(alias);
      params.set(setting.name, String(settingValue(setting, now)));
    }
    const text = params.toString();
    nextSearch = text === "" ? "" : `?${text}`;
  }
  const fields = settings.filter((setting) => setting.in === "body");
  if (fields.length === 0) return { body: { kind: "same" }, search: nextSearch };
  let body: unknown = {};
  if (bytes.byteLength > 0) {
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      return { body: { kind: "unreadable" }, search: nextSearch };
    }
  }
  // JSON `null` carries nothing, like an empty body (ElevenLabs' schema allows it).
  if (body === null) body = {};
  if (typeof body !== "object" || Array.isArray(body)) return { body: { kind: "unreadable" }, search: nextSearch };
  const set = structuredClone(body) as Record<string, unknown>;
  for (const setting of fields) {
    for (const name of [setting.name, ...(setting.aliases ?? [])]) deleteAt(set, name);
    writeAt(set, setting.name, settingValue(setting, now));
  }
  return { body: { kind: "set", bytes: new TextEncoder().encode(JSON.stringify(set)) }, search: nextSearch };
}

/** The value a setting writes: as it is, or for `time_from_now`, the time that many seconds after `now`. */
function settingValue(setting: FieldSetting, now: number): unknown {
  if (setting.as === "time_from_now") return new Date(now + Number(setting.value) * 1000).toISOString();
  return setting.value;
}
