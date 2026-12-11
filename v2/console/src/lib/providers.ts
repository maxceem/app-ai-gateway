import { CUSTOM_PATH_STYLES, CUSTOM_PROVIDER_TYPE } from "@contracts/admin";
import { destinationText, keyDestinations, type RouteSetting } from "@providers/destinations";
import { BUILT_IN_PROVIDERS } from "@providers/index";
import { providerTypes } from "@providers/provider-types";
import { compilePassthrough, ProviderMatcher, upstreamRoute } from "@providers/matcher";
import type { HttpMethod, SuggestedPath } from "@providers/operation";
import { listedEndpointOf, providerEndpointOf } from "@providers/provider-endpoint";

/** What people call each built-in provider, and a custom one. A type this build does not know shows as itself. */
export function providerLabel(type: string): string {
  if (type === CUSTOM_PROVIDER_TYPE) return "Custom provider";
  return Object.hasOwn(BUILT_IN_PROVIDERS, type) ? BUILT_IN_PROVIDERS[type]!.label : type;
}

/**
 * Every place a connection's provider key can be sent, for the given settings,
 * as the gateway's own routing works it out (`@providers/destinations`), in
 * words: such as "fal.run, queue.fal.run". Empty when there is nowhere yet
 * (a custom provider with no base URL).
 */
export function keyDestinationText(type: string, setting: RouteSetting): string {
  const description = Object.hasOwn(BUILT_IN_PROVIDERS, type) ? BUILT_IN_PROVIDERS[type]! : null;
  if (description === null && type !== CUSTOM_PROVIDER_TYPE) return "";
  return destinationText(keyDestinations(description, setting));
}

/** Whether a provider type can be reached through Cloudflare AI Gateway (D13). */
export function cloudflareCapable(type: string): boolean {
  return Object.hasOwn(BUILT_IN_PROVIDERS, type) && BUILT_IN_PROVIDERS[type]!.cloudflareGateway !== undefined;
}

/** Every provider type a connection can be added for, by label, then a custom provider. */
export const PROVIDER_TYPES: { type: string; label: string }[] = providerTypes().map(({ type, label }) => ({ type, label }));

/** Where a connection sends its requests: a base URL, or Cloudflare AI Gateway. Left out: the provider's own hosts. */
export interface ConnectionRoute {
  readonly baseUrl?: string | null | undefined;
  readonly cloudflareGateway?: object | null | undefined;
}

const MATCHERS = new Map<string, ProviderMatcher>();

/**
 * A provider's suggested passthrough endpoint for a method and path (plan section 4.5): its safe defaults,
 * and whether it mints a live-session secret. Judged where the provider reads the path, as saving judges it,
 * so through Cloudflare `realtime/client_secrets` is OpenAI's `v1/realtime/client_secrets`.
 */
export function suggestedPath(type: string, method: string, path: string, route?: ConnectionRoute): SuggestedPath | null {
  if (!Object.hasOwn(BUILT_IN_PROVIDERS, type)) return null;
  const description = BUILT_IN_PROVIDERS[type]!;
  if ((description.suggestedPaths ?? []).length === 0) return null;
  let compiled;
  try {
    compiled = compilePassthrough([{ method: method as HttpMethod, path }])[0];
  } catch {
    return null;
  }
  if (compiled === undefined) return null;
  let matcher = MATCHERS.get(type);
  if (matcher === undefined) MATCHERS.set(type, (matcher = new ProviderMatcher(description)));
  // A field left out means none: never read as "through Cloudflare".
  const setting = { baseUrl: route?.baseUrl ?? null, cloudflareGateway: route?.cloudflareGateway ?? null };
  return matcher.suggestionFor(compiled, upstreamRoute(description, setting));
}

/** The API styles a custom provider's path may speak. */
export const CUSTOM_STYLES: readonly string[] = CUSTOM_PATH_STYLES;

/**
 * What an app may use a provider for, in words people choose by: each groups
 * the provider endpoints that do it, in every API shape and path the provider takes.
 * In the order the console lists them.
 */
export const CAPABILITIES = {
  text: "Chat and text",
  images: "Images",
  embeddings: "Embeddings",
  speech: "Text to speech",
  transcription: "Speech to text",
  live: "Live voice",
  agents: "Voice agents",
  media: "Image, video and audio models",
  paths: "Other endpoints",
} as const;

export type Capability = keyof typeof CAPABILITIES;

const STYLE_CAPABILITIES: Record<string, Capability> = {
  "openai-chat": "text",
  "openai-responses": "text",
  "openai-completions": "text",
  "anthropic-messages": "text",
  "gemini-generate": "text",
  "openai-images": "images",
  "openai-embeddings": "embeddings",
  "gemini-embed": "embeddings",
  "openai-speech": "speech",
  "openai-transcription": "transcription",
};

/** What a declared endpoint is for, from its API style, or else from the kind of model it serves. */
function capabilityOf(declaration: { style?: string | undefined; modelKinds?: readonly string[] | undefined; session?: unknown }): Capability {
  if (declaration.style !== undefined && Object.hasOwn(STYLE_CAPABILITIES, declaration.style)) return STYLE_CAPABILITIES[declaration.style]!;
  const kinds = declaration.modelKinds ?? [];
  if (kinds.includes("speech")) return "speech";
  if (kinds.includes("transcription")) return "transcription";
  if (kinds.includes("agent")) return "agents";
  if (declaration.session !== undefined) return "live";
  return "media";
}

/** One provider endpoint an app may allow on a connection. */
export interface EndpointChoice {
  /** Its text, as an app's routing names it, such as `POST /v1/chat/completions`. */
  endpoint: string;
  /** What it is for. */
  capability: Capability;
  /**
   * Another path to the same thing, which v1 served by its shape alone. It
   * comes with its capability and never stands on its own.
   */
  alias: boolean;
  /** Allowed by "everything" only once the route lists models (`routeAllows`): ElevenLabs' agents. */
  modelListRequired: boolean;
}

/** What an app may allow on a connection: its type's declared endpoints, and a custom provider's listed paths. */
interface ConnectionShape {
  readonly type: string;
  readonly passthrough?:
    | readonly { readonly style?: string | undefined; readonly method?: string; readonly path?: string; readonly websocket?: boolean | undefined }[]
    | undefined;
}

/**
 * The provider endpoints an app may allow on a connection, in order: its type's own declared ones,
 * or a custom provider's API-style paths, then its plain and WebSocket paths, as the gateway reads
 * them (`connectionEndpoints`). v1's other paths to the same endpoints come marked `alias`.
 */
export function endpointChoicesOf(connection: ConnectionShape): EndpointChoice[] {
  if (Object.hasOwn(BUILT_IN_PROVIDERS, connection.type)) {
    return BUILT_IN_PROVIDERS[connection.type]!.endpoints.map((declaration) => ({
      endpoint: providerEndpointOf(declaration),
      capability: capabilityOf(declaration),
      alias: declaration.v1Layout === true,
      modelListRequired: declaration.modelListRequired === true,
    }));
  }
  if (connection.type !== CUSTOM_PROVIDER_TYPE) return [];
  const paths = connection.passthrough ?? [];
  const choice = (path: (typeof paths)[number], capability: Capability): EndpointChoice => ({
    endpoint: listedEndpointOf({ method: (path.method ?? "POST") as HttpMethod, path: path.path ?? "", ...(path.websocket === true ? { websocket: true } : {}) }),
    capability,
    alias: false,
    modelListRequired: false,
  });
  // An API-style path is a POST, read as its style; the rest are passed through as they are.
  const styled = paths.filter((path) => path.style !== undefined).map((path) => choice({ ...path, method: "POST" }, capabilityOf({ style: path.style })));
  return [...styled, ...paths.filter((path) => path.style === undefined).map((path) => choice(path, "paths"))];
}

/** The capabilities a connection offers, in the console's order: only those it has an endpoint of its own for. */
export function capabilitiesOf(choices: readonly EndpointChoice[]): Capability[] {
  const offered = new Set(choices.filter((choice) => !choice.alias).map((choice) => choice.capability));
  return (Object.keys(CAPABILITIES) as Capability[]).filter((capability) => offered.has(capability));
}

/**
 * The use a model of this price-list kind needs, among the uses a provider offers. An image model
 * is Images where the provider has that use, and otherwise its media models, as a video model is.
 */
export function capabilityOfKind(kind: string | undefined, capabilities: readonly Capability[]): Capability | undefined {
  const byKind: Record<string, Capability> = {
    text: "text",
    embedding: "embeddings",
    speech: "speech",
    transcription: "transcription",
    realtime: "live",
    live: "live",
    agent: "agents",
    image: capabilities.includes("images") ? "images" : "media",
    video: "media",
  };
  const capability = kind !== undefined && Object.hasOwn(byKind, kind) ? byKind[kind] : undefined;
  return capability !== undefined && capabilities.includes(capability) ? capability : undefined;
}

/** Every endpoint "everything" allows on a connection now: all of them, but agents only once models are listed (`routeAllows`). */
export function everythingOf(choices: readonly EndpointChoice[], modelsListed: boolean): string[] {
  return choices.filter((choice) => modelsListed || !choice.modelListRequired).map((choice) => choice.endpoint);
}
