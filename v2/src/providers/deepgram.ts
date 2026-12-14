/**
 * Deepgram prerecorded speech to text (plan step 4).
 *
 * - `POST v1/listen` takes the audio as the raw request body, with its own
 *   content type, or JSON `{ "url": ... }` that Deepgram fetches. The audio
 *   is sent as the client's own bytes, never read or copied.
 * - The model and every option are query parameters (`model=nova-3`,
 *   `language=multi`). With no model, Deepgram uses `base-general`, which has
 *   no price here, so only a customer's own rate serves it.
 * - The answer names the audio's length and its channels
 *   (`metadata.duration`, `metadata.channels`). Deepgram bills per second,
 *   and multichannel audio by the total across channels.
 * - Nova-3 has two rates: monolingual, and multilingual (`language=multi`).
 *   The price key `language` picks it; every other language bills at the
 *   monolingual rate (`*` in the price file). With `detect_language`,
 *   Deepgram picks the language (`results.channels[].detected_language`),
 *   and may serve an older model for it (`metadata.model_info`): the answer's
 *   language is billed, and an answer that does not name them is billed at
 *   the dearest language as an estimate, logged.
 * - Some options are billed on top. Redaction, entity detection and keyterm
 *   prompting have a rate per minute: each is a price key read as on or off,
 *   and our list adds its rate to the model's (`add` in the price file). Audio Intelligence
 *   (summaries, topics, intents, sentiment) is billed by tokens the answer
 *   does not report, and custom topics and intents have no published rate:
 *   a request naming one is served, billed at the model's rate as an
 *   estimate, and logged. So is a priced option on a customer's own rate
 *   without it.
 * - Diarization is included in the prerecorded rate.
 * - Live streaming (`wss://.../v1/listen`) is a session, built with the relay.
 *
 * Text to speech, `POST v1/speak`:
 *
 * - The text is the JSON body's `text`; the voice is the query's `model`
 *   (`aura-2-thalia-en`). With no model, Deepgram uses `aura-asteria-en`.
 * - The answer is the recording itself, streamed. It is billed by the
 *   request's characters, exactly, at the voice's family rate per million
 *   characters: Deepgram bills "per 1,000 characters of input text", and
 *   prices Aura-2 and Aura-1 each as one (`modelFamilies`). Its
 *   `dg-char-count` header, "the number of characters that were in the input
 *   text", is only compared with the count, and logged when it differs.
 * - `mip_opt_out` has "pricing impacts" Deepgram does not publish: a request
 *   naming it is billed at the voice's rate as an estimate, and logged.
 * - Its WebSocket form (`wss://.../v1/speak`) is not served yet.
 */
import { declareEndpoint, defineProvider } from "./declaration.ts";

/**
 * Options Deepgram bills on top of transcription (its pricing page's add-ons
 * and Audio Intelligence), each read as the switch it is: a flag is off when
 * `false`; free text (key terms, custom topics) is on whenever it is there.
 */
const BILLED_EXTRAS = [
  { in: "query", field: "redact", kind: "flag" },
  { in: "query", field: "detect_entities", kind: "flag" },
  { in: "query", field: "keyterm", kind: "text" },
  { in: "query", field: "summarize", kind: "flag" },
  { in: "query", field: "topics", kind: "flag" },
  { in: "query", field: "custom_topic", kind: "text" },
  { in: "query", field: "intents", kind: "flag" },
  { in: "query", field: "custom_intent", kind: "text" },
  { in: "query", field: "sentiment", kind: "flag" },
] as const;

/** The add-ons with a rate per minute: each a price key, its rate in our list (`add`). */
const PER_MINUTE_EXTRAS = ["redact", "detect_entities", "keyterm"] as const;

/**
 * The add-ons a stream is billed for on top, per minute, each a price key (Deepgram's pricing page):
 * diarization is one when streaming, though included in the prerecorded rate.
 */
const STREAM_EXTRAS = ["redact", "detect_entities", "keyterm", "diarize"] as const;

/** Language detection: Deepgram picks the language, and may fall back to an older model for it. */
const DETECT_LANGUAGE = { in: "query", field: "detect_language" } as const;

/**
 * The priced models each model architecture Deepgram reports
 * (`metadata.model_info[].arch`) stands for. Any other, such as Nova-1's
 * `nova` or Nova-2's `nova-2`, is a fallback the gateway has no price for:
 * billed at the asked model's rate as an estimate, logged. A key may be the
 * reported `arch` or `name`: Whisper Large reports `arch: "whisper"` with
 * `name: "large-whisper"` (seen on a real call, T27), so its name stands for
 * `whisper-large` and other Whisper sizes stay unmatched.
 */
const SERVED_AS = { "nova-3": ["nova-3", "nova-3-general"], "large-whisper": ["whisper-large"] } as const;

/**
 * Deepgram's voices, priced by family (its pricing page: Aura-2, Aura-1). Every Aura-2 voice is
 * `aura-2-<voice>-<language>`. Aura-1's voices are a closed list, `aura-<voice>-en`, each named here, so a
 * later family such as `aura-3-…` never falls back to Aura-1's lower rate.
 */
const AURA_1_VOICES = ["angus", "arcas", "asteria", "athena", "helios", "hera", "luna", "orion", "orpheus", "perseus", "stella", "zeus"] as const;
const VOICE_FAMILIES = [{ prefix: "aura-2-", model: "aura-2" }, ...AURA_1_VOICES.map((voice) => ({ prefix: `aura-${voice}-`, model: "aura-1" }))];

/** The voice Deepgram speaks with when the request names none. */
const DEFAULT_VOICE = "aura-asteria-en";

export const deepgram = defineProvider({
  type: "deepgram",
  modelAuthor: "Deepgram",
  label: "Deepgram",
  hosts: { main: "api.deepgram.com" },
  modelFamilies: VOICE_FAMILIES,
  // Its EU host.
  otherHosts: ["api.eu.deepgram.com"],
  auth: { header: "authorization", format: "Token {key}" },
  // Deepgram has no service modes on this API.
  serviceModes: [],
  // Lists the models; needs a valid key.
  probe: { path: "v1/models" },
  endpoints: [
    declareEndpoint({
      match: { method: "POST", path: "v1/listen" },
      lifecycle: "call",
      transport: "http",
      model: { in: "query", name: "model", default: "base-general", answeredWhen: DETECT_LANGUAGE, servedAs: SERVED_AS },
      modelKinds: ["transcription"],
      rawBody: true,
      // The upload is the recording, often sent as `application/octet-stream`.
      rawAudio: true,
      priceKeys: [
        { name: "language", from: { in: "query", field: "language" }, default: "en", answeredWhen: DETECT_LANGUAGE },
        ...PER_MINUTE_EXTRAS.map((name) => {
          const ref = BILLED_EXTRAS.find((extra) => extra.field === name)!;
          return { name, from: { in: ref.in, field: ref.field }, kind: ref.kind };
        }),
      ],
      unpricedOptions: BILLED_EXTRAS,
      outbound: {
        webhooks: [
          { in: "query", field: "callback" },
          { in: "query", field: "callback_method" },
        ],
        // A JSON body names the audio Deepgram fetches.
        fetchKept: [{ in: "body", field: "url" }],
      },
      // Billed once per channel only with `multichannel=true`; without it Deepgram mixes the channels down.
      // Deepgram answers when the transcript is done: it allows up to 10
      // minutes of processing for Nova, Base and Enhanced, and 20 for Whisper,
      // then answers 504 itself (docs: pre-recorded audio, Getting Started).
      responseDeadlineMs: 20 * 60 * 1000,
      meter: { kind: "response_json", style: "deepgram-listen", units: ["audio_seconds"], perChannelWhen: { in: "query", field: "multichannel" } },
    }),
    // Text to speech: billed by the request's characters, with `dg-char-count` as a cross-check.
    declareEndpoint({
      match: { method: "POST", path: "v1/speak" },
      lifecycle: "call",
      transport: "binary",
      model: { in: "query", name: "model", default: DEFAULT_VOICE },
      modelKinds: ["speech"],
      // Its answer is the recording itself.
      rawAudioResponse: true,
      unpricedOptions: [{ in: "query", field: "mip_opt_out", kind: "flag" }],
      outbound: {
        webhooks: [
          { in: "query", field: "callback" },
          { in: "query", field: "callback_method" },
        ],
      },
      meter: {
        kind: "response_header",
        header: "dg-char-count",
        unit: "characters",
        estimate: { measure: "characters", field: "text", unit: "characters" },
        headerRole: "cross_check",
      },
    }),
    // Live streaming over WebSocket (10a): a relayed session on a streaming slot. Billed at the larger of
    // the relay's clock from the first audio and the audio Deepgram reports it heard
    // (`relay/src/adapters.js`), at the streaming rates (`priceList`), with the request's language and
    // add-ons as price keys. It settles on those minutes when it ends, with no lookup afterwards: they
    // matched Deepgram's own exactly in a real run.
    declareEndpoint({
      match: { method: "WS", path: "v1/listen" },
      lifecycle: "session",
      transport: "websocket",
      // With no model named, the gateway's default is Nova-3, priced for streaming: Deepgram's own,
      // `base-general`, has no price, so a stream naming none would be refused (Sol, #273 round 4).
      model: { in: "query", name: "model", default: "nova-3" },
      modelKinds: ["transcription"],
      priceList: "deepgram-streaming",
      priceKeys: [
        { name: "language", from: { in: "query", field: "language" }, default: "en" },
        ...STREAM_EXTRAS.map((name) => ({ name, from: { in: "query" as const, field: name }, kind: name === "keyterm" ? ("text" as const) : ("flag" as const) })).map((key) =>
          // `diarize_model` turns diarization on as well: either field switches the one price key (Sol, #273 round 1).
          key.name === "diarize" ? { ...key, alsoOn: [{ in: "query" as const, field: "diarize_model", kind: "text" as const }] } : key,
        ),
      ],
      outbound: {
        webhooks: [
          { in: "query", field: "callback" },
          { in: "query", field: "callback_method" },
        ],
      },
      // A credential in its query (`token`, `access_token`) is never sent: `credentialField` in `../relay/start-session.ts`.
      meter: { kind: "wall_clock" },
      session: { slot: "streaming", mode: "relayed", adapter: "deepgram", queryOptions: true },
    }),
  ],
});
