import { CUSTOM_PATH_STYLES, CUSTOM_PROVIDER_TYPE } from "@contracts/admin";
import { destinationText, keyDestinations, type RouteSetting } from "@providers/destinations";
import { BUILT_IN_PROVIDERS } from "@providers/index";
import { providerTypes } from "@providers/provider-types";
import { AGENT_OPERATION } from "@contracts/app-config";
import { connectionOperations, CUSTOM_PATHS_OPERATION } from "@contracts/connection-operations";
import { declaredOperation } from "@providers/custom-endpoints";
import { compilePassthrough, ProviderMatcher, upstreamRoute } from "@providers/matcher";
import { LIVE_TOKEN, PASSTHROUGH, WEBSOCKET } from "@providers/passthrough";
import type { HttpMethod, SuggestedPath } from "@providers/operation";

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
 * the operations that do it, in every API shape and path the provider takes.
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

/** What an operation is for, from its API style, or else from the kind of model it serves. */
function capabilityOf(operation: { style?: string | undefined; modelKinds?: readonly string[] | undefined; session?: unknown }): Capability {
  if (operation.style !== undefined && Object.hasOwn(STYLE_CAPABILITIES, operation.style)) return STYLE_CAPABILITIES[operation.style]!;
  const kinds = operation.modelKinds ?? [];
  if (kinds.includes("speech")) return "speech";
  if (kinds.includes("transcription")) return "transcription";
  if (kinds.includes("agent")) return "agents";
  if (operation.session !== undefined) return "live";
  return "media";
}

export interface OperationChoice {
  name: string;
  /** A live session, which the relay serves in a later release. */
  session: boolean;
  /** What it is for. */
  capability: Capability;
  /**
   * Another path to the same thing, which v1 served by its shape alone. It
   * comes with its capability and never stands on its own.
   */
  alias: boolean;
  /** The requests it serves, each as its method and path, such as `POST v1/chat/completions`. */
  endpoints: string[];
}

/** What an app may enable on a connection: its type's operations, and what a custom provider's endpoints add. */
interface ConnectionShape {
  readonly type: string;
  readonly passthrough?:
    | readonly { readonly style?: string | undefined; readonly method?: string; readonly path?: string; readonly websocket?: boolean | undefined }[]
    | undefined;
}

/**
 * The operations an app may enable on a connection, in order: its type's own,
 * a custom provider's operation for each API style it lists, then
 * `custom.paths` when it lists plain or WebSocket endpoints.
 */
export function operationsOf(connection: ConnectionShape): OperationChoice[] {
  const description = Object.hasOwn(BUILT_IN_PROVIDERS, connection.type) ? BUILT_IN_PROVIDERS[connection.type] : undefined;
  const declared = new Map((description?.endpoints ?? []).map((operation) => [operation.name, operation]));
  return connectionOperations(connection, [...declared.keys()]).map((name) => {
    const operation = declared.get(name);
    const paths = name === CUSTOM_PATHS_OPERATION;
    // `custom.paths` is not an API style: it stands for the plain and WebSocket endpoints.
    const style = !paths && name.startsWith(`${CUSTOM_PROVIDER_TYPE}.`) ? name.slice(CUSTOM_PROVIDER_TYPE.length + 1) : undefined;
    const listed = (connection.passthrough ?? []).filter((path) => (paths ? path.style === undefined : style !== undefined && path.style === style));
    return {
      name,
      session: operation?.session !== undefined,
      capability: paths ? "paths" : capabilityOf(operation ?? { style }),
      alias: operation?.v1Layout === true,
      endpoints:
        operation !== undefined
          ? [`${operation.match.method} ${operation.match.path}`]
          : listed.map((path) => `${path.method ?? "POST"} ${path.path ?? ""}${path.websocket === true ? " (WebSocket)" : ""}`),
    };
  });
}

/** The capabilities a connection offers, in the console's order: only those it has an operation of its own for. */
export function capabilitiesOf(operations: readonly OperationChoice[]): Capability[] {
  const offered = new Set(operations.filter((operation) => !operation.alias).map((operation) => operation.capability));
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

/** Every operation "everything" allows on a connection now: all of them, but agents only once models are listed (`routeAllows`). */
export function everythingOf(operations: readonly OperationChoice[], modelsListed: boolean): string[] {
  return operations.filter((operation) => modelsListed || operation.name !== AGENT_OPERATION).map((operation) => operation.name);
}

/** Words for the requests that have no single path of their own. */
const OTHER_ENDPOINTS: Readonly<Record<string, string>> = {
  [PASSTHROUGH]: "Passthrough endpoint",
  [LIVE_TOKEN]: "Live session token",
  [WEBSOCKET]: "WebSocket endpoint",
};

/**
 * Where a request went at its provider, such as `/v1/chat/completions`: what
 * the console shows for an operation, since its internal name (`openai.chat`)
 * means nothing to a person. One this build does not know keeps its name.
 */
export function endpointLabel(operation: string): string {
  const declared = declaredOperation(operation);
  if (declared !== null) return `/${declared.match.path}`;
  return OTHER_ENDPOINTS[operation] ?? operation;
}

/** The built-in provider type an operation belongs to, from its name (`openai.chat`), for its mark. */
export function endpointProvider(operation: string): string | undefined {
  const type = operation.split(".")[0]!;
  return operation.includes(".") && Object.hasOwn(BUILT_IN_PROVIDERS, type) ? type : undefined;
}
