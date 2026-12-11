/**
 * First requests for an app (v1's app snippet, rebuilt on v2's declaration
 * descriptions): what the app can send today, so a new app is never left to
 * compose its first call from the reference. The console's app page and
 * `agw app snippet` both show this answer, so they never differ.
 *
 * It covers a fixed set of well-known requests on built-in providers, and
 * only those: chat completions in the OpenAI style, OpenAI responses,
 * Anthropic messages, Gemini generateContent, embeddings, image generation
 * and transcription (`STYLES`). Anything else (fill-in-the-middle, an image
 * edit, a custom provider's path, a declaration with no known body) gets a
 * short note pointing to the provider's own API reference, never a command
 * that the provider or the gateway would refuse.
 *
 * - An example appears only for an active app, on an enabled connection.
 * - Its model is the curated sample for that exact declaration
 *   (`SAMPLE_MODELS`), on the provider's own hosts; else, a model from the
 *   route's own list, labelled with a caveat. Either only when the gateway's
 *   path matcher and serving (`resolveCall`) take it for that declaration. With
 *   none, a note asks the person to pick one.
 * - It asks for a small output of its own, in the field the proxy writes a
 *   cap to (`applyOutputCap`).
 * - A Custom Endpoint is resolved to the declaration its connection actually runs, and
 *   judged the same way.
 * - An app called with a key gets curl, Node.js and Python that read the
 *   credential from an environment variable (`./snippet-request.ts`,
 *   `./snippet-code.ts`). An iOS app gets each request described in full,
 *   and as Swift: the Swift SDK sends it.
 */
import type { Context } from "hono";
import { parseServedAppConfig, routeAllows, type AppConfig, type ProviderRouting } from "../contracts/app-config.ts";
import type { OperationResponse } from "../contracts/catalog.ts";
import { UNSAFE_COMMAND_TEXT } from "../contracts/cli.ts";
import { describeConnection } from "../providers/connections.ts";
import { CUSTOM_PROVIDER_TYPE } from "../providers/custom.ts";
import { modelBodyField, type ApiStyle, type ProviderEndpointDeclaration, type ProviderDescription } from "../providers/declaration.ts";
import { readCustomAuth, readPassthrough } from "../providers/passthrough.ts";
import { customEndpointDeclaration } from "../providers/custom-endpoints.ts";
import { compiled, providerEndpointOf } from "../providers/provider-endpoint.ts";
import { applyOutputCap } from "../proxy/policy.ts";
import { priceSources, resolveCall, servedNow } from "../pricing/billability.ts";
import { PRICE_FILE } from "../pricing/price-file.ts";
import type { AdminVariables } from "./actor.ts";
import { appRow } from "./apps.ts";
import type { ConnectionRow } from "./providers.ts";
import { appKeyMode } from "../vault/split-keys.ts";
import { nodeCode, pythonCode, swiftCode, type SwiftTarget } from "./snippet-code.ts";
import { curlCommand, requestText, type SnippetCredential, type SnippetRequest, type TokenExchange } from "./snippet-request.ts";

export { shellWord } from "./snippet-request.ts";

type AdminContext = Context<{ Bindings: Env; Variables: AdminVariables }>;
type Snippet = OperationResponse<"getAppSnippet">;
type Example = Snippet["examples"][number];

const PROMPT = "Hello!";

/** The environment variable a curl example reads the app key from. */
export const APP_KEY_VARIABLE = "APP_AI_GATEWAY_KEY";
/** The one the user's issuer token is read from, for an app whose users sign in with an issuer. */
export const ISSUER_TOKEN_VARIABLE = "ISSUER_TOKEN";
/** The shell variable a gateway token is kept in, between the exchange and the request. */
const GATEWAY_TOKEN_VARIABLE = "APP_AI_GATEWAY_TOKEN";

const SWIFT_SDK = "https://github.com/maxceem/app-ai-gateway-swift";

/** The app version an example names, where the gateway requires one: a request sent with a gateway token. */
const APP_VERSION = "1.0";

/**
 * The well-known requests an example is written for, by API style: the body
 * without its model (`form` for an upload with the recording), the kind of
 * model our price list says serves it, and headers the API needs that a client
 * may not know to send, as the Custom Endpoint path adds them.
 */
interface StyleExample {
  readonly body: Readonly<Record<string, unknown>> | "form";
  readonly kind: string;
  readonly headers?: Readonly<Record<string, string>>;
}

const STYLES: Partial<Readonly<Record<ApiStyle, StyleExample>>> = {
  "openai-chat": { body: { messages: [{ role: "user", content: PROMPT }] }, kind: "text" },
  "openai-responses": { body: { input: PROMPT }, kind: "text" },
  "anthropic-messages": { body: { messages: [{ role: "user", content: PROMPT }] }, kind: "text", headers: { "anthropic-version": "2023-06-01" } },
  "gemini-generate": { body: { contents: [{ role: "user", parts: [{ text: PROMPT }] }] }, kind: "text" },
  "openai-embeddings": { body: { input: PROMPT }, kind: "embedding" },
  "openai-images": { body: { prompt: "A lighthouse at dawn" }, kind: "image" },
  "openai-transcription": { body: "form", kind: "transcription" },
};

/** The output an example asks for: small, and never above the route's or the Custom Endpoint's cap. */
const SAMPLE_OUTPUT_LIMIT = 256;

/** Whether any text in `value` holds a control character, such as a line break: such a value never goes into a command. */
function holdsControl(value: unknown): boolean {
  if (typeof value === "string") return UNSAFE_COMMAND_TEXT.test(value);
  if (Array.isArray(value)) return value.some(holdsControl);
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([key, inner]) => holdsControl(key) || holdsControl(inner));
  return false;
}

/**
 * A curated sample model for each provider endpoint an example may name one
 * for, by provider type, each one its provider lists today with no retirement
 * date in our price list. Kept small on purpose. Each is still tried through
 * `resolveCall`.
 */
export const SAMPLE_MODELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  openai: {
    "POST /v1/chat/completions": "gpt-5.4-mini",
    "POST /v1/responses": "gpt-5.4-mini",
    "POST /v1/embeddings": "text-embedding-3-small",
    "POST /v1/images/generations": "gpt-image-2.6-flare",
    "POST /v1/audio/transcriptions": "gpt-transcribe",
  },
  anthropic: { "POST /v1/messages": "claude-haiku-4-5" },
  gemini: { "POST /v1beta/models/{model}:generateContent": "gemini-3.5-flash" },
  deepseek: { "POST /chat/completions": "deepseek-v4-flash" },
  // OpenRouter reports each request's cost itself.
  openrouter: { "POST /v1/chat/completions": "openai/gpt-5.4-mini" },
};

/** Whether an example is written for this declaration: a built-in, served, well-known request that needs nothing an example cannot include. */
function covered(description: ProviderDescription, declaration: ProviderEndpointDeclaration): boolean {
  const style = declaration.style;
  return (
    description.type !== CUSTOM_PROVIDER_TYPE &&
    style !== undefined &&
    STYLES[style] !== undefined &&
    servedNow(declaration) &&
    // An image edit needs the image it edits.
    (declaration.imageFormFields ?? []).length === 0 &&
    // Only the model may be a part of its path.
    [...declaration.match.path.matchAll(/\{(\w+)/gu)].every(([, part]) => declaration.model.in === "path" && declaration.model.part === part)
  );
}

/** The kind our price list gives a model of this type, or undefined. */
function listedKind(type: string, model: string): string | undefined {
  const prices = Object.hasOwn(PRICE_FILE, type) ? PRICE_FILE[type]! : undefined;
  const entry = prices !== undefined && Object.hasOwn(prices, model) ? prices[model]! : undefined;
  return typeof entry?.kind === "string" ? entry.kind : undefined;
}

/**
 * The model an example names, and the model it is sent as, of those the
 * gateway's path matcher reads as this declaration and serving admits for it
 * (`resolveCall`, the app's rewrites applied) with a model of its kind:
 *
 * - the declaration's curated sample, known to work on it, while the
 *   connection reaches the provider's own hosts (a Cloudflare AI Gateway in
 *   front counts) and the app sends it as itself;
 * - else a model from the route's own list, marked `configured`: it works
 *   only if that model serves this Custom Endpoint.
 *
 * Null when none is.
 */
function exampleModel(
  description: ProviderDescription,
  connection: ConnectionRow,
  route: ProviderRouting,
  rewrites: AppConfig["routing"]["model_rewrites"],
  declaration: ProviderEndpointDeclaration,
): { readonly model: string; readonly sent: string; readonly configured: boolean } | null {
  const kind = STYLES[declaration.style!]!.kind;
  const sources = priceSources(connection);
  /** The model a candidate is sent as, when the path and serving take it here; null otherwise. */
  const admitted = (candidate: string): string | null => {
    if (!pathAccepts(description, declaration, candidate)) return null;
    const call = resolveCall(route, rewrites, sources, declaration, candidate);
    if (call.kind !== "admitted") return null;
    const billed = listedKind(connection.type, call.model);
    return billed === undefined || billed === kind ? call.model : null;
  };
  const samples = Object.hasOwn(SAMPLE_MODELS, connection.type) ? SAMPLE_MODELS[connection.type]! : {};
  const endpoint = providerEndpointOf(declaration);
  const sample = connection.base_url === null && Object.hasOwn(samples, endpoint) ? samples[endpoint] : undefined;
  const sentSample = sample === undefined ? null : admitted(sample);
  if (sample !== undefined && sentSample === sample) return { model: sample, sent: sample, configured: false };
  for (const candidate of new Set([...(sample !== undefined && sentSample !== null ? [sample] : []), ...(route.models ?? [])])) {
    const sent = admitted(candidate);
    if (sent !== null) return { model: candidate, sent, configured: true };
  }
  return null;
}

/**
 * Whether the gateway's own matcher reads the declaration's path, with `model`
 * filled in, as that declaration and that model: a model whose path the gateway
 * would refuse (a `/` in a path part, say) never makes an example.
 */
function pathAccepts(description: ProviderDescription, declaration: ProviderEndpointDeclaration, model: string): boolean {
  const match = compiled(description).match(declaration.match.method, filledPath(declaration, model));
  if (match?.kind !== "declared" || match.declaration !== declaration) return false;
  return declaration.model.in !== "path" || match.parts[declaration.model.part] === model;
}

/** The declaration's path with its model filled in. */
function filledPath(declaration: ProviderEndpointDeclaration, model: string): string {
  const location = declaration.model;
  const path = declaration.match.path.replace(/^\/+/u, "");
  return location.in === "path" ? path.replace(`{${location.part}}`, encodeURIComponent(model)) : path;
}

/**
 * The request to a covered declaration at `url`: a form or JSON, as its style
 * says, with the model where the proxy reads it (`modelBodyField`); `model` is
 * null for a Custom Endpoint, which sends none. A JSON body asks for a small output of
 * its own, never above the route's or the Custom Endpoint's cap, in the field the
 * proxy writes a cap to (`applyOutputCap`).
 */
function requestFor(url: string, declaration: ProviderEndpointDeclaration, model: string | null, outputCap: number | undefined): SnippetRequest {
  const style = STYLES[declaration.style!]!;
  const field = model === null ? null : modelBodyField(declaration);
  const base = { method: declaration.match.method, url };
  if (style.body === "form") {
    return {
      ...base,
      headers: { ...style.headers },
      ...(field === null ? {} : { form: { [field]: model! } }),
      file: { field: declaration.audioFormFields?.[0] ?? "file", name: "audio.mp3" },
    };
  }
  const body: Record<string, unknown> = { ...(field === null ? {} : { [field]: model }), ...style.body };
  applyOutputCap(declaration, body, Math.min(SAMPLE_OUTPUT_LIMIT, outputCap ?? SAMPLE_OUTPUT_LIMIT));
  return { ...base, headers: { ...style.headers, "Content-Type": "application/json" }, body };
}

/** How this app's requests prove who calls: a credential curl sends (after an exchange, for an issuer app), or a line for a person; and what to know about it. */
function callerOf(
  config: AppConfig,
  base: string,
  appId: string,
): {
  credential: SnippetCredential | null;
  exchange?: TokenExchange;
  line: string;
  endUser: Record<string, string>;
  /** Headers the gateway requires of this kind of caller, besides its credential. */
  required: Record<string, string>;
  notes: string[];
  /** For an iOS app: whether its users sign in with an issuer. */
  issuer?: boolean;
} {
  const authentication = config.authentication;
  if (authentication.type === "apple_app_attest") {
    return {
      credential: null,
      line: "(The Swift SDK adds the gateway token and the App Attest proof.)",
      endUser: {},
      // A request with a gateway token names the app's version (`X-App-Version`).
      required: { "X-App-Version": APP_VERSION },
      notes: [
        `This iOS app signs every request with App Attest, which curl cannot do. Send these requests from the app with the Swift SDK, as the Swift examples do. Add the package to your app first: ${SWIFT_SDK}`,
      ],
      issuer: authentication.end_user.source === "issuer",
    };
  }
  const endUser = authentication.end_user;
  if (endUser.source === "issuer") {
    return {
      credential: { header: "Authorization", scheme: "Bearer", variable: GATEWAY_TOKEN_VARIABLE },
      exchange: { url: `${base}/v2/apps/${appId}/auth/token`, keyVariable: APP_KEY_VARIABLE, tokenVariable: ISSUER_TOKEN_VARIABLE, into: GATEWAY_TOKEN_VARIABLE },
      line: "Authorization: Bearer <a gateway token, exchanged for an app key and the user's token>",
      endUser: {},
      // A request with a gateway token names the app's version (`X-App-Version`).
      required: { "X-App-Version": APP_VERSION },
      notes: [
        `This app's users sign in with their own issuer. Set ${APP_KEY_VARIABLE} to an app key and ${ISSUER_TOKEN_VARIABLE} to the user's token: each example first exchanges them for a gateway token, and sends the request with it.`,
      ],
    };
  }
  const notes = [`Set ${APP_KEY_VARIABLE} to one of this app's keys. Keep the key on your server: anyone who has it can call the app.`];
  const headers: Record<string, string> = {};
  if (endUser.source === "header") {
    headers[endUser.header] = "user-123";
    notes.push(`Each request names its end user in ${endUser.header}; user-123 stands for yours.`);
  }
  return {
    credential: { header: "Authorization", scheme: "Bearer", variable: APP_KEY_VARIABLE },
    line: `Authorization: Bearer <an app key, from ${APP_KEY_VARIABLE}>`,
    endUser: headers,
    required: {},
    notes,
  };
}

/** A connection's description, as the request path reads it. */
function describe(connection: ConnectionRow): ProviderDescription | null {
  return describeConnection({
    type: connection.type,
    baseUrl: connection.base_url,
    passthrough: readPassthrough(connection.passthrough_json),
    customAuth: readCustomAuth(connection.passthrough_json),
  });
}

/** "a, b and c": several names in a sentence. */
function names(list: readonly string[]): string {
  return list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

export async function getAppSnippet(c: AdminContext): Promise<Response> {
  const accountId = c.get("actor").accountId;
  const row = await appRow(c.env.DB, accountId, c.req.param("app")!);
  const origin = new URL(c.req.url).origin;
  const answer = (examples: Example[], notes: string[], setup?: string[]) =>
    c.json({ app_id: row.id, base_url: origin, examples, notes, ...(setup === undefined ? {} : { setup }) } satisfies Snippet);
  // A disabled app's requests are all refused: nothing to run until it is turned on.
  if (row.status !== "active") {
    return answer([], ["This app is disabled: every request to it is refused. Turn it on in the console, or with agw app update --status active, to get examples."]);
  }
  let config: AppConfig;
  try {
    config = parseServedAppConfig(JSON.parse(row.config_json)).config;
  } catch {
    return answer([], ["This app's stored settings cannot be read, so no example is shown. Save the app again in the console to fix them."]);
  }
  const { results } = await c.env.DB.prepare("SELECT * FROM provider_connection WHERE account_id = ?").bind(accountId).all<ConnectionRow>();
  const connections = new Map(results.map((connection) => [connection.slug, connection]));
  const caller = callerOf(config, origin, row.id);
  // An iOS app sends its publishable key while split keys are on or being set up for the account.
  const swiftClient =
    caller.credential === null ? { appId: row.id, baseUrl: origin, issuer: caller.issuer === true, publishableKey: (await appKeyMode(c.env, accountId)) !== "off" } : null;
  const notes = [...caller.notes];
  const examples: Example[] = [];
  /**
   * Adds an example. Every value from the app's settings reaches the command
   * only single-quoted (`shellWord`); a value with a control or invisible
   * character gets no command at all, only a note. A caveat is plain text
   * beside the command, never part of it.
   */
  const add = (example: Pick<Example, "provider" | "custom_endpoint" | "provider_endpoint" | "style" | "model" | "caveat">, built: SnippetRequest, target: SwiftTarget) => {
    const who = example.custom_endpoint === undefined ? `${example.provider}: ${example.provider_endpoint}` : `The Custom Endpoint ${example.custom_endpoint}`;
    // The end user's header must not be one the example itself sends. The gateway refuses the credential's and the content type as an end-user header.
    const own = new Set(Object.keys(built.headers).map((name) => name.toLowerCase()));
    const clash = Object.keys(caller.endUser).find((name) => own.has(name.toLowerCase()));
    if (clash !== undefined) {
      notes.push(`${who} has no example: this app names its end user in ${clash}, a header the request itself must send.`);
      return;
    }
    const request: SnippetRequest = { ...built, headers: { ...caller.endUser, ...caller.required, ...built.headers } };
    if (holdsControl([example.model, request.url, request.headers, request.body, request.form])) {
      notes.push(`${who} has no example: a value it would send holds a control or invisible character, such as a line break or a zero-width joiner.`);
      return;
    }
    if (example.caveat !== undefined) notes.push(`${who}: ${example.caveat}`);
    examples.push({
      ...example,
      method: request.method,
      url: request.url,
      headers: { ...request.headers },
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.form === undefined ? {} : { form: { ...request.form } }),
      ...(request.file === undefined ? {} : { file: { ...request.file } }),
      text: caller.credential === null ? requestText(request, caller.line) : curlCommand(request, caller.credential, caller.exchange),
      ...(caller.credential === null
        ? { swift: swiftCode(request, target, swiftClient!) }
        : {
            curl: curlCommand(request, caller.credential, caller.exchange),
            node: nodeCode(request, caller.credential, caller.exchange),
            python: pythonCode(request, caller.credential, caller.exchange),
          }),
    });
  };
  /** The connection a route or Custom Endpoint names, when it can serve; otherwise a note says why. */
  const usable = (slug: string, what: string): ConnectionRow | null => {
    const connection = connections.get(slug);
    if (connection === undefined) notes.push(`${what} names ${slug}, which is none of your provider connections, so it has no example.`);
    else if (connection.status !== "active") notes.push(`${what} uses the provider connection ${slug}, which is disabled: turn it on to get an example.`);
    else return connection;
    return null;
  };

  // With `all_providers`, every active connection the routing leaves out, for everything it offers.
  const routes: [string, ProviderRouting][] = [
    ...Object.entries(config.routing.providers),
    ...(config.routing.all_providers === true
      ? [...connections.values()].filter((one) => one.status === "active" && !Object.hasOwn(config.routing.providers, one.slug)).map((one): [string, ProviderRouting] => [one.slug, {}])
      : []),
  ];
  for (const [slug, route] of routes) {
    const connection = usable(slug, `The route ${slug}`);
    const description = connection === null ? null : describe(connection);
    if (connection === null || description === null) continue;
    const seen = new Set<ApiStyle>();
    const elsewhere: string[] = [];
    const unpicked: string[] = [];
    // Naming none, every endpoint it allows, but not v1's other paths to the same ones.
    const provider = compiled(description);
    const allowed =
      route.provider_endpoints ?? description.endpoints.filter((one) => one.v1Layout !== true && routeAllows(route, provider.endpointOf(one), one)).map((one) => provider.endpointOf(one));
    for (const name of allowed) {
      const declaration = provider.declaration(name);
      if (declaration === null || !covered(description, declaration)) {
        elsewhere.push(name);
        continue;
      }
      if (seen.has(declaration.style!)) continue;
      const picked = exampleModel(description, connection, route, config.routing.model_rewrites, declaration);
      if (picked === null) {
        unpicked.push(name);
        continue;
      }
      const { model, sent, configured } = picked;
      const as = sent === model ? model : `${model}, sent as ${sent}`;
      seen.add(declaration.style!);
      add(
        {
          provider: slug,
          provider_endpoint: name,
          style: declaration.style!,
          model,
          ...(configured ? { caveat: `Uses this app's configured model ${as}: it works if ${sent} supports this provider endpoint.` } : {}),
        },
        requestFor(`${origin}/v2/apps/${row.id}/proxy/${slug}/${filledPath(declaration, model)}`, declaration, model, route.max_output_tokens),
        { provider: slug, providerPath: filledPath(declaration, model) },
      );
    }
    // Passthrough endpoints are sent as they are: there is no request to show, only where it goes.
    const passthrough = route.passthrough ?? [];
    if (passthrough.length > 0) {
      const listed = names(passthrough.map((entry) => `${entry.method} ${entry.path}`));
      notes.push(
        `${slug}: the passthrough ${passthrough.length === 1 ? "endpoint" : "endpoints"} ${listed} ${passthrough.length === 1 ? "has" : "have"} no example here. Send ${passthrough.length === 1 ? "it" : "them"} as the provider's own API reference describes, to ${origin}/v2/apps/${row.id}/proxy/${slug}/ followed by the path.`,
      );
    }
    // A route naming no endpoints allows everything: one line, not one per endpoint it has no example for.
    if (route.provider_endpoints === undefined) {
      if (seen.size === 0) notes.push(`${slug} has no example here: it allows any model, so none is picked. List a model for it in the app's provider settings to get one.`);
      continue;
    }
    if (unpicked.length > 0) {
      notes.push(`${slug}: ${names(unpicked)} ${unpicked.length === 1 ? "has" : "have"} no example: pick a model for ${unpicked.length === 1 ? "it" : "them"} and list it in the route.`);
    }
    if (elsewhere.length > 0) {
      notes.push(
        `${slug}: ${names(elsewhere)} ${elsewhere.length === 1 ? "has" : "have"} no example here. Send ${elsewhere.length === 1 ? "it" : "them"} as the provider's own API reference describes, to ${origin}/v2/apps/${row.id}/proxy/${slug}/.`,
      );
    }
  }

  for (const [slug, customEndpoint] of Object.entries(config.custom_endpoints ?? {})) {
    const connection = usable(customEndpoint.provider, `The Custom Endpoint ${slug}`);
    const description = connection === null ? null : describe(connection);
    if (connection === null || description === null) continue;
    // Fixed parameters are merged into the body: what it becomes cannot be known safe.
    if (customEndpoint.params !== undefined && Object.keys(customEndpoint.params).length > 0) {
      notes.push(
        `The Custom Endpoint ${slug} sets fixed parameters, so it has no example here. Send its request as its provider's own API reference describes, without a model, to ${origin}/v2/apps/${row.id}/endpoints/${slug}.`,
      );
      continue;
    }
    // The declaration the Custom Endpoint's connection actually runs.
    const style = compiled(description).declaration(customEndpoint.provider_endpoint)?.style;
    const declaration = style === undefined ? null : customEndpointDeclaration(description, style, customEndpoint.provider_endpoint, customEndpoint.model);
    if (declaration === null || !covered(description, declaration)) {
      notes.push(`The Custom Endpoint ${slug} has no example here. Send its request as its provider's own API reference describes, without a model, to ${origin}/v2/apps/${row.id}/endpoints/${slug}.`);
      continue;
    }
    add(
      { custom_endpoint: slug, provider_endpoint: providerEndpointOf(declaration), style: declaration.style!, model: null },
      requestFor(`${origin}/v2/apps/${row.id}/endpoints/${slug}`, { ...declaration, match: { ...declaration.match, method: "POST" } }, null, customEndpoint.max_output_tokens),
      { customEndpoint: slug },
    );
  }

  if (routes.length === 0 && Object.keys(config.custom_endpoints ?? {}).length === 0) {
    notes.push("This app has no provider routes yet. Add one in the console, or with agw app update, to get an example.");
  }
  return answer(examples, notes, caller.notes);
}
