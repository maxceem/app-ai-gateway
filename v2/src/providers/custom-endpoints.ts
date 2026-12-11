/**
 * Which declared operations a Custom Endpoint can use (plan section 4.4).
 *
 * A Custom Endpoint's request is built by the gateway, never from the client's path,
 * so its operation must be one whose path the gateway can fill in alone: a
 * call measured from its answer, sent as a POST, whose path has no part other
 * than its model. Fallbacks may only link operations of the same API style
 * (section 4.1), so one usage reader reads whichever answers.
 *
 * Shared by saving an app (strict) and serving a Custom Endpoint (forgiving), so the
 * two never disagree on what a Custom Endpoint can be.
 */
import { CUSTOM_OPERATIONS } from "./custom.ts";
import { BUILT_IN_PROVIDERS } from "./index.ts";
import { ProviderMatcher } from "./matcher.ts";
import { servesModel, type ApiStyle, type ProviderEndpointDeclaration, type ProviderDescription } from "./operation.ts";

/** By description: a custom provider's is built per connection (`../providers/custom.ts`), and all share one type. */
const matchers = new WeakMap<ProviderDescription, ProviderMatcher>();

function matcherOf(description: ProviderDescription): ProviderMatcher {
  let matcher = matchers.get(description);
  if (matcher === undefined) {
    matcher = new ProviderMatcher(description);
    matchers.set(description, matcher);
  }
  return matcher;
}

/**
 * A declared operation by its name, which is unique across all providers: a
 * built-in one, or a custom provider's operation of an API style
 * (`./custom.ts`), whatever path a connection lists it at.
 */
export function declaredOperation(name: string): ProviderEndpointDeclaration | null {
  for (const description of Object.values(BUILT_IN_PROVIDERS)) {
    const found = description.endpoints.find((operation) => operation.name === name);
    if (found !== undefined) return found;
  }
  return CUSTOM_OPERATIONS.find((operation) => operation.name === name) ?? null;
}

/** Why `operation` of `description` cannot serve a Custom Endpoint, or null when it can. */
export function customEndpointDeclarationProblem(description: ProviderDescription, operation: ProviderEndpointDeclaration): string | null {
  if (operation.lifecycle !== "call" || operation.meter.kind !== "response_json" || operation.style === undefined) {
    return `${operation.name} cannot be a Custom Endpoint: only calls measured from their answer can be`;
  }
  if (operation.match.method !== "POST") return `${operation.name} cannot be a Custom Endpoint: it is not a POST`;
  const location = operation.model;
  if (location.in !== "body" && location.in !== "form" && location.in !== "path") {
    return `${operation.name} cannot be a Custom Endpoint: it names no model the Custom Endpoint could set`;
  }
  const parts = matcherOf(description).templateParts(operation.name) ?? [];
  const extra = parts.filter((part) => location.in !== "path" || part !== location.part);
  if (extra.length > 0) return `${operation.name} cannot be a Custom Endpoint: its path has parts other than the model`;
  return null;
}

/**
 * The operation a Custom Endpoint target uses on a connection of this type: the named
 * one, or the provider's own one of `style`, one that serves `model` where
 * there is one. Null when there is none that can serve a Custom Endpoint, or the named
 * one speaks another style.
 *
 * A named one is used as named, whatever model it is given: saving refuses
 * one that does not serve its model (`customEndpointShape`), and serving never
 * starts refusing a Custom Endpoint that was saved.
 *
 * With no name, an operation that serves the model is taken (`servesModel`):
 * a Perplexity target with `openai/gpt-6.2-sol` goes to the Orchestrator API,
 * one with `sonar-pro` to Sonar's `chat/completions`. Where none does, the
 * choice is made as if the model did not matter, so serving sends the
 * request where it always did; saving refuses such a target.
 */
export function customEndpointDeclaration(
  description: ProviderDescription,
  style: ApiStyle,
  name: string | undefined,
  model: string,
): ProviderEndpointDeclaration | null {
  return chosenOperation(description, style, name, model) ?? chosenOperation(description, style, name, null);
}

/**
 * The choice itself, for `model`, or for any model when it is null. The
 * provider's documented operations come first. Then the paths v1 served by
 * their shape alone (`v1Layout`): first those under the first path segment
 * all its documented operations share, as Groq's `openai/v1/...`, so a Groq
 * transcription goes to `openai/v1/audio/transcriptions`, not to
 * `v1/audio/transcriptions`, which Groq does not serve; then the rest, in
 * declared order. For a model, a provider with documented operations of
 * `style` that all leave it out has none for it: a v1 path is not a
 * stand-in.
 */
function chosenOperation(description: ProviderDescription, style: ApiStyle, name: string | undefined, model: string | null): ProviderEndpointDeclaration | null {
  const usable = (operation: ProviderEndpointDeclaration) => operation.style === style && customEndpointDeclarationProblem(description, operation) === null;
  if (name !== undefined) return description.endpoints.find((operation) => operation.name === name && usable(operation)) ?? null;
  const documented = description.endpoints.filter((operation) => operation.v1Layout !== true);
  const home = sharedFirstSegment(documented.map((operation) => operation.match.path));
  const rank = (operation: ProviderEndpointDeclaration) => (operation.v1Layout !== true ? 0 : home !== null && operation.match.path.startsWith(`${home}/`) ? 1 : 2);
  const ofStyle = description.endpoints.filter(usable);
  const candidates = model === null ? ofStyle : ofStyle.filter((operation) => servesModel(operation, model));
  if (model !== null && ofStyle.some((operation) => operation.v1Layout !== true) && !candidates.some((operation) => operation.v1Layout !== true)) return null;
  return [...candidates].sort((left, right) => rank(left) - rank(right))[0] ?? null;
}

/** Why `operation` does not serve `model` (`servesModel`), or null when it does. */
function modelProblem(operation: ProviderEndpointDeclaration, model: string): string | null {
  if (servesModel(operation, model)) return null;
  if (operation.unservedModels?.includes(model) === true) return `${operation.name} does not serve ${model}; use another operation for it`;
  return operation.modelIds === "namespaced"
    ? `${operation.name} serves only maker/model ids, such as openai/gpt-6.2-sol; ${model} is not one`
    : `${operation.name} serves only the provider's own model names, with no maker/ prefix; use another operation for ${model}`;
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
  readonly operation: string;
  readonly model: string;
  readonly params?: unknown;
  readonly max_output_tokens?: number | undefined;
  readonly fallback?: readonly { readonly provider: string; readonly operation?: string | undefined; readonly model: string }[] | undefined;
}

/** A connection as a Custom Endpoint's shape needs it: its type, and its description (null when the type is not supported). */
export interface CustomEndpointConnection {
  readonly type: string;
  readonly description: ProviderDescription | null;
}

/** One target a Custom Endpoint tries: the Custom Endpoint itself (`where` is "") or a fallback (`fallback.<n>`), with the operation it uses. */
export interface CustomEndpointTarget {
  readonly where: string;
  readonly provider: string;
  readonly model: string;
  readonly connection: CustomEndpointConnection;
  readonly operation: ProviderEndpointDeclaration;
}

/**
 * Whether a Custom Endpoint has a shape the gateway can serve, by the rules the
 * gateway saves it with, shared with the console so the two never differ:
 * its operation is one a Custom Endpoint can use; parameters only for a JSON request;
 * each target's connection exists and is supported, and has an operation of
 * the Custom Endpoint's API style a Custom Endpoint can use (the named one, when a target names
 * one); and an output cap only where the operation has output to cap.
 *
 * `connection` gives a connection by slug, or null when there is none. A
 * problem names its field inside the Custom Endpoint, such as `fallback.0.operation`.
 */
export function customEndpointShape(
  customEndpoint: CustomEndpointShape,
  connection: (slug: string) => CustomEndpointConnection | null,
): { readonly ok: true; readonly style: ApiStyle; readonly declared: ProviderEndpointDeclaration; readonly targets: readonly CustomEndpointTarget[] } | { readonly ok: false; readonly path: string; readonly message: string } {
  const declared = declaredOperation(customEndpoint.operation);
  const style = declared?.style;
  if (declared === null || style === undefined) return { ok: false, path: "operation", message: `${customEndpoint.operation} is not an operation a Custom Endpoint can use` };
  if (customEndpoint.params !== undefined && declared.model.in === "form") {
    return { ok: false, path: "params", message: `a ${style} Custom Endpoint takes an upload; params apply only to JSON requests` };
  }
  const listed = [
    { where: "", provider: customEndpoint.provider, operation: customEndpoint.operation as string | undefined, model: customEndpoint.model },
    ...(customEndpoint.fallback ?? []).map((fallback, index) => ({ where: `fallback.${index}`, ...fallback })),
  ];
  const targets: CustomEndpointTarget[] = [];
  for (const [index, target] of listed.entries()) {
    const at = (field: string) => (target.where === "" ? field : `${target.where}.${field}`);
    const found = connection(target.provider);
    if (found === null) return { ok: false, path: at("provider"), message: `no provider connection ${target.provider} exists` };
    const description = found.description;
    if (description === null) return { ok: false, path: at("provider"), message: `provider type ${found.type} is not supported` };
    const operation = customEndpointDeclaration(description, style, target.operation, target.model);
    if (operation === null) {
      const named = target.operation === undefined ? undefined : description.endpoints.find((candidate) => candidate.name === target.operation);
      if (target.operation === undefined) return { ok: false, path: at("provider"), message: `${found.type} has no ${style} operation a Custom Endpoint can use` };
      return {
        ok: false,
        path: at("operation"),
        message:
          named === undefined
            ? `${target.operation} is not an operation of ${found.type}`
            : named.style !== style
              ? `${target.operation} is not a ${style} operation; a fallback must speak the Custom Endpoint's API style`
              : (customEndpointDeclarationProblem(description, named) ?? `${target.operation} cannot be a Custom Endpoint`),
      };
    }
    // Saving is strict where serving is forgiving: a target whose model no operation serves is refused.
    if (target.operation === undefined && chosenOperation(description, style, undefined, target.model) === null) {
      return { ok: false, path: at("model"), message: `${found.type} has no ${style} operation a Custom Endpoint can use that serves ${target.model}` };
    }
    const unserved = modelProblem(operation, target.model);
    if (unserved !== null) return { ok: false, path: at("model"), message: unserved };
    if (index === 0 && customEndpoint.max_output_tokens !== undefined && operation.policy?.outputCap === undefined) {
      return { ok: false, path: "max_output_tokens", message: `${operation.name} has no output to cap` };
    }
    targets.push({ where: target.where, provider: target.provider, model: target.model, connection: found, operation });
  }
  return { ok: true, style, declared, targets };
}

/**
 * Gemini's streaming method for a `generateContent` operation, as a Custom Endpoint
 * called with `?alt=sse` asks for (v1): the operation of the same style at
 * the same path with `:streamGenerateContent`. Null when there is none.
 */
export function streamingSibling(description: ProviderDescription, operation: ProviderEndpointDeclaration): ProviderEndpointDeclaration | null {
  const path = operation.match.path;
  if (!path.endsWith(":generateContent")) return null;
  const streaming = path.replace(/:generateContent$/u, ":streamGenerateContent");
  return description.endpoints.find((candidate) => candidate.style === operation.style && candidate.match.path === streaming) ?? null;
}

/** The path a Custom Endpoint target is sent to, with its model filled in where the path names it. */
export function customEndpointUpstream(
  description: ProviderDescription,
  operation: ProviderEndpointDeclaration,
  model: string,
): { readonly host: string; readonly path: string } | null {
  const location = operation.model;
  return matcherOf(description).upstreamFor(operation.name, location.in === "path" ? { [location.part]: model } : {});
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
