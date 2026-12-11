/**
 * Provider endpoints: what a client calls at a provider through the gateway,
 * written as one text, its method, one space, `/` and its path template:
 * `POST /v1/chat/completions`, or `WS /v1/realtime` for a WebSocket endpoint.
 *
 * A provider endpoint is either declared (the gateway's code for it, a
 * `ProviderEndpointDeclaration`), or listed (a custom connection's plain or
 * WebSocket path, or an app's own passthrough path, a `PassthroughPath`), which
 * the gateway forwards without understanding it. Method and path are unique
 * within every provider type, and every stored reference keeps the provider
 * type and connection beside it, so the text alone names an endpoint there.
 *
 * This module is the only place an endpoint's text is built, read or compared.
 * `compiled(description)` holds a provider description's matcher and its
 * endpoints by text, built once per description.
 */
import { compiledConnectionListings } from "./passthrough.ts";
import { listingMethod, listingShape, ProviderDescriptionError, ProviderMatcher, type OwnedListing, type PassthroughPath, type UpstreamRoute, type UpstreamTarget } from "./matcher.ts";
import { PROVIDER_ENDPOINT_MAX_LENGTH, type EndpointMethod, type ProviderEndpointDeclaration, type ProviderDescription } from "./operation.ts";
import { parseTemplate, TemplateError, type Parts } from "./path.ts";

/** `POST /v1/chat/completions` or `WS /v1/realtime`: a method, one space, `/` and the path template. */
export type ProviderEndpoint = string & { readonly __providerEndpoint: true };

export { PROVIDER_ENDPOINT_MAX_LENGTH };

/** The methods an endpoint's text may start with. */
export const ENDPOINT_METHODS: readonly EndpointMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "WS"];

/** The one place an endpoint's text is built. */
function endpointText(method: EndpointMethod, path: string): ProviderEndpoint {
  return `${method} /${path.replace(/^\/+/u, "")}` as ProviderEndpoint;
}

/** A declaration's endpoint: its method and path. */
export function providerEndpointOf(declaration: ProviderEndpointDeclaration): ProviderEndpoint {
  return endpointText(declaration.match.method, declaration.match.path);
}

/** A listed path's endpoint: `WS` for a WebSocket path, else its method, and its path. */
export function listedEndpointOf(listing: PassthroughPath): ProviderEndpoint {
  return endpointText(listingMethod(listing), listing.path);
}

/** The listed paths a request may reach besides the connection's own: the app's, and the connection's route. */
export interface AppListings {
  /** The app's own passthrough paths for this connection (`compiledAppPassthrough`). */
  readonly app?: readonly OwnedListing[];
  /** The connection's route (`upstreamRoute`): which provider path a listing reaches, for a live-token mint. */
  readonly route?: UpstreamRoute;
}

/** What a request reaches: a declared endpoint, or a listed path, the connection's or the app's own. */
export type Match =
  | {
      readonly kind: "declared";
      readonly endpoint: ProviderEndpoint;
      readonly declaration: ProviderEndpointDeclaration;
      readonly parts: Parts;
      readonly upstream: UpstreamTarget;
    }
  | {
      readonly kind: "listed";
      readonly endpoint: ProviderEndpoint;
      readonly listing: PassthroughPath;
      readonly owner: "connection" | "app";
      readonly parts: Parts;
      readonly upstream: UpstreamTarget;
      /** The request is a live-session token mint the provider names (plan D4): its answer is never cached. */
      readonly liveTokenMint: boolean;
    };

/** Canonical text, or what is wrong with what a person typed. */
export type ResolvedEndpoint = { readonly ok: true; readonly endpoint: ProviderEndpoint } | { readonly ok: false; readonly message: string };

/** A provider description, compiled once: its matcher, and its endpoints by text. */
export interface CompiledProvider {
  readonly description: ProviderDescription;
  /** The matcher, for the save checks that judge a listing against the declarations (`overlappingDeclaration`). */
  readonly matcher: ProviderMatcher;
  /** A request: what it reaches, or nothing. */
  match(method: EndpointMethod, path: string, listings?: AppListings): Match | null;
  /** Whether this exact text is one of its endpoints, declared or listed. A set lookup. */
  has(endpoint: string): boolean;
  /** A stored, canonical value: its declaration, or null (a listed path, or none). A map lookup. */
  declaration(endpoint: string): ProviderEndpointDeclaration | null;
  /** A declaration of this description's own: its endpoint, computed once. */
  endpointOf(declaration: ProviderEndpointDeclaration): ProviderEndpoint;
  /** What a person typed, on save: the method is required; a missing leading `/` is fine. */
  resolve(input: string): ResolvedEndpoint;
  /** Declared endpoints for listings (v1-layout aliases left out), then the connection's listed paths. */
  list(): readonly ProviderEndpoint[];
  /** Where a declared endpoint is sent when the gateway builds the request itself (`ProviderMatcher.upstreamFor`). */
  upstreamFor(declaration: ProviderEndpointDeclaration, parts: Parts): UpstreamTarget | null;
  /** The names of a declaration's template parts, or null when this description does not hold it. */
  templateParts(declaration: ProviderEndpointDeclaration): readonly string[] | null;
}

/** By description: a custom provider's is built per connection (`./custom.ts`), and all share one type. */
const COMPILED = new WeakMap<ProviderDescription, CompiledProvider>();

/**
 * A description, compiled once. Throws on a broken description (two declarations with one text, a
 * reference to a declaration it does not hold, a template the matcher refuses), so a test that compiles
 * every provider catches it before deploy.
 */
export function compiled(description: ProviderDescription): CompiledProvider {
  const cached = COMPILED.get(description);
  if (cached !== undefined) return cached;
  const built = compile(description);
  COMPILED.set(description, built);
  return built;
}

function compile(description: ProviderDescription): CompiledProvider {
  const matcher = new ProviderMatcher(description);
  const declared = new Map<string, ProviderEndpointDeclaration>();
  const texts = new Map<ProviderEndpointDeclaration, ProviderEndpoint>();
  for (const declaration of description.endpoints) {
    const text = providerEndpointOf(declaration);
    if (declared.has(text)) throw new ProviderDescriptionError(description.type, `${text} is declared twice`);
    declared.set(text, declaration);
    texts.set(declaration, text);
  }
  // A reference to another declaration names one of this provider's (GPT-Live's backend).
  for (const declaration of description.endpoints) {
    const backend = declaration.session?.backend?.providerEndpoint;
    if (backend !== undefined && !declared.has(backend)) {
      throw new ProviderDescriptionError(description.type, `${texts.get(declaration)!} names its backend ${backend}, which it does not declare`);
    }
  }
  const listedPaths = description.listed ?? [];
  const listings = compiledConnectionListings(listedPaths);
  const listedTexts = new Set<string>(listedPaths.map(listedEndpointOf));
  let shapes: ReadonlyMap<string, ProviderEndpoint> | undefined;
  // Built on first use: only a save resolves what a person typed.
  const shapeIndex = (): ReadonlyMap<string, ProviderEndpoint> => {
    if (shapes !== undefined) return shapes;
    const index = new Map<string, ProviderEndpoint>();
    const add = (method: EndpointMethod, path: string, text: ProviderEndpoint) => {
      try {
        const shape = listingShape(method, parseTemplate(path, { multi: true, labels: true }));
        if (!index.has(shape)) index.set(shape, text);
      } catch {
        // A stored listing that no longer reads is not one a person can name.
      }
    };
    for (const [text, declaration] of declared) add(declaration.match.method, declaration.match.path, text as ProviderEndpoint);
    for (const listing of listedPaths) add(listingMethod(listing), listing.path, listedEndpointOf(listing));
    shapes = index;
    return index;
  };
  const listing = [
    ...description.endpoints.filter((declaration) => declaration.v1Layout !== true).map((declaration) => texts.get(declaration)!),
    ...listedPaths.map(listedEndpointOf),
  ];

  return {
    description,
    matcher,
    match(method, path, context = {}) {
      const app = context.app ?? [];
      const all = listings.length === 0 ? app : app.length === 0 ? listings : [...listings, ...app];
      const found = matcher.match(method, path, { listings: all, ...(context.route === undefined ? {} : { route: context.route }) });
      if (found.kind === "declared") {
        return { kind: "declared", endpoint: texts.get(found.declaration)!, declaration: found.declaration, parts: found.parts, upstream: found.upstream };
      }
      if (found.kind === "listed") {
        return {
          kind: "listed",
          endpoint: listedEndpointOf(found.listed),
          listing: found.listed,
          owner: found.owner,
          parts: found.parts,
          upstream: found.upstream,
          liveTokenMint: found.liveTokenMint,
        };
      }
      return null;
    },
    has: (endpoint) => declared.has(endpoint) || listedTexts.has(endpoint),
    declaration: (endpoint) => declared.get(endpoint) ?? null,
    endpointOf: (declaration) => texts.get(declaration) ?? providerEndpointOf(declaration),
    resolve(input) {
      const typed = input.trim();
      if (typed.length > PROVIDER_ENDPOINT_MAX_LENGTH) return { ok: false, message: `must be at most ${PROVIDER_ENDPOINT_MAX_LENGTH} characters` };
      const space = typed.indexOf(" ");
      if (space < 0) return { ok: false, message: `${typed} names no method; write the method and the path, such as POST /v1/chat/completions` };
      const method = typed.slice(0, space).toUpperCase() as EndpointMethod;
      const path = typed.slice(space + 1).trim();
      if (!ENDPOINT_METHODS.includes(method)) return { ok: false, message: `${typed.slice(0, space)} is not a method; use ${ENDPOINT_METHODS.join(", ")}` };
      const exact = endpointText(method, path);
      if (declared.has(exact) || listedTexts.has(exact)) return { ok: true, endpoint: exact };
      let shape: string;
      try {
        shape = listingShape(method, parseTemplate(path, { multi: true, labels: true }));
      } catch (error) {
        if (error instanceof TemplateError) return { ok: false, message: `${exact} is not an endpoint of ${description.label}` };
        throw error;
      }
      const found = shapeIndex().get(shape);
      return found === undefined ? { ok: false, message: `${exact} is not an endpoint of ${description.label}` } : { ok: true, endpoint: found };
    },
    list: () => listing,
    upstreamFor: (declaration, parts) => matcher.upstreamFor(declaration, parts),
    templateParts: (declaration) => matcher.templateParts(declaration),
  };
}
