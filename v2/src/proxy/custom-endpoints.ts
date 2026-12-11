/**
 * Custom Endpoints: `POST /v2/apps/{app}/endpoints/{slug}` (plan section 4.4,
 * D13), as in v1.
 *
 * The app sends only its request's own content. The Custom Endpoint names the
 * provider connection, the provider endpoint, the model, fixed parameters and an
 * output cap, and a fallback chain of more connections and models to try.
 *
 * In order:
 *
 * 1. The caller is checked as on the proxy (`serveCaller`).
 * 2. The body is read once. A JSON body gets the Custom Endpoint's `params` merged in,
 *    winning over the app's values. A transcription is a multipart upload,
 *    and so may an image edit be; an upload is parsed whole once, and each
 *    attempt sets its own model in it. Every other API takes JSON only.
 * 3. Each target of the chain becomes an attempt. The first must work: a
 *    missing connection, a declaration it cannot serve or a key that cannot
 *    be opened is refused, before anything is spent (a fallback's key is
 *    opened only when the chain reaches it); a
 *    model whose price has gone since the Custom Endpoint was saved is served and
 *    priced later. A fallback that cannot work is left out of the chain. A
 *    disabled first connection is a pause: the chain goes on to its
 *    fallbacks, and only with none left is it refused.
 * 4. The request is admitted once, for the whole chain.
 * 5. The attempts are sent in order (`sendAttempts`): a target that gets no
 *    answer, a 429 or a 5xx is followed by the next. Every attempt is one
 *    charge; a failed one costs nothing.
 *
 * A Custom Endpoint's models are its own: the app's model rewrites do not apply.
 * The client's query is never sent upstream, except Gemini's `alt=sse`,
 * which picks its streaming method (v1).
 */
import { timedAdmission, timingsOf } from "./timing.ts";
import { assertAppServes, loadRequestApp } from "../apps/app-records.ts";
import { CUSTOM_ENDPOINT_SLUG_PATTERN, type CustomEndpoint, type CustomEndpointFallback } from "../contracts/app-config.ts";
import { GatewayError } from "../core/errors.ts";
import { timeOrderedId } from "../core/ids.ts";
import { log } from "../core/log.ts";
import { UNRECOGNIZED } from "../diagnostics/rejection-events.ts";
import { admitRequest } from "../limits/admission.ts";
import { priceSources, resolveCustomEndpointTarget } from "../pricing/billability.ts";
import {
  sealedCredentials,
  connectionDescription,
  loadConnection,
  type ConnectionRecord,
  type SealedCredentials,
} from "../providers/connections.ts";
import { clientKeyHeaders, type ApiStyle, type ProviderEndpointDeclaration, type ProviderDescription } from "../providers/declaration.ts";
import { attemptCopy, customEndpointDeclaration, customEndpointUpstream } from "../providers/custom-endpoints.ts";
import { compiled, providerEndpointOf } from "../providers/provider-endpoint.ts";
import { keyAuth } from "../providers/route.ts";
import type { CallAttempt } from "./call-charge.ts";
import { judgedAlternatives, pinnedModels } from "./alternatives.ts";
import { requestedServiceMode } from "./meter.ts";
import { applyOutputCap, pinServingProviders, refuseBackground, requestStreamUsage } from "./policy.ts";
import { removeOutbound, removeOutboundForm, requestFacts } from "./request-fields.ts";
import {
  jsonBody,
  meteredTranscriptionFormat,
  parseForm,
  refusal,
  sendAttempts,
  serveCaller,
  clientSide,
  costReportOf,
  type Caller,
  type OutgoingBody,
  type PreparedAttempt,
  type ProxyContext,
} from "./serve.ts";

/** Headers an API needs that a client calling a Custom Endpoint may not know to send (v1's `requiredHeaders`). */
const STYLE_HEADERS: Partial<Record<ApiStyle, Readonly<Record<string, string>>>> = {
  "anthropic-messages": { "anthropic-version": "2023-06-01" },
};

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Merges the Custom Endpoint's parameters over the app's body; the Custom Endpoint's values win, nested objects merged (v1). */
export function deepMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    // `__proto__` would set the prototype instead of storing a key.
    if (key === "__proto__") continue;
    const current = Object.hasOwn(result, key) ? result[key] : undefined;
    result[key] = plainObject(current) && plainObject(value) ? deepMerge(current, value) : value;
  }
  return result;
}

/** The request as read once: a JSON body with the Custom Endpoint's parameters in, or an upload. */
type CustomEndpointBody = { readonly kind: "json"; readonly body: Record<string, unknown> } | { readonly kind: "form"; readonly form: FormData };

/** Whether the declaration's request may be an upload besides JSON (`uploads`), as an image edit is. Transcription always takes one. */
function takesUpload(declaration: ProviderEndpointDeclaration): boolean {
  return declaration.uploads === true;
}

async function customEndpointBody(caller: Caller, contentType: string, customEndpoint: CustomEndpoint, style: ApiStyle, declaration: ProviderEndpointDeclaration): Promise<CustomEndpointBody> {
  const bytes = await caller.readBody();
  if (style === "openai-transcription") {
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      throw new GatewayError(400, "invalid_request", "This Custom Endpoint takes a multipart/form-data upload");
    }
    // Parsed whole, as v1 does: each attempt sets its own model in it.
    const form = await parseForm(bytes, contentType);
    if (!form.has("file")) throw new GatewayError(400, "invalid_request", "A file field is required");
    return { kind: "form", form };
  }
  // An image edit may be an upload too, sent as a form, each attempt setting
  // its own model in it; `params` merge into JSON only. Any other API is
  // JSON, so its output cap and background checks always apply.
  if (takesUpload(declaration) && contentType.toLowerCase().startsWith("multipart/form-data")) {
    return { kind: "form", form: await parseForm(bytes, contentType) };
  }
  return { kind: "json", body: deepMerge(jsonBody(bytes), customEndpoint.params ?? {}) };
}

/** A copy of an upload, so each attempt can set its own fields. Files are shared, not copied. */
function copyForm(form: FormData): FormData {
  const copy = new FormData();
  for (const [name, value] of form) copy.append(name, value);
  return copy;
}

/** A form's text fields for the readers, first value of each. */
function formText(form: FormData): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const [name, value] of form) {
    if (typeof value === "string" && !Object.hasOwn(record, name)) record[name] = value;
  }
  return record;
}

/** Why a target cannot be an attempt. On the first target it is the answer; on a fallback, it is left out. */
class TargetProblem extends Error {
  constructor(readonly error: GatewayError) {
    super(error.message);
  }
}

export interface TargetInput {
  readonly slug: string;
  readonly caller: Caller;
  readonly customEndpoint: CustomEndpoint;
  readonly style: ApiStyle;
  readonly body: CustomEndpointBody;
  /** The caller asked for Gemini's stream with `?alt=sse`. */
  readonly streaming: boolean;
  readonly connection: ConnectionRecord;
  readonly description: ProviderDescription;
  readonly credentials: () => Promise<SealedCredentials>;
  readonly target: Pick<CustomEndpointFallback, "provider_endpoint" | "model">;
  /** The chain's first target, which is served even when its price has gone since the Custom Endpoint was saved. */
  readonly primary: boolean;
  readonly requestId: string;
  readonly seq: number;
  readonly startedAt: number;
}

/** One target of the chain as an attempt ready to send, or a `TargetProblem`. Exported for the tests of its billing facts. */
export function targetAttempt(input: TargetInput): PreparedAttempt {
  const { connection, description, target, customEndpoint, style } = input;
  // Resolved by the one rule saving runs too (`resolveCustomEndpointTarget`): the
  // declaration, its streaming sibling, and whether the target can be billed.
  // A first target whose price has gone since is still served, and priced
  // later (`unresolved`), as a listed model on the proxy is.
  const call = resolveCustomEndpointTarget(description, style, target, priceSources(connection), { primary: input.primary, streaming: input.streaming });
  if (call.kind === "refused" && call.reason === "no_declaration") {
    throw new TargetProblem(
      new GatewayError(502, "provider_unavailable", `Provider connection ${connection.slug} cannot serve this Custom Endpoint's ${style} requests`),
    );
  }
  if (call.kind === "refused") {
    throw new TargetProblem(
      new GatewayError(400, "pricing_not_configured", `Model ${call.model} has no price that ${providerEndpointOf(call.declaration)} can bill`, undefined, {
        data: { model: call.model, provider_endpoint: providerEndpointOf(call.declaration) },
      }),
    );
  }
  const { declaration, model, bill } = call;
  const price = bill.price;
  const upstream = customEndpointUpstream(description, declaration, model);
  if (upstream === null) {
    throw new TargetProblem(new GatewayError(400, "invalid_request", `Model ${model} cannot be sent in the path of ${providerEndpointOf(declaration)}`));
  }
  const location = declaration.model;
  let build: () => OutgoingBody;
  let fields: Record<string, unknown>;
  if (input.body.kind === "json") {
    const merged = input.body.body;
    const shaped = (): Record<string, unknown> => {
      const body = attemptCopy(merged);
      if (location.in === "body") body[location.field] = model;
      // The path names the model; the body names none, as v1.
      else delete body.model;
      // A field that brings its own models (an Agent API `effort`) is sent with the Custom Endpoint's model as its only one.
      pinnedModels(description, declaration, body, model);
      // Webhook fields, and fetch fields the declaration does not need, never reach the provider.
      removeOutbound(declaration, body, new URLSearchParams());
      return body;
    };
    // Judged now, on a copy, so a refusal comes before admission. The body is built again when sent.
    const judged = shaped();
    refuseBackground(declaration, judged);
    applyOutputCap(declaration, judged, customEndpoint.max_output_tokens);
    // A Custom Endpoint fixes its model: another the provider could serve instead is
    // allowed only when it is that same model.
    judgedAlternatives(description, declaration, judged, { allowed: [model], sources: priceSources(connection), baseUrl: connection.baseUrl });
    fields = judged;
    build = () => {
      const body = shaped();
      applyOutputCap(declaration, body, customEndpoint.max_output_tokens);
      requestStreamUsage(declaration, body);
      pinServingProviders(description, connection.servingProviders, body);
      return { bytes: new TextEncoder().encode(JSON.stringify(body)), contentType: "application/json" };
    };
  } else {
    const upload = input.body.form;
    const format = meteredTranscriptionFormat(
      declaration,
      description,
      new Map([["response_format", upload.getAll("response_format").map((value) => (typeof value === "string" ? value : null))]]),
    );
    fields = { ...formText(upload), ...(location.in === "form" || location.in === "body" ? { [location.field]: model } : {}) };
    build = () => {
      const form = copyForm(upload);
      // Webhook fields, and fetch fields the declaration does not need, never reach the provider.
      removeOutboundForm(declaration, form);
      if (location.in === "form" || location.in === "body") form.set(location.field, model);
      if (format !== null) form.set("response_format", format);
      return { form, contentType: null };
    };
  }
  const mode = requestedServiceMode(description, declaration, connection.baseUrl, fields, model);
  // What the meter takes from the request, and the values its rates depend on, as on the proxy.
  // A Custom Endpoint sends no client query.
  const facts = requestFacts(declaration, { body: fields, query: new URLSearchParams() }, price?.price ?? null, input.caller.facts);
  const attempt: CallAttempt = {
    requestId: input.requestId,
    seq: input.seq,
    accountId: connection.accountId,
    appId: input.caller.identity.appId,
    identity: input.caller.identity,
    providerType: connection.type,
    connectionId: connection.id,
    providerSlug: connection.slug,
    providerEndpoint: providerEndpointOf(declaration),
    ...costReportOf(declaration),
    model,
    customEndpoint: input.slug,
    price,
    reportsCost: bill.reportsCost,
    requestedMode: mode.mode,
    ...(mode.unknown !== undefined ? { requestedModeUnknown: mode.unknown } : {}),
    startedAt: input.startedAt,
    appVersion: input.caller.appVersion,
    clientTraceId: input.caller.clientTraceId,
    ...facts,
  };
  const defaultHeaders = declaration.style === undefined ? undefined : STYLE_HEADERS[declaration.style];
  return {
    connection,
    description,
    declaration,
    hostKey: upstream.host,
    path: upstream.path,
    // Gemini's streaming method takes `alt=sse`, whenever the caller asked for it.
    query: input.streaming && declaration.match.path.endsWith(":streamGenerateContent") ? "?alt=sse" : "",
    credentials: input.credentials,
    body: build,
    attempt,
    ...(defaultHeaders === undefined ? {} : { defaultHeaders }),
    // A Custom Endpoint's targets are calls: stored where the caller's request is.
    ...(input.caller.storesConversation && declaration.lifecycle === "call" ? { storesConversation: true as const } : {}),
  };
}

export async function customEndpointHandler(c: ProxyContext): Promise<Response> {
  const startedAt = Date.now();
  const appId = c.req.param("app");
  if (!appId) throw new GatewayError(400, "invalid_request", "App id is required");
  const slug = c.req.param("slug") ?? "";
  const app = await loadRequestApp(c, appId);
  assertAppServes(c.env, app);
  // Only a Custom Endpoint the app has is looked up further, as on the proxy.
  const customEndpoint = CUSTOM_ENDPOINT_SLUG_PATTERN.test(slug) && Object.hasOwn(app.customEndpoints, slug) ? app.customEndpoints[slug] : undefined;
  const first = customEndpoint === undefined ? null : await loadConnection(c.env, app.accountId, customEndpoint.provider);
  const firstDescription = first === null ? null : connectionDescription(first);

  return serveCaller(
    c,
    {
      app,
      startedAt,
      // A Custom Endpoint the app does not have is the caller's text: never stored.
      providerSlug: customEndpoint?.provider ?? UNRECOGNIZED,
      ...(firstDescription === null ? {} : { providerAuthHeaders: clientKeyHeaders(firstDescription) }),
    },
    async (caller) => {
      if (customEndpoint === undefined) throw new GatewayError(404, "endpoint_not_found", `This app has no Custom Endpoint ${slug}`);
      caller.facts.providerEndpoint = customEndpoint.provider_endpoint;
      caller.facts.model = customEndpoint.model;
      // The first target must work: with its connection gone, nothing is spent (step 3).
      if (first === null || firstDescription === null) {
        throw new GatewayError(502, "provider_not_configured", `No provider connection ${customEndpoint.provider} is set up for this app`);
      }
      // The first target's connection decides the API style, and its own declaration how the body is read.
      const declared = compiled(firstDescription).declaration(customEndpoint.provider_endpoint);
      const style = declared?.style;
      if (declared === null || style === undefined) {
        throw new GatewayError(502, "provider_unavailable", `Provider connection ${customEndpoint.provider} does not serve ${customEndpoint.provider_endpoint}`);
      }
      const resolved = customEndpointDeclaration(firstDescription, style, customEndpoint.provider_endpoint, customEndpoint.model) ?? declared;
      const body = await customEndpointBody(caller, c.req.header("content-type") ?? "", customEndpoint, style, resolved);
      const streaming = style === "gemini-generate" && new URL(c.req.url).searchParams.get("alt") === "sse";
      const requestId = timeOrderedId(startedAt);

      const targets: (Pick<CustomEndpointFallback, "provider" | "provider_endpoint" | "model">)[] = [
        { provider: customEndpoint.provider, provider_endpoint: customEndpoint.provider_endpoint, model: customEndpoint.model },
        ...(customEndpoint.fallback ?? []),
      ];
      const connections = new Map<string, ConnectionRecord | null>([[customEndpoint.provider, first]]);
      const attempts: PreparedAttempt[] = [];
      // Every target's key header, a skipped one's too: no client value in any of them reaches any attempt.
      const keyHeaders: string[] = [];
      let paused: GatewayError | null = null;
      for (const [index, target] of targets.entries()) {
        const primary = index === 0;
        try {
          let connection = connections.get(target.provider);
          if (connection === undefined) {
            connection = await loadConnection(c.env, app.accountId, target.provider);
            connections.set(target.provider, connection);
          }
          const description = connection === null ? null : connectionDescription(connection);
          if (connection === null || description === null) {
            throw new TargetProblem(
              new GatewayError(502, "provider_not_configured", `No provider connection ${target.provider} is set up for this app`),
            );
          }
          keyHeaders.push(...clientKeyHeaders(description), keyAuth(connection, description, style).header);
          if (connection.status === "disabled") {
            const error = new GatewayError(502, "provider_disabled", `Provider connection ${target.provider} is disabled`);
            // Disabling is a deliberate pause: the chain goes on to its fallbacks.
            if (primary) paused = error;
            continue;
          }
          // The first target's credentials are checked before admission, so a
          // connection with none is refused before anything is spent, as v1. A
          // fallback's are checked only when the chain reaches it. They stay
          // sealed: the vault opens them when it sends the call (plan step 8i).
          const share = caller.identity.keyShare;
          const checked = primary ? sealedCredentials(connection, share) : null;
          const open = connection;
          const credentials = checked !== null ? () => Promise.resolve(checked) : () => Promise.resolve().then(() => sealedCredentials(open, share));
          attempts.push(
            targetAttempt({
              slug,
              caller,
              customEndpoint,
              style,
              body,
              streaming,
              connection,
              description,
              credentials,
              target,
              primary,
              requestId,
              seq: index + 1,
              startedAt,
            }),
          );
        } catch (error) {
          const problem = error instanceof TargetProblem ? error.error : error;
          if (primary) throw problem;
          // A fallback is left out either because it cannot work (its
          // connection, declaration or price: the save that wrote it checked
          // them), or because it refuses this request (a background option,
          // an output field over the cap, a transcription format). Logged
          // apart, so the monitor alerts on the first only.
          const refusedRequest = !(error instanceof TargetProblem) && problem instanceof GatewayError && problem.status < 500;
          log("warn", refusedRequest ? "endpoint_fallback_refused_request" : "endpoint_fallback_skipped", {
            app: app.id,
            custom_endpoint: slug,
            providerSlug: target.provider,
            code: problem instanceof GatewayError ? problem.code : "internal_error",
          });
        }
      }
      const [head, ...rest] = attempts;
      if (head === undefined) {
        throw paused ?? new GatewayError(502, "provider_not_configured", "No provider connection of this Custom Endpoint can serve it");
      }

      await timedAdmission(timingsOf(c.req.raw), () =>
        admitRequest({
          env: c.env,
          app,
          identity: caller.identity,
          waitUntil: (promise) => c.executionCtx.waitUntil(promise),
          refuse: refusal,
        }),
      );
      return await sendAttempts(c, clientSide(app, caller), [head, ...rest], keyHeaders);
    },
  );
}

