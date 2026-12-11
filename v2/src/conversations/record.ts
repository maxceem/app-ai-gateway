/**
 * One served request as one stored record: a single line of JSON, plus the
 * media it carried — images, recordings, other files — kept as objects of
 * their own, once each by content and day. A body names them by
 * `agw-media:<name>` where their data was.
 *
 * Which media is kept is the app's `conversations.keep`; a kind it leaves out
 * is recorded as `agw-omitted:<type>;<bytes>` instead. A streamed spoken reply
 * arrives as many small pieces of audio, which stay in the record as they came,
 * or are each recorded by their size where audio is not kept.
 *
 * Built inside `ConversationLog`, never on the request path: parsing a body,
 * decoding its media and hashing it is work the served request must not spend
 * its CPU on.
 */

import { mediaName, recordDay, typeForExtension } from "./storage.ts";

/** Which kinds of media a record keeps; see `conversations.keep`. */
export interface KeptMedia {
  images: boolean;
  audio: boolean;
  files: boolean;
}

/** What the gateway hands the log about one served request. */
export interface ConversationCapture {
  /** The usage event's own id, so the two always name the same request. */
  eventId: string;
  createdAt: string;
  /** The app's account: its records are kept under the account's own folder for it. */
  accountId: string;
  appId: string;
  userId: string | null;
  installId: string | null;
  appVersion: string | null;
  clientTraceId: string | null;
  customEndpointSlug: string | null;
  route: string;
  provider: string;
  model: string;
  status: "ok" | "provider_error";
  httpStatus: number;
  latencyMs: number;
  keep: KeptMedia;
  /** What the declaration declares about its bodies (`captureHints` in `./capture.ts`). */
  hints: CaptureHints;
  request: CapturedBytes;
  response: CapturedBytes & { aborted: boolean };
}

/** What a declaration declares about its bodies, for capture: data on the declaration, never a provider branch. */
export interface CaptureHints {
  /** JSON fields of the answer that hold a recording in base64 (`ProviderEndpointDeclaration.storedAudio`). */
  audio?: { fields: readonly string[]; mime: string };
  /** The request body is a recording sent as raw bytes (`ProviderEndpointDeclaration.rawAudio`). */
  rawAudioRequest?: boolean;
  /** A successful answer that is not JSON, events or JSON lines is a recording (`ProviderEndpointDeclaration.rawAudioResponse`). */
  rawAudioResponse?: boolean;
  /** Form fields of the request that carry a recording (`ProviderEndpointDeclaration.audioFormFields`). */
  audioFormFields?: readonly string[];
  /** Form fields of the request that carry an image (`ProviderEndpointDeclaration.imageFormFields`). */
  imageFormFields?: readonly string[];
  /** A successful answer is newline-delimited JSON, whatever its content type (`ProviderEndpointDeclaration.responseJsonLines`). */
  responseJsonLines?: boolean;
}

export interface CapturedBytes {
  contentType: string;
  /** Null where the body was larger than what is captured, or absent. */
  bytes: Uint8Array<ArrayBuffer> | null;
  totalBytes: number;
}

export interface StoredMedia {
  /** Relative to the app's folder: `<YYYY-MM-DD>/media/<sha256>.<ext>`. */
  name: string;
  mime: string;
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * A record line past this many UTF-8 bytes gives up its bodies, largest first:
 * the log keeps a line as one SQLite value, which may not pass 2 MB.
 */
export const MAX_RECORD_BYTES = 1_500_000;
/** A single string past this many characters is not kept. */
const MAX_STRING_CHARS = 256 * 1024;
/** Prefix of a value that was not kept: `agw-omitted:<what>;<bytes>`. */
const OMITTED = "agw-omitted:";
/** Prefix of media kept beside the record: `agw-media:<name>`. */
const MEDIA = "agw-media:";

type StoredBody =
  | { kind: "json"; content_type: string; value: unknown }
  | { kind: "form"; content_type: string; fields: Record<string, unknown> }
  | { kind: "text"; content_type: string; text: string }
  | { kind: "media"; content_type: string; bytes: number; content: string }
  | { kind: "omitted"; content_type: string; reason: OmittedReason; bytes: number };

type OmittedReason = "empty" | "too_large" | "unreadable";

/** Objects holding a recording in bare base64 under `data`: OpenAI's `input_audio` and `audio`. */
const AUDIO_PARENTS = new Set(["input_audio", "audio"]);

function mediaType(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

function isJson(type: string): boolean {
  return type === "application/json" || type.endsWith("+json");
}

/** Newline-delimited JSON, as ElevenLabs streams speech with timestamps. */
function isJsonLines(type: string): boolean {
  return type === "application/x-ndjson" || type === "application/ndjson" || type === "application/jsonl" || type === "application/x-jsonlines";
}

/** Audio whose format the body does not say, such as a chat reply's `audio.data`. */
const UNKNOWN_AUDIO = "audio";

/** An image whose format neither the upload nor its first bytes say. */
const UNKNOWN_IMAGE = "image";

/** An image's type from its first bytes, for an upload that did not say it. */
function sniffedImage(bytes: Uint8Array): string {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return UNKNOWN_IMAGE;
}

/** A media type a body may name: `type/subtype` of token characters only. */
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/**
 * The base media type a body named, where it is a real one; anything else is
 * just bytes. Parameters such as `;codecs=opus` or `;rate=24000` are dropped, so
 * `audio/L16;codec=pcm;rate=24000` still counts as audio.
 */
function safeMime(mime: string): string {
  if (mime === UNKNOWN_AUDIO || mime === UNKNOWN_IMAGE) return mime;
  const base = mime.split(";")[0]!.trim();
  return MEDIA_TYPE.test(base) ? base : "application/octet-stream";
}

function mediaKind(mime: string): keyof KeptMedia {
  if (mime === UNKNOWN_IMAGE || mime.startsWith("image/")) return "images";
  if (mime === UNKNOWN_AUDIO || mime.startsWith("audio/")) return "audio";
  return "files";
}

/** The bytes base64 text stands for, without decoding it: padding and whitespace carry none. */
function base64Bytes(text: string): number {
  const digits = text.replace(/[\s=]/g, "").length;
  return Math.floor((digits * 3) / 4);
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Collects a record's media, each once, whatever number of places name it. */
class MediaShelf {
  readonly media: StoredMedia[] = [];
  private readonly names = new Set<string>();

  /** `day` is the record's UTC day, whose folder its media is kept in. */
  constructor(private readonly day: string, private readonly keep: KeptMedia) {}

  /** What replaces media in the record: its reference where it is kept, else its type and size. */
  async place(bytes: Uint8Array<ArrayBuffer>, named: string): Promise<string> {
    // A type the body named with line breaks or other odd characters is never
    // written as an object's content type: it would fail the write or the download.
    const mime = safeMime(named);
    if (!this.keep[mediaKind(mime)]) return `${OMITTED}${mime};${bytes.byteLength}`;
    const name = mediaName(this.day, await sha256Hex(bytes), mime);
    if (!this.names.has(name)) {
      this.names.add(name);
      // Stored with a real media type: one the body did not say is just bytes.
      this.media.push({ name, mime: mime.includes("/") ? mime : "application/octet-stream", bytes });
    }
    return `${MEDIA}${name}`;
  }

  /** The same, for media in base64, which is decoded only where it is kept. */
  async placeBase64(text: string, named: string): Promise<string> {
    const mime = safeMime(named);
    const bytes = this.keep[mediaKind(mime)] ? decodeBase64(text) : null;
    return bytes === null ? `${OMITTED}${mime};${base64Bytes(text)}` : this.place(bytes, mime);
  }

  /**
   * A generated image in bare base64, whose type the body may not say truly:
   * its first bytes name it, and `fallback` only where they say nothing.
   */
  async placeBase64Image(text: string, fallback: string): Promise<string> {
    const bytes = this.keep.images ? decodeBase64(text) : null;
    if (bytes === null) return `${OMITTED}${fallback};${base64Bytes(text)}`;
    const sniffed = sniffedImage(bytes);
    return this.place(bytes, sniffed === UNKNOWN_IMAGE ? fallback : sniffed);
  }

  /** The text of an attached document written out inline: left as it is where files are kept. */
  attachedText(text: string): string {
    return this.keep.files ? text : `${OMITTED}text/plain;${new TextEncoder().encode(text).byteLength}`;
  }

  /** A piece of a streamed recording, in base64: left as it came where audio is kept. */
  piece(text: string, mime: string = UNKNOWN_AUDIO): string {
    return this.keep.audio && text.length <= MAX_STRING_CHARS ? text : `${OMITTED}${mime};${base64Bytes(text)}`;
  }
}

/** How a JSON body is walked: where its media goes, and whether it is one event of a stream. */
interface Walk {
  shelf: MediaShelf;
  streamed: boolean;
  /** Fields that hold a recording in bare base64, declared by the declaration. */
  audio?: { fields: readonly string[]; mime: string };
}

const DATA_URL = /^data:([^;,]+)(?:;[^,]*)?;base64,/i;

/** One string of a JSON body: media becomes a reference or a note, an oversized string a note. */
async function keptString(value: string, key: string | undefined, walk: Walk): Promise<string> {
  // A recording the declaration declares, in bare base64: a piece at a time in a stream.
  if (key !== undefined && walk.audio?.fields.includes(key) === true) {
    return walk.streamed ? walk.shelf.piece(value, walk.audio.mime) : walk.shelf.placeBase64(value, walk.audio.mime);
  }
  const dataUrl = DATA_URL.exec(value);
  if (dataUrl) return walk.shelf.placeBase64(value.slice(dataUrl[0].length), dataUrl[1]!.toLowerCase());
  // Generated images arrive as bare base64 under `b64_json`.
  if (key === "b64_json") return walk.shelf.placeBase64Image(value, "image/png");
  if (value.length > MAX_STRING_CHARS) return `${OMITTED}text;${value.length}`;
  return value;
}

/** The field holding a Responses API generated image, if `object` carries one; else null. */
function generatedImageField(object: Record<string, unknown>): string | null {
  if (object.type === "image_generation_call" && typeof object.result === "string") return "result";
  if (object.type === "response.image_generation_call.partial_image" && typeof object.partial_image_b64 === "string") {
    return "partial_image_b64";
  }
  return null;
}

/** The media type of a generated image from its declared `output_format`; PNG, the default, otherwise. */
function imageMime(format: unknown): string {
  if (format === "jpeg" || format === "jpg") return "image/jpeg";
  if (format === "webp") return "image/webp";
  return "image/png";
}

/**
 * A streamed audio event, such as `response.output_audio.delta`, whose `delta`
 * is a piece of recording in bare base64. Its transcript events are text.
 */
function isAudioEvent(value: Record<string, unknown>): boolean {
  return typeof value.type === "string" && value.type.includes("audio") && !value.type.includes("transcript");
}

/**
 * The `data` of one object, its media type and how it is written, where the
 * object says it is media. `text` is an attached document written out as plain
 * text: an attachment like any other file, not part of the conversation.
 */
function bareMedia(
  value: Record<string, unknown>,
  key: string | undefined,
): { mime: string; audio: boolean; text?: true } | null {
  if (typeof value.data !== "string") return null;
  // Anthropic's `source` of an image or document: base64, or a plain-text
  // document. Only under `source`, so a tool call's arguments that happen to
  // share the shape stay part of the conversation.
  if (key === "source" && (value.type === "base64" || value.type === "text") && typeof value.media_type === "string") {
    const mime = value.media_type.toLowerCase();
    return value.type === "text" ? { mime, audio: false, text: true } : { mime, audio: mime.startsWith("audio/") };
  }
  // Gemini's `inlineData` / `inline_data`: any media, typed. Only under those
  // keys, so a tool call's arguments with a `mimeType` and `data` stay as they are.
  const declared = typeof value.mimeType === "string" ? value.mimeType : value.mime_type;
  if ((key === "inlineData" || key === "inline_data") && typeof declared === "string") {
    const mime = declared.toLowerCase();
    return { mime, audio: mime.startsWith("audio/") };
  }
  // OpenAI's `input_audio` and `audio`: a recording, typed by `format` where
  // given. A reply's `audio` does not repeat the format its request chose.
  if (key !== undefined && AUDIO_PARENTS.has(key)) {
    const format = typeof value.format === "string" && /^[a-z0-9]+$/.test(value.format) ? value.format : null;
    return { mime: format === null ? UNKNOWN_AUDIO : `audio/${format === "mp3" ? "mpeg" : format}`, audio: true };
  }
  return null;
}

async function keptJson(value: unknown, walk: Walk, key?: string): Promise<unknown> {
  if (typeof value === "string") return keptString(value, key, walk);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await keptJson(item, walk, key));
    return out;
  }
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    // No prototype, so a `__proto__` key is kept as an ordinary field (Sol round 8).
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const media = bareMedia(object, key);
    const audioEvent = isAudioEvent(object);
    // The Responses API's generated image: bare base64 under `result`, or under
    // `partial_image_b64` in its streamed partial images, in the declared `output_format`.
    const imageField = generatedImageField(object);
    // Anthropic's custom-content document: an attachment written out as blocks.
    const attachedBlocks = key === "source" && object.type === "content" && Array.isArray(object.content);
    // The same document written out as one string (Astra round 3).
    const attachedString = key === "source" && object.type === "content" && typeof object.content === "string";
    for (const [name, item] of Object.entries(object)) {
      if (attachedString && name === "content") {
        out[name] = walk.shelf.attachedText(item as string);
      } else if (attachedBlocks && name === "content") {
        const blocks: unknown[] = [];
        for (const block of item as unknown[]) {
          const text = block !== null && typeof block === "object" ? (block as Record<string, unknown>).text : undefined;
          blocks.push(typeof text === "string"
            ? { ...(block as Record<string, unknown>), text: walk.shelf.attachedText(text) }
            : await keptJson(block, walk, name));
        }
        out[name] = blocks;
      } else if (media !== null && name === "data") {
        // In a stream, audio arrives a piece at a time; anything else whole.
        out[name] = media.text
          ? await walk.shelf.place(new TextEncoder().encode(item as string), media.mime)
          : walk.streamed && media.audio
            ? walk.shelf.piece(item as string, media.mime)
            : await walk.shelf.placeBase64(item as string, media.mime);
      } else if (imageField !== null && name === imageField && typeof item === "string") {
        out[name] = await walk.shelf.placeBase64Image(item, imageMime(object.output_format));
      } else if (audioEvent && name === "delta" && typeof item === "string") {
        out[name] = walk.shelf.piece(item);
      } else {
        out[name] = await keptJson(item, walk, name);
      }
    }
    return out;
  }
  return value;
}

/** One SSE event's lines, split as the spec splits them: by CRLF, LF or CR, ended by a blank line. */
function sseEvents(text: string): { events: string[][]; lastComplete: boolean } {
  const events: string[][] = [];
  let current: string[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  // The empty piece after a final line break is not a blank line: only a
  // line break followed by another ends an event.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line === "") {
      if (current.length > 0) events.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  // An event still open at the end was cut short: no blank line ended it.
  const lastComplete = current.length === 0;
  if (current.length > 0) events.push(current);
  return { events, lastComplete };
}

/**
 * A streamed answer, each event's JSON kept the way a JSON body is, so media
 * in a stream is treated as it is in one whole response. An event's `data:`
 * lines are joined with a line break, as the SSE spec reads them, and parsed
 * once. An event it cannot read, such as a piece of audio cut short, may be
 * media the app keeps out: where any is kept out, it is noted by its size.
 */
async function keptEventStream(text: string, walk: Walk, filtering: boolean): Promise<string> {
  const out: string[] = [];
  const { events, lastComplete } = sseEvents(text);
  for (const lines of events) {
    const others: string[] = [];
    const data: string[] = [];
    for (const line of lines) {
      const field = /^data:(.*)$/s.exec(line);
      if (field === null) others.push(line);
      else data.push(field[1]!.startsWith(" ") ? field[1]!.slice(1) : field[1]!);
    }
    if (data.length === 0) {
      out.push(others.join("\n"));
      continue;
    }
    const joined = data.join("\n");
    let value: unknown;
    try {
      value = JSON.parse(joined);
    } catch {
      // `[DONE]` and other plain text.
    }
    if (value !== undefined) {
      out.push([...others, `data: ${JSON.stringify(await keptJson(value, walk))}`].join("\n"));
    } else if (filtering && joined.trim() !== "[DONE]") {
      out.push([...others, `data: ${OMITTED}unreadable;${new TextEncoder().encode(joined).byteLength}`].join("\n"));
    } else {
      out.push(lines.join("\n"));
    }
  }
  // Each complete event keeps the blank line that ends it, so a stored stream reads back whole.
  return out.length === 0 ? "" : out.join("\n\n") + (lastComplete ? "\n\n" : "");
}

/**
 * Newline-delimited JSON, as ElevenLabs streams speech with timestamps: each
 * line kept the way an event of a stream is.
 *
 * Where the body says it is NDJSON (`known`), each complete line is kept on its
 * own, and a line that is not JSON (the last one, cut short) is noted by its
 * size, whatever media is kept: it may be a piece of a recording. Where it is only a
 * guess, null when any line is not JSON, or there are fewer than `minLines`.
 */
async function keptJsonLines(text: string, walk: Walk, options: { minLines?: number; known?: boolean } = {}): Promise<unknown[] | null> {
  const values: { parsed: unknown; raw: string; ok: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      values.push({ parsed: JSON.parse(line), raw: line, ok: true });
    } catch {
      if (options.known !== true) return null;
      values.push({ parsed: undefined, raw: line, ok: false });
    }
  }
  if (values.length < (options.minLines ?? 2)) return null;
  const kept: unknown[] = [];
  for (const value of values) {
    if (value.ok) kept.push(await keptJson(value.parsed, walk));
    // A line cut short is noted by its size, whatever media is kept: it may be a piece of a recording.
    else kept.push(`${OMITTED}unreadable;${new TextEncoder().encode(value.raw).byteLength}`);
  }
  return kept;
}

/** An uploaded file's type, from its name where the upload did not say. */
function fileType(file: File): string {
  const declared = file.type.toLowerCase();
  if (declared !== "" && declared !== "application/octet-stream") return declared;
  return typeForExtension(file.name) ?? "application/octet-stream";
}

/** How one body is read: what its declaration declares for it, and whether its answer failed. */
interface BodyOptions {
  keep: KeptMedia;
  /** Fields that hold a recording in bare base64. */
  audio?: { fields: readonly string[]; mime: string };
  /** The body is a recording, whatever it was named. */
  rawAudio: boolean;
  /** Form fields that carry a recording. */
  audioFormFields: readonly string[];
  /** Form fields that carry an image. */
  imageFormFields: readonly string[];
  /** The body is newline-delimited JSON, whatever it was named. */
  jsonLines: boolean;
  /** An error answer: read as one JSON document first. */
  failed: boolean;
}

async function storedBody(body: CapturedBytes, shelf: MediaShelf, options: BodyOptions): Promise<StoredBody> {
  const { keep, audio, rawAudio, audioFormFields, imageFormFields, jsonLines, failed } = options;
  const filtering = !keep.images || !keep.audio || !keep.files;
  /** The one walk for this body's JSON: its shelf, whether it is a stream, and its declared audio fields. */
  const walk = (streamed: boolean): Walk => ({ shelf, streamed, ...(audio ? { audio } : {}) });
  const contentType = body.contentType;
  const type = mediaType(contentType);
  if (body.bytes === null) {
    return { kind: "omitted", content_type: contentType, reason: body.totalBytes === 0 ? "empty" : "too_large", bytes: body.totalBytes };
  }
  if (body.bytes.byteLength === 0) {
    return { kind: "omitted", content_type: contentType, reason: "empty", bytes: 0 };
  }
  if (failed) {
    // An error answer is read as one JSON document first, whatever type it
    // was sent with: a 422 named `application/x-ndjson` keeps its `detail`.
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body.bytes));
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      return { kind: "json", content_type: contentType, value: await keptJson(parsed, walk(false)) };
    }
  }
  if (type.startsWith("multipart/form-data")) {
    try {
      const form = await new Response(body.bytes, { headers: { "content-type": contentType } }).formData();
      const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [name, entry] of form.entries()) {
        let kept: unknown;
        if (typeof entry === "string") {
          kept = entry.length > MAX_STRING_CHARS ? `${OMITTED}text;${entry.length}` : entry;
        } else {
          const file = entry as File;
          // A field the declaration declares as a recording or an image is one,
          // whatever its file was named or typed.
          const declared = fileType(file);
          const bytes = new Uint8Array(await file.arrayBuffer());
          const mime =
            audioFormFields.includes(name) && !declared.startsWith("audio/")
              ? UNKNOWN_AUDIO
              : imageFormFields.includes(name) && !declared.startsWith("image/")
                ? sniffedImage(bytes)
                : declared;
          kept = {
            file: file.name,
            type: mime,
            bytes: file.size,
            content: await shelf.place(bytes, mime),
          };
        }
        // A repeated field keeps every value, in order.
        if (Object.hasOwn(fields, name)) {
          const previous = fields[name];
          fields[name] = Array.isArray(previous) ? [...previous, kept] : [previous, kept];
        } else {
          fields[name] = kept;
        }
      }
      return { kind: "form", content_type: contentType, fields };
    } catch {
      return { kind: "omitted", content_type: contentType, reason: "unreadable", bytes: body.totalBytes };
    }
  }
  // Declared newline-delimited JSON is read as such whatever type it was sent with.
  const asJsonLines = isJsonLines(type) || jsonLines;
  if (rawAudio && !isJson(type) && type !== "text/event-stream" && !asJsonLines) {
    // A body the declaration declares a recording: audio, whatever type it was named, even `text/plain`.
    const mime = type.startsWith("audio/") ? type : UNKNOWN_AUDIO;
    return { kind: "media", content_type: contentType, bytes: body.totalBytes, content: await shelf.place(body.bytes, mime) };
  }
  if (type !== "" && !type.startsWith("text/") && !isJson(type) && !asJsonLines) {
    return { kind: "media", content_type: contentType, bytes: body.totalBytes, content: await shelf.place(body.bytes, type) };
  }
  let text = new TextDecoder().decode(body.bytes);
  if (asJsonLines) {
    const lines = await keptJsonLines(text, walk(true), { minLines: 1, known: true });
    if (lines !== null) return { kind: "json", content_type: contentType, value: lines };
    if (filtering) return { kind: "omitted", content_type: contentType, reason: "unreadable", bytes: body.totalBytes };
  }
  if (type === "text/event-stream") text = await keptEventStream(text, walk(true), filtering);
  if (isJson(type) || type === "") {
    let parsed: unknown;
    let readable = true;
    try {
      parsed = JSON.parse(text);
    } catch {
      readable = false;
    }
    if (readable) {
      return { kind: "json", content_type: contentType, value: await keptJson(parsed, walk(false)) };
    }
    const lines = await keptJsonLines(text, walk(true));
    if (lines !== null) return { kind: "json", content_type: contentType, value: lines };
    if (type !== "" || filtering) return { kind: "omitted", content_type: contentType, reason: "unreadable", bytes: body.totalBytes };
  }
  return text.length > MAX_RECORD_BYTES
    ? { kind: "omitted", content_type: contentType, reason: "too_large", bytes: body.totalBytes }
    : { kind: "text", content_type: contentType, text };
}

function tooLarge(body: StoredBody, totalBytes: number): StoredBody {
  return { kind: "omitted", content_type: body.content_type, reason: "too_large", bytes: totalBytes };
}

/** Builds the record line for one capture, and the media it keeps beside it. */
export async function conversationRecord(
  capture: ConversationCapture,
): Promise<{ line: string; media: StoredMedia[] }> {
  const shelf = new MediaShelf(recordDay(capture.createdAt), capture.keep);
  const { hints } = capture;
  let request = await storedBody(capture.request, shelf, {
    keep: capture.keep,
    rawAudio: hints.rawAudioRequest === true,
    audioFormFields: hints.audioFormFields ?? [],
    imageFormFields: hints.imageFormFields ?? [],
    jsonLines: false,
    failed: false,
  });
  // What the declaration declares for its answers holds for a successful HTTP status
  // only: an error (a 422 with a pretty-printed `detail`) is one JSON document,
  // never a recording or JSON lines. A good status the provider broke off later is
  // still read as its declared format, so a partial recording stays a recording;
  // the break is kept in the record's `status` alone.
  const ok = capture.httpStatus >= 200 && capture.httpStatus < 300;
  let response = await storedBody(capture.response, shelf, {
    keep: capture.keep,
    ...(hints.audio ? { audio: hints.audio } : {}),
    rawAudio: ok && hints.rawAudioResponse === true,
    audioFormFields: [],
    imageFormFields: [],
    jsonLines: ok && hints.responseJsonLines === true,
    failed: !ok,
  });
  const render = () => JSON.stringify({
    v: 1,
    event_id: capture.eventId,
    created_at: capture.createdAt,
    app_id: capture.appId,
    user_id: capture.userId,
    install_id: capture.installId,
    app_version: capture.appVersion,
    trace_id: capture.clientTraceId,
    custom_endpoint: capture.customEndpointSlug,
    route: capture.route,
    provider: capture.provider,
    model: capture.model,
    status: capture.status,
    http_status: capture.httpStatus,
    latency_ms: capture.latencyMs,
    client_aborted: capture.response.aborted,
    request,
    response,
  });
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  let line = render();
  // Give up the larger body first, then the other, until the line fits the
  // log's row: a record that says what was dropped beats no record at all.
  if (bytes(line) > MAX_RECORD_BYTES) {
    if (bytes(JSON.stringify(response)) >= bytes(JSON.stringify(request))) {
      response = tooLarge(response, capture.response.totalBytes);
    } else {
      request = tooLarge(request, capture.request.totalBytes);
    }
    line = render();
    if (bytes(line) > MAX_RECORD_BYTES) {
      request = tooLarge(request, capture.request.totalBytes);
      response = tooLarge(response, capture.response.totalBytes);
      line = render();
    }
  }
  return { line, media: shelf.media };
}
