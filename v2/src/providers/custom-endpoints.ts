/**
 * Which provider endpoints a Custom Endpoint can use (plan section 4.4).
 *
 * A Custom Endpoint's request is built by the gateway, never from the client's path,
 * so its provider endpoint must be a declared one whose path the gateway can fill in
 * alone: a call measured from its answer, sent as a POST, whose path has no part
 * other than its model. Fallbacks may only link endpoints of the same API style
 * (section 4.1), so one usage reader reads whichever answers.
 *
 * A stored endpoint is read on its target's own connection (`compiled(…).declaration`):
 * the text names an endpoint only together with its connection.
 *
 * Shared by saving an app (strict) and serving a Custom Endpoint (forgiving), so the
 * two never disagree on what a Custom Endpoint can be.
 */
import { servesModel, type ApiStyle, type ProviderEndpointDeclaration, type ProviderDescription } from "./declaration.ts";
import { compiled, type ProviderEndpoint } from "./provider-endpoint.ts";

/** Why `declaration` of `description` cannot serve a Custom Endpoint, or null when it can. */
export function customEndpointDeclarationProblem(description: ProviderDescription, declaration: ProviderEndpointDeclaration): string | null {
  const provider = compiled(description);
  const endpoint = provider.endpointOf(declaration);
  if (declaration.lifecycle !== "call" || declaration.meter.kind !== "response_json" || declaration.style === undefined) {
    return `${endpoint} cannot be a Custom Endpoint: only calls measured from their answer can be`;
  }
  if (declaration.match.method !== "POST") return `${endpoint} cannot be a Custom Endpoint: it is not a POST`;
  const location = declaration.model;
  if (location.in !== "body" && location.in !== "form" && location.in !== "path") {
    return `${endpoint} cannot be a Custom Endpoint: it names no model the Custom Endpoint could set`;
  }
  const parts = provider.templateParts(declaration) ?? [];
  const extra = parts.filter((part) => location.in !== "path" || part !== location.part);
  if (extra.length > 0) return `${endpoint} cannot be a Custom Endpoint: its path has parts other than the model`;
  return null;
}

/**
 * The declaration a Custom Endpoint target uses on a connection of this type: the named
 * provider endpoint, or the provider's own one of `style`, one that serves `model` where
 * there is one. Null when there is none that can serve a Custom Endpoint, or the named
 * one speaks another style.
 *
 * A named one is used as named, whatever model it is given: saving refuses
 * one that does not serve its model (`customEndpointShape`), and serving never
 * starts refusing a Custom Endpoint that was saved.
 *
 * With none named, one that serves the model is taken (`servesModel`):
 * a Perplexity target with `openai/gpt-6.2-sol` goes to the Orchestrator API,
 * one with `sonar-pro` to Sonar's `chat/completions`. Where none does, the
 * choice is made as if the model did not matter, so serving sends the
 * request where it always did; saving refuses such a target.
 */
export function customEndpointDeclaration(
  description: ProviderDescription,
  style: ApiStyle,
  endpoint: string | undefined,
  model: string,
): ProviderEndpointDeclaration | null {
  return chosenDeclaration(description, style, endpoint, model) ?? chosenDeclaration(description, style, endpoint, null);
}

/**
 * The choice itself, for `model`, or for any model when it is null. The
 * provider's documented endpoints come first. Then the paths v1 served by
 * their shape alone (`v1Layout`): first those under the first path segment
 * all its documented endpoints share, as Groq's `openai/v1/...`, so a Groq
 * transcription goes to `openai/v1/audio/transcriptions`, not to
 * `v1/audio/transcriptions`, which Groq does not serve; then the rest, in
 * declared order. For a model, a provider with documented endpoints of
 * `style` that all leave it out has none for it: a v1 path is not a
 * stand-in.
 */
function chosenDeclaration(description: ProviderDescription, style: ApiStyle, endpoint: string | undefined, model: string | null): ProviderEndpointDeclaration | null {
  const usable = (declaration: ProviderEndpointDeclaration) => declaration.style === style && customEndpointDeclarationProblem(description, declaration) === null;
  if (endpoint !== undefined) {
    const named = compiled(description).declaration(endpoint);
    return named !== null && usable(named) ? named : null;
  }
  const documented = description.endpoints.filter((declaration) => declaration.v1Layout !== true);
  const home = sharedFirstSegment(documented.map((declaration) => declaration.match.path));
  const rank = (declaration: ProviderEndpointDeclaration) => (declaration.v1Layout !== true ? 0 : home !== null && declaration.match.path.startsWith(`${home}/`) ? 1 : 2);
  const ofStyle = description.endpoints.filter(usable);
  const candidates = model === null ? ofStyle : ofStyle.filter((declaration) => servesModel(declaration, model));
  if (model !== null && ofStyle.some((declaration) => declaration.v1Layout !== true) && !candidates.some((declaration) => declaration.v1Layout !== true)) return null;
  return [...candidates].sort((left, right) => rank(left) - rank(right))[0] ?? null;
}

/** Why `declaration` does not serve `model` (`servesModel`), or null when it does. */
function modelProblem(description: ProviderDescription, declaration: ProviderEndpointDeclaration, model: string): string | null {
  if (servesModel(declaration, model)) return null;
  const endpoint = compiled(description).endpointOf(declaration);
  if (declaration.unservedModels?.includes(model) === true) return `${endpoint} does not serve ${model}; use another provider endpoint for it`;
  return declaration.modelIds === "namespaced"
    ? `${endpoint} serves only maker/model ids, such as openai/gpt-6.2-sol; ${model} is not one`
    : `${endpoint} serves only the provider's own model names, with no maker/ prefix; use another provider endpoint for ${model}`;
}

/** The first path segment every path shares, or null when they share none (or there are none). */
function sharedFirstSegment(paths: readonly string[]): string | null {
  const firsts = new Set(paths.map((path) => path.split("/")[0]));
  const [only] = firsts;
  return firsts.size === 1 && only !== undefined && only !== "" ? only : null;
}

/** A Custom Endpoint as its shape is judged: what the contract's Custom Endpoint holds. */
export interface CustomEndpointShape {
  readonly provider: string;
  readonly provider_endpoint: string;
  readonly model: string;
  readonly params?: unknown;
  readonly max_output_tokens?: number | undefined;
  readonly fallback?: readonly { readonly provider: string; readonly provider_endpoint?: string | undefined; readonly model: string }[] | undefined;
}

/** A connection as a Custom Endpoint's shape needs it: its type, and its description (null when the type is not supported). */
export interface CustomEndpointConnection {
  readonly type: string;
  readonly description: ProviderDescription | null;
}

/**
 * One target a Custom Endpoint tries: the Custom Endpoint itself (`where` is "") or a fallback
 * (`fallback.<n>`), with the declaration it uses, and the canonical text of the provider endpoint it
 * named (undefined for a fallback that names none).
 */
export interface CustomEndpointTarget {
  readonly where: string;
  readonly provider: string;
  readonly model: string;
  readonly connection: CustomEndpointConnection;
  readonly declaration: ProviderEndpointDeclaration;
  readonly named: ProviderEndpoint | undefined;
}

/**
 * Whether a Custom Endpoint has a shape the gateway can serve, by the rules the
 * gateway saves it with, shared with the console so the two never differ:
 * each target's connection exists and is supported; its provider endpoint is one of
 * that connection's that a Custom Endpoint can use; parameters only for a JSON request;
 * each fallback has a provider endpoint of the Custom Endpoint's API style a Custom
 * Endpoint can use (the named one, when it names one); and an output cap only where
 * the endpoint has output to cap. A named endpoint is read as a person may type it
 * (`compiled(…).resolve`): each target carries its canonical text.
 *
 * `connection` gives a connection by slug, or null when there is none. A
 * problem names its field inside the Custom Endpoint, such as `fallback.0.provider_endpoint`.
 */
export function customEndpointShape(
  customEndpoint: CustomEndpointShape,
  connection: (slug: string) => CustomEndpointConnection | null,
): { readonly ok: true; readonly style: ApiStyle; readonly declared: ProviderEndpointDeclaration; readonly targets: readonly CustomEndpointTarget[] } | { readonly ok: false; readonly path: string; readonly message: string } {
  const listed = [
    { where: "", provider: customEndpoint.provider, provider_endpoint: customEndpoint.provider_endpoint as string | undefined, model: customEndpoint.model },
    ...(customEndpoint.fallback ?? []).map((fallback, index) => ({ where: `fallback.${index}`, ...fallback })),
  ];
  let style: ApiStyle | undefined;
  let declared: ProviderEndpointDeclaration | undefined;
  const targets: CustomEndpointTarget[] = [];
  for (const [index, target] of listed.entries()) {
    const at = (field: string) => (target.where === "" ? field : `${target.where}.${field}`);
    const found = connection(target.provider);
    if (found === null) return { ok: false, path: at("provider"), message: `no provider connection ${target.provider} exists` };
    const description = found.description;
    if (description === null) return { ok: false, path: at("provider"), message: `provider type ${found.type} is not supported` };
    const provider = compiled(description);
    let named: ProviderEndpoint | undefined;
    if (target.provider_endpoint !== undefined) {
      const resolved = provider.resolve(target.provider_endpoint);
      if (!resolved.ok) return { ok: false, path: at("provider_endpoint"), message: resolved.message };
      named = resolved.endpoint;
    }
    if (index === 0) {
      // The Custom Endpoint's own provider endpoint decides its API style.
      const own = named === undefined ? null : provider.declaration(named);
      if (own === null || own.style === undefined) return { ok: false, path: "provider_endpoint", message: `${named ?? ""} is not a provider endpoint a Custom Endpoint can use` };
      const problem = customEndpointDeclarationProblem(description, own);
      if (problem !== null) return { ok: false, path: "provider_endpoint", message: problem };
      if (customEndpoint.params !== undefined && own.model.in === "form") {
        return { ok: false, path: "params", message: `a ${own.style} Custom Endpoint takes an upload; params apply only to JSON requests` };
      }
      style = own.style;
      declared = own;
    }
    const declaration = customEndpointDeclaration(description, style!, named, target.model);
    if (declaration === null) {
      if (named === undefined) return { ok: false, path: at("provider"), message: `${found.type} has no ${style!} provider endpoint a Custom Endpoint can use` };
      const other = provider.declaration(named);
      return {
        ok: false,
        path: at("provider_endpoint"),
        message:
          other === null
            ? `${named} is not a provider endpoint of ${found.type}`
            : other.style !== style
              ? `${named} is not a ${style!} endpoint; a fallback must speak the Custom Endpoint's API style`
              : (customEndpointDeclarationProblem(description, other) ?? `${named} cannot be a Custom Endpoint`),
      };
    }
    // Saving is strict where serving is forgiving: a target whose model no endpoint serves is refused.
    if (named === undefined && chosenDeclaration(description, style!, undefined, target.model) === null) {
      return { ok: false, path: at("model"), message: `${found.type} has no ${style!} provider endpoint a Custom Endpoint can use that serves ${target.model}` };
    }
    const unserved = modelProblem(description, declaration, target.model);
    if (unserved !== null) return { ok: false, path: at("model"), message: unserved };
    if (index === 0 && customEndpoint.max_output_tokens !== undefined && declaration.policy?.outputCap === undefined) {
      return { ok: false, path: "max_output_tokens", message: `${provider.endpointOf(declaration)} has no output to cap` };
    }
    targets.push({ where: target.where, provider: target.provider, model: target.model, connection: found, declaration, named });
  }
  return { ok: true, style: style!, declared: declared!, targets };
}

/**
 * Gemini's streaming method for a `generateContent` endpoint, as a Custom Endpoint
 * called with `?alt=sse` asks for (v1): the endpoint of the same style at
 * the same path with `:streamGenerateContent`. Null when there is none.
 */
export function streamingSibling(description: ProviderDescription, declaration: ProviderEndpointDeclaration): ProviderEndpointDeclaration | null {
  const path = declaration.match.path;
  if (!path.endsWith(":generateContent")) return null;
  const streaming = path.replace(/:generateContent$/u, ":streamGenerateContent");
  return description.endpoints.find((candidate) => candidate.style === declaration.style && candidate.match.path === streaming) ?? null;
}

/** The path a Custom Endpoint target is sent to, with its model filled in where the path names it. */
export function customEndpointUpstream(
  description: ProviderDescription,
  declaration: ProviderEndpointDeclaration,
  model: string,
): { readonly host: string; readonly path: string } | null {
  const location = declaration.model;
  return compiled(description).upstreamFor(declaration, location.in === "path" ? { [location.part]: model } : {});
}

/**
 * A copy of a request body an attempt can change: the top level, and Gemini's
 * `generationConfig`, which the output cap writes into. Everything below them
 * is shared, never copied, so a long chain never holds many copies of a
 * large request.
 */
export function attemptCopy(body: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...body };
  const config = body.generationConfig;
  if (typeof config === "object" && config !== null && !Array.isArray(config)) copy.generationConfig = { ...config };
  return copy;
}
