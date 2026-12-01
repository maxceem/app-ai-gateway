/**
 * Audio lengths and image counts as one kind of measure, `UsageObservation.units`:
 * what a charge bills and keeps for them through the proxy, how a stored
 * charge's measures, old keys and new, price again, and the cases where a
 * request's estimate meets a provider's report of the same unit.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { priceUnresolvedCharge } from "../src/ledger/corrections.ts";
import { rate } from "../src/money.ts";
import type { ModelPrice } from "../src/pricing/prices.ts";
import { chargedMeasure, priceInServedMode } from "../src/pricing/tokens.ts";
import { deepgram } from "../src/providers/deepgram.ts";
import { elevenlabs } from "../src/providers/elevenlabs.ts";
import { fal } from "../src/providers/fal.ts";
import { openai } from "../src/providers/openai.ts";
import { defineOperation, type OperationDescription } from "../src/providers/operation.ts";
import { attemptUsage } from "../src/proxy/meter.ts";
import { requestUsage } from "../src/proxy/request-fields.ts";
import { usageFromMeasures, usageMeasures } from "../src/usage/measures.ts";
import type { ReadUsage, UsageObservation } from "../src/usage/observation.ts";
import { audioUsage, deepgramListenUsage, elevenLabsTranscriptionUsage, imagesUsage } from "../src/usage/readers.ts";
import { STANDARD_MODE } from "../src/usage/service-modes.ts";
import { sealForTest } from "./split-keys.ts";
import { ACCOUNT_ID, clearCaches, seedAccount, seedAppKey, seedRoutedApp, ledger } from "./helpers.ts";

const ORIGIN = "https://gateway.test";

async function setup(type: string, routing: Record<string, unknown>, rates: Record<string, unknown> | null = null) {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `${type}-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, type, "", "", ""], "sk-test-provider-key-2468");
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, '2468', NULL, ?, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, type, slug, type, blob, rates === null ? null : JSON.stringify(rates), now, now)
    .run();
  const appId = await seedRoutedApp({ type: "api_key", end_user: { source: "header", header: "x-end-user-id" } }, { providers: { [slug]: routing } });
  const { key } = await seedAppKey(appId);
  return { id, appId, slug, key };
}

async function send(path: string, key: string, body: BodyInit, headers: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-end-user-id": "user-1", ...headers }, body }),
    env,
    ctx,
  );
  await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return response;
}

async function upload(path: string, key: string, fields: Record<string, string | Blob>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const request = new Request("https://local.invalid", { method: "POST", body: form });
  return send(path, key, new Uint8Array(await request.arrayBuffer()), { "content-type": request.headers.get("content-type")! });
}

async function chargesOf(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger().prepare("SELECT * FROM charge WHERE app_id = ? ORDER BY written_at, id").bind(appId).all();
  return results;
}

async function rollupOf(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger()
    .prepare("SELECT unit, charges, unpriced_charges, cost_nano, units FROM usage_day WHERE app_id = ? ORDER BY unit")
    .bind(appId)
    .all();
  return results;
}

const measuresOf = (charge: Record<string, unknown> | undefined) => JSON.parse(String(charge?.measures_json)) as Record<string, unknown>;

let fetchSpy: MockInstance<typeof fetch>;
let lines: string[];

beforeEach(() => {
  clearCaches();
  lines = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
  }
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

const logged = (message: string, level?: "warn" | "error") =>
  lines.some((line) => line.includes(`"message":"${message}"`) && (level === undefined || line.includes(`"level":"${level}"`)));

/** ElevenLabs' speech to text: 5 credits in the header, 4.7090625 s of audio in the body. */
function sttAnswer(headers: Record<string, string> = {}): Response {
  return Response.json({ text: "Hello.", audio_duration_secs: 4.7090625 }, { headers: { "character-cost": "5", ...headers } });
}

describe("ElevenLabs speech to text with no usable local rate", () => {
  it("keeps the credits as the charge's unit, with the audio's length beside them as a measure", async () => {
    const { appId, slug, key } = await setup("elevenlabs", { operations: ["elevenlabs.stt"] });
    fetchSpy.mockResolvedValue(sttAnswer());
    // A model with no price of ours: served, and priced later.
    await upload(`/v2/apps/${appId}/proxy/${slug}/v1/speech-to-text`, key, { model_id: "scribe_v9", file: new Blob([new Uint8Array(8)]) });
    const [charge] = await chargesOf(appId);
    expect(charge).toMatchObject({ price_source: "unresolved", cost_nano: null, unit: "credits", units: 5000, measured: "complete" });
    // The audio's length is stored in milliseconds, 4.7090625 s rounded up once.
    expect(measuresOf(charge)).toMatchObject({ units_audio_seconds: 4710, units_credits: 5000, secondary_units: "audio_seconds", no_tokens: 1 });
    expect(measuresOf(charge)).not.toHaveProperty("audio_ms");
    expect(await rollupOf(appId)).toEqual([{ unit: "credits", charges: 1, unpriced_charges: 1, cost_nano: 0, units: 5000 }]);
  });

  it("books the audio's cost once when an hourly rate is added, and keeps the credits rollup as it was", async () => {
    const { id, appId, slug, key } = await setup("elevenlabs", { operations: ["elevenlabs.stt"] });
    fetchSpy.mockResolvedValue(sttAnswer());
    await upload(`/v2/apps/${appId}/proxy/${slug}/v1/speech-to-text`, key, { model_id: "scribe_v9", file: new Blob([new Uint8Array(8)]) });
    const [charge] = await chargesOf(appId);
    // $0.20 an hour.
    await env.DB.prepare("UPDATE provider_connection SET rates_json = ? WHERE id = ?").bind(JSON.stringify({ scribe_v9: { per_hour: 200_000_000 } }), id).run();
    const settle = () => priceUnresolvedCharge(ledger(), env.DB, { chargeId: String(charge!.id), now: Date.now() });
    // 4,710 ms at $0.20 an hour, rounded up.
    expect(await settle()).toMatchObject({
      status: "priced",
      correction: { costNano: 261_667, unit: "audio_seconds", units: null, measures: { audio_seconds: 4710 }, measured: "complete" },
    });
    expect(await settle()).toMatchObject({ status: "already" });
    expect(await rollupOf(appId)).toEqual([
      { unit: "audio_seconds", charges: 0, unpriced_charges: 0, cost_nano: 261_667, units: 0 },
      { unit: "credits", charges: 1, unpriced_charges: 0, cost_nano: 0, units: 5000 },
    ]);
  });

  it("charges ElevenLabs' own dollar figure under the credits, and the sweep never prices it again", async () => {
    const { appId, slug, key } = await setup("elevenlabs", { operations: ["elevenlabs.stt"] });
    fetchSpy.mockResolvedValue(sttAnswer({ "fiat-cost-before-overages": "0.0005", "fiat-currency": "usd" }));
    await upload(`/v2/apps/${appId}/proxy/${slug}/v1/speech-to-text`, key, { model_id: "scribe_v9", file: new Blob([new Uint8Array(8)]) });
    const [charge] = await chargesOf(appId);
    expect(charge).toMatchObject({ price_source: "provider_usd", cost_nano: 500_000, unit: "credits", units: 5000, measured: "complete" });
    expect(measuresOf(charge)).toMatchObject({ units_audio_seconds: 4710, units_credits: 5000 });
    expect(await priceUnresolvedCharge(ledger(), env.DB, { chargeId: String(charge!.id), now: Date.now() })).toMatchObject({ status: "already" });
    expect(await rollupOf(appId)).toEqual([{ unit: "credits", charges: 1, unpriced_charges: 0, cost_nano: 500_000, units: 5000 }]);
  });
});

/** A Deepgram prerecorded answer. */
const transcript = (duration: unknown, channels = 1) => Response.json({ metadata: { duration, channels }, results: { channels: [] } });

describe("Deepgram's audio length through the meter", () => {
  const listen = (appId: string, slug: string, key: string, query = "") =>
    send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3${query}`, key, new Uint8Array([1]), { "content-type": "audio/wav" });

  it("multiplies the unrounded seconds by the channels, then rounds to milliseconds once", async () => {
    const { appId, slug, key } = await setup("deepgram", { operations: ["deepgram.listen"] });
    fetchSpy.mockImplementation(async () => transcript(4.7090625, 3));
    await listen(appId, slug, key);
    await listen(appId, slug, key, "&multichannel=true");
    const charges = await chargesOf(appId);
    // One channel: 4,710 ms. Three: 14.1271875 s is 14,128 ms, not 3 × 4,710. At $0.0043 a minute.
    expect(charges.map((charge) => [charge.unit, charge.units, charge.cost_nano, charge.measured])).toEqual([
      ["audio_seconds", 4710, 337_550, "complete"],
      ["audio_seconds", 14_128, 1_012_507, "complete"],
    ]);
    expect(charges.map((charge) => measuresOf(charge).units_audio_seconds)).toEqual([4710, 14_128]);
  });

  it("keeps a charge whose duration is too large to price: unresolved, never $0, and logged", async () => {
    const { appId, slug, key } = await setup("deepgram", { operations: ["deepgram.listen"] });
    fetchSpy.mockResolvedValue(transcript(1e300));
    expect((await listen(appId, slug, key)).status).toBe(200);
    const [charge] = await chargesOf(appId);
    // Kept under its unit with no count: never an unsafe figure in the rollup, never 0.
    expect(charge).toMatchObject({ status: "ok", price_source: "unresolved", cost_nano: null, unit: "audio_seconds", units: null, measured: "complete" });
    expect(measuresOf(charge)).not.toHaveProperty("units_audio_seconds");
    expect(logged("usage_measure_unusable", "error")).toBe(true);
    expect(logged("price_candidate_too_large", "warn")).toBe(true);
    expect(logged("usage_unresolved_cost", "error")).toBe(true);
    const { results } = await ledger().prepare("SELECT kind FROM open_work WHERE charge_id = ?").bind(charge!.id).all();
    expect(results).toEqual([{ kind: "unresolved" }]);
  });

  it("keeps the charge of a duration whose channels multiply it past any number, where it was once lost", async () => {
    const { appId, slug, key } = await setup("deepgram", { operations: ["deepgram.listen"] });
    fetchSpy.mockResolvedValue(transcript(1e308, 2));
    expect((await listen(appId, slug, key, "&multichannel=true")).status).toBe(200);
    expect(await chargesOf(appId)).toMatchObject([{ status: "ok", price_source: "unresolved", cost_nano: null, unit: "audio_seconds", units: null }]);
    expect(logged("usage_measure_unusable", "error")).toBe(true);
    expect(logged("usage_pricing_failed")).toBe(false);
  });

  it("reads a negative or non-finite duration as no report: the cost is unknown, never $0", async () => {
    const { appId, slug, key } = await setup("deepgram", { operations: ["deepgram.listen"] });
    fetchSpy.mockResolvedValueOnce(transcript(-5));
    // `1e400` reads as Infinity.
    fetchSpy.mockResolvedValueOnce(new Response('{"metadata":{"duration":1e400,"channels":1},"results":{"channels":[]}}', { headers: { "content-type": "application/json" } }));
    await listen(appId, slug, key);
    await listen(appId, slug, key);
    const charges = await chargesOf(appId);
    expect(charges).toMatchObject([
      { status: "ok", price_source: "unresolved", cost_nano: null, measured: "estimated", unit: null },
      { status: "ok", price_source: "unresolved", cost_nano: null, measured: "estimated", unit: null },
    ]);
    expect(logged("usage_unresolved_cost", "error")).toBe(true);
  });
});

describe("image counts through the meter", () => {
  it("keeps a large valid image count exact, never rounded to 15 digits", async () => {
    const { appId, slug, key } = await setup("bytedance", { operations: ["bytedance.images"] });
    fetchSpy.mockResolvedValue(Response.json({ data: [{}], usage: { generated_images: 1_000_000_000_000_001 } }));
    await send(`/v2/apps/${appId}/proxy/${slug}/images/generations`, key, JSON.stringify({ model: "seedream-4-0-250828", prompt: "a cat" }), {
      "content-type": "application/json",
    });
    const [charge] = await chargesOf(appId);
    expect(charge).toMatchObject({ unit: "images", units: 1_000_000_000_000_001, cost_nano: null, price_source: "unresolved" });
    expect(measuresOf(charge).units_images).toBe(1_000_000_000_000_001);
  });
});

const NO_TOKENS = { input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, no_tokens: 1 };
const priced = (rates: Record<string, number>): ModelPrice => ({
  rates: Object.fromEntries(Object.entries(rates).map(([field, value]) => [field, rate(value)])),
  raw: {},
});

/** A stored charge's measures priced again, as the sweep does: cost, unit, count, rank and label. */
function replay(measures: Record<string, number | string>, price: ModelPrice) {
  const stored = usageFromMeasures(measures)!;
  const result = priceInServedMode(price, stored.usage, stored.mode, stored.doubt);
  return result === null ? null : { cost: result.cost, unit: result.unit, units: result.units, rank: result.rank, measured: result.measured };
}

/** The unit and count a stored charge's measures are kept under when nothing prices them. */
const keptUnpriced = (measures: Record<string, number | string>) => chargedMeasure(null, usageFromMeasures(measures)!.usage);

describe("historical replay of stored measures", () => {
  const PER_HOUR = { per_hour: 200_000_000 };
  const PER_MINUTE = { per_minute: 4_300_000 };
  const TOKENS = { input: 1_000_000_000, output: 2_000_000_000 };

  it("prices `audio_ms` beside credits and `secondary_units` as before: credits first, the audio's length when only it has a rate", () => {
    const stt = { ...NO_TOKENS, audio_ms: 4710, units_credits: 5000, secondary_units: "audio_seconds" };
    expect(replay(stt, priced(PER_HOUR))).toEqual({ cost: 261_667, unit: "audio_seconds", units: 4710, rank: 1, measured: "complete" });
    expect(replay(stt, priced({ ...PER_HOUR, per_credit: 50_000 }))).toEqual({ cost: 250_000, unit: "credits", units: 5000, rank: 0, measured: "complete" });
    expect(replay(stt, priced(TOKENS))).toBeNull();
    expect(keptUnpriced(stt)).toEqual({ unit: "credits", units: 5000, measured: "complete" });
  });

  it("prices `audio_ms` with `no_tokens` by time, never as tokens", () => {
    const listen = { ...NO_TOKENS, audio_ms: 14_128 };
    expect(replay(listen, priced(PER_MINUTE))).toEqual({ cost: 1_012_507, unit: "audio_seconds", units: 14_128, rank: 0, measured: "complete" });
    expect(replay(listen, priced(TOKENS))).toBeNull();
    expect(keptUnpriced(listen)).toEqual({ unit: "audio_seconds", units: 14_128, measured: "complete" });
  });

  it("prices token counts beside `audio_ms` by whichever the price has, the time first", () => {
    const both = { input_tokens: 100, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50, audio_ms: 3000 };
    expect(replay(both, priced(TOKENS))).toEqual({ cost: 200_000, unit: "tokens", units: 150, rank: 0, measured: "complete" });
    expect(replay(both, priced({ per_minute: 6_000_000 }))).toEqual({ cost: 300_000, unit: "audio_seconds", units: 3000, rank: 0, measured: "complete" });
    expect(replay(both, priced({ ...TOKENS, per_minute: 6_000_000 }))).toEqual({ cost: 300_000, unit: "audio_seconds", units: 3000, rank: 0, measured: "complete" });
    expect(keptUnpriced(both)).toEqual({ unit: "tokens", units: 150, measured: "complete" });
  });

  it("prices `images` alone and beside token counts", () => {
    const alone = { ...NO_TOKENS, images: 2 };
    const withTokens = { input_tokens: 10, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 16_384, images: 2 };
    expect(replay(alone, priced({ per_image: 30_000_000 }))).toEqual({ cost: 60_000_000, unit: "images", units: 2, rank: 0, measured: "complete" });
    expect(replay(alone, priced(TOKENS))).toBeNull();
    expect(replay(withTokens, priced({ per_image: 30_000_000 }))).toEqual({ cost: 60_000_000, unit: "images", units: 2, rank: 0, measured: "complete" });
    expect(replay(withTokens, priced(TOKENS))).toEqual({ cost: 32_778_000, unit: "tokens", units: 16_394, rank: 0, measured: "complete" });
    expect(keptUnpriced(alone)).toEqual({ unit: "images", units: 2, measured: "complete" });
    expect(keptUnpriced(withTokens)).toEqual({ unit: "tokens", units: 16_394, measured: "complete" });
  });

  it("reads `units_audio_seconds` over `audio_ms`, a zero too, and falls back to `audio_ms` when it is not a valid count", () => {
    const price = priced(PER_HOUR);
    expect(replay({ ...NO_TOKENS, audio_ms: 4710, units_audio_seconds: 9000 }, price)).toMatchObject({ unit: "audio_seconds", units: 9000, cost: 500_000 });
    expect(replay({ ...NO_TOKENS, audio_ms: 4710, units_audio_seconds: 0 }, price)).toMatchObject({ unit: "audio_seconds", units: 0, cost: 0 });
    for (const invalid of [-1, 1.5, "9000", 2 ** 53]) {
      expect(replay({ ...NO_TOKENS, audio_ms: 4710, units_audio_seconds: invalid }, price), String(invalid)).toMatchObject({ units: 4710, cost: 261_667 });
    }
    // Never added together.
    expect(keptUnpriced({ ...NO_TOKENS, audio_ms: 4710, units_audio_seconds: 9000 })).toEqual({ unit: "audio_seconds", units: 9000, measured: "complete" });
  });

  it("reads `units_images` over `images`, a zero too, and falls back to `images` when it is not a valid count", () => {
    const price = priced({ per_image: 30_000_000 });
    expect(replay({ ...NO_TOKENS, images: 2, units_images: 3 }, price)).toMatchObject({ unit: "images", units: 3, cost: 90_000_000 });
    expect(replay({ ...NO_TOKENS, images: 2, units_images: 0 }, price)).toMatchObject({ unit: "images", units: 0, cost: 0 });
    for (const invalid of [-1, 1.5, "3", 2 ** 53]) {
      expect(replay({ ...NO_TOKENS, images: 2, units_images: invalid }, price), String(invalid)).toMatchObject({ units: 2, cost: 60_000_000 });
    }
    expect(keptUnpriced({ ...NO_TOKENS, images: 2, units_images: 3 })).toEqual({ unit: "images", units: 3, measured: "complete" });
  });

  it("keeps a large stored image count exact", () => {
    expect(keptUnpriced({ ...NO_TOKENS, images: 1_000_000_000_000_001 })).toEqual({ unit: "images", units: 1_000_000_000_000_001, measured: "complete" });
  });
});

const tts = elevenlabs.operations.find((one) => one.name === "elevenlabs.tts")!;
const stt = elevenlabs.operations.find((one) => one.name === "elevenlabs.stt")!;
const listen = deepgram.operations.find((one) => one.name === "deepgram.listen")!;
const transcription = openai.operations.find((one) => one.name === "openai.transcription")!;
const images = openai.operations.find((one) => one.name === "openai.images")!;
const fields = (body: Record<string, unknown>) => ({ body, query: new URLSearchParams() });

/** The same usage with its units in the opposite order: what a charge keeps must not change. */
const reversed = (usage: UsageObservation): UsageObservation => ({ ...usage, units: Object.fromEntries(Object.entries(usage.units ?? {}).reverse()) });

/** The unit and count a usage is kept under when no local rate prices it, checked in both orders of its units. */
function keptEitherOrder(usage: UsageObservation | null) {
  const kept = chargedMeasure(null, usage!);
  expect(chargedMeasure(null, reversed(usage!))).toEqual(kept);
  return kept;
}

describe("the unit an unpriced charge is kept under", () => {
  it("ElevenLabs speech to text: the header's credits, before the body's audio length", () => {
    const usage = attemptUsage(stt, {}, elevenLabsTranscriptionUsage({ audio_duration_secs: 4.7090625 }), new Headers({ "character-cost": "5" }));
    expect(usage).toMatchObject({ units: { credits: 5000, audio_seconds: 4710 }, secondaryUnits: ["audio_seconds"] });
    expect(keptEitherOrder(usage)).toEqual({ unit: "credits", units: 5000, measured: "complete" });
  });

  it("ElevenLabs text to speech: the header's credits, though they are only a cross-check beside the characters", () => {
    const requested = { requestUsage: requestUsage(tts, fields({ text: "Hello" })) };
    const usage = attemptUsage(tts, requested, null, new Headers({ "character-cost": "7" }));
    expect(usage).toMatchObject({ units: { credits: 7000, characters: 5 }, secondaryUnits: ["credits"] });
    expect(keptEitherOrder(usage)).toEqual({ unit: "credits", units: 7000, measured: "complete" });
    // With the characters in doubt, every unit is an estimate, and the credits still name the charge.
    const doubted = attemptUsage(tts, { ...requested, measureInDoubt: true }, null, new Headers({ "character-cost": "7" }));
    expect(keptEitherOrder(doubted)).toEqual({ unit: "credits", units: 7000, measured: "estimated" });
  });

  it("Deepgram and any duration alone: the audio length", () => {
    const usage = attemptUsage(listen, {}, deepgramListenUsage({ metadata: { duration: 4.7090625, channels: 1 } }), new Headers());
    expect(keptEitherOrder(usage)).toEqual({ unit: "audio_seconds", units: 4710, measured: "complete" });
    const whisper = attemptUsage(transcription, {}, audioUsage({ duration: 9 }), new Headers());
    expect(keptEitherOrder(whisper)).toEqual({ unit: "audio_seconds", units: 9000, measured: "complete" });
  });

  it("token counts beside an audio length, without `noTokens`: the tokens", () => {
    const usage = attemptUsage(transcription, {}, audioUsage({ usage: { prompt_tokens: 5, completion_tokens: 1, prompt_audio_seconds: 2.5 } }), new Headers());
    expect(usage).toMatchObject({ units: { audio_seconds: 2500 }, inputTokens: 5 });
    expect(keptEitherOrder(usage)).toEqual({ unit: "tokens", units: 6, measured: "complete" });
  });

  it("images alone with `noTokens`: the images; beside token counts: the tokens", () => {
    expect(keptEitherOrder(attemptUsage(images, {}, imagesUsage({ usage: { generated_images: 3 } }), new Headers()))).toEqual({ unit: "images", units: 3, measured: "complete" });
    const both = attemptUsage(images, {}, imagesUsage({ usage: { generated_images: 2, output_tokens: 10 } }), new Headers());
    expect(keptEitherOrder(both)).toEqual({ unit: "tokens", units: 10, measured: "complete" });
  });

  it("estimates alone: the first the meter declares, as before (fal with no units header)", () => {
    const run = fal.operations.find((one) => one.name === "fal.run")!;
    // The megapixels are too large to count, so the image count comes first and the frames' units after it.
    const body = { image_size: { width: 1e10, height: 1e10 }, num_frames: 1e12, frame_rate: 1 };
    const usage = attemptUsage(run, { requestUsage: requestUsage(run, fields(body), "video") }, null, new Headers());
    expect(usage).toMatchObject({ units: { images: 1, model_units: 1e15 }, estimatedUnits: ["images", "model_units", "videos", "requests"] });
    expect(keptEitherOrder(usage)).toEqual({ unit: "images", units: 1, measured: "estimated" });
    // With the megapixels counted, their units come first.
    const sized = attemptUsage(run, { requestUsage: requestUsage(run, fields({ num_images: 2 })) }, null, new Headers());
    expect(keptEitherOrder(sized)).toEqual({ unit: "model_units", units: 2000, measured: "estimated" });
  });

  it("a priced charge keeps the unit its price billed", () => {
    const usage = attemptUsage(stt, {}, elevenLabsTranscriptionUsage({ audio_duration_secs: 4.7090625 }), new Headers({ "character-cost": "5" }))!;
    const hourly = priceInServedMode(priced({ per_hour: 200_000_000 }), usage);
    expect(chargedMeasure(hourly, usage)).toEqual({ unit: "audio_seconds", units: 4710, measured: "complete" });
  });
});

describe("a raw audio length that cannot be counted", () => {
  const raw = (audioSeconds: number): ReadUsage => ({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, noTokens: true, audioSeconds });

  it("never throws out of the meter: it is kept as unusable and logged, never dropped or read as 0", () => {
    for (const seconds of [Number.NaN, -1, Number.POSITIVE_INFINITY, 1e300, Number.MAX_VALUE]) {
      lines = [];
      const usage = attemptUsage(listen, {}, raw(seconds), new Headers());
      expect(usage, String(seconds)).toMatchObject({ unusableUnits: ["audio_seconds"] });
      expect(usage?.units?.audio_seconds, String(seconds)).toBeUndefined();
      expect(logged("usage_measure_unusable", "error"), String(seconds)).toBe(true);
      // Never priced, never as $0.
      expect(priceInServedMode(priced({ per_minute: 4_300_000 }), usage!)).toBeNull();
      expect(chargedMeasure(null, usage!)).toEqual({ unit: "audio_seconds", units: null, measured: "complete" });
    }
    // Overflowing only once multiplied by the channels.
    const both = attemptUsage(listen, { perChannel: true }, { ...raw(1e308), audioChannels: 2 }, new Headers());
    expect(both).toMatchObject({ unusableUnits: ["audio_seconds"] });
  });

  it("never voids the credits that bill beside it, and never lets a cheaper measure bill in its place", () => {
    const usage = attemptUsage(stt, {}, elevenLabsTranscriptionUsage({ audio_duration_secs: 1e300 }), new Headers({ "character-cost": "5" }))!;
    expect(usage).toMatchObject({ units: { credits: 5000 }, unusableUnits: ["audio_seconds"] });
    expect(priceInServedMode(priced({ per_credit: 50_000, per_hour: 200_000_000 }), usage)).toMatchObject({ unit: "credits", cost: 250_000 });
    expect(priceInServedMode(priced({ per_hour: 200_000_000 }), usage)).toBeNull();
    expect(chargedMeasure(null, usage)).toEqual({ unit: "credits", units: 5000, measured: "complete" });
    // A token price beside a time rate would bill the tokens as if exact: refused instead, as a cost too large to store is.
    const tokens = attemptUsage(transcription, {}, { ...raw(1e300), inputTokens: 5, outputTokens: 1, noTokens: undefined } as ReadUsage, new Headers())!;
    expect(priceInServedMode(priced({ input: 1_000_000_000, output: 1_000_000_000, per_minute: 6_000_000 }), tokens)).toBeNull();
    // The sweep refuses it too, from the stored measures: never the tokens alone as if exact.
    const stored = usageMeasures(tokens, STANDARD_MODE);
    expect(stored).toMatchObject({ unusable_units: "audio_seconds" });
    expect(stored).not.toHaveProperty("units_audio_seconds");
    expect(priceInServedMode(priced({ input: 1_000_000_000, output: 1_000_000_000, per_minute: 6_000_000 }), usageFromMeasures(stored)!.usage)).toBeNull();
    expect(priceInServedMode(priced({ input: 1_000_000_000, output: 1_000_000_000 }), tokens)).toMatchObject({ unit: "tokens", units: 6 });
  });
});

/** A synthetic operation whose answer reports `style`'s usage, with the request's own estimate beside it. */
const synthetic = (meter: Parameters<typeof defineOperation>[0]["meter"]): OperationDescription =>
  defineOperation({ name: "test.synthetic", match: { method: "POST", path: "v1/op" }, lifecycle: "call", transport: "http", model: { in: "body", field: "model" }, meter });

describe("a provider's report and the request's estimate of the same unit", () => {
  // No declared operation meets this: each is a synthetic reproducer of a case that once let the estimate hide the report.
  const imagesOp = synthetic({ kind: "response_json", style: "openai-images", units: ["images"], requestMeasure: { measure: "image_count", field: "n", default: 1, unit: "images" } });
  const secondsOp = synthetic({
    kind: "response_json",
    style: "openai-transcription",
    units: ["audio_seconds"],
    requestMeasure: { measure: "requested_seconds", field: "seconds", unit: "audio_seconds" },
  });

  it("bills a reported image count of 0 over a positive estimate, and the images are no longer an estimate", () => {
    const usage = attemptUsage(imagesOp, { requestUsage: requestUsage(imagesOp, fields({ n: 3 })) }, imagesUsage({ usage: { generated_images: 0 } }), new Headers())!;
    expect(usage.units).toEqual({ images: 0 });
    expect(usage.estimatedUnits).toBeUndefined();
    expect(priceInServedMode(priced({ per_image: 30_000_000 }), usage)).toMatchObject({ unit: "images", units: 0, cost: 0, measured: "complete", estimated: false });
    expect(chargedMeasure(null, usage)).toEqual({ unit: "images", units: 0, measured: "complete" });
    // Stored as a reported count, and priced the same again.
    const measures = usageMeasures(usage, STANDARD_MODE);
    expect(measures).toMatchObject({ units_images: 0 });
    expect(measures).not.toHaveProperty("estimated_units");
    expect(priceInServedMode(priced({ per_image: 30_000_000 }), usageFromMeasures(measures)!.usage)).toMatchObject({ units: 0, cost: 0, measured: "complete" });
  });

  it("bills a reported audio length of 0 over a positive estimate", () => {
    const usage = attemptUsage(secondsOp, { requestUsage: requestUsage(secondsOp, fields({ seconds: 30 })) }, audioUsage({ duration: 0 }), new Headers())!;
    expect(usage.units).toEqual({ audio_seconds: 0 });
    expect(usage.estimatedUnits).toBeUndefined();
    expect(priceInServedMode(priced({ per_minute: 6_000_000 }), usage)).toMatchObject({ unit: "audio_seconds", units: 0, cost: 0, measured: "complete" });
  });

  it("keeps the estimate when the answer reports nothing of that unit, as an estimate", () => {
    const usage = attemptUsage(imagesOp, { requestUsage: requestUsage(imagesOp, fields({ n: 3 })) }, imagesUsage({ usage: { output_tokens: 10 } }), new Headers())!;
    expect(usage).toMatchObject({ units: { images: 3 }, estimatedUnits: ["images"] });
    expect(priceInServedMode(priced({ per_image: 30_000_000 }), usage)).toMatchObject({ unit: "images", units: 3, measured: "estimated" });
    // Stored as an estimate.
    expect(usageMeasures(usage, STANDARD_MODE)).toMatchObject({ units_images: 3, estimated_units: "images" });
  });

  it("keeps an estimate of another unit beside the report", () => {
    const op = synthetic({
      kind: "response_header",
      header: "x-credits",
      unit: "credits",
      body: { style: "openai-transcription", units: ["audio_seconds"] },
      estimate: [
        { measure: "requested_seconds", field: "seconds", unit: "audio_seconds" },
        { measure: "characters", field: "prompt", unit: "characters" },
      ],
    });
    const usage = attemptUsage(op, { requestUsage: requestUsage(op, fields({ seconds: 30, prompt: "hello" })) }, audioUsage({ duration: 0 }), new Headers())!;
    expect(usage.units).toEqual({ audio_seconds: 0, characters: 5 });
    expect(usage.estimatedUnits).toEqual(["characters"]);
    // The reported length bills where the price has its rate; the characters, as an estimate, where it has only theirs.
    expect(priceInServedMode(priced({ per_minute: 6_000_000, per_million_characters: 1_000_000_000_000 }), usage)).toMatchObject({ unit: "audio_seconds", units: 0, cost: 0 });
    expect(priceInServedMode(priced({ per_million_characters: 1_000_000_000_000 }), usage)).toMatchObject({ unit: "characters", units: 5, measured: "estimated" });
  });
});
