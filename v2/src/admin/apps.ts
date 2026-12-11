/**
 * Apps and their keys, through the management API.
 *
 * Saving is strict (`AGENTS.md`): every provider connection, provider endpoint and
 * model an app names is checked now, and a model with no price, ours or the
 * customer's, is refused. A mistake caught on save costs nothing.
 */
import type { Context } from "hono";
import { invalidateApp } from "../apps/app-records.ts";
import { generateApiKey } from "../client-auth/api-keys.ts";
import {
  AppCreateRequestSchema,
  AppPatchRequestSchema,
  AppUpdateRequestSchema,
  AppValidateRequestSchema,
  CUSTOM_PROVIDER_TYPE,
} from "../contracts/admin.ts";
import type { OperationResponse } from "../contracts/catalog.ts";
import { APP_SESSION_CAPS, AppConfigSchema, conversationsAreDefault, emptyRouteProblem, parseAppConfig as parseStoredConfig, providerKeyHeaderProblem, routeAllows, type AppConfig } from "../contracts/app-config.ts";
import { requirePlanFeature } from "../billing/access.ts";
import { conversationsBucket } from "../conversations/storage.ts";
import { GatewayError } from "../core/errors.ts";
import type { CustomEndpoint } from "../contracts/app-config.ts";
import {
  callGap,
  callKey,
  backendModelAllowed,
  listedModelRefusal,
  priceSources,
  reachableCalls,
  rewriteTargetBillable,
  type AppCall,
  type AppCallConfig,
  type ConnectionView,
  type Gap,
} from "../pricing/billability.ts";
import { BUILT_IN_PROVIDERS, builtInProvider } from "../providers/index.ts";
import { describeConnection } from "../providers/connections.ts";
import type { ProviderDescription } from "../providers/declaration.ts";
import { compiled, providerEndpointOf } from "../providers/provider-endpoint.ts";
import { readCustomAuth, readPassthrough } from "../providers/passthrough.ts";
import type { PassthroughPath } from "../providers/matcher.ts";
import { accountApps, checkAppPassthrough, checkAppsPassthrough, passthroughTarget, type AccountApps, type PassthroughTarget } from "./app-passthrough.ts";
import type { CustomerRates } from "../pricing/prices.ts";
import { attemptCopy, customEndpointShape } from "../providers/custom-endpoints.ts";
import { requestedServiceMode } from "../proxy/meter.ts";
import { savedAlternativesProblem } from "../proxy/alternatives.ts";
import { applyOutputCap, refuseBackground } from "../proxy/policy.ts";
import { requireManage, type AdminVariables } from "./actor.ts";
import { checkAgents } from "./agents.ts";
import { applyAppPatch } from "./app-patch.ts";
import { sameJson } from "../contracts/canonical-json.ts";
import { planCap, planCeiling } from "./plan-caps.ts";
import { appKeyMode, serverKeyRefused, serverKeyWrite } from "../vault/split-keys.ts";
import { consoleOrigin } from "../auth/settings.ts";

type AdminContext = Context<{ Bindings: Env; Variables: AdminVariables }>;

export interface AppRow {
  id: string;
  account_id: string;
  name: string;
  config_json: string;
  revision: number;
  status: "active" | "disabled";
  created_at: number;
  updated_at: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function appView(row: AppRow) {
  return {
    id: row.id,
    revision: row.revision,
    name: row.name,
    config: AppConfigSchema.parse(JSON.parse(row.config_json)),
    status: row.status,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    // v1's warnings: behaviour that will stop on a stated date. Nothing produces one yet, as in v1.
    warnings: [],
  };
}

function invalid(message: string, data?: Record<string, string>): GatewayError {
  return new GatewayError(400, "invalid_request", message, undefined, data === undefined ? {} : { data });
}

/** Parses a JSON body with a schema, refusing with the first problem. */
export async function parseBody<T>(c: Context, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string; code?: string }[] } } }): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw invalid("The request body must be JSON");
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.map(String).join(".")}: `;
  // The field and the issue's code, for management analytics: names this code spells, never a value.
  const name = issue?.path[0];
  throw new GatewayError(400, "invalid_request", `${where}${issue?.message ?? "The request body is invalid"}`, undefined, {
    ...(typeof name === "string" && issue?.code !== undefined ? { field: { name, issue: issue.code } } : {}),
  });
}

/**
 * An app document's config as it is saved, read by its schema and the
 * save-only rules, without the account's current state.
 */
export function parseAppConfig(raw: unknown): AppConfig {
  const parsed = AppConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined ? "config" : ["config", ...issue.path.map(String)].join(".");
    throw invalid(`${where}: ${issue?.message ?? "is invalid"}`);
  }
  const header = providerKeyHeaderProblem(parsed.data);
  if (header !== null) throw invalid(`config.${header}`);
  // A field is written only when it differs from its default (`AGENTS.md`).
  const config = parsed.data;
  if (config.routing.model_rewrites !== undefined && Object.keys(config.routing.model_rewrites).length === 0) {
    delete config.routing.model_rewrites;
  }
  if (config.custom_endpoints !== undefined && Object.keys(config.custom_endpoints).length === 0) delete config.custom_endpoints;
  for (const route of Object.values(config.routing.providers)) {
    if (route.passthrough !== undefined && route.passthrough.length === 0) delete route.passthrough;
  }
  if (config.conversations !== undefined && conversationsAreDefault(config.conversations)) delete config.conversations;
  const sessions = config.limits.per_app.sessions;
  if (sessions !== undefined) {
    for (const kind of ["conversational", "streaming"] as const) {
      if (sessions[kind] === APP_SESSION_CAPS[kind]) delete sessions[kind];
    }
    if (Object.keys(sessions).length === 0) delete config.limits.per_app.sessions;
  }
  return config;
}

/**
 * Turning conversation storage on needs a deployment that keeps it (a
 * `CONVERSATIONS` bucket) and a plan that includes it (v1). Keeping it on does
 * not: an app whose plan no longer includes it stays editable, and stores
 * nothing new until the plan includes it again (`../conversations/capture.ts`).
 */
export async function checkConversations(env: Env, accountId: string, next: AppConfig, current: AppConfig | null): Promise<void> {
  if (next.conversations?.store !== true || current?.conversations?.store === true) return;
  // Refused rather than accepted and ignored: a customer who turned it on would believe conversations were kept.
  if (conversationsBucket(env) === null) {
    throw invalid("config.conversations.store: conversation storage is not set up on this deployment (it needs a CONVERSATIONS bucket)");
  }
  await requirePlanFeature(env, accountId, "conversationStorage");
}

/** An app's stored routing entries and Custom Endpoints, by slug, read loosely: they were valid when saved. */
export interface StoredEntries {
  /** `routing.all_providers`: every connection of the account is reached, those `providers` leaves out for everything. */
  readonly allProviders?: boolean;
  readonly providers: Readonly<Record<string, unknown>>;
  readonly customEndpoints: Readonly<Record<string, unknown>>;
  readonly rewrites: Readonly<Record<string, unknown>>;
}

const NOTHING_STORED: StoredEntries = { providers: {}, customEndpoints: {}, rewrites: {} };

interface ConnectionRow {
  type: string;
  rates_json: string | null;
  base_url: string | null;
  passthrough_json: string | null;
  cloudflare_gateway_json: string | null;
}

/** A connection row's description: its built-in type's, or a custom provider's own (`describeConnection`). */
function rowDescription(row: ConnectionRow): ProviderDescription | null {
  return describeConnection({
    type: row.type,
    baseUrl: row.base_url,
    passthrough: readPassthrough(row.passthrough_json),
    customAuth: readCustomAuth(row.passthrough_json),
  });
}

/**
 * What a save changes against the stored app. Saving judges only what is new
 * or changed: what is stored was judged when it was saved, and something gone
 * since (a connection deleted, a price removed) must not stop the app being
 * saved, even to rename it. Its requests are judged when they are made.
 * Creating an app judges everything.
 */
export interface Changes {
  readonly routing: (slug: string) => boolean;
  readonly rewrite: (source: string) => boolean;
  readonly customEndpoint: (slug: string) => boolean;
}

export function changesAgainst(stored: StoredEntries, config: AppConfig): Changes {
  // Present on one side only is a change, decided before anything is compared.
  const differs = (before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>, key: string) => {
    const was = Object.hasOwn(before, key);
    const is = Object.hasOwn(after, key);
    return was !== is || (was && !sameJson(before[key], after[key]));
  };
  const rewrites = config.routing.model_rewrites ?? {};
  // Each answer is worked out once: a route with thousands of models is
  // compared once, not once per model.
  const once = (compare: (key: string) => boolean) => {
    const answers = new Map<string, boolean>();
    return (key: string) => {
      if (!answers.has(key)) answers.set(key, compare(key));
      return answers.get(key)!;
    };
  };
  return {
    routing: once((slug) => differs(stored.providers, config.routing.providers, slug)),
    rewrite: once((source) => differs(stored.rewrites, rewrites, source)),
    customEndpoint: once((slug) => differs(stored.customEndpoints, config.custom_endpoints ?? {}, slug)),
  };
}

/**
 * Checks a configuration against the account: the shape, then each provider
 * connection it names, each provider endpoint, and whether each listed model can be
 * billed (`../pricing/billability.ts` decides). Only what is new or changed
 * against `stored` is judged (`changesAgainst`), and only the calls new
 * against `priced` are priced (`judgeApp`): turning a disabled app on prices
 * every call, while its unchanged entries keep what they were allowed.
 */
export async function checkAppConfig(
  db: D1Database,
  accountId: string,
  raw: unknown,
  stored: StoredEntries = NOTHING_STORED,
  priced: StoredEntries = stored,
): Promise<AppConfig> {
  const config = parseAppConfig(raw);
  const changed = changesAgainst(stored, config);
  const rows = new Map<string, ConnectionRow | null>();
  const connectionRow = async (slug: string): Promise<ConnectionRow | null> => {
    if (!rows.has(slug)) {
      rows.set(
        slug,
        await db
          .prepare("SELECT type, rates_json, base_url, passthrough_json, cloudflare_gateway_json FROM provider_connection WHERE account_id = ? AND slug = ?")
          .bind(accountId, slug)
          .first<ConnectionRow>(),
      );
    }
    return rows.get(slug) ?? null;
  };
  const rewrites = config.routing.model_rewrites ?? {};
  await checkRewrites(
    db,
    accountId,
    Object.entries(rewrites).filter(([source]) => changed.rewrite(source)),
  );
  for (const [slug, routing] of Object.entries(config.routing.providers)) {
    const empty = changed.routing(slug) ? emptyRouteProblem(routing) : null;
    if (empty !== null) throw invalid(`config.routing.providers.${slug}.provider_endpoints: ${empty}`, { slug });
    const connection = await connectionRow(slug);
    if (connection === null) {
      // Unchanged, an entry may keep a connection deleted since, as v1. Its
      // requests are refused with `provider_not_configured` until it is back.
      if (!changed.routing(slug)) continue;
      throw invalid(`config.routing.providers.${slug}: no provider connection with this slug exists`, { slug });
    }
    const description = rowDescription(connection);
    if (description === null) {
      throw invalid(`config.routing.providers.${slug}: provider type ${connection.type} is not supported`, { slug });
    }
    // Each provider endpoint the route names, stored as its connection writes it: the method, one space
    // and the path. Unchanged, a route may keep an endpoint its connection no longer has (a custom
    // provider's path removed since): its requests are refused, as for a deleted connection, and another
    // edit of the app still saves.
    if (changed.routing(slug) && routing.provider_endpoints !== undefined) {
      const provider = compiled(description);
      const named = new Set<string>();
      routing.provider_endpoints = routing.provider_endpoints.map((input) => {
        const resolved = provider.resolve(input);
        if (!resolved.ok) throw invalid(`config.routing.providers.${slug}.provider_endpoints: ${resolved.message}`, { slug, provider_endpoint: input });
        if (named.has(resolved.endpoint)) {
          throw invalid(`config.routing.providers.${slug}.provider_endpoints: ${resolved.endpoint} is named twice`, { slug, provider_endpoint: resolved.endpoint });
        }
        named.add(resolved.endpoint);
        return resolved.endpoint;
      });
      // An endpoint that serves only the models a route lists (ElevenLabs agents): never "any agent of the key".
      const needsList = routing.models === undefined ? routing.provider_endpoints.find((endpoint) => provider.declaration(endpoint)?.modelListRequired === true) : undefined;
      if (needsList !== undefined) {
        throw invalid(`config.routing.providers.${slug}.models: list the agents ${needsList} may start, by their ids`, { slug });
      }
    }
    // The app's own passthrough endpoints, judged one by one: only what this save adds (`checkAppPassthrough`).
    if (routing.passthrough !== undefined) {
      const target = passthroughTarget(connection);
      if (target === null) throw invalid(`config.routing.providers.${slug}.passthrough: provider type ${connection.type} is not supported`, { slug });
      const checked = checkAppPassthrough(
        target,
        routing.passthrough,
        storedPassthroughOf(stored, slug),
        storedPassthroughOf(priced, slug),
        `config.routing.providers.${slug}.passthrough`,
      );
      if (checked.length === 0) delete routing.passthrough;
      else routing.passthrough = checked;
    }
  }
  for (const [slug, customEndpoint] of Object.entries(config.custom_endpoints ?? {})) {
    // Unchanged, it may keep a connection deleted since, as routing does.
    if (!changed.customEndpoint(slug)) continue;
    await checkCustomEndpoint(slug, customEndpoint, connectionRow);
  }
  // Every call the app lets through, at every entry point serving has, judged by one rule.
  // With `all_providers`, every connection of the account, before the save or after it.
  const every = config.routing.all_providers === true || stored.allProviders === true || priced.allProviders === true ? await accountSlugs(db, accountId) : [];
  const slugs = new Set([
    ...every,
    ...Object.keys(config.routing.providers),
    ...Object.values(config.custom_endpoints ?? {}).flatMap((customEndpoint) => [customEndpoint.provider, ...(customEndpoint.fallback ?? []).map((one) => one.provider)]),
  ]);
  const views = new Map<string, ConnectionView | null>();
  for (const slug of slugs) {
    const row = await connectionRow(slug);
    const description = row === null ? null : rowDescription(row);
    // Rates are read only when a call is judged, so an unchanged route whose connection has unreadable rates does not stop a rename.
    views.set(slug, row === null || description === null ? null : { sources: priceSources(row), description, baseUrl: row.base_url });
  }
  judgeApp(config, stored, priced, every, (slug) => views.get(slug) ?? null);
  return config;
}

/** An app's stored passthrough list on one slug, read loosely: it was valid when saved. */
function storedPassthroughOf(stored: StoredEntries, slug: string): unknown {
  if (!Object.hasOwn(stored.providers, slug)) return undefined;
  const route = stored.providers[slug];
  return typeof route === "object" && route !== null ? (route as { passthrough?: unknown }).passthrough : undefined;
}

/** Every connection slug of an account. */
async function accountSlugs(db: D1Database, accountId: string): Promise<string[]> {
  const { results } = await db.prepare("SELECT slug FROM provider_connection WHERE account_id = ?").bind(accountId).all<{ slug: string }>();
  return results.map((row) => row.slug);
}

/**
 * The routes an app's calls are judged on: with `all_providers`, each slug
 * given that its routing leaves out, as a route allowing everything.
 */
function withEveryConnection(config: AppCallConfig, slugs: Iterable<string>): AppCallConfig {
  if (config.routing.all_providers !== true) return config;
  const providers = { ...config.routing.providers };
  for (const slug of slugs) if (!Object.hasOwn(providers, slug)) providers[slug] = {};
  return { ...config, routing: { ...config.routing, providers } };
}

/** The parts of a stored app that decide its calls, read loosely: it was valid when saved. Null when they cannot be read. */
function storedCallConfig(stored: StoredEntries): AppCallConfig | null {
  try {
    const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : undefined);
    const providers = Object.fromEntries(
      Object.entries(stored.providers).map(([slug, entry]) => {
        const route = entry as { provider_endpoints?: unknown; models?: unknown };
        // No endpoints named: everything the connection offers (`routeAllows`).
        return [slug, { provider_endpoints: strings(route.provider_endpoints), models: strings(route.models) }];
      }),
    );
    const rewrites = Object.fromEntries(Object.entries(stored.rewrites).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
    const customEndpoints = Object.fromEntries(
      Object.entries(stored.customEndpoints).flatMap(([slug, entry]) => {
        const customEndpoint = entry as { provider?: unknown; provider_endpoint?: unknown; model?: unknown; params?: unknown; fallback?: unknown };
        if (typeof customEndpoint.provider !== "string" || typeof customEndpoint.provider_endpoint !== "string" || typeof customEndpoint.model !== "string") return [];
        const fallback = (Array.isArray(customEndpoint.fallback) ? customEndpoint.fallback : []).flatMap((one: { provider?: unknown; provider_endpoint?: unknown; model?: unknown }) =>
          typeof one?.provider === "string" && typeof one.model === "string"
            ? [{ provider: one.provider, model: one.model, ...(typeof one.provider_endpoint === "string" ? { provider_endpoint: one.provider_endpoint } : {}) }]
            : [],
        );
        const params = typeof customEndpoint.params === "object" && customEndpoint.params !== null && !Array.isArray(customEndpoint.params) ? (customEndpoint.params as Record<string, unknown>) : undefined;
        return [[slug, { provider: customEndpoint.provider, provider_endpoint: customEndpoint.provider_endpoint, model: customEndpoint.model, fallback, ...(params === undefined ? {} : { params }) }]];
      }),
    );
    return { routing: { all_providers: stored.allProviders === true, providers, model_rewrites: rewrites }, custom_endpoints: customEndpoints };
  } catch {
    return null;
  }
}

/**
 * Judges an app's calls on save, by the one rule for a call serving admits
 * (`callGap`): only the calls the save makes reachable, those the stored app
 * did not let through. Calls on a connection whose rates cannot be read are
 * left out on both sides. Each model a proxy route lists must also be served
 * by some provider endpoint it allows, when the save could have changed that.
 *
 * Calls are priced against `priced`; the model lists are compared with
 * `stored`, the app as it is stored. Turning a disabled app on prices every
 * call (`priced` is empty), but refuses only a model this save newly lists.
 */
function judgeApp(
  config: AppConfig,
  stored: StoredEntries,
  priced: StoredEntries,
  every: readonly string[],
  view: (slug: string) => ConnectionView | null,
): void {
  const pricedBefore = storedCallConfig(priced);
  const before = storedCallConfig(stored);
  // A stored app that cannot be read judges nothing, so a rename never fails on it.
  if (pricedBefore === null || before === null) return;
  const was = reachableCalls(withEveryConnection(pricedBefore, every), view);
  const stays = priced === stored ? was : reachableCalls(withEveryConnection(before, every), view);
  const now = reachableCalls(withEveryConnection(config, every), view);
  const skipped = new Set([...was.unreadable, ...stays.unreadable, ...now.unreadable]);
  const wasKeys = new Set(was.calls.map(callKey));
  for (const call of now.calls) {
    if (skipped.has(call.slug) || wasKeys.has(callKey(call))) continue;
    const gap = callGap(call);
    if (gap !== null) throw callRefused(config, call, gap);
  }
  const servedName = (calls: readonly AppCall[]) => new Set(calls.filter((call) => call.entry === "proxy").map((call) => `${call.slug}\u0000${call.requested}`));
  const servedNow = servedName(now.calls);
  const servedBefore = servedName(stays.calls);
  for (const [slug, route] of Object.entries(config.routing.providers)) {
    const connection = view(slug);
    if (skipped.has(slug) || connection === null) continue;
    const listedBefore = new Set(before.routing.providers[slug]?.models ?? []);
    const provider = compiled(connection.description);
    const declarations = connection.description.endpoints.filter((declaration) => routeAllows(route, providerEndpointOf(declaration), declaration));
    // A session's backend endpoint (GPT-Live's Responses), which need not be allowed itself: GPT-Live
    // calls it, not the app (Sol, #272 round 2).
    const backends = declarations.flatMap((declaration) => {
      const backend = declaration.session?.backend;
      const found = backend === undefined ? null : provider.declaration(backend.providerEndpoint);
      return found === null ? [] : [found];
    });
    for (const listed of route.models ?? []) {
      const name = `${slug}\u0000${listed}`;
      if (servedNow.has(name)) continue;
      // Listed before and not served then either: this save did not change it.
      if (listedBefore.has(listed) && !servedBefore.has(name)) continue;
      const refusal = listedModelRefusal(route, config.routing.model_rewrites, connection.sources, declarations, listed);
      if (refusal === null) continue;
      // A backend model is judged by its literal name, as the session's ticket judges it: a rewrite never
      // applies to it (Sol, #272 round 3).
      if (backends.some((backend) => backendModelAllowed(route, connection.sources, backend, listed))) continue;
      const model = refusal.model;
      throw new GatewayError(
        400,
        "pricing_not_configured",
        `config.routing.providers.${slug}.models: ${listed}${model === listed ? "" : ` (rewritten to ${model})`} has no price that any of ${declarations
          .map(providerEndpointOf)
          .join(", ")} can bill; add one to the provider connection first`,
        undefined,
        { data: { slug, model } },
      );
    }
  }
}

/** The refusal for a call that cannot be charged every way its answers come out, said where the app lets it through. */
function callRefused(config: AppConfig, call: AppCall, gap: Gap): GatewayError {
  const endpoint = providerEndpointOf(gap.declaration ?? call.declaration);
  const data = { slug: call.slug, model: call.model, provider_endpoint: endpoint };
  if (call.entry.startsWith("custom_endpoint:")) {
    const [, name, index] = call.entry.split(":");
    const where = `config.custom_endpoints.${name}${index === "0" ? "" : `.fallback.${Number(index) - 1}`}`;
    if (gap.selectedMode) {
      return new GatewayError(
        400,
        "pricing_not_configured",
        `${where}.model: ${call.model} has no price in the ${gap.mode} service mode the Custom Endpoint's params name`,
        undefined,
        { data: { ...data, custom_endpoint: name ?? "" } },
      );
    }
    return new GatewayError(
      400,
      "pricing_not_configured",
      `${where}.model: ${call.model} has no price that ${endpoint} can bill every way it answers; add one to the provider connection first`,
      undefined,
      { data: { ...data, custom_endpoint: name ?? "" } },
    );
  }
  const listed = config.routing.providers[call.slug]?.models !== undefined;
  if (call.entry === "alternative") {
    return new GatewayError(
      400,
      "pricing_not_configured",
      `config.routing.providers.${call.slug}: ${call.model} can be named as a fallback model, and ${endpoint} cannot bill it every way it answers; give it a rate for every way it answers`,
      undefined,
      { data },
    );
  }
  if (!listed && gap.declaration !== undefined) {
    return new GatewayError(
      400,
      "pricing_not_configured",
      `config.routing.providers.${call.slug}: ${call.model} has a price that ${endpoint} can bill only partly; give it a rate for every way it answers, or list the route's models`,
      undefined,
      { data },
    );
  }
  return new GatewayError(
    400,
    "pricing_not_configured",
    `config.routing.providers.${call.slug}.models: ${call.requested}${call.model === call.requested ? "" : ` (rewritten to ${call.model})`} has no price that ${endpoint} can bill; add one to the provider connection first`,
    undefined,
    { data },
  );
}

/** A connection whose apps are judged: its description is its built-in type's unless given (a custom provider's). */
export interface JudgedConnection {
  readonly slug: string;
  readonly type: string;
  readonly baseUrl: string | null;
  readonly description?: ProviderDescription;
  /** A built-in connection's Cloudflare AI Gateway setting: where apps' passthrough endpoints are read. */
  readonly cloudflareGateway?: object | null;
  /** A custom provider's endpoints, which apps' passthrough endpoints may not overlap. */
  readonly paths?: readonly PassthroughPath[];
}

/** What a connection is, as far as which calls it serves and at what price: before or after a save. */
export interface ConnectionState {
  readonly description: ProviderDescription;
  readonly baseUrl: string | null;
  readonly rates: CustomerRates | null;
}

/**
 * A connection is about to change, or to be created: each active app that
 * routes to it is judged by the same rule as an app save (`callGap`), at every
 * entry point (`reachableCalls`), Custom Endpoints and their fallbacks included. One
 * rule for every change that affects which calls it serves or their price:
 * its rates, its paths, a custom provider's API styles, its base URL.
 *
 * A call is judged when the change makes it reachable (it is not among the
 * calls `before` serves: a new connection's are all new), or when its model's
 * rate is new, changed or deleted. A call that was served before at an
 * unchanged rate is not judged again, so a save never starts failing on what
 * already worked.
 *
 * A Custom Endpoint fallback the new rates could no longer bill is judged too:
 * serving would leave it out of its chain without a word. This holds when the
 * connection is only the fallback: the API style comes from the primary's
 * own connection, read here as serving reads it. A proxy call or a
 * fallback model the change no longer lets through is not: serving refuses
 * it openly, so deleting a rate it needed still saves. A disabled app is
 * judged in full when it is turned on again.
 *
 * One more rule keeps what apps store valid: a provider endpoint an active
 * app names for this connection (its route's `provider_endpoints`, a Custom
 * Endpoint or a fallback) that the connection had before and would not have
 * after is refused, naming the apps. Its exact text is compared
 * (`compiled(…).has`), so renaming a path part, such as `{id}` to `{item}`,
 * is caught too, and so is a custom path that keeps its text but loses its
 * API style: it is then only a listed path, served without metering. A path
 * a Custom Endpoint or fallback names may not change its style either. An
 * endpoint the connection did not have before is not judged again, so a
 * change of rates alone never fails on one.
 */
export async function checkConnectionChange(
  db: D1Database,
  accountId: string,
  connection: { readonly slug: string; readonly type: string },
  before: ConnectionState | null,
  after: ConnectionState,
  apps: AccountApps = accountApps(db, accountId),
): Promise<void> {
  const was = before?.rates ?? {};
  const now = after.rates ?? {};
  const repriced = new Set(
    [...Object.keys(was), ...Object.keys(now)].filter((model) => Object.hasOwn(was, model) !== Object.hasOwn(now, model) || !sameJson(was[model], now[model])),
  );
  const view = (state: ConnectionState): ConnectionView => ({
    sources: priceSources({ type: connection.type, rates: state.rates }),
    description: state.description,
    baseUrl: state.baseUrl,
  });
  const only = (one: ConnectionView) => (slug: string) => (slug === connection.slug ? one : null);
  const next = view(after);
  const previous = before === null ? null : view(before);
  const had = before === null ? null : compiled(before.description);
  const has = compiled(after.description);
  /** Other connections' descriptions, by slug, read once for every app. */
  const primaries = new Map<string, ProviderDescription | null>();
  /** Each endpoint the change takes away, with the apps that name it. */
  const removed = new Map<string, Set<string>>();
  for (const app of await apps()) {
    if (app.status !== "active") continue;
    let config: AppCallConfig | null;
    try {
      config = storedCallConfig(storedRouting({ config_json: app.config_json } as AppRow));
    } catch {
      continue;
    }
    if (config === null) continue;
    if (had !== null) {
      for (const { endpoint, custom } of storedEndpoints(config, connection.slug)) {
        // Gone, or kept only as a listed path: a path that loses its API style is no longer the endpoint the app named.
        // A Custom Endpoint or fallback speaks one API style: another style on the same path cannot serve it.
        const lost =
          (had.has(endpoint) && !has.has(endpoint)) ||
          (had.declaration(endpoint) !== null && has.declaration(endpoint) === null) ||
          (custom && had.declaration(endpoint) !== null && had.declaration(endpoint)!.style !== has.declaration(endpoint)?.style);
        if (lost) removed.set(endpoint, (removed.get(endpoint) ?? new Set()).add(app.name));
      }
    }
    if (config.routing.all_providers !== true && !Object.hasOwn(config.routing.providers, connection.slug) && !Object.values(config.custom_endpoints ?? {}).some((customEndpoint) =>
      [customEndpoint.provider, ...(customEndpoint.fallback ?? []).map((one) => one.provider)].includes(connection.slug))) continue;
    config = withEveryConnection(config, [connection.slug]);
    // The primaries' descriptions, for the API style of a fallback on this connection.
    for (const customEndpoint of Object.values(config.custom_endpoints ?? {})) {
      const slug = customEndpoint.provider;
      if (slug === connection.slug || primaries.has(slug)) continue;
      const row = await db
        .prepare("SELECT type, rates_json, base_url, passthrough_json, cloudflare_gateway_json FROM provider_connection WHERE account_id = ? AND slug = ?")
        .bind(accountId, slug)
        .first<ConnectionRow>();
      primaries.set(slug, row === null ? null : rowDescription(row));
    }
    const describe = (state: ConnectionView) => (slug: string) => (slug === connection.slug ? state.description : (primaries.get(slug) ?? null));
    const served = previous === null ? new Set<string>() : new Set(reachableCalls(config, only(previous), describe(previous)).calls.map(callKey));
    for (const call of reachableCalls(config, only(next), describe(next)).calls) {
      if (served.has(callKey(call)) && !repriced.has(call.model)) continue;
      const gap = callGap(call);
      if (gap !== null) throw ratesRefused(call, app.name, connection.slug, gap);
    }
  }
  const [gone] = removed;
  if (gone !== undefined) {
    const [endpoint, names] = gone;
    const apps = [...names];
    throw new GatewayError(
      400,
      "invalid_request",
      `${endpoint} is used by ${apps.length === 1 ? "the app" : "the apps"} ${apps.join(", ")} on ${connection.slug}; remove it from ${apps.length === 1 ? "that app" : "those apps"} first`,
      undefined,
      { data: { slug: connection.slug, provider_endpoint: endpoint } },
    );
  }
}

/**
 * Every provider endpoint an app names for one connection: its route's list, and its Custom Endpoints' and
 * fallbacks' (`custom`).
 */
function storedEndpoints(config: AppCallConfig, slug: string): { endpoint: string; custom: boolean }[] {
  const named = (Object.hasOwn(config.routing.providers, slug) ? (config.routing.providers[slug]!.provider_endpoints ?? []) : []).map((endpoint) => ({ endpoint, custom: false }));
  for (const customEndpoint of Object.values(config.custom_endpoints ?? {})) {
    if (customEndpoint.provider === slug) named.push({ endpoint: customEndpoint.provider_endpoint, custom: true });
    for (const fallback of customEndpoint.fallback ?? []) {
      if (fallback.provider === slug && fallback.provider_endpoint !== undefined) named.push({ endpoint: fallback.provider_endpoint, custom: true });
    }
  }
  return named;
}

/**
 * A connection is about to be created, by the API or a hand-off: apps may
 * already route to its slug (one deleted and made again). Every call they
 * reach on it is judged with its rates, as no call there was judged before,
 * and every passthrough endpoint they list on it against its own endpoints.
 */
export async function checkNewConnection(
  db: D1Database,
  accountId: string,
  connection: JudgedConnection,
  rates: CustomerRates | null,
): Promise<void> {
  const description = connection.description ?? builtInProvider(connection.type);
  if (description === null) return;
  const apps = accountApps(db, accountId);
  await checkConnectionChange(db, accountId, connection, null, { description, baseUrl: connection.baseUrl, rates }, apps);
  const target: PassthroughTarget | null =
    connection.type !== CUSTOM_PROVIDER_TYPE
      ? { kind: "builtIn", description, baseUrl: connection.baseUrl, cloudflareGateway: connection.cloudflareGateway ?? null }
      : connection.baseUrl === null
        ? null
        : { kind: "custom", description, baseUrl: connection.baseUrl, paths: connection.paths ?? [] };
  if (target !== null) await checkAppsPassthrough(db, accountId, connection.slug, target, apps);
}

function ratesRefused(call: AppCall, app: string, slug: string, gap: Gap): GatewayError {
  const endpoint = providerEndpointOf(gap.declaration ?? call.declaration);
  const model = call.model;
  return new GatewayError(
    400,
    "pricing_not_configured",
    `pricing.${model}: the app ${app} routes ${model} to ${slug}, and ${
      gap.selectedMode
        ? `a Custom Endpoint selects the ${gap.mode} service mode, which this price lacks; give it a rate in that mode`
        : `${endpoint} could bill ${call.bill.price === null ? "no price of it" : "this price only partly"}; give it a rate for every way it answers${gap.measure === undefined ? "" : `, including ${gap.measure}`}`
    }`,
    undefined,
    { data: { model, slug, app, provider_endpoint: endpoint } },
  );
}

/** Each new or changed rewrite's target needs a price this account could bill it at (`rewriteTargetBillable`). */
async function checkRewrites(db: D1Database, accountId: string, targets: readonly (readonly [string, string])[]): Promise<void> {
  if (targets.length === 0) return;
  const { results } = await db
    .prepare("SELECT type, rates_json, base_url, passthrough_json, cloudflare_gateway_json FROM provider_connection WHERE account_id = ?")
    .bind(accountId)
    .all<ConnectionRow>();
  // Each connection's rates are read only if the search reaches it, so one
  // with unreadable rates cannot block a target the catalog alone allows.
  // Each is judged on what it serves: a custom provider's own endpoints too.
  const connections = results.map((row) => ({ sources: priceSources(row), declarations: rowDescription(row)?.endpoints ?? [] }));
  for (const [source, target] of targets) {
    if (!rewriteTargetBillable(target, connections, Object.keys(BUILT_IN_PROVIDERS))) {
      throw new GatewayError(
        400,
        "pricing_not_configured",
        `config.routing.model_rewrites.${source}: ${target} has no price; add one to a provider connection first`,
        undefined,
        { data: { model: target } },
      );
    }
  }
}

/**
 * A Custom Endpoint and each fallback, for their shape: the connection exists, its
 * type has a provider endpoint of the Custom Endpoint's API style a Custom Endpoint can use, the
 * output cap and parameters fit it, and any service mode the parameters name
 * exists. Their pricing, in the mode the parameters select, is judged with
 * every other call the app lets through (`judgeApp`), once, when the call is
 * new or changed.
 */
async function checkCustomEndpoint(
  slug: string,
  customEndpoint: CustomEndpoint,
  connectionRow: (slug: string) => Promise<ConnectionRow | null>,
): Promise<void> {
  const where = `config.custom_endpoints.${slug}`;
  // Each target's connection, loaded once, for the shape rules the console shares (`customEndpointShape`).
  const rows = new Map<string, ConnectionRow | null>();
  for (const provider of [customEndpoint.provider, ...(customEndpoint.fallback ?? []).map((fallback) => fallback.provider)]) {
    if (!rows.has(provider)) rows.set(provider, await connectionRow(provider));
  }
  const shape = customEndpointShape(customEndpoint, (provider) => {
    const row = rows.get(provider) ?? null;
    return row === null ? null : { type: row.type, description: rowDescription(row) };
  });
  if (!shape.ok) throw invalid(`${where}.${shape.path}: ${shape.message}`, { slug });
  // Saved as the canonical text each target resolved to: serving and pricing look the endpoint up exactly.
  for (const [index, target] of shape.targets.entries()) {
    if (target.named === undefined) continue;
    if (index === 0) customEndpoint.provider_endpoint = target.named;
    else customEndpoint.fallback![index - 1]!.provider_endpoint = target.named;
  }
  const { declared } = shape;
  for (const [index, target] of shape.targets.entries()) {
    const label = target.where === "" ? where : `${where}.${target.where}`;
    const connection = rows.get(target.provider)!;
    const description = target.connection.description!;
    const declaration = target.declaration;
    // The parameters are sent to every target, so each judges them as a
    // request would be judged: a background option, or an output field over
    // the Custom Endpoint's own cap, is refused now rather than on every call.
    if (customEndpoint.params !== undefined && declared.model.in !== "form") {
      const judged = attemptCopy(customEndpoint.params);
      try {
        refuseBackground(declaration, judged);
        applyOutputCap(declaration, judged, customEndpoint.max_output_tokens);
        // Models the parameters name besides the Custom Endpoint's own pass the save-time rule: only the Custom Endpoint's model,
        // with a price it can be billed at (`savedAlternativesProblem`).
        const named = savedAlternativesProblem(description, declaration, judged, target.model, priceSources(connection));
        if (named !== null) throw new GatewayError(400, "invalid_request", named);
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        throw invalid(`${where}.params: ${error.message}${index === 0 ? "" : ` (for ${label})`}`, { slug });
      }
    }
    // Naming a service mode in the parameters chooses it for every target, so
    // each must know it. Its price is judged with the target's call (`callGap`).
    if (customEndpoint.params !== undefined) {
      const mode = requestedServiceMode(description, declaration, connection.base_url, customEndpoint.params, target.model);
      if (mode.unknown !== undefined) {
        throw invalid(`${where}.params.${mode.unknown.field}: ${connection.type} has no service mode ${String(mode.unknown.value)}`, { slug });
      }
    }
  }
}

/** The app's id: its name made URL-safe, plus a random suffix, as v1. */
export function newAppId(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40) || "app";
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("");
  return `${base}-${random}`;
}

/** Where new app ids come from; a test replaces `next` to force a repeat. */
export const appIds = { next: newAppId };

/**
 * SQL true while the id bound at `placeholder` was never an app's: not a live
 * app, and not a deleted one (`retired_app_id`). An app id is never given out
 * twice, so rows that name an app by id alone (rollups, events, budget
 * totals, stored conversations) never mix two apps' history.
 */
export function appIdUnusedSql(placeholder: string): string {
  return `NOT EXISTS (SELECT 1 FROM app WHERE id = ${placeholder}) AND NOT EXISTS (SELECT 1 FROM retired_app_id WHERE id = ${placeholder})`;
}

/**
 * A new app id no app has ever had. A random suffix repeats about once in two
 * billion, so a few tries are plenty; the insert checks again
 * ({@link appIdUnusedSql}).
 */
export async function freshAppId(db: D1Database, name: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = appIds.next(name);
    if ((await db.prepare(`SELECT ${appIdUnusedSql("?1")} AS unused`).bind(id).first<{ unused: number }>())?.unused === 1) return id;
  }
  throw new GatewayError(409, "conflict", "The app could not be created; retry");
}

export async function appRow(db: D1Database, accountId: string, appId: string): Promise<AppRow> {
  const row = await db.prepare("SELECT * FROM app WHERE id = ? AND account_id = ?").bind(appId, accountId).first<AppRow>();
  if (row === null) throw new GatewayError(404, "app_not_found", "App is not registered");
  return row;
}

export async function listApps(c: AdminContext): Promise<Response> {
  const { results } = await c.env.DB.prepare("SELECT * FROM app WHERE account_id = ? ORDER BY created_at, id")
    .bind(c.get("actor").accountId)
    .all<AppRow>();
  return c.json({ apps: results.map(appView) } satisfies OperationResponse<"listApps">);
}

export async function getApp(c: AdminContext): Promise<Response> {
  const row = await appRow(c.env.DB, c.get("actor").accountId, c.req.param("app")!);
  return c.json({ app: appView(row) } satisfies OperationResponse<"getApp">);
}

/**
 * A new key's insert. It writes only when `guard` holds (a plan ceiling), and
 * with `afterApp`, only when the app exists, so the first key of a new app is
 * never written without its app.
 */
export async function createKey(
  db: D1Database,
  appId: string,
  name: string,
  now: number,
  afterApp = false,
  guard: { condition: string; binds: readonly unknown[] } = { condition: "1", binds: [] },
) {
  const generated = await generateApiKey();
  const exists = afterApp ? " AND EXISTS (SELECT 1 FROM app WHERE id = ?)" : "";
  const statement = db
    .prepare(
      `INSERT INTO app_key (id, app_id, name, key_hash, key_prefix, status, created_at)
       SELECT ?, ?, ?, ?, ?, 'active', ? WHERE ${guard.condition}${exists}`,
    )
    .bind(generated.id, appId, name, generated.keyHash, generated.keyPrefix, now, ...guard.binds, ...(afterApp ? [appId] : []));
  return {
    statement,
    created: { id: generated.id, name, key: generated.key, key_prefix: generated.keyPrefix, created_at: iso(now) },
  };
}

/**
 * An app's Keys page in the console, where a person makes its keys in the
 * browser while split keys are on (plan step 8j). It names the app's account,
 * so the console opens it there for a member of several accounts. Null where
 * no console address is set.
 */
export function keysPage(env: Env, accountId: string, appId: string): string | null {
  const origin = consoleOrigin(env);
  return origin === null ? null : `${origin}/apps/${encodeURIComponent(appId)}/keys?account_id=${encodeURIComponent(accountId)}`;
}

export async function createApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const body = await parseBody(c, AppCreateRequestSchema);
  const config = await checkAppConfig(c.env.DB, actor.accountId, body.config);
  await checkConversations(c.env, actor.accountId, config, null);
  await checkAgents(c.env, actor.accountId, config, null);
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "app");
  // The first key is not counted against the key ceiling, as v1, except when
  // the plan allows no keys at all: such a plan allows only App Attest apps.
  if (config.authentication.type === "api_key" && (await planCeiling(c.env, actor.accountId, "appKey")) === 0) {
    throw new GatewayError(409, "billing_plan_limit_reached", "This plan allows at most 0 active keys per app", undefined, {
      data: { limit: 0, used: 0 },
    });
  }
  // With split keys on, the server makes no key (plan step 8j). Only a create that asks for no first key
  // (the console, which makes keys in the browser) goes on; an older client is told to use the console.
  // While the account moves to split keys, the console asks for no first key too, so the key it makes has
  // its keyslot from the start; a create that does not ask gets a server-made key, as before the move.
  let firstKey = config.authentication.type === "api_key";
  if (firstKey) {
    const mode = await appKeyMode(c.env, actor.accountId);
    if (mode !== "off" && body.without_first_key === true) firstKey = false;
    else if (mode === "on") throw serverKeyRefused("first_key");
  }
  const now = Date.now();
  const id = await freshAppId(c.env.DB, body.name);
  // With a first key, the app is written only while split keys are not on, so Finish can't land between.
  const serverKey = firstKey ? serverKeyWrite(actor.accountId) : { condition: "1", binds: [] };
  const insert = c.env.DB.prepare(
    `INSERT INTO app (id, account_id, name, config_json, revision, status, created_at, updated_at)
     SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${cap.condition} AND ${serverKey.condition} AND NOT EXISTS (SELECT 1 FROM retired_app_id WHERE id = ?)`,
  ).bind(id, actor.accountId, body.name, JSON.stringify(config), body.status ?? "active", now, now, ...cap.binds, ...serverKey.binds, id);
  // An app-key app gets its first key, shown once, as v1. Written only if the app was.
  const key = firstKey ? await createKey(c.env.DB, id, "Initial key", now, true) : null;
  const [written] = await c.env.DB.batch(key === null ? [insert] : [insert, key.statement]);
  if (written?.meta.changes !== 1) {
    if (firstKey && (await appKeyMode(c.env, actor.accountId)) === "on") throw serverKeyRefused("first_key");
    await cap.assertNotReached();
    throw new GatewayError(409, "conflict", "The app could not be created; retry");
  }
  const row = await appRow(c.env.DB, actor.accountId, id);
  // An app-key app made with no key: where a person makes it.
  const makeKeyAt = key === null && config.authentication.type === "api_key" ? keysPage(c.env, actor.accountId, id) : null;
  return c.json(
    { app: appView(row), api_key: key?.created ?? null, ...(makeKeyAt === null ? {} : { make_key_at: makeKeyAt }) } satisfies OperationResponse<"createApp">,
    201,
  );
}

/** A stored configuration, or null where this version cannot read it: only to tell what a save turns on. */
function storedConfig(row: AppRow): AppConfig | null {
  try {
    return parseStoredConfig(JSON.parse(row.config_json));
  } catch {
    return null;
  }
}

/** The routing a stored configuration has, by slug, read loosely: it was valid when saved. */
function storedRouting(row: AppRow): StoredEntries {
  const config = JSON.parse(row.config_json) as {
    routing?: { all_providers?: unknown; providers?: Record<string, unknown>; model_rewrites?: Record<string, unknown> };
    custom_endpoints?: Record<string, unknown>;
  };
  return {
    allProviders: config.routing?.all_providers === true,
    providers: config.routing?.providers ?? {},
    customEndpoints: config.custom_endpoints ?? {},
    rewrites: config.routing?.model_rewrites ?? {},
  };
}

/**
 * What a save of `current` is judged against: its stored routing, for what
 * changed (`stored`) and for which calls are priced (`priced`). A disabled
 * app serves nothing, so turning it on prices every call, as creating it
 * would; its unchanged entries keep what they were allowed, as any save's do.
 */
function judgedAgainst(current: AppRow, status: "active" | "disabled" | undefined): { readonly stored: StoredEntries; readonly priced: StoredEntries } {
  const stored = storedRouting(current);
  return { stored, priced: current.status !== "active" && (status ?? current.status) === "active" ? NOTHING_STORED : stored };
}


/**
 * Saves a whole app over a stored one, as `PUT` and `PATCH` both do: the
 * config is checked as an update, and the write needs the revision it was
 * read at.
 */
async function saveApp(
  c: AdminContext,
  current: AppRow,
  revision: number | undefined,
  body: { name: string; config: unknown; status?: "active" | "disabled" | undefined },
): Promise<Response> {
  const actor = c.get("actor");
  if (revision === undefined) {
    throw new GatewayError(400, "app_revision_required", "Send the revision the app was read at");
  }
  const against = judgedAgainst(current, body.status);
  const config = await checkAppConfig(c.env.DB, actor.accountId, body.config, against.stored, against.priced);
  await checkConversations(c.env, actor.accountId, config, storedConfig(current));
  await checkAgents(c.env, actor.accountId, config, storedConfig(current));
  const result = await c.env.DB.prepare(
    `UPDATE app SET name = ?, config_json = ?, status = COALESCE(?, status), revision = revision + 1, updated_at = ?
     WHERE id = ? AND account_id = ? AND revision = ?`,
  )
    .bind(body.name, JSON.stringify(config), body.status ?? null, Date.now(), current.id, actor.accountId, revision)
    .run();
  if (result.meta.changes === 0) {
    throw new GatewayError(409, "app_revision_conflict", "The app changed since it was read; read it again and retry");
  }
  invalidateApp(current.id);
  const row = await appRow(c.env.DB, actor.accountId, current.id);
  return c.json({ app: appView(row) } satisfies OperationResponse<"updateApp">);
}

export async function updateApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const body = await parseBody(c, AppUpdateRequestSchema);
  const current = await appRow(c.env.DB, actor.accountId, c.req.param("app")!);
  return saveApp(c, current, body.revision, body);
}

/**
 * Applies the operations to the app as `getApp` answers it, then saves the
 * result exactly as `PUT` would. Nothing is written unless every operation
 * applies and the result is accepted.
 */
export async function patchApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const body = await parseBody(c, AppPatchRequestSchema);
  const current = await appRow(c.env.DB, actor.accountId, c.req.param("app")!);
  // A stale patch is a conflict, even when the edit it missed removed the path it names.
  if (body.revision === undefined) {
    throw new GatewayError(400, "app_revision_required", "Send the revision the app was read at");
  }
  if (body.revision !== current.revision) {
    throw new GatewayError(409, "app_revision_conflict", "The app changed since it was read; read it again and retry");
  }
  const view = appView(current);
  const patched = applyAppPatch({ name: view.name, status: view.status, config: view.config }, body.operations);
  const parsed = AppValidateRequestSchema.safeParse(patched);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.map(String).join(".")}: `;
    throw invalid(`${where}${issue?.message ?? "The patched app is invalid"}`);
  }
  return saveApp(c, current, body.revision, parsed.data);
}

/** Judges an edit of an app as an update would, without saving it. Needs only the read grant. */
export async function validateApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const body = await parseBody(c, AppValidateRequestSchema);
  const current = await appRow(c.env.DB, actor.accountId, c.req.param("app")!);
  const against = judgedAgainst(current, body.status);
  const config = await checkAppConfig(c.env.DB, actor.accountId, body.config, against.stored, against.priced);
  // Judged as an update would be: storage needs the bucket and a plan that includes it.
  await checkConversations(c.env, actor.accountId, config, storedConfig(current));
  await checkAgents(c.env, actor.accountId, config, storedConfig(current));
  return c.json({ valid: true, app_id: current.id } satisfies OperationResponse<"validateApp">);
}

/** Judges a new app's config as a create would, without saving it. Needs only the read grant. */
export async function validateAppDraft(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const body = await parseBody(c, AppValidateRequestSchema);
  const config = await checkAppConfig(c.env.DB, actor.accountId, body.config);
  // Judged as a create would be.
  await checkConversations(c.env, actor.accountId, config, null);
  await checkAgents(c.env, actor.accountId, config, null);
  return c.json({ valid: true } satisfies OperationResponse<"validateAppDraft">);
}

/** What a check cannot establish, said in every answer, as v1. */
export const APP_CHECK_LIMITATIONS = [
  "No provider request was sent.",
  "App Attest on a real device, issuer sign-in, subscription checks and the provider keys themselves were not tried.",
] as const;

/**
 * Whether a stored app could serve a request, as far as its settings say.
 * The stored config is judged as an update would be, so one that would now be
 * refused answers 400 with the reason.
 */
export async function checkApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const row = await appRow(c.env.DB, actor.accountId, c.req.param("app")!);
  let stored: unknown;
  try {
    stored = JSON.parse(row.config_json);
  } catch {
    throw invalid("The stored config is not JSON");
  }
  const config = await checkAppConfig(c.env.DB, actor.accountId, stored, storedRouting(row));
  // Every connection a request can reach: the routing's, then each Custom Endpoint's and
  // its fallbacks', which serve without a routing entry. Each once, in that order.
  const slugs = [
    ...new Set([
      ...(config.routing.all_providers === true ? await accountSlugs(c.env.DB, actor.accountId) : []),
      ...Object.keys(config.routing.providers),
      ...Object.values(config.custom_endpoints ?? {}).flatMap((customEndpoint) => [customEndpoint.provider, ...(customEndpoint.fallback ?? []).map((one) => one.provider)]),
    ]),
  ];
  const providers: { id: string | null; slug: string; status: "active" | "disabled" | "missing" }[] = [];
  for (const slug of slugs) {
    const connection = await c.env.DB.prepare("SELECT id, status FROM provider_connection WHERE account_id = ? AND slug = ?")
      .bind(actor.accountId, slug)
      .first<{ id: string; status: "active" | "disabled" }>();
    providers.push(connection === null ? { id: null, slug, status: "missing" } : { id: connection.id, slug, status: connection.status });
  }
  const statusOf = (slug: string) => providers.find((provider) => provider.slug === slug)?.status ?? "missing";
  // A route serves through its own connection. A Custom Endpoint serves through its
  // first connection, or through its fallbacks while that one is turned off;
  // a first connection that is gone refuses the Custom Endpoint outright.
  const servable =
    (config.routing.all_providers === true && providers.some((provider) => provider.status === "active")) ||
    Object.keys(config.routing.providers).some((slug) => statusOf(slug) === "active") ||
    Object.values(config.custom_endpoints ?? {}).some((customEndpoint) => {
      const first = statusOf(customEndpoint.provider);
      if (first === "active") return true;
      return first === "disabled" && (customEndpoint.fallback ?? []).some((one) => statusOf(one.provider) === "active");
    });
  return c.json({
    app_id: row.id,
    status: row.status,
    providers,
    ready: row.status === "active" && servable,
    limitations: [...APP_CHECK_LIMITATIONS],
  } satisfies OperationResponse<"checkApp">);
}

export async function deleteApp(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const appId = c.req.param("app")!;
  if (c.req.query("confirm") !== appId) {
    throw invalid("Pass ?confirm=<app-id> to delete an app");
  }
  await appRow(c.env.DB, actor.accountId, appId);
  // The ledger keeps its history; everything that lets the app sign in goes.
  // Its sign-in and refusal diagnostics age out with their 90-day retention.
  // Its id is retired, never given to another app (`freshAppId`), so nothing
  // recorded under it ever reads as a later app's.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO retired_app_id (id, retired_at)
       SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM app WHERE id = ?1 AND account_id = ?3)
       ON CONFLICT (id) DO NOTHING`,
    ).bind(appId, Date.now(), actor.accountId),
    // Split keys (plan step 8j): the keys' and iOS shares' keyslots go with them.
    c.env.DB.prepare("DELETE FROM key_slot WHERE credential_kind = 'api_key' AND credential_id IN (SELECT id FROM app_key WHERE app_id = ?)").bind(appId),
    c.env.DB.prepare("DELETE FROM key_slot WHERE credential_kind = 'ios_share' AND credential_id IN (SELECT id FROM app_key_share WHERE app_id = ?)").bind(appId),
    c.env.DB.prepare("DELETE FROM app_key WHERE app_id = ?").bind(appId),
    c.env.DB.prepare("DELETE FROM app_key_share WHERE app_id = ?").bind(appId),
    c.env.DB.prepare("DELETE FROM app_attest_key WHERE app_id = ?").bind(appId),
    c.env.DB.prepare("DELETE FROM app_auth_challenge WHERE app_id = ?").bind(appId),
    c.env.DB.prepare("DELETE FROM app_end_user WHERE app_id = ?").bind(appId),
    c.env.DB.prepare("DELETE FROM app WHERE id = ? AND account_id = ?").bind(appId, actor.accountId),
  ]);
  invalidateApp(appId);
  return c.json({ deleted: true, app_id: appId } satisfies OperationResponse<"deleteApp">);
}
