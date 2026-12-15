/**
 * The format of a provider description (plan section 4.1, D2).
 *
 * A provider is a list of provider endpoint declarations (`endpoints`). Each
 * declaration is a typed constant that says how to recognise a request, where
 * its model is, how it runs and how it is measured. It has no name: its method
 * and path, written as one text (`./provider-endpoint.ts`), name it within its
 * provider type. Routing and simple extraction are data. Measuring uses a short
 * list of meter kinds, each implemented once in ordinary code. There is no
 * rule or formula language.
 *
 * Paths are templates, relative to the provider's gateway path
 * (`/v2/apps/{app}/proxy/{provider}/`):
 *
 * - A literal segment matches itself exactly.
 * - `{name}` matches one segment, never a `/`. A segment can also have a
 *   literal prefix or suffix, as in `{model}:generateContent`.
 * - `{name...}` matches one or more whole segments, but only a value from a
 *   closed list, such as the models priced for the endpoint. It exists for
 *   model ids with slashes (fal's `fal-ai/flux/dev`). A template has at most
 *   one.
 *
 * `declareEndpoint` checks some of these rules at compile time: a model in
 * the path must name a part of the template, every `{name...}` part needs its
 * closed list, a template has at most one, and an upstream template may use
 * only the parts the match template has. The rest (empty segments, two parts
 * in one segment, a name used twice) are checked when the provider's matcher
 * is built, which a test does for every provider.
 */

import type { ServiceModeField, ServiceRegion } from "../usage/service-modes.ts";
import type { PassthroughPath } from "./matcher.ts";
import type { Modality } from "../usage/observation.ts";
import type { ModelKind } from "../pricing/units.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A declaration's method: an HTTP method, or `WS` for a WebSocket endpoint, exactly when its transport is `websocket`. */
export type EndpointMethod = HttpMethod | "WS";

/** The longest provider endpoint text the gateway takes or stores, wherever it travels (`./provider-endpoint.ts`). */
export const PROVIDER_ENDPOINT_MAX_LENGTH = 512;

/** How a request runs, with its own way of charging (plan section 4.3). */
export type Lifecycle = "call" | "job" | "session";

export type Transport =
  /** JSON in, JSON out. */
  | "http"
  /** A streamed response, such as server-sent events. */
  | "stream"
  /** A binary response body, such as audio. */
  | "binary"
  /** A multipart form request. */
  | "upload"
  | "websocket"
  | "webrtc";

/**
 * The API styles that have a usage reader. Fallback chains link only
 * declarations of the same style.
 *
 * - `openai-chat`: Chat Completions, on OpenAI and every service that speaks it.
 * - `openai-completions`: legacy and fill-in-the-middle completions. Their
 *   usage has the Chat Completions shape.
 * - `openai-responses`: the Responses API, and the APIs shaped like it.
 * - `anthropic-messages`: the Messages API, on Anthropic and the services
 *   that offer it.
 * - `gemini-generate`: Gemini's own `generateContent`.
 * - `openai-transcription`: speech to text, an upload whose answer reports
 *   tokens, a duration, or both (`usage.seconds`, `duration`). The model's
 *   price decides which one bills.
 * - `openai-images`: image generation and edits. Usage in the OpenAI shape,
 *   with image tokens apart, or the number of images made
 *   (`generated_images`) for a model priced per image.
 * - `openai-embeddings`: embeddings, billed on their input tokens.
 * - `gemini-embed`: Gemini's own `embedContent`, usage in `usageMetadata`.
 * - `elevenlabs-transcription`: ElevenLabs' speech to text, whose answer
 *   names the audio's length in `audio_duration_secs`.
 * - `deepgram-listen`: Deepgram's prerecorded speech to text, whose answer
 *   names the audio's length (`metadata.duration`) and its channels
 *   (`metadata.channels`). Deepgram bills the total across channels.
 * - `openai-speech`: text to speech. Usage in the OpenAI shape when the answer
 *   is a stream of events. A plain audio answer reports none, so its cost is
 *   unknown, as in v1, until step 4 measures the request.
 */
export const API_STYLES = [
  "openai-chat",
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "gemini-generate",
  "openai-transcription",
  "openai-images",
  "openai-embeddings",
  "gemini-embed",
  "openai-speech",
  "elevenlabs-transcription",
  "deepgram-listen",
] as const;
export type ApiStyle = (typeof API_STYLES)[number];

/**
 * More headers the gateway also accepts an app key or gateway token in, on
 * any connection that serves the style (`clientKeyHeaders`): where a style's
 * official SDK puts its key, or null where it uses `Authorization`. So an SDK
 * pointed at the gateway works unchanged, the Anthropic SDK on a Vercel AI
 * Gateway connection, say. Older Anthropic TypeScript SDK releases send
 * `x-api-key`; newer ones send `Authorization: Bearer` anyway. Every style is
 * listed, so a new style needs a decision here.
 */
export const SDK_KEY_HEADERS: Readonly<Record<ApiStyle, string | null>> = {
  "openai-chat": null,
  "openai-completions": null,
  "openai-responses": null,
  "anthropic-messages": "x-api-key",
  "gemini-generate": "x-goog-api-key",
  "openai-transcription": null,
  "openai-images": null,
  "openai-embeddings": null,
  "gemini-embed": "x-goog-api-key",
  "openai-speech": null,
  "elevenlabs-transcription": "xi-api-key",
  // Deepgram's SDK sends `Authorization: Token <key>`.
  "deepgram-listen": null,
};

/**
 * A provider's own report of what a request cost, read from its response
 * (plan section 4.2, `price_source: provider_usd`). The readers are in
 * `../usage/cost-reports.ts`. A declaration that has one can be served without
 * a price of ours.
 */
export const PROVIDER_COST_REPORTS = ["openrouter", "xai", "perplexity"] as const;
export type ProviderCostReport = (typeof PROVIDER_COST_REPORTS)[number];

/**
 * A provider's own cost in dollars, sent as a response header (read in
 * `src/proxy/meter.ts`). `currency`, when given, is a header that must name
 * US dollars: a figure in another currency is no report.
 */
export interface HeaderCostReport {
  readonly header: string;
  readonly currency?: { readonly header: string; readonly value: string };
}

/** Billed units. Fractional units are stored at a fixed scale (plan section 4.2, Money). */
export const UNITS = [
  "tokens",
  "characters",
  "credits",
  /** Stored in milliseconds (`MILLI_SCALE`), so a fractional second stays a whole number. */
  "audio_seconds",
  "session_seconds",
  "text_messages",
  "images",
  "megapixels",
  "video_seconds",
  /** Whole videos a job made, for a model priced per video (fal's `ltx-video`). */
  "videos",
  "requests",
  /** A model's own billed unit, such as fal's `x-fal-billable-units`. Named per model in the price file. */
  "model_units",
] as const;
export type Unit = (typeof UNITS)[number];

/** Measures the gateway can take from the request itself. */
export type RequestMeasure =
  /** The characters of a text field, such as text-to-speech input. */
  | { readonly measure: "characters"; readonly field: string }
  /** A length the request asks for, in seconds. */
  | { readonly measure: "requested_seconds"; readonly field: string; readonly default?: number }
  /** How many images the request asks for. */
  | { readonly measure: "image_count"; readonly field: string; readonly default?: number }
  /**
   * Always one: one request, one output a request always makes (a video
   * model's one video), or one billed unit as a floor that a later measure in
   * the same unit replaces, never with 0 (fal's `model_units`). Lets a price per request,
   * per output or per unit bill a job's estimate.
   */
  | { readonly measure: "one" }
  /**
   * A video's length the request asks for, in seconds: the frame count in
   * `field` divided by the frame rate in `fps` (fal's `num_frames` and
   * `frame_rate`). Given only when the request names the frame count, so an
   * image request never gets it. A missing frame rate uses `defaultFps`.
   * With `forKind`, only a model whose price says it is that kind (our price
   * list's `kind: "video"`) gets it: an image model keeps its own estimate,
   * whatever video fields its request names.
   */
  | { readonly measure: "frames_seconds"; readonly field: string; readonly fps: string; readonly defaultFps: number; readonly forKind?: string }
  /**
   * The megapixels of the images the request asks for, as fal bills them:
   * per image, width × height in units of 1024 × 1024 pixels, rounded up,
   * times the count in `field`. `size` names the size field, either
   * `{ width, height }` or a name listed in `sizes`. With no size, or a name
   * not listed, each image counts as one.
   */
  | {
      readonly measure: "image_megapixels";
      readonly field: string;
      readonly default?: number;
      readonly size: string;
      readonly sizes?: Readonly<Record<string, readonly [width: number, height: number]>>;
    };

/**
 * How a declaration is measured. One of a short list of kinds, each
 * implemented once in ordinary code.
 */
export type Meter =
  /**
   * Usage in the response body or stream, read by the API style's usage
   * reader. `providerCost` names the provider's own cost report, read from the
   * same response, which wins over our price. `requestMeasure` bills an answer
   * that reports no usage at all from the request instead (OpenAI's speech
   * answered as plain audio: the characters of its input), for a model priced
   * in that unit.
   */
  | {
      readonly kind: "response_json";
      readonly style: ApiStyle;
      readonly providerCost?: ProviderCostReport;
      readonly requestMeasure?: RequestMeasure & { readonly unit: Unit };
      /**
       * The units other than tokens its reader reports, which a price may bill
       * instead: a transcription's `audio_seconds`, an image API's `images`.
       */
      readonly units?: readonly Unit[];
      /**
       * Token counts the provider reports in a response header rather than its
       * body, each a share of a bucket (`../usage/token-rates.ts`): Kimi's Chat
       * Completions sends its one-hour cache writes this way. Read only from an
       * answer that does not stream.
       */
      readonly usageHeaders?: readonly UsageHeader[];
      /**
       * A request field that says how long its cache writes are kept, where
       * the answer reports them as one count: Perplexity's Orchestrator Chat
       * Completions and Responses report a one-hour write in
       * `cache_write_tokens`, asked for with `prompt_cache_options.ttl: "1h"`.
       * Each value names the cache-write variant (`../usage/token-rates.ts`)
       * the whole count then bills at.
       */
      readonly cacheWriteKeptFor?: CacheWriteKeptFor;
      /**
       * Its answers may report only the provider's own cost (`providerCost`),
       * with no usage at all: xAI's images. A path that bills at the customer's
       * rates cannot meter it (`../providers/custom.ts`).
       */
      readonly costOnly?: true;
      /**
       * A flag that has the provider bill the audio once per channel
       * (Deepgram's `multichannel`): then the reported length is multiplied
       * by the channels the answer names (`audioChannels`). Otherwise it is
       * billed once.
       */
      readonly perChannelWhen?: FieldRef;
    }
  /**
   * A response header with the billed amount, such as ElevenLabs'
   * `character-cost`. `estimate` measures the request first, for budgets
   * before the answer and when the header is missing: one measure, or
   * several in different units (fal's megapixels beside its image count), so
   * a price in any of them can bill. `providerCost` names a
   * header with the provider's own cost in dollars (ElevenLabs' speech to text
   * sends `fiat-cost-before-overages`), which wins over our price as a JSON
   * report does.
   */
  | ({
      readonly kind: "response_header";
      readonly header: string;
      readonly unit: Unit;
      readonly providerCost?: HeaderCostReport;
    } & (
      | {
          readonly estimate?: HeaderEstimate;
          /**
           * A reader of the answer's body, whose measures are kept beside the
           * header's: ElevenLabs' speech to text reports its audio's length. `units`
           * are the units the reader reports.
           */
          readonly body?: { readonly style: ApiStyle; readonly units: readonly Unit[] };
          readonly headerRole?: undefined;
          readonly inDoubtWhen?: undefined;
        }
      | {
          readonly estimate: HeaderEstimate;
          readonly body?: undefined;
          /**
           * `cross_check`: the request's measure (`estimate`) is what the provider
           * bills, exactly, and the header is only recorded beside it, as a
           * secondary measure. ElevenLabs bills text to speech per character of
           * the request in dollars; its `character-cost` header counts credits,
           * which are not the billed amount (T27). A price in the header's unit
           * still bills it, when that is the only rate a price has. It needs an
           * `estimate`, and does not take `body`.
           */
          readonly headerRole: "cross_check";
          /**
           * A request field that may make the provider bill more than the
           * request's measure: ElevenLabs' pronunciation dictionaries can
           * change the billed characters. When it is on, the measure and the
           * header's amount are both estimates, and the dearer at the price
           * bills, so an alias that expands the text is not underbilled.
           */
          readonly inDoubtWhen?: SwitchRef;
        }
    ))
  /** For providers that report no usage: measured from the request. */
  | ({ readonly kind: "request_measure"; readonly unit: Unit } & RequestMeasure)
  /** One unit per request, at a flat price. */
  | { readonly kind: "request_count" }
  /**
   * Connection time: for a provider we do not know (the generic WebSocket
   * adapter, D4), or one that bills by its own clock (xAI's voice API).
   * `units` lists what it bills on top (xAI's text messages).
   */
  | { readonly kind: "wall_clock"; readonly units?: readonly Unit[] }
  /**
   * Usage events the provider sends during a session, read by the session's relay adapter (`SessionSpec.adapter`).
   * `tokensOnly`: the session bills tokens alone, so a model priced by the minute is not its (OpenAI Realtime).
   * `units`: the session bills these units alone, which its adapter counts (ElevenLabs' characters, 10a),
   * never tokens or its connection time.
   */
  | { readonly kind: "provider_event"; readonly tokensOnly?: true; readonly units?: readonly Unit[] };

/** A request field naming how long its cache writes are kept, and the variant each value bills as (`cacheWriteKeptFor`). */
export interface CacheWriteKeptFor {
  readonly field: FieldRef;
  readonly variants: Readonly<Record<string, "1h">>;
}

/** A token count a response header carries: the header (lowercase), and the bucket share it is. */
export interface UsageHeader {
  readonly header: string;
  readonly bucket: "cached_input" | "cache_write";
  readonly name: "audio" | "1h" | "12h";
}

/**
 * Where an app's output cap (`max_output_tokens`) is enforced, by the field
 * each API reads it from. A request asking for more is refused; one asking for
 * nothing gets the cap written in (v1's clamp styles).
 *
 * - `chat`: `max_tokens` and `max_completion_tokens` are both judged, and the
 *   cap is written to `max_tokens`.
 * - `chat-completion-tokens`: the same, but the cap is written to
 *   `max_completion_tokens`, which OpenAI's own Chat Completions reads.
 * - `responses`: `max_output_tokens`.
 * - `anthropic`: `max_tokens`.
 * - `gemini`: `generationConfig.maxOutputTokens`.
 */
export const OUTPUT_CAPS = ["chat", "chat-completion-tokens", "responses", "anthropic", "gemini"] as const;
export type OutputCap = (typeof OUTPUT_CAPS)[number];

/**
 * Changes the gateway makes to a request body. It can only remove, add or
 * lock fields. There is no list of allowed fields, so a new provider
 * parameter works without a gateway release. Field names are dot paths.
 */
export interface RequestPolicy {
  /** Removed if present. */
  readonly remove?: readonly string[];
  /** Set if absent. */
  readonly add?: Readonly<Record<string, unknown>>;
  /** Fields the app's settings can lock to a value, such as `model`. */
  readonly lockable?: readonly string[];
  /** Where the app's output cap goes. Without it, the declaration has no output to cap. */
  readonly outputCap?: OutputCap;
  /**
   * Adds `stream_options.include_usage` to a request that streams, so a Chat
   * Completions stream ends with its usage. Only when the request streams:
   * OpenAI refuses `stream_options` on a request that does not.
   */
  readonly streamUsage?: boolean;
}

/** A field of the request: a body field (a dot path), a form field or a query parameter. */
export interface FieldRef {
  readonly in: "body" | "form" | "query";
  readonly field: string;
}

/**
 * Fields that make the provider call or fetch a URL (plan section 4.1).
 * Webhook fields are always removed: a webhook could grow a bill the budget
 * never sees. A fetch field is removed too, unless the declaration needs it,
 * such as `audio_url` for speech-to-text, which is then listed in
 * `fetchKept` instead. The gateway removes them before the request is sent
 * (`src/proxy/request-fields.ts`).
 */
export interface OutboundFields {
  readonly webhooks?: readonly FieldRef[];
  /** Fetch fields the declaration does not need: removed. */
  readonly fetches?: readonly FieldRef[];
  /** Fetch fields the declaration needs: kept. Listed so a reader sees they were judged. */
  readonly fetchKept?: readonly FieldRef[];
  /**
   * Fields a provider would take as a credential instead of the key, such as
   * ElevenLabs' single-use `token`: removed, so a request reaches the
   * provider with the gateway's key alone.
   */
  readonly credentials?: readonly FieldRef[];
}

/** A request option that turns a call into background work. */
export interface BackgroundOption {
  readonly field: FieldRef;
  /** Refused, or handled as a job. */
  readonly action: "refuse" | "job";
}

/**
 * How a request field that turns on a charge is read. Each is reduced to one
 * decision, on or off, before it is priced or stored:
 *
 * - `flag`: a switch. On when present, unless its value is false (`false`,
 *   `"false"`, null or empty). `redact=pii` is on; `redact=false` is off.
 * - `text`: free text that may repeat, such as Deepgram's `keyterm`. On when
 *   present with any value, even the text `false`. Its text is never stored.
 * - `list`: a list, such as ElevenLabs' `pronunciation_dictionary_locators`.
 *   On when it has at least one item.
 */
export type SwitchKind = "flag" | "text" | "list";

/** A request field that turns on a charge, and how it is read. */
export type SwitchRef = FieldRef & { readonly kind: SwitchKind };

/**
 * A rate that depends on a request field, such as image size or video
 * resolution. The price names its rates per value under `by.<name>`
 * (`src/pricing/prices.ts`). `default` is the value the provider uses when
 * the request names none.
 *
 * With `kind`, the field is a switch (`SwitchKind`), and its value is `true`
 * or `false`, never the request's own text: an add-on the price adds on top
 * (`by.redact.true.add`).
 *
 * `answeredWhen` names a flag that lets the provider choose the value itself
 * (Deepgram's `detect_language`). Then the value the answer reports is billed
 * (the reader's `reportedPriceKeys`), or, when it reports none, the dearest
 * value as an estimate, logged.
 */
export interface PriceKey {
  readonly name: string;
  readonly from: FieldRef;
  readonly default?: string;
  readonly kind?: SwitchKind;
  readonly answeredWhen?: FieldRef;
  /** For a switch (`kind`): other fields that turn the same charge on. The key is on when any is (Deepgram's `diarize_model` beside `diarize`). */
  readonly alsoOn?: readonly SwitchRef[];
}

/** Where the model is in the request. `Part` is a part name of the match template. */
export type ModelLocation<Part extends string = string> =
  | { readonly in: "body"; readonly field: string; readonly default?: string }
  | { readonly in: "form"; readonly field: string; readonly default?: string }
  /**
   * In the query. `answeredWhen` names a flag that lets the provider serve
   * another model than the one asked for (Deepgram's `detect_language` falls
   * back to an older model for a language the asked one lacks). `servedAs`
   * then says which priced models each name the answer reports (the reader's
   * `reportedModels`) stands for. An answer that names none of the billed
   * model's, or a name `servedAs` does not list, is a fallback: the charge is
   * an estimate, logged.
   */
  | {
      readonly in: "query";
      readonly name: string;
      readonly default?: string;
      readonly answeredWhen?: FieldRef;
      readonly servedAs?: Readonly<Record<string, readonly string[]>>;
    }
  | { readonly in: "path"; readonly part: Part }
  /** The declaration has one model, or none the request names. */
  | { readonly in: "fixed"; readonly model: string };

/**
 * The body field or form field a request names its model in, or null when the
 * model is in the path, the query, or fixed. A model the description places
 * in the `body` is read from a form's field of that name too: the proxy
 * (`requestBody` in `../proxy/serve.ts`) and the app snippet read it here.
 */
export function modelBodyField(declaration: Pick<ProviderEndpointDeclaration, "model">): string | null {
  const location = declaration.model;
  return location.in === "body" || location.in === "form" ? location.field : null;
}

/** The upstream request, when it differs from the gateway path or the provider's main host. */
export interface Upstream<Path extends string = string> {
  /** A key of the provider's `hosts`. */
  readonly host?: string;
  /** A template using only the match template's parts. The gateway path is used when absent. */
  readonly path?: Path;
}

/**
 * A job's follow-up requests (plan D9). The client polls the gateway, never
 * the provider. Upstream URLs are built from the signed job id, never from the
 * client's path. Templates can use `{request_id}`, `{model}` and
 * `{model_base}` (the first two segments of the model id).
 */
export interface JobSpec {
  /** Where the provider's request id is in the submit response. */
  readonly requestIdField: string;
  readonly status: JobRequest;
  readonly result: JobRequest;
  readonly cancel?: JobRequest;
  /** The status answer's field, and its values, that say the job is done and its result can be read. */
  readonly doneWhen: { readonly field: string; readonly values: readonly string[] };
  /**
   * The result call's HTTP statuses that are final: a success (2xx), or a
   * failure the provider reports its billed units with (fal's 422 with `0`).
   * Any other status is not final, and the job is checked again later.
   */
  readonly finalStatuses: readonly number[];
  /**
   * Answer fields with provider links, by what they point at. The gateway
   * rewrites them to its own polling links; a link it does not serve yet is
   * removed.
   */
  readonly links?: { readonly status?: string; readonly result?: string; readonly cancel?: string };
  /** Response header with the final billed units, read on the result call. */
  readonly unitsHeader?: string;
  /**
   * Query fields a client's status poll may pass on to the provider, such as
   * fal's `logs`. Every other query field is dropped. Default: none.
   */
  readonly statusQuery?: readonly string[];
  /**
   * The result fields with the job's outputs, and the unit each counts in,
   * such as `images` in images and `video` in videos: counted for a model
   * priced per output whose provider sends no units (T15's `ltx-video`).
   * For each unit, the first of its fields the result has counts; an array
   * counts its items, anything else counts one.
   */
  readonly outputs?: readonly { readonly field: string; readonly unit: Unit }[];
  /**
   * How a result confirms the job was cancelled: its status, and a header
   * naming the cancel (fal's `499` with `x-fal-error-type: client_cancelled`,
   * T15); the status alone is not enough. It is the provider's final answer,
   * whether the cancel came through the gateway or was sent to the provider
   * directly. Billed units, when reported, settle it as any result (a job
   * cancelled while running); with none, the provider billed nothing, and
   * the job is free (a job cancelled while queued).
   */
  readonly cancelled?: { readonly status: number; readonly header: { readonly name: string; readonly value: string } };
  /**
   * How often the sweep checks a job no client polled, so a result is read
   * before the provider drops it. Default: every minute.
   */
  readonly checkEveryMs?: number;
  /** How many sweep checks before the job is given up as unresolved. Default: 60. */
  readonly maxChecks?: number;
}

export interface JobRequest {
  readonly method: HttpMethod;
  readonly host?: string;
  readonly path: string;
}

/** A live session (plan section 5). */
export interface SessionSpec {
  /** Conversational sessions and streams have separate slots (D15). */
  readonly slot: "conversational" | "streaming";
  /** What the gateway does with the connection (D4). */
  readonly mode: "relayed" | "observed";
  /**
   * The relay's protocol adapter: how it reads usage from the provider's frames (plan 5.2). The
   * main Worker sends it in the `open` answer (`../relay/contract.ts`); a relay that does not know
   * it refuses the session. xAI's voice API has its own (9b), Gemini Live (9d), OpenAI Realtime
   * (9e), GPT-Live (9g), ElevenLabs' and Deepgram's streaming voice (10a). A custom provider's
   * listed WebSocket path uses `generic`, which reads nothing (10b).
   */
  readonly adapter: string;
  /**
   * A session that calls other models itself (GPT-Live's backend, 9g): the provider endpoint of the
   * same provider whose rule judges which models the app may name for it, and the tool kinds it may
   * give them. The relay checks every message that can change them (plan, "GPT-Live backend rules").
   */
  readonly backend?: { readonly providerEndpoint: string; readonly tools: readonly string[] };
  /**
   * The provider's own dollar figure for the session, read after it ends, that settles it (plan 4.2):
   * ElevenLabs' conversation record (11a, `../relay/elevenlabs-agent.ts`). Its key is kept, sealed, for
   * the lookup (plan 8j, "Keys needed with no app request").
   */
  readonly lookup?: "elevenlabs";
  /**
   * The session connects through a single-use signed URL the gateway asks the provider for at `open`
   * (ElevenLabs agents, 11a, `../relay/elevenlabs-agent.ts`): the relay connects there, never with the key.
   */
  readonly signedUrl?: true;
  /**
   * Its priced slices are estimates, whatever their price: it is a base rate the provider's own bill
   * differs from (ElevenLabs agents: burst minutes, silences, the language model, 11a). The provider's
   * record settles it (`lookup`), exactly (`sessionPricedAsEstimate` in `../relay/session-price.ts`).
   */
  readonly estimate?: true;
  /**
   * The provider takes the end user's id in the session (an ElevenLabs agent's `user_id`, which may load that
   * user's memory of past conversations, 11a): the ticket carries it (`providerUserId`), scoped to the app,
   * for an end user the gateway verified only (`providerUserId` in `../relay/start-session.ts`).
   */
  readonly sendsUser?: true;
  /**
   * The provider takes the session's options in its address's query (Deepgram's audio format, ElevenLabs'
   * output format): the app's query goes on, without credential fields, and with the session's model. A
   * session without it refuses a query, as one always did (Sol, #273 round 1).
   */
  readonly queryOptions?: true;
}

/** The form of a model id: `plain` has no `/`, `namespaced` is `maker/model`. */
export type ModelIdForm = "plain" | "namespaced";

/** Whether `declaration` serves `model`: by its id's form (`modelIds`), and not one it lists as unserved (`unservedModels`). */
export function servesModel(declaration: Pick<ProviderEndpointDeclaration, "modelIds" | "unservedModels">, model: string): boolean {
  if (declaration.unservedModels?.includes(model) === true) return false;
  if (declaration.modelIds === undefined) return true;
  return model.includes("/") === (declaration.modelIds === "namespaced");
}

/** A closed list of values: the models priced for the declaration, or a fixed list. */
export type ClosedList = "priced_models" | readonly string[];

/**
 * One provider endpoint declaration, as the gateway reads it at run time. Declare it with
 * `declareEndpoint`. Its method and path are its name within its provider type
 * (`providerEndpointOf`), so no two declarations of one type share them.
 */
export interface ProviderEndpointDeclaration {
  readonly match: { readonly method: EndpointMethod; readonly path: string };
  /** The closed list for each `{name...}` part. */
  readonly multiSegment?: Readonly<Record<string, ClosedList>>;
  readonly upstream?: Upstream;
  readonly lifecycle: Lifecycle;
  readonly transport: Transport;
  readonly model: ModelLocation;
  readonly style?: ApiStyle;
  /**
   * Added by `withV1Paths` (`./llm.ts`): a path v1 served by its shape alone,
   * not one the provider documents. A Custom Endpoint fallback that names no
   * provider endpoint prefers the provider's own (`customEndpointDeclaration`),
   * and listings leave it out (`compiled(…).list`).
   */
  readonly v1Layout?: true;
  readonly policy?: RequestPolicy;
  readonly outbound?: OutboundFields;
  readonly background?: readonly BackgroundOption[];
  readonly meter: Meter;
  readonly priceKeys?: readonly PriceKey[];
  /**
   * A route that leaves `provider_endpoints` out allows this endpoint only once it lists its models
   * (ElevenLabs agents: a route must name which agents of the key it may reach, so "everything the
   * connection offers" never lets any agent through unchecked). `routeAllows` reads it.
   */
  readonly modelListRequired?: true;
  /**
   * The price list's section it is priced from, when not its provider's own: a model the provider bills
   * at other rates on this declaration (Deepgram's streaming, `deepgram-streaming`, 10a). Every price looked
   * up for it reads that section (`resolve` in `../pricing/billability.ts`); a customer's own rate for the
   * model is the same on every declaration.
   */
  readonly priceList?: string;
  /**
   * The only model ids it serves: those that start with this, and have more after it (an ElevenLabs
   * agent's, `agent_…`, 11a). Any other is a model of another kind for it, at save and admission alike
   * (`resolveCall` in `../pricing/billability.ts`); another declaration of the provider may still serve it.
   */
  readonly modelPrefix?: string;
  /**
   * The price list's kinds of model it serves, such as `speech`. A model the
   * list names with another kind (a transcription model beside it on the same
   * connection) is not one it is saved against. A model with no kind is judged
   * by its price alone.
   */
  readonly modelKinds?: readonly ModelKind[];
  /**
   * The form of model id it serves, where a provider serves its own plain
   * names and other makers' `maker/model` ids at different paths: Perplexity's
   * Sonar `chat/completions` serves only its `sonar` names, its Agent and
   * Orchestrator APIs only ids such as `openai/gpt-6.2-sol`. An endpoint target
   * with no declaration named takes one that serves its model's form
   * (`customEndpointDeclaration`), and saving refuses an endpoint target that names one
   * that does not. A direct call is sent where the app sent it. Any form when
   * left out.
   */
  readonly modelIds?: ModelIdForm;
  /**
   * Models of that form it does not serve, though another declaration of its
   * provider does: Perplexity's Orchestrator API lacks some models of its
   * Agent API, such as `perplexity/sonar`. Judged where `modelIds` is.
   */
  readonly unservedModels?: readonly string[];
  /**
   * The request body may be raw bytes, such as audio, sent as they are with
   * their own content type, never read or copied. A JSON body is still read
   * (Deepgram takes either audio or `{ "url": ... }`). Without it, a body
   * is JSON or a multipart form.
   */
  readonly rawBody?: true;
  /**
   * Request options the provider bills on top, at a price of their own that
   * the gateway does not have yet, such as Deepgram's redaction. A request
   * naming one is served, billed at the model's price as an estimate and
   * logged (AGENTS.md: estimate, never bill as free).
   */
  readonly unpricedOptions?: readonly SwitchRef[];
  /**
   * How long the provider may take to send its response headers, in
   * milliseconds, for a declaration whose provider works longer before it
   * answers (Deepgram's prerecorded transcription). The proxy's 120 s when
   * left out. A fallback chain shares its first target's.
   */
  readonly responseDeadlineMs?: number;
  readonly job?: JobSpec;
  readonly session?: SessionSpec;
  /**
   * JSON fields of its answer that hold a recording in bare base64, such as
   * ElevenLabs' `audio_base64` beside its timestamps. A stored conversation
   * treats them as audio: kept as media, or left out where an app keeps no
   * audio (`../conversations/record.ts`).
   */
  readonly storedAudio?: StoredAudio;
  /**
   * Its request body is a recording sent as raw bytes (`rawBody`), such as
   * Deepgram's upload, whatever type the app named it: a stored conversation
   * treats it as audio, so it is left out where an app keeps no audio.
   */
  readonly rawAudio?: true;
  /**
   * A successful answer that is neither JSON, events nor JSON lines is a
   * recording, whatever type it was sent with, such as speech returned as
   * `application/octet-stream`: a stored conversation treats it as audio, so it
   * is left out where an app keeps no audio.
   */
  readonly rawAudioResponse?: true;
  /**
   * Form fields of its request that carry a recording, such as a transcription's
   * `file`: a stored conversation treats them as audio whatever type or name the
   * upload gave them, so they are left out where an app keeps no audio.
   */
  readonly audioFormFields?: readonly string[];
  /**
   * Form fields of its request that carry an image, such as an image edit's
   * `image`, `image[]` and `mask`: a stored conversation treats them as images
   * whatever type or name the upload gave them (a browser often sends
   * `application/octet-stream` named `blob`).
   */
  readonly imageFormFields?: readonly string[];
  /**
   * Its answer is newline-delimited JSON, whatever content type it is sent
   * with, such as ElevenLabs' streamed speech with timestamps: a stored
   * conversation keeps it a line at a time (`../conversations/record.ts`).
   */
  readonly responseJsonLines?: true;
  /**
   * How this declaration's requests and answers are read, over its provider's
   * (`readingRules`): a custom provider's path of an API style carries the
   * rules of the built-in provider its definition comes from (`./custom.ts`),
   * so one connection may list styles of different providers.
   */
  readonly rules?: ReadingRules;
  /**
   * Its request may also be a multipart upload, as an image edit is; it is
   * JSON otherwise. An endpoint reads an upload only for such a declaration.
   */
  readonly uploads?: true;
  /**
   * Any model's answer may come with no usage (a plain audio answer, an
   * answer that reports only a cost), beside the way it reports: each of its
   * ways holds that answer too (`meterCases`), so a price must bill it as
   * well, at save and at serve. A custom provider's path, which has no list
   * price or provider report to fall back on (`../providers/custom.ts`).
   */
  readonly pricedEveryWay?: true;
}

/**
 * The rules a provider states once for reading its declarations' requests and
 * answers: its service modes, the modes its answers name, the transcription
 * formats that carry a measure, the input modalities its usage counts, the
 * other models a request may name and which provider each model's tables
 * are read with.
 */
export type ReadingRules = Pick<
  ProviderDescription,
  "serviceModes" | "servedModes" | "transcriptionFormats" | "countedInputModalities" | "alternativeModels" | "choosingModels" | "modelNamespaces"
>;

/**
 * The reading rules for `declaration` of `description`: its own when it carries
 * them, else its provider's. The one place they are chosen, so every reader
 * of modes, formats and counted modalities agrees.
 */
export function readingRules(description: ProviderDescription, declaration: ProviderEndpointDeclaration | undefined): ReadingRules {
  return declaration?.rules ?? description;
}

/**
 * The headers, besides `Authorization`, a client may send its app key or
 * gateway token in on a request to a connection of this type, lowercase: the
 * type's own key header first, then the SDK key header of each API style it
 * serves (`SDK_KEY_HEADERS`).
 */
export function clientKeyHeaders(description: ProviderDescription): readonly string[] {
  const found = new Set<string>([description.auth.header.toLowerCase()]);
  for (const declaration of description.endpoints) {
    const header = declaration.style === undefined ? null : SDK_KEY_HEADERS[declaration.style];
    if (header !== null) found.add(header);
  }
  return [...found];
}

/**
 * One request field a listed path sets, over whatever the app sent (plan
 * section 4.5, "Safe defaults"). The customer owns it: the gateway suggests
 * values for known paths (`SuggestedPath`), and the customer may change or
 * remove them.
 */
export interface FieldSetting {
  /** A JSON body field, or a query parameter. */
  readonly in: "body" | "query";
  /** The field's name; a body name with dots is a nested field, its parent objects created when missing. */
  readonly name: string;
  /**
   * The value written. A query parameter's value is a string. With
   * `as: "time_from_now"`, a whole number of seconds: the gateway writes the
   * time that far after sending, in RFC 3339.
   */
  readonly value: unknown;
  readonly as?: "time_from_now";
  /** Other spellings the provider reads for the same field: removed, so only `name` reaches it. */
  readonly aliases?: readonly string[];
}

/** A field the gateway suggests for a known path, with what a person reads about it. */
export interface SuggestedField extends FieldSetting {
  /** A short human name, such as "Token expiry". */
  readonly label: string;
  /** Why the value is suggested, in a sentence or two. */
  readonly reason: string;
}

/**
 * A known path of a provider with safe defaults for some of its request
 * fields (plan section 4.5). When a customer lists it, the suggested fields
 * are written into the listing, where the customer sees, changes or
 * removes them.
 */
export interface SuggestedPath {
  readonly method: HttpMethod;
  /** As a customer lists it on the provider's own host. */
  readonly path: string;
  /**
   * The path mints a short-lived secret for one live session (plan D4): the
   * call it starts goes straight to the provider, not metered and not
   * capped. The console says so, and the gateway never caches its request or
   * answer, so no one else can be handed the secret.
   */
  readonly liveToken?: true;
  readonly fields: readonly SuggestedField[];
}

/** How long a suggested live-session secret may start a call, in seconds (plan D4): the shortest window, not the session's length. */
export const LIVE_TOKEN_WINDOW_SECONDS = 60;

/** The suggested expiry of a live-session secret on `provider`: `setting`, with its label and reason. */
export function liveTokenExpiry(provider: string, setting: FieldSetting): SuggestedField {
  return {
    ...setting,
    label: "Token expiry",
    reason: `The app uses this secret to talk to ${provider} directly, outside the gateway's limits. A ${LIVE_TOKEN_WINDOW_SECONDS}-second expiry lets it start a call only within the next minute.`,
  };
}

/** How the provider's key is sent. */
export interface ProviderAuth {
  readonly header: string;
  /** `{key}` is replaced with the key, such as `Bearer {key}`. */
  readonly format: string;
}

export interface ProviderDescription {
  /** Stored as the provider type on connections and charges. */
  readonly type: string;
  /** What the console and the CLI call it. */
  readonly label: string;
  /**
   * Who makes every model this provider serves, where one answer is right for
   * all of them (v1's `modelAuthor`). Only the charges read uses it, after the
   * price list's own `author` (`./model-author.ts`).
   */
  readonly modelAuthor?: string;
  /**
   * Its model ids start with their author's namespace, such as
   * `meta-llama/…` (v1's `authorNamespacedModels`): an aggregator's.
   */
  readonly authorNamespacedModels?: true;
  /**
   * Upstream hosts by key. `main` is used when a declaration names none. A
   * host may end with a path prefix, such as `openrouter.ai/api`, which every
   * upstream path is sent under.
   */
  readonly hosts: { readonly main: string } & Readonly<Record<string, string>>;
  /**
   * Every other host name the provider serves the same API on: regional,
   * data-residency or older names. With `hosts`, the provider's declared
   * hosts: a custom provider path on one of them speaks this provider's
   * API styles as it defines them (`./custom.ts`), and a built-in
   * connection's base URL on one of them is its plain address. `*.` names
   * every host under one, as `*.api.openai.com` does OpenAI's data residency
   * hosts. A name may carry the API's path, as `hosts` do
   * (`eu.openrouter.ai/api`): that path is then the plain address there.
   */
  readonly otherHosts?: readonly string[];
  /**
   * The provider's API prefixes beyond the common ones (`COMMON_API_PREFIXES`
   * in `./matcher.ts`) that the version rule misses: leading segments its
   * paths start with before a provider endpoint's name, with no version segment among
   * the first two, such as DeepSeek's `beta`. A prefix through a version
   * segment (`v1`, `openai/v1`, `router/v1`) always counts, so it is not
   * declared. The named-part rule counts fixed segments after the prefix a
   * listing starts with, so a `{name}` part never stands where an endpoint's
   * name is (plan 4.5).
   */
  readonly apiPrefixes?: readonly string[];
  readonly auth: ProviderAuth;
  /**
   * The request fields this provider reads a service mode from, such as a
   * tier (`service_tier`) or a region, and what each value means (plan
   * section 9, "Service modes, as today"). Values are forwarded unchanged;
   * this only tells the gateway what to price. Required, so a new provider
   * has to say: one with no tiers uses `NO_SERVICE_TIERS`.
   */
  readonly serviceModes: readonly ServiceModeField[];
  /**
   * What the provider's responses say about the mode that served a request,
   * where that differs from `serviceModes`. `header:<name>` reads a response
   * header. Without it, `serviceModes` is read against the response too.
   */
  readonly servedModes?: readonly ServiceModeField[];
  /**
   * Hosts that serve one region at a price of their own, for a connection
   * whose base URL points at one. Keyed by origin with a trailing `/`.
   */
  readonly regionalOrigins?: Readonly<Record<string, ServiceRegion>>;
  /**
   * The `response_format` values of a transcription whose answer carries what
   * it is billed by, usage or a duration (v1's `transcriptionFormats`). A
   * request in a format without one is sent in the format that extends it
   * (`upgrades`), or refused: its answer could not be priced. Without this,
   * any format is sent as asked.
   */
  readonly transcriptionFormats?: {
    readonly metered: readonly string[];
    /** What the provider answers in when the request names no format. */
    readonly default: string;
    /** A format with no measure, and the metered format that extends it. */
    readonly upgrades?: Readonly<Record<string, string>>;
  };
  /**
   * Input modalities this provider always counts in its usage details, as
   * `<modality>_tokens`. A prompt with no count for one has none of it, and
   * the rest is text. Only the OpenAI usage shape reads it.
   */
  readonly countedInputModalities?: readonly Modality[];
  /**
   * Client headers a listed passthrough path forwards besides the usual
   * allowlist (`../proxy/headers.ts`), by exact lowercase name or by a prefix
   * ending in `-`, such as Gemini's resumable upload headers. A name that
   * could carry a credential is never forwarded this way.
   */
  readonly passthroughHeaders?: readonly string[];
  /**
   * Known paths a customer may list, with safe defaults for some of their
   * request fields (`SuggestedPath`), such as a live-session token's expiry.
   */
  readonly suggestedPaths?: readonly SuggestedPath[];
  /**
   * A connection of this type may use the Cloudflare AI Gateway setting
   * (D13). Cloudflare returns the provider's own response, so metering and
   * prices are the provider's. Without this, a connection of this type cannot
   * use the setting. Cloudflare is reached only this way, never through a
   * base URL (plan section 4.5).
   */
  readonly cloudflareGateway?: {
    /** The provider's name in Cloudflare's URL space. */
    readonly slug: string;
    /** A path prefix the name already implies, which Cloudflare adds back (OpenAI's `v1/`). */
    readonly stripPathPrefix?: string;
    /**
     * How the provider's key is sent through Cloudflare for an API style whose
     * endpoint takes it differently from `auth`, as Cloudflare documents it:
     * Anthropic's Messages takes `x-api-key`, its Chat Completions a bearer token.
     */
    readonly authByStyle?: Partial<Readonly<Record<ApiStyle, ProviderAuth>>>;
  };
  /**
   * For a gateway that serves other providers' models (Vercel AI Gateway):
   * its model ids are `<namespace>/<model>`, and each namespace names the
   * provider type whose entries in our price list, and whose service-mode
   * tables, the model is read with. `openai/gpt-4o` is priced as OpenAI's
   * `gpt-4o`. A namespace not listed has no price of ours.
   */
  readonly modelNamespaces?: Readonly<Record<string, string>>;
  /**
   * Model ids that start with `prefix` name something of the customer's own, all priced as one entry of our
   * list, `type`'s `model`: an ElevenLabs agent (`agent_…`, ElevenLabs' own form for its ids), billed at one
   * base rate a minute whatever the agent (11a). Read with every declaration, so a voice declaration sees an
   * agent as a model of another kind. A customer's own rate is still keyed by the id (`../providers/listing.ts`).
   */
  readonly listedByPrefix?: { readonly prefix: string; readonly type: string; readonly model: string };
  /**
   * Model ids the provider prices by family, not one by one: an id that starts with a family's `prefix`, and
   * has more after it, is priced as the family's entry in our list, `model`, under the provider's own type.
   * Deepgram names a voice (`aura-2-thalia-en`) but prices Aura-2 as one. The longest matching prefix wins.
   * If the family has no price, the id has none. Saving and serving both read it (`../providers/listing.ts`),
   * so they cannot disagree. A customer's own rate is still keyed by the id. Our list never names a model
   * that a family's prefix covers (a test guards it), so a family never hides an entry of its own.
   */
  readonly modelFamilies?: readonly ModelFamily[];
  /**
   * Request fields naming more models the provider may serve the request
   * with: Vercel's fallback list (`providerOptions.gateway.models[]`),
   * OpenRouter's `models[]` (and `fallbacks[].model` on Messages),
   * Perplexity's Agent API `models[]`, and the models its Orchestrator's
   * `routing` block chooses among. Each path is dot-separated, and `[]` after
   * a name reads every item of that list. Each model is judged as the
   * request's own model is: the app's model list, and a price
   * (`src/proxy/alternatives.ts`). The charge is priced at the model the
   * answer says served it.
   */
  readonly alternativeModels?: {
    readonly paths: readonly string[];
    /**
     * Fields that bring a model list of their own, which the provider reads
     * before the request's model (Perplexity's Agent API `effort`,
     * `profile` and `preset`): when one is sent and `list` is not, the
     * gateway writes `list` as the request's judged model alone. A field the
     * request sends overrides the one it brings, so the provider uses only a
     * model the gateway judged (`src/proxy/alternatives.ts`).
     */
    readonly pinWhen?: { readonly fields: readonly string[]; readonly list: string };
  };
  /**
   * Model names that are not a model but ask the provider to choose one
   * (Perplexity's `perplexity/auto`). One the app's list or an endpoint names
   * itself, or the app's own rewrite targets, is the customer's choice, and
   * is served. Otherwise, where the app limits its models, a request naming
   * one is served only when it names, in `alternativeModels`, the models the
   * provider may choose among, each judged; the first stands for it
   * (`src/proxy/alternatives.ts`).
   */
  readonly choosingModels?: readonly string[];
  /**
   * A request field that limits which providers serve the request (Vercel's
   * `providerOptions.gateway.only`). A connection may pin it
   * (`servingProviders`): the gateway then sets it on every request, over the
   * app's own value (v1's `providerOnly`).
   */
  readonly servingProvidersField?: string;
  /**
   * Headers the gateway sets on every request to this provider for its own
   * reporting, such as Vercel's spend attribution. A client can never send
   * them: client headers are an allowlist (`src/proxy/headers.ts`).
   */
  readonly attributionHeaders?: (context: { readonly appId: string; readonly userId: string | null }) => Readonly<Record<string, string>>;
  /** Checked in this order. The first match wins, so declare the more specific first. */
  readonly endpoints: readonly ProviderEndpointDeclaration[];
  /**
   * A custom connection's plain and WebSocket paths (`./custom.ts`): provider endpoints the gateway
   * forwards without understanding them. Ranked with an app's own listed paths, before `endpoints`.
   * A built-in provider has none.
   */
  readonly listed?: readonly PassthroughPath[];
  /**
   * A cheap, free `GET` on the main host that needs a valid key, used to test
   * a key before it is saved. Without one, a test answers `no_probe`.
   */
  readonly probe?: {
    readonly path: string;
    /** Headers the provider refuses the probe without, such as Anthropic's API version. */
    readonly headers?: Readonly<Record<string, string>>;
  };
}

// ---------------------------------------------------------------------------
// Compile-time checks on templates

/** Every `{...}` part of a template, with `...` kept on multi-segment ones. */
type RawParts<T extends string> = T extends `${string}{${infer Part}}${infer Rest}`
  ? Part | RawParts<Rest>
  : never;

/** The part names of a template. */
export type PartName<T extends string> =
  RawParts<T> extends infer Part extends string ? (Part extends `${infer Name}...` ? Name : Part) : never;

/** The names of a template's `{name...}` parts. */
export type MultiPartName<T extends string> =
  RawParts<T> extends infer Part extends string ? (Part extends `${infer Name}...` ? Name : never) : never;

type IsUnion<T, All = T> = T extends unknown ? ([All] extends [T] ? false : true) : never;

/** `{name...}` parts need their closed list, and a template has at most one. */
type MultiSegmentField<P extends string> = [MultiPartName<P>] extends [never]
  ? { readonly multiSegment?: never }
  : true extends IsUnion<MultiPartName<P>>
    ? { readonly multiSegment: "a template can have only one {name...} part" }
    : { readonly multiSegment: { readonly [Name in MultiPartName<P>]: ClosedList } };

/** An upstream template may use only the match template's parts. */
type UpstreamField<P extends string, U extends string> = [Exclude<PartName<U>, PartName<P>>] extends [never]
  ? { readonly upstream?: Upstream<U> }
  : { readonly upstream: { readonly path: `unknown part: ${Exclude<PartName<U>, PartName<P>> & string}` } };

/** What `declareEndpoint` accepts: the run-time shape, with the template checks. */
export type ProviderEndpointDeclarationInput<P extends string, U extends string> = Omit<
  ProviderEndpointDeclaration,
  "match" | "model" | "multiSegment" | "upstream"
> & {
  readonly match: { readonly method: EndpointMethod; readonly path: P };
  readonly model: ModelLocation<PartName<P>>;
} & MultiSegmentField<P> &
  UpstreamField<P, U>;

/**
 * The model a request is sent and billed as: the app's rewrite of the model
 * it named, if any (v1). A fixed model is never rewritten, and rewrites apply
 * to calls only (plan D13): a job or a session runs the model it names. The
 * one rule, for serving and for the app save's checks alike.
 */
export function rewrittenModel(
  declaration: Pick<ProviderEndpointDeclaration, "model" | "lifecycle">,
  model: string,
  rewrites: Readonly<Record<string, string>> | undefined,
): string {
  if (declaration.lifecycle !== "call" || declaration.model.in === "fixed" || rewrites === undefined) return model;
  return Object.hasOwn(rewrites, model) ? rewrites[model]! : model;
}

/**
 * Declares one provider endpoint, with the template checks applied. Use it for every
 * declaration, so a mistake in a template is a compile error. The run-time
 * parser (`./path.ts`) checks the same rules again, for paths a customer lists.
 */
export function declareEndpoint<const P extends string, const U extends string = P>(
  declaration: ProviderEndpointDeclarationInput<P, U>,
): ProviderEndpointDeclaration {
  return declaration as ProviderEndpointDeclaration;
}

/** Declares a provider. */
/** A family of model ids priced as one entry of our list (`ProviderDescription.modelFamilies`). */
export interface ModelFamily {
  readonly prefix: string;
  readonly model: string;
}

export function defineProvider<const D extends ProviderDescription>(provider: D): D {
  return provider;
}

/** A header meter's request measure: one, or several in different units. */
type HeaderEstimate = (RequestMeasure & { readonly unit: Unit }) | readonly (RequestMeasure & { readonly unit: Unit })[];

/** The request measures a meter takes: none, one, or several in different units (a header meter's `estimate`). */
export function requestMeasuresOf(meter: Meter): readonly (RequestMeasure & { readonly unit: Unit })[] {
  if (meter.kind === "request_measure") return [meter];
  if (meter.kind === "response_header") {
    const { estimate } = meter;
    if (estimate === undefined) return [];
    return Array.isArray(estimate) ? (estimate as readonly (RequestMeasure & { readonly unit: Unit })[]) : [estimate as RequestMeasure & { readonly unit: Unit }];
  }
  if (meter.kind === "response_json") return meter.requestMeasure === undefined ? [] : [meter.requestMeasure];
  return [];
}

/**
 * JSON fields of an answer that hold a recording in bare base64, and its
 * media type. Where the request names the format in its query, such as
 * ElevenLabs' `output_format=pcm_16000`, `format` gives the type for each
 * format prefix, and `mime` is the type when the query names none.
 */
export interface StoredAudio {
  readonly fields: readonly string[];
  readonly mime: string;
  readonly format?: { readonly query: string; readonly byPrefix: Readonly<Record<string, string>> };
}

/** The media type of a stored recording for a request sent with `query`. */
export function storedAudioType(audio: StoredAudio, query: string): string {
  if (audio.format === undefined) return audio.mime;
  const named = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query).get(audio.format.query);
  if (named === null || named === "") return audio.mime;
  for (const [prefix, mime] of Object.entries(audio.format.byPrefix)) if (named.toLowerCase().startsWith(prefix)) return mime;
  return audio.mime;
}
