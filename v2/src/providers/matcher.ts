/**
 * Matches a request to a listed path or a declared provider endpoint. Closed
 * by default: anything else is refused. `./provider-endpoint.ts` wraps it, and
 * is the only place that builds an endpoint's text.
 *
 * The order is fixed (plan sections 4.1 and 4.5):
 *
 * 1. Normalize the path. A path that could mean something else upstream is
 *    refused.
 * 2. Listed paths: the connection's own (a custom provider's) and the app's
 *    own passthrough list, ranked together. They come before declared
 *    endpoints, so a release that declares an endpoint for a listed path
 *    never switches it on its own: the customer makes that switch (plan
 *    section 4.5). Saving refuses a listing a declared endpoint serves
 *    (`overlappingDeclaration`), so the two never meet. Of the listed paths
 *    that match, the most specific serves (`moreSpecific`), so the order they
 *    are listed in never decides.
 * 3. Declared endpoints, in the order the provider lists them.
 * 4. Everything else is refused.
 *
 * A WebSocket endpoint's method is `WS`: a request matches it only when it
 * asks for a WebSocket (`../relay/start-session.ts`), never as a plain `GET`.
 *
 * There are no refused paths: a customer may list any path of a built-in
 * provider, admin paths included (plan section 4.5, owner, 2026-11-21).
 * Which endpoints an app allows is decided after this, by the app's settings.
 */
import type { EndpointMethod, FieldSetting, HttpMethod, ProviderEndpointDeclaration, ProviderDescription, SuggestedPath } from "./operation.ts";
import {
  fillTemplate,
  joinSegments,
  matchTemplate,
  normalizePath,
  parseTemplate,
  TemplateError,
  type ClosedLists,
  type Parts,
  type PathRefusal,
  type Template,
  type TemplateSegment,
} from "./path.ts";

/** A path a customer listed for passthrough (plan section 4.5). */
export interface PassthroughPath {
  readonly method: HttpMethod;
  /** A template with `{name}` parts only. A part never spans a `/`. */
  readonly path: string;
  /** A custom provider's flat price per request, in nano-dollars. Without it, the charge is `not_priced`. */
  readonly priceNano?: number;
  /**
   * On a custom provider only: the built-in API style the path speaks
   * (`./custom.ts`). The path is then a declared endpoint of that style,
   * metered by its usage reader at the connection's rates, not a listed path.
   */
  readonly style?: string;
  /**
   * Request fields the gateway sets on every request to the path, over what
   * the app sent (plan section 4.5, "Safe defaults"). Never written when empty.
   */
  readonly setFields?: readonly FieldSetting[];
  /**
   * On a custom provider only: the path is a live WebSocket session (plan D4, D10), relayed as it is
   * and billed by its connection time at `perMinuteNano`. Never served as an HTTP passthrough path.
   */
  readonly websocket?: true;
  /** A WebSocket path's price per minute of connection, in nano-dollars. Always set on one. */
  readonly perMinuteNano?: number;
}

/** Where the request goes: a key of the provider's `hosts`, and the encoded path. */
export interface UpstreamTarget {
  readonly host: string;
  readonly path: string;
}

/** Whose list a listed path is on: the connection's (a custom provider's), or the app's own passthrough list. */
export type ListingOwner = "connection" | "app";

/** The method a listed path is matched with: `WS` for a WebSocket path, else its own. */
export function listingMethod(listed: PassthroughPath): EndpointMethod {
  return listed.websocket === true ? "WS" : listed.method;
}

/**
 * The method two endpoints are compared with when judging an overlap: `WS` as `GET`, as a
 * WebSocket starts with a `GET` upstream. So a plain `GET` listing can never shadow a declared
 * WebSocket endpoint, nor a listed WebSocket a declared one.
 */
function overlapMethod(method: EndpointMethod): HttpMethod {
  return method === "WS" ? "GET" : method;
}

export type MatchResult =
  | {
      readonly kind: "declared";
      readonly declaration: ProviderEndpointDeclaration;
      readonly parts: Parts;
      readonly upstream: UpstreamTarget;
    }
  | {
      readonly kind: "listed";
      readonly listed: PassthroughPath;
      readonly owner: ListingOwner;
      readonly parts: Parts;
      readonly upstream: UpstreamTarget;
      /**
       * Whether this request is a live-session token mint the provider names
       * (plan D4), judged on the path the provider reads, whatever template
       * the listing used. It decides the cache rules only; suggested defaults
       * stay with exact listings (`suggestionFor`, when saved).
       */
      readonly liveTokenMint: boolean;
    }
  | { readonly kind: "refused"; readonly reason: "bad_path"; readonly detail: PathRefusal }
  | { readonly kind: "refused"; readonly reason: "not_declared" };

interface CompiledDeclaration {
  readonly declaration: ProviderEndpointDeclaration;
  readonly template: Template;
  readonly upstream: Template | null;
  readonly host: string;
  /**
   * Each `{name...}` part's list: a fixed one, or `any` for the priced
   * models, which are judged after routing, where the request is admitted
   * (`resolveCall`, `../pricing/billability.ts`).
   */
  readonly closedLists: ClosedLists;
}

export interface CompiledPassthrough {
  readonly listed: PassthroughPath;
  readonly template: Template;
}

/** A compiled listed path, and whose list it is on: what a request is matched against. */
export interface OwnedListing extends CompiledPassthrough {
  readonly owner: ListingOwner;
}

export class ProviderDescriptionError extends Error {
  constructor(provider: string, problem: string) {
    super(`Provider "${provider}": ${problem}`);
    this.name = "ProviderDescriptionError";
  }
}

/**
 * Checks a customer's passthrough list. Called when the list is saved, so a
 * bad template is refused then, not on a live request.
 */
export function compilePassthrough(paths: readonly PassthroughPath[]): readonly CompiledPassthrough[] {
  return paths.map((listed) => {
    for (const price of [listed.priceNano, listed.perMinuteNano]) {
      if (price !== undefined && !(Number.isSafeInteger(price) && price >= 0)) {
        throw new TemplateError(listed.path, "price must be a whole number of nano-dollars, 0 or more");
      }
    }
    // Only characters a path segment may hold as they are: a literal is
    // compared with the decoded request, so an encoded one could never match.
    if (!LISTED_PATH.test(listed.path)) {
      throw new TemplateError(listed.path, "may hold only letters, digits, parts in braces and - . _ ~ : @ ! $ & ' ( ) + , ; = /");
    }
    // A plain path is forwarded as the client sent it, so its part names are only labels. A custom provider's
    // API-style path becomes a declared endpoint (`../providers/custom.ts`), whose parts are read by name: each is named once.
    return { listed, template: parseTemplate(listed.path, { labels: listed.style === undefined }) };
  });
}

/** The characters a listed path may hold: RFC 3986 `pchar` without `%` and `*`, plus `/`, `{` and `}`. */
const LISTED_PATH = /^[A-Za-z0-9\-._~:@!$&'()+,;=/{}]+$/u;

/** One segment of a listed path, or of a declaration's path outside its `{name...}` part. */
type SegmentPattern = Extract<TemplateSegment, { kind: "literal" } | { kind: "part" }>;

/** Whether some one segment matches both patterns, as `matchTemplate` compares them: exactly. */
function segmentsMeet(a: SegmentPattern, b: SegmentPattern): boolean {
  if (a.kind === "literal" && b.kind === "literal") return a.value === b.value;
  if (a.kind === "literal") return literalFits(a.value, b as Extract<TemplateSegment, { kind: "part" }>);
  if (b.kind === "literal") return literalFits(b.value, a);
  // Two parts meet when one prefix starts the other and one suffix ends the
  // other: a value long enough then fills both, each part non-empty.
  const prefixes = a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix);
  const suffixes = a.suffix.endsWith(b.suffix) || b.suffix.endsWith(a.suffix);
  return prefixes && suffixes;
}

function literalFits(value: string, part: Extract<TemplateSegment, { kind: "part" }>): boolean {
  return value.length > part.prefix.length + part.suffix.length && value.startsWith(part.prefix) && value.endsWith(part.suffix);
}

/**
 * How a connection's requests reach its provider, as far as their paths go
 * (`upstreamRoute`). Declared declarations are written as the provider reads
 * its paths, so whether a listing could take a declaration's requests is
 * judged on the upstream target both reach (`upstreamTargets`).
 */
export interface UpstreamRoute {
  /** The path of the connection's base URL, in segments, put before every path to the main host. Null without one. */
  readonly basePath: readonly string[] | null;
  /**
   * Through Cloudflare AI Gateway: the path Cloudflare's name for the
   * provider stands for (`stripPathPrefix`, OpenAI's `v1`), in segments. A
   * path that starts with it is sent without it, and the provider reads it
   * back on; any other path is read with it added. Null when direct.
   */
  readonly cloudflarePrefix: readonly string[] | null;
  /**
   * The host a passthrough request reaches, when the base URL is exactly one of the provider's own hosts:
   * its key. Declared declarations then keep their own hosts, but passthrough goes to the base URL
   * (`directOrigin`). Left out: the main host.
   */
  readonly passthroughHost?: string;
}

/** The provider's own hosts, with no base URL or Cloudflare. */
export const DIRECT_ROUTE: UpstreamRoute = { basePath: null, cloudflarePrefix: null };

const pathSegments = (pathname: string): string[] =>
  pathname.split("/").filter((piece) => piece !== "").map((piece) => {
    try {
      return decodeURIComponent(piece);
    } catch {
      return piece;
    }
  });

/**
 * A connection's route, as `upstreamRequest` (`./route.ts`) sends it:
 * through Cloudflare AI Gateway when it has that setting, else to its base
 * URL when it has one, else to the provider's hosts.
 */
export function upstreamRoute(
  description: ProviderDescription,
  connection: { readonly baseUrl: string | null; readonly cloudflareGateway: object | null },
): UpstreamRoute {
  if (connection.cloudflareGateway !== null) {
    const prefix = (description.cloudflareGateway?.stripPathPrefix ?? "").split("/").filter((piece) => piece !== "");
    return { basePath: null, cloudflarePrefix: prefix };
  }
  if (connection.baseUrl !== null) {
    let pathname = "/";
    try {
      pathname = new URL(connection.baseUrl).pathname;
    } catch {
      // A stored base URL passed the origin guard; one that does not read sends nothing anyway.
    }
    const declared = Object.entries(description.hosts).find(([, host]) => sameHref(`https://${host}/`, connection.baseUrl!))?.[0];
    return { basePath: pathSegments(pathname), cloudflarePrefix: null, ...(declared !== undefined && declared !== "main" ? { passthroughHost: declared } : {}) };
  }
  return DIRECT_ROUTE;
}

/** Whether two URLs read as the same address. False when either does not read. */
function sameHref(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** Where a path sent on a host reaches: the host, and each path the provider may read it as. */
export interface UpstreamTargets {
  /** A key of the provider's `hosts`. The main host stands for the base URL or Cloudflare too. */
  readonly host: string;
  readonly paths: readonly (readonly TemplateSegment[])[];
}

const literal = (value: string): TemplateSegment => ({ kind: "literal", value });

/**
 * The upstream targets of `path` (decoded request segments as literals, or a
 * template) sent to `hostKey` on `route`, written as the provider reads its
 * paths. The one place this is worked out; saving uses it.
 *
 * - Direct: the path itself.
 * - A base URL (main host only): its path, then the request's. Where the base
 *   URL mounts the provider is not known, so each way of reading it is a
 *   target: the whole base path, then without its first segment, and so on.
 * - Cloudflare AI Gateway (main host only): Cloudflare's provider name adds
 *   back its prefix (`cloudflarePrefix`) to a path that does not start
 *   with it.
 *
 * Null for a host Cloudflare does not serve: nothing is sent there.
 */
export function upstreamTargets(route: UpstreamRoute, hostKey: string, path: readonly TemplateSegment[]): UpstreamTargets | null {
  if (hostKey !== "main") return route.cloudflarePrefix !== null ? null : { host: hostKey, paths: [path] };
  const prefix = route.cloudflarePrefix;
  if (prefix !== null) {
    if (prefix.length === 0) return { host: "main", paths: [path] };
    const added = [...prefix.map(literal), ...path];
    const head = path.slice(0, prefix.length);
    const starts = head.length === prefix.length && head.every((segment, index) => segment.kind === "literal" && segment.value === prefix[index]);
    if (starts) return { host: "main", paths: [path] };
    // A `{name}` part where the prefix would be cannot be listed (the named-part rule), and no declared
    // declaration starts with one, so a path either starts with the prefix or does not.
    return { host: "main", paths: [added] };
  }
  const base = route.basePath;
  if (base === null) return { host: "main", paths: [path] };
  const paths: (readonly TemplateSegment[])[] = base.map((_, from) => [...base.slice(from).map(literal), ...path]);
  paths.push(path);
  return { host: "main", paths };
}

/**
 * Every path the provider may read for a path sent on `route`: the base URL's
 * path joined in front, and the Cloudflare setting's prefix (`upstreamTargets`).
 * The one place that decides which known path, such as a live-token mint, a
 * request or listing is; saving and serving both use it.
 */
function providerReads(route: UpstreamRoute, path: readonly TemplateSegment[]): readonly (readonly TemplateSegment[])[] {
  // On the main host there is always a target (`upstreamTargets`).
  return upstreamTargets(route, "main", path)!.paths;
}

export interface MatchContext {
  /** The listed paths a request may reach, the connection's and the app's, with their owners. */
  readonly listings?: readonly OwnedListing[];
  /** The connection's route (`upstreamRoute`): which provider path a listing reaches, for its suggestion. */
  readonly route?: UpstreamRoute;
}

export class ProviderMatcher {
  readonly provider: ProviderDescription;
  private readonly declarations: readonly CompiledDeclaration[];
  /** The provider's suggested paths (`SuggestedPath`), by listing shape (`listingShape`). */
  private readonly suggested: ReadonlyMap<string, SuggestedPath>;
  /** The provider's live-session token mints, compiled, for judging a request's path (`isLiveTokenMint`). */
  private readonly mints: readonly { readonly method: string; readonly template: Template }[];

  /**
   * Compiles every template once. Throws on a broken description, so a test
   * that builds every provider's matcher catches it before deploy.
   */
  constructor(provider: ProviderDescription) {
    this.provider = provider;
    this.suggested = new Map((provider.suggestedPaths ?? []).map((entry) => [listingShape(entry.method, parseTemplate(entry.path)), entry]));
    this.mints = (provider.suggestedPaths ?? []).filter((entry) => entry.liveToken === true).map((entry) => ({ method: entry.method, template: parseTemplate(entry.path) }));
    this.declarations = provider.endpoints.map((declaration) => {
      // Names it in a message only: `./provider-endpoint.ts` builds an endpoint's text.
      const text = `${declaration.match.method} ${declaration.match.path}`;
      if ((declaration.match.method === "WS") !== (declaration.transport === "websocket")) {
        throw new ProviderDescriptionError(provider.type, `${text}: a WebSocket endpoint's method is WS, and only a WebSocket endpoint's is`);
      }
      const template = parseTemplate(declaration.match.path, { multi: true });
      const partNames = new Set(
        template.segments.flatMap((segment) =>
          segment.kind === "part" || segment.kind === "multi" ? [segment.name] : [],
        ),
      );
      const upstream =
        declaration.upstream?.path === undefined ? null : parseTemplate(declaration.upstream.path, { multi: true });
      for (const segment of upstream?.segments ?? []) {
        if ((segment.kind === "part" || segment.kind === "multi") && !partNames.has(segment.name)) {
          throw new ProviderDescriptionError(provider.type, `${text} sends {${segment.name}} upstream, but its path has no such part`);
        }
      }
      const hostKey = declaration.upstream?.host ?? "main";
      const host = provider.hosts[hostKey];
      if (host === undefined) {
        throw new ProviderDescriptionError(provider.type, `${text} names unknown host "${hostKey}"`);
      }
      if (declaration.model.in === "path" && !partNames.has(declaration.model.part)) {
        throw new ProviderDescriptionError(provider.type, `${text} reads its model from {${declaration.model.part}}, which its path does not have`);
      }
      const closedLists: Record<string, ReadonlySet<string> | "any"> = {};
      for (const segment of template.segments) {
        if (segment.kind !== "multi") continue;
        const list = declaration.multiSegment?.[segment.name];
        if (list === undefined) {
          throw new ProviderDescriptionError(provider.type, `${text} has no closed list for {${segment.name}...}`);
        }
        closedLists[segment.name] = list === "priced_models" ? "any" : new Set(list);
      }
      return { declaration, template, upstream, host: hostKey, closedLists };
    });
  }

  match(method: EndpointMethod, rawPath: string, context: MatchContext = {}): MatchResult {
    const normalized = normalizePath(rawPath);
    if (!normalized.ok) return { kind: "refused", reason: "bad_path", detail: normalized.reason };
    const { segments } = normalized;

    // Of the listed paths that match, the most specific serves: the order they are listed in never decides.
    let best: { readonly listed: OwnedListing; readonly parts: Parts } | null = null;
    for (const listed of context.listings ?? []) {
      if (listingMethod(listed.listed) !== method) continue;
      const parts = matchTemplate(listed.template, segments);
      if (parts === null) continue;
      if (best === null || moreSpecific(listed.template, best.listed.template)) best = { listed, parts };
    }
    if (best !== null) {
      return {
        kind: "listed",
        listed: best.listed.listed,
        owner: best.listed.owner,
        parts: best.parts,
        upstream: { host: "main", path: joinSegments(segments) },
        liveTokenMint: method !== "WS" && this.isLiveTokenMint(method, segments, context.route),
      };
    }

    for (const compiled of this.declarations) {
      if (compiled.declaration.match.method !== method) continue;
      const parts = matchTemplate(compiled.template, segments, { closedLists: compiled.closedLists });
      if (parts === null) continue;
      const path = compiled.upstream === null ? joinSegments(segments) : fillTemplate(compiled.upstream, parts);
      if (path === null) return { kind: "refused", reason: "bad_path", detail: "dot_segment" };
      return { kind: "declared", declaration: compiled.declaration, parts, upstream: { host: compiled.host, path } };
    }

    return { kind: "refused", reason: "not_declared" };
  }

  /**
   * The provider's suggested path a listing is (`SuggestedPath`): the same
   * method and the same requests, as the provider reads the path. Null for
   * none. Judged on every path the provider may read for the listing
   * (`providerReads`), so through OpenAI's Cloudflare endpoint
   * `realtime/client_secrets` is the same mint as
   * `v1/realtime/client_secrets`, and on a proxy whose base URL has a path
   * that path counts too.
   */
  suggestionFor(listed: CompiledPassthrough, route: UpstreamRoute = DIRECT_ROUTE): SuggestedPath | null {
    for (const segments of providerReads(route, listed.template.segments)) {
      const found = this.suggested.get(listingShape(listed.listed.method, { source: "", segments }));
      if (found !== undefined) return found;
    }
    return null;
  }

  /**
   * Whether a request is one of the provider's live-session token mints,
   * judged on every path the provider may read for it (`providerReads`),
   * so a listing such as `v1/realtime/{resource}` serving
   * `v1/realtime/client_secrets` still gets the mint's cache rules, and so
   * does `get-signed-url` behind a base URL ending in
   * `v1/convai/conversation/`.
   */
  isLiveTokenMint(method: string, segments: readonly string[], route: UpstreamRoute = DIRECT_ROUTE): boolean {
    if (this.mints.length === 0) return false;
    return providerReads(route, segments.map(literal)).some((read) => {
      const path = read.map((segment) => (segment.kind === "literal" ? segment.value : ""));
      return this.mints.some((mint) => mint.method === method && matchTemplate(mint.template, path) !== null);
    });
  }

  /**
   * The first declared endpoint, of the listing's method, whose requests a
   * listed path could also take on `route`, or null. Listed paths are matched
   * before declared endpoints (plan section 4.5), so any overlap would let a
   * listing take a declared endpoint's requests unmetered: saving refuses
   * it. They overlap when some gateway path matches both, or when some path
   * the provider reads matches both upstream targets (`upstreamTargets`): a
   * listing's, and the declaration's upstream path on its host. A `{name...}`
   * part with a closed list overlaps only through a value on that list; the
   * priced-models list through any value. `WS` compares as `GET` (`overlapMethod`).
   */
  overlappingDeclaration(listed: CompiledPassthrough, route: UpstreamRoute = DIRECT_ROUTE): ProviderEndpointDeclaration | null {
    return this.overlappingDeclarations(listed, route)[0] ?? null;
  }

  /** Every declared endpoint a listed path could also take on `route`, in declared order (`overlappingDeclaration`). */
  overlappingDeclarations(listed: CompiledPassthrough, route: UpstreamRoute = DIRECT_ROUTE): readonly ProviderEndpointDeclaration[] {
    const mine = listed.template.segments as readonly SegmentPattern[];
    // A base URL that is one of the provider's own hosts takes passthrough there, as `directOrigin` sends it.
    const sent = upstreamTargets(route, route.passthroughHost ?? "main", mine);
    const found: ProviderEndpointDeclaration[] = [];
    const method = overlapMethod(listingMethod(listed.listed));
    for (const compiled of this.declarations) {
      if (overlapMethod(compiled.declaration.match.method) !== method) continue;
      if (templatesMeet(mine, compiled.template.segments, compiled.closedLists)) {
        found.push(compiled.declaration);
        continue;
      }
      const own = (compiled.upstream ?? compiled.template).segments;
      const theirs = upstreamTargets(route, compiled.host, own);
      if (sent === null || theirs === null || theirs.host !== sent.host) continue;
      // Through a base URL, a listing's path is read from the origin, where the
      // declaration sits under its host's declared path (OpenRouter's `api`).
      const hostPath = route.basePath !== null ? this.hostPath(compiled.host) : [];
      const others = hostPath.length === 0 ? theirs.paths : [...theirs.paths, [...hostPath.map(literal), ...own]];
      if (sent.paths.some((path) => others.some((other) => templatesMeet(path as readonly SegmentPattern[], other, compiled.closedLists)))) {
        found.push(compiled.declaration);
      }
    }
    return found;
  }

  /** The path part of a declared host, in segments (`openrouter.ai/api` is `["api"]`). */
  private hostPath(hostKey: string): readonly string[] {
    const host = this.provider.hosts[hostKey] ?? "";
    const slash = host.indexOf("/");
    return slash < 0 ? [] : host.slice(slash + 1).split("/").filter((piece) => piece !== "");
  }

  /**
   * Where a declared endpoint is sent when the gateway builds the request
   * itself (a Custom Endpoint, or a rewritten model in the path), with `parts`
   * filling its template's parts. Null for a declaration this provider does
   * not hold, a part `parts` leaves out, a `{name...}` value with an empty
   * segment, or a path that comes out with a dot segment.
   */
  upstreamFor(declaration: ProviderEndpointDeclaration, parts: Parts): UpstreamTarget | null {
    const compiled = this.declarations.find((candidate) => candidate.declaration === declaration);
    if (compiled === undefined) return null;
    const template = compiled.upstream ?? compiled.template;
    for (const segment of template.segments) {
      if ((segment.kind === "part" || segment.kind === "multi") && !Object.hasOwn(parts, segment.name)) return null;
      // A `{name...}` value keeps its `/`s, but never an empty segment.
      if (segment.kind === "multi" && parts[segment.name]!.split("/").includes("")) return null;
    }
    const path = fillTemplate(template, parts);
    return path === null ? null : { host: compiled.host, path };
  }

  /** The names of a declaration's template parts, or null when this provider does not hold it. */
  templateParts(declaration: ProviderEndpointDeclaration): readonly string[] | null {
    const compiled = this.declarations.find((candidate) => candidate.declaration === declaration);
    if (compiled === undefined) return null;
    return compiled.template.segments.flatMap((segment) => (segment.kind === "part" || segment.kind === "multi" ? [segment.name] : []));
  }
}

/**
 * A listing's method and the requests it matches: a leading `/` and the
 * names of its parts make no difference. Two listings of one shape are one.
 */
export function listingShape(method: EndpointMethod, template: Template): string {
  const segments = template.segments.map((segment) =>
    segment.kind === "literal" ? `l:${segment.value}` : segment.kind === "part" ? `p:${segment.prefix}\u0000${segment.suffix}` : segment.kind,
  );
  return [method, ...segments].join("/");
}

/**
 * A version segment, such as `v1`, `v2`, `v1beta`, `v1alpha`, `v1beta1` or a
 * dotted one such as `v1.0` or `v2.1`.
 * The API prefix runs through the last one among a listing's first two
 * segments, so `api/v1`, `client/v4` and Groq's `openai/v1` need no
 * declaration. Providers declare only prefixes this misses (`apiPrefixes`).
 */
const VERSION_SEGMENT = /^v\d+(?:\.\d+)*[a-z0-9]*$/i;

/** How many of a listing's first segments are searched for a version segment. */
const VERSION_SEARCH = 2;

/**
 * Declared prefixes the version rule misses, for every built-in provider:
 * Gemini's OpenAI-compatible layout goes one segment past its version. A
 * provider adds its own (`apiPrefixes`).
 */
export const COMMON_API_PREFIXES: readonly string[] = ["v1beta/openai"];

/** A built-in provider's declared API prefixes, in segments: the common ones and its own. */
export function apiPrefixesOf(description: ProviderDescription): readonly (readonly string[])[] {
  return [...COMMON_API_PREFIXES, ...(description.apiPrefixes ?? [])].map((prefix) => prefix.split("/"));
}

/**
 * How many leading segments of `segments` are the API prefix: through the last
 * version segment among the first two, or the longest declared prefix they
 * start with, whichever is longer.
 *
 * Known limit: a custom provider on a bare host whose API has no version
 * segment, such as an Ollama-style `api/...`, has no prefix, so `api/{name}`
 * saves there. Counting its first segment would refuse `files/{id}` on APIs
 * with no prefix at all.
 */
function apiPrefixLength(segments: readonly TemplateSegment[], prefixes: readonly (readonly string[])[]): number {
  const literalAt = (index: number) => {
    const segment = segments[index];
    return segment !== undefined && segment.kind === "literal" ? segment.value : undefined;
  };
  const declared = prefixes.filter((prefix) => prefix.every((value, index) => literalAt(index) === value)).map((prefix) => prefix.length);
  let versions = 0;
  for (let index = 0; index < VERSION_SEARCH; index++) if (VERSION_SEGMENT.test(literalAt(index) ?? "")) versions = index + 1;
  return Math.max(versions, ...declared);
}

/**
 * Why a newly listed path is refused by the named-part rule (plan section
 * 4.5), or null: a `{name}` part may stand only where an id is, never where
 * a provider endpoint's name is. So, after the API prefix the listing starts
 * with, one fixed segment comes before the first part, and no two parts stand
 * next to each other. The prefix runs through a version segment among the first
 * two (`v1`, `v1beta`, Groq's `openai/v1`, `api/v1`), or a declared one. A
 * listing is relative to the connection's base URL, so a custom provider at
 * `https://api.replicate.com/v1/` may list `predictions/{id}`. On OpenAI
 * `v1/files/{file_id}` and `v1/threads/{thread_id}/messages/{message_id}` are
 * allowed, `v1/{a}/{b}` and `v1/threads/{id}/{x}` are not; on Groq
 * `openai/v1/{name}` is not. `prefixes` are a built-in provider's
 * (`apiPrefixesOf`), or none for a custom provider. Judged when saved only, so
 * a listing stored before keeps working.
 */
export function namedPartProblem(template: Template, prefixes: readonly (readonly string[])[]): string | null {
  const segments = template.segments;
  const first = segments.findIndex((segment) => segment.kind !== "literal");
  if (first === -1) return null;
  const prefixLength = apiPrefixLength(segments, prefixes);
  if (first < prefixLength + 1) {
    const prefix = segments.slice(0, prefixLength).map((segment) => (segment as Extract<TemplateSegment, { kind: "literal" }>).value);
    const example = [...prefix, "files", "{file_id}"].join("/");
    return `a part in braces can only stand for an id, after the API version and an endpoint's name, such as ${example}`;
  }
  for (let index = first; index < segments.length - 1; index++) {
    if (segments[index]!.kind !== "literal" && segments[index + 1]!.kind !== "literal") {
      return "two parts in braces need an endpoint's name between them, such as v1/threads/{thread_id}/messages/{message_id}";
    }
  }
  return null;
}

/**
 * Whether listed path `a` is more specific than `b`, both matching one
 * request: at the first segment where they differ, a fully fixed segment
 * beats one holding a `{name}` part, with or without fixed text around it. So
 * `v1/files/search` serves its own requests before `v1/files/{id}` does, and
 * `v1/files/{id}/exports/pdf` before `v1/files/file-{id}/exports/{format}`.
 * A tie goes to more fixed text, then to the template that sorts first, so
 * the order the listings are saved in never decides.
 */
function moreSpecific(a: Template, b: Template): boolean {
  const rank = (segment: TemplateSegment) => (segment.kind === "literal" ? 0 : 1);
  for (let index = 0; index < Math.min(a.segments.length, b.segments.length); index++) {
    const difference = rank(a.segments[index]!) - rank(b.segments[index]!);
    if (difference !== 0) return difference < 0;
  }
  const fixedText = (template: Template) =>
    template.segments.reduce(
      (sum, segment) => sum + (segment.kind === "literal" ? segment.value.length : segment.kind === "part" ? segment.prefix.length + segment.suffix.length : 0),
      0,
    );
  const difference = fixedText(a) - fixedText(b);
  if (difference !== 0) return difference > 0;
  return a.source < b.source;
}

/**
 * Whether two listed paths of one method can match the same request. Saving
 * uses it so an app's passthrough endpoint never takes the requests of a
 * custom provider's own listed path (`../admin/app-passthrough.ts`). `WS`
 * compares as `GET` (`overlapMethod`).
 */
export function listingsMeet(a: CompiledPassthrough, b: CompiledPassthrough): boolean {
  return overlapMethod(listingMethod(a.listed)) === overlapMethod(listingMethod(b.listed)) && templatesMeet(a.template.segments as readonly SegmentPattern[], b.template.segments, {});
}

/** Whether some path matches both a listed path (no `{name...}` part) and a declaration's path, read with its closed lists. */
function templatesMeet(listed: readonly SegmentPattern[], pattern: readonly TemplateSegment[], closedLists: ClosedLists): boolean {
  const multiAt = pattern.findIndex((segment) => segment.kind === "multi");
  const meetAll = (theirs: readonly TemplateSegment[], at: number) =>
    theirs.every((segment, index) => segment.kind !== "multi" && segmentsMeet(listed[at + index]!, segment));
  if (multiAt === -1) return pattern.length === listed.length && meetAll(pattern, 0);
  const before = pattern.slice(0, multiAt);
  const after = pattern.slice(multiAt + 1);
  const middle = listed.length - before.length - after.length;
  if (middle < 1 || !meetAll(before, 0) || !meetAll(after, listed.length - after.length)) return false;
  const name = (pattern[multiAt] as Extract<TemplateSegment, { kind: "multi" }>).name;
  const list = closedLists[name];
  if (list === undefined) return false;
  // Any value fills the middle segments: each listed segment has some value.
  if (list === "any") return true;
  for (const value of list) {
    const pieces = value.split("/");
    if (pieces.length !== middle) continue;
    if (pieces.every((piece, index) => segmentsMeet(listed[before.length + index]!, { kind: "literal", value: piece }))) return true;
  }
  return false;
}
