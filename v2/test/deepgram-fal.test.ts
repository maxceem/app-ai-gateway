/**
 * Deepgram prerecorded speech to text and fal's `POST /run/{model...}` through the proxy
 * (plan step 4c). The providers are mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { billing, priceSources, servedNow } from "../src/pricing/billability.ts";
import { keyCandidates, listPrice } from "../src/pricing/prices.ts";
import { deepgram } from "../src/providers/deepgram.ts";
import { fal } from "../src/providers/fal.ts";
import { listedAs } from "../src/providers/listing.ts";
import { ProviderMatcher } from "../src/providers/matcher.ts";
import { compiled, providerEndpointOf } from "../src/providers/provider-endpoint.ts";
import { attemptUsage } from "../src/proxy/meter.ts";
import { requestFacts, requestUsage } from "../src/proxy/request-fields.ts";
import { checkAppConfig } from "../src/admin/apps.ts";
import { billingForCharge, listedUnitRate } from "../src/pricing/billability.ts";
import { deepgramListenUsage } from "../src/usage/readers.ts";
import { sealForTest } from "./split-keys.ts";
import { ACCOUNT_ID, clearCaches, seedAccount, seedAppKey, seedRoutedApp, ledger } from "./helpers.ts";
import type { Unit } from "../src/providers/declaration.ts";

const ORIGIN = "https://gateway.test";
const SECRET = "sk-test-provider-key-4321";

async function setup(type: "deepgram" | "fal", routing: Record<string, unknown>, rates: Record<string, unknown> | null = null) {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `${type}-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, type, "", "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, '4321', NULL, ?, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, type, slug, type, blob, rates === null ? null : JSON.stringify(rates), now, now)
    .run();
  const appId = await seedRoutedApp(
    { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
    { providers: { [slug]: routing } },
  );
  const { key } = await seedAppKey(appId);
  return { appId, slug, key };
}

async function send(path: string, key: string, body: BodyInit, headers: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-end-user-id": "user-1", ...headers }, body }),
    env,
    ctx,
  );
  // Read as bytes, since a spoken answer is audio.
  const text = new TextDecoder().decode(await response.arrayBuffer());
  await waitOnExecutionContext(ctx);
  return { response, text };
}

async function chargesOf(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger().prepare("SELECT * FROM charge WHERE app_id = ? ORDER BY written_at, id").bind(appId).all();
  return results;
}

/** A Deepgram prerecorded answer for audio of `duration` seconds on `channels` channels. */
function transcript(duration: number, channels = 1): Response {
  return Response.json({
    metadata: { request_id: "dg-req-1", duration, channels, models: ["m1"] },
    results: { channels: Array.from({ length: channels }, () => ({ alternatives: [{ transcript: "hello" }] })) },
  });
}

let fetchSpy: MockInstance<typeof fetch>;
let warnings: MockInstance<typeof console.warn>;

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

describe("Deepgram operations and prices", () => {
  it("matches prerecorded transcription and serves it now", () => {
    const match = compiled(deepgram).match("POST", "v1/listen");
    expect(match).toMatchObject({ kind: "declared", endpoint: "POST /v1/listen" });
    // Its stream is a live session, started at the session endpoint (10a).
    for (const op of deepgram.endpoints.filter((one) => one.lifecycle !== "session")) expect(servedNow(op), providerEndpointOf(op)).toBe(true);
  });

  it("refuses the project, key and token paths", () => {
    const matcher = new ProviderMatcher(deepgram);
    for (const path of ["v1/projects/p1/requests", "v1/auth/grant", "v1/keys/k1"]) expect(matcher.match("POST", path), path).toMatchObject({ kind: "refused" });
  });

  it("lists Nova-3 at Deepgram's prerecorded rates: monolingual $0.0043 and multilingual $0.0052 a minute", () => {
    const nova = listPrice("deepgram", "nova-3")!;
    // The add-ons off, as a request without them reads (each key's default).
    const off = { redact: "false", detect_entities: "false", keyterm: "false" };
    expect(nova.rates).toMatchObject({ per_minute: 4_300_000 });
    expect(keyCandidates(nova, { language: "multi", ...off })).toMatchObject({ estimated: false, candidates: [{ price: { rates: { per_minute: 5_200_000 } } }] });
    // Any other language is the monolingual rate, a known price, not an estimate.
    expect(keyCandidates(nova, { language: "es", ...off })).toMatchObject({ estimated: false, candidates: [{ price: { rates: { per_minute: 4_300_000 } } }] });
    expect(listPrice("deepgram", "whisper-large")!.rates).toMatchObject({ per_minute: 4_800_000 });
  });

  it("prices Deepgram's documented nova-3-general spelling as Nova-3", () => {
    expect(listPrice("deepgram", "nova-3-general")).toMatchObject({ rates: listPrice("deepgram", "nova-3")!.rates, keyed: listPrice("deepgram", "nova-3")!.keyed });
    expect(billing(deepgram.endpoints[0]!, priceSources({ type: "deepgram", rates: null }), "nova-3-general")).toMatchObject({ problem: null });
  });

  it("adds the per-minute add-ons on top of the rate the language chose, in any order", () => {
    const nova = listPrice("deepgram", "nova-3")!;
    const rateOf = (values: Record<string, string>) => keyCandidates(nova, values);
    const off = { redact: "false", detect_entities: "false", keyterm: "false" };
    expect(rateOf({ language: "en", ...off })).toMatchObject({ estimated: false, candidates: [{ price: { rates: { per_minute: 4_300_000 } } }] });
    // $0.0043 + $0.0020 redaction.
    expect(rateOf({ language: "en", ...off, redact: "true" })).toMatchObject({ estimated: false, candidates: [{ price: { rates: { per_minute: 6_300_000 } } }] });
    // $0.0052 + $0.0020 + $0.0017 + $0.0013: every add-on on the multilingual rate.
    expect(rateOf({ keyterm: "true", detect_entities: "true", redact: "true", language: "multi" })).toMatchObject({
      estimated: false,
      candidates: [{ price: { rates: { per_minute: 10_200_000 } } }],
    });
    // Every price saving checks has the add-ons in its rate once, never twice.
    const all = keyCandidates(nova).candidates.map((candidate) => candidate.price.rates.per_minute ?? 0);
    expect(Math.max(...all)).toBe(10_200_000);
    expect(Math.min(...all)).toBe(4_300_000);
  });

  it("reads the audio's length and its channels apart: the meter multiplies them only for multichannel", () => {
    expect(deepgramListenUsage({ metadata: { duration: 25.9, channels: 1 } })).toMatchObject({ audioSeconds: 25.9, audioChannels: 1 });
    expect(deepgramListenUsage({ metadata: { duration: 600, channels: 2 } })).toMatchObject({ audioSeconds: 600, audioChannels: 2 });
    expect(deepgramListenUsage({ metadata: { duration: 10 } })).toMatchObject({ audioSeconds: 10 });
    expect(deepgramListenUsage({ results: {} })).toBeNull();
    // Every channel's language, and null for one that names none.
    expect(deepgramListenUsage({ metadata: { duration: 1 }, results: { channels: [{ detected_language: "fr" }, {}] } })).toMatchObject({
      reportedPriceKeys: { language: ["fr", null] },
    });
  });

  it("bills the dearest of several values for one key, exact only when they all price the same", () => {
    const nova = listPrice("deepgram", "nova-3")!;
    const off = { redact: "false", detect_entities: "false", keyterm: "false" };
    expect(keyCandidates(nova, off, { language: ["fr", "de"] })).toMatchObject({ estimated: false, candidates: [{ price: { rates: { per_minute: 4_300_000 } } }] });
    const mixed = keyCandidates(nova, off, { language: ["en", "multi"] });
    expect(mixed.estimated).toBe(true);
    expect(mixed.candidates.map((candidate) => candidate.price.rates.per_minute).sort()).toEqual([4_300_000, 5_200_000]);
  });

  it("works a request's billing facts out in one place, for the proxy and endpoints alike", () => {
    const op = deepgram.endpoints[0]!;
    const query = new URLSearchParams("model=nova-3&detect_language=true&multichannel=true&summarize=v2&keyterm=x");
    expect(requestFacts(op, { body: {}, query }, listPrice("deepgram", "nova-3"), {})).toEqual({
      priceKeys: { redact: "false", detect_entities: "false", keyterm: "true" },
      unpricedOptions: ["summarize"],
      answeredKeys: ["language"],
      servedModels: { "nova-3": ["nova-3", "nova-3-general"], "large-whisper": ["whisper-large"] },
      perChannel: true,
    });
  });

  it("needs a price of ours or the customer's: Deepgram's default model has none", () => {
    const op = deepgram.endpoints[0]!;
    expect(billing(op, priceSources({ type: "deepgram", rates: null }), "nova-3")).toMatchObject({ problem: null });
    expect(billing(op, priceSources({ type: "deepgram", rates: null }), "base-general")).toMatchObject({ problem: "no_price" });
  });
});

describe("Deepgram through the proxy", () => {
  it("sends raw audio as the client's own bytes with the model in the query, the key as a token, and bills its seconds", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(30));
    const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03]);
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&smart_format=true`, key, audio, { "content-type": "audio/wav" });
    expect(response.status).toBe(200);
    const [input, init] = fetchSpy.mock.calls[0]!;
    expect(String(input)).toBe("https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Token ${SECRET}`);
    expect(headers.get("content-type")).toBe("audio/wav");
    expect(new Uint8Array(await new Response(init?.body).arrayBuffer())).toEqual(audio);
    // 30 seconds at $0.0043 a minute.
    expect(await chargesOf(appId)).toMatchObject([
      { provider_endpoint: "POST /v1/listen", model: "nova-3", status: "ok", unit: "audio_seconds", price_source: "list_rate", measured: "complete", price_is_estimate: 0, cost_nano: 2_150_000 },
    ]);
  });

  it("takes a JSON body naming the audio's URL, which Deepgram fetches", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3`, key, JSON.stringify({ url: "https://example.test/a.wav" }), {
      "content-type": "application/json",
    });
    expect(response.status).toBe(200);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(JSON.parse(await new Response(init?.body).text())).toEqual({ url: "https://example.test/a.wav" });
    expect(await chargesOf(appId)).toMatchObject([{ cost_nano: 4_300_000 }]);
  });

  it("removes a callback, so Deepgram never answers somewhere the budget cannot see", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(10));
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&callback=https://evil.test/hook&callback_method=PUT`, key, new Uint8Array([1]), {
      "content-type": "audio/wav",
    });
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.deepgram.com/v1/listen?model=nova-3");
  });

  it("does not bill diarization on top: it is included in the prerecorded rate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&diarize=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 0, cost_nano: 4_300_000 }]);
  });

  it("serves an option billed by tokens the answer does not report, at the model's rate as an estimate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&summarize=v2`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(response.status).toBe(200);
    const charges = await chargesOf(appId);
    expect(charges).toMatchObject([{ unit: "audio_seconds", price_is_estimate: 1, cost_nano: 4_300_000 }]);
    // The estimate's reason is kept apart from the service mode's marker.
    const measures = JSON.parse(String(charges[0]!.measures_json)) as Record<string, unknown>;
    expect(measures.estimate_reasons).toBe("unpriced_option");
    expect(measures.service_mode_unknown).toBeUndefined();
  });

  it("bills Whisper Large's redaction at its published add-on: a redacted minute is $0.0068", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=whisper-large&redact=pii`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 0, cost_nano: 6_800_000 }]);
  });

  it("reads each option as its kind: free text is on even as `false`, a flag is off only when false, and no text is stored", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockImplementation(async () => transcript(60));
    const base = `/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3`;
    // A key term that reads `false` is still a key term: $0.0043 + $0.0013.
    await send(`${base}&keyterm=false`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    // A repeated flag is on when any of its values is: $0.0043 + $0.0020.
    await send(`${base}&redact=false&redact=pii`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    // A flag set to false is off.
    await send(`${base}&redact=false&keyterm=Acme%20secret%20project`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    const charges = await chargesOf(appId);
    expect(charges.map((charge) => [charge.cost_nano, charge.price_is_estimate])).toEqual([
      [5_600_000, 0],
      [6_300_000, 0],
      [5_600_000, 0],
    ]);
    const stored = charges.map((charge) => JSON.parse(String(charge.measures_json)) as Record<string, unknown>);
    expect(stored.map((measures) => [measures.key_keyterm, measures.key_redact])).toEqual([
      ["true", "false"],
      ["false", "true"],
      ["true", "false"],
    ]);
    expect(JSON.stringify(stored)).not.toContain("Acme");
  });

  it("estimates an add-on the price has no rate for: entity detection on Whisper, or a customer's own rate without it", async () => {
    const whisper = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockImplementation(async () => transcript(60));
    await send(`/v2/apps/${whisper.appId}/proxy/${whisper.slug}/v1/listen?model=whisper-large&detect_entities=true`, whisper.key, new Uint8Array([1]), {
      "content-type": "audio/wav",
    });
    expect(await chargesOf(whisper.appId)).toMatchObject([{ price_is_estimate: 1, cost_nano: 4_800_000 }]);
    const own = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] }, { "nova-3": { per_minute: 5_000_000 } });
    await send(`/v2/apps/${own.appId}/proxy/${own.slug}/v1/listen?model=nova-3&redact=pii`, own.key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(own.appId)).toMatchObject([{ price_source: "customer_rate", price_is_estimate: 1, cost_nano: 5_000_000 }]);
  });

  it("bills the language Deepgram detected, and the dearest language as an estimate when the answer names none", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    const detected = (language: string | null, arch = "nova-3") =>
      Response.json({
        metadata: { duration: 60, channels: 1, model_info: { "m-1": { arch, name: `general-${arch}`, version: "1" } } },
        results: { channels: [{ ...(language === null ? {} : { detected_language: language }), alternatives: [{ transcript: "bonjour" }] }] },
      });
    fetchSpy.mockResolvedValueOnce(detected("fr")).mockResolvedValueOnce(detected(null)).mockResolvedValueOnce(detected("fr", "enhanced"));
    const path = `/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&detect_language=true`;
    for (let call = 0; call < 3; call += 1) await send(path, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    const charges = await chargesOf(appId);
    expect(charges.map((charge) => [charge.cost_nano, charge.price_is_estimate])).toEqual([
      // French, detected: the monolingual rate, exact.
      [4_300_000, 0],
      // No language named: the dearest the request could bill, the multilingual rate.
      [5_200_000, 1],
      // Served by an older model Deepgram fell back to: an estimate.
      [4_300_000, 1],
    ]);
    expect(JSON.parse(String(charges[0]!.measures_json))).toMatchObject({ key_language: "fr" });
    const warned = warnings.mock.calls.map((call) => String(call[0]));
    expect(warned.some((line) => line.includes("price_key_unanswered"))).toBe(true);
    expect(warned.some((line) => line.includes("served_model_unexpected"))).toBe(true);
  });

  it("bills the latest utterance end when the answer names no duration, as an estimate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(
      Response.json({ metadata: { channels: 1 }, results: { channels: [], utterances: [{ start: 0, end: 1.5 }, { start: 30, end: 42 }, { end: "x" }, { start: 20, end: 30 }] } }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&utterances=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    // 42 seconds at $0.0043 a minute.
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 1, cost_nano: 3_010_000 }]);
    expect(warnings.mock.calls.some((call) => String(call[0]).includes("usage_measure_worked_out"))).toBe(true);
  });

  it("logs every reason a charge is an estimate: a fallback model and a worked-out duration together", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(
      Response.json({
        metadata: { channels: 1, model_info: { "m-1": { arch: "enhanced", name: "general-enhanced", version: "1" } } },
        results: { channels: [{ detected_language: "fr" }], utterances: [{ end: 60 }] },
      }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&detect_language=true&utterances=true`, key, new Uint8Array([1]), {
      "content-type": "audio/wav",
    });
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 1, cost_nano: 4_300_000 }]);
    const warned = warnings.mock.calls.map((call) => String(call[0]));
    expect(warned.some((line) => line.includes("usage_measure_worked_out"))).toBe(true);
    expect(warned.some((line) => line.includes("served_model_unexpected"))).toBe(true);
  });

  it("bills a long answer by its duration exactly, however many utterances it has, and by the latest utterance only without one", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    const utterances = Array.from({ length: 10_000 }, (_, index) => ({ start: index * 0.5, end: index * 0.5 + 0.4, transcript: "word ".repeat(8) }));
    fetchSpy
      .mockResolvedValueOnce(Response.json({ metadata: { duration: 5_000, channels: 1 }, results: { channels: [], utterances } }))
      .mockResolvedValueOnce(Response.json({ metadata: { channels: 1 }, results: { channels: [], utterances } }));
    const path = `/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&utterances=true`;
    await send(path, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    await send(path, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect((await chargesOf(appId)).map((charge) => [charge.cost_nano, charge.price_is_estimate])).toEqual([
      // 5,000 seconds at $0.0043 a minute, exact.
      [358_333_334, 0],
      // No duration: the latest utterance end, 4,999.9 seconds, as an estimate.
      [358_326_167, 1],
    ]);
  });

  it("bills a duration exactly beside an utterance end too large to read", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(
      Response.json({ metadata: { duration: 60, channels: 1 }, results: { channels: [], utterances: [{ end: "9".repeat(70 * 1024) }, { end: 59.5 }] } }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&utterances=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 0, cost_nano: 4_300_000 }]);
  });

  it("bills stereo audio once without multichannel, and once per channel with it", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockImplementation(async () => transcript(60, 2));
    const base = `/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3`;
    await send(base, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    await send(`${base}&multichannel=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect((await chargesOf(appId)).map((charge) => charge.cost_nano)).toEqual([4_300_000, 8_600_000]);
  });

  it("bills a plain price key named twice in the query at its dearest value, as an estimate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&language=en&language=multi`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(appId)).toMatchObject([{ price_is_estimate: 1, cost_nano: 5_200_000 }]);
  });

  it("bills every channel's detected language: the dearest, exact when they price the same, unknown for a channel with none", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    const answer = (languages: (string | null)[]) =>
      Response.json({
        metadata: { duration: 60, channels: languages.length, model_info: { m: { arch: "nova-3", name: "general-nova-3" } } },
        results: { channels: languages.map((language) => (language === null ? {} : { detected_language: language })) },
      });
    fetchSpy.mockResolvedValueOnce(answer(["fr", "de"])).mockResolvedValueOnce(answer(["fr", null]));
    const path = `/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&detect_language=true&multichannel=true`;
    await send(path, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    await send(path, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    const charges = await chargesOf(appId);
    // A minute on each of two channels.
    expect(charges.map((charge) => [charge.cost_nano, charge.price_is_estimate])).toEqual([
      [8_600_000, 0],
      [10_400_000, 1],
    ]);
    expect(JSON.parse(String(charges[0]!.measures_json))).toMatchObject({ choices_language: '["fr","de"]' });
  });

  it("treats a model the operation does not declare as a fallback: Nova-1 is not Nova-3", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    const served = (arch: string, name: string) =>
      Response.json({ metadata: { duration: 60, channels: 1, model_info: { m: { arch, name } } }, results: { channels: [{ detected_language: "fr" }] } });
    fetchSpy.mockResolvedValueOnce(served("nova", "general-nova")).mockResolvedValueOnce(served("nova-3", "general-nova-3"));
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&detect_language=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3-general&detect_language=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    const charges = await chargesOf(appId);
    expect(charges.map((charge) => charge.price_is_estimate)).toEqual([1, 0]);
    expect(warnings.mock.calls.some((call) => String(call[0]).includes("served_model_unexpected"))).toBe(true);
  });

  it("bills Whisper Large exactly when the answer names it as Deepgram really does (T27)", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    // The model_info a real whisper-large call with language detection answered.
    fetchSpy.mockResolvedValue(
      Response.json({
        metadata: { duration: 60, channels: 1, model_info: { m: { arch: "whisper", name: "large-whisper", version: "2022-12-08.0" } } },
        results: { channels: [{ detected_language: "en" }] },
      }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=whisper-large&detect_language=true`, key, new Uint8Array([1]), {
      "content-type": "audio/wav",
    });
    const [charge] = await chargesOf(appId);
    expect(charge).toMatchObject({ model: "whisper-large", price_is_estimate: 0, cost_nano: 4_800_000 });
  });

  it("treats every model the answer names as served: one fallback channel makes the charge an estimate, floored at standard", async () => {
    // A customer's own Nova-3: $0.010 a minute, $0.005 for French.
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] }, {
      "nova-3": { per_minute: 10_000_000, by: { language: { fr: { per_minute: 5_000_000 } } } },
    });
    fetchSpy.mockResolvedValue(
      Response.json({
        metadata: {
          duration: 60,
          channels: 2,
          model_info: { a: { arch: "nova-3", name: "general-nova-3" }, b: { arch: "nova-2", name: "2-general-nova" } },
        },
        results: { channels: [{ detected_language: "fr" }, { detected_language: "fr" }] },
      }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&detect_language=true&multichannel=true`, key, new Uint8Array([1]), {
      "content-type": "audio/wav",
    });
    const [charge] = await chargesOf(appId);
    // Two channel-minutes at the standard $0.010, never the French $0.005.
    expect(charge).toMatchObject({ price_source: "customer_rate", price_is_estimate: 1, cost_nano: 20_000_000 });
    expect(JSON.parse(String(charge!.measures_json))).toMatchObject({ estimate_reasons: "served_model" });
    expect(deepgram.endpoints[0]!.responseDeadlineMs).toBe(20 * 60 * 1000);
  });

  it("accepts a reported model name equal to the billed model, as a customer's own model", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] }, { "nova-2": { per_minute: 5_800_000 } });
    fetchSpy.mockResolvedValue(
      Response.json({ metadata: { duration: 60, channels: 1, model_info: { m: { arch: "nova-2", name: "2-general-nova" } } }, results: { channels: [{ detected_language: "fr" }] } }),
    );
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-2&detect_language=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(await chargesOf(appId)).toMatchObject([{ price_source: "customer_rate", price_is_estimate: 0, cost_nano: 5_800_000 }]);
  });

  it("sends a raw body the client named no type for with no content type, never an empty one", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    fetchSpy.mockResolvedValue(transcript(60));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3`, key, new Uint8Array([1, 2, 3]), {});
    expect(response.status).toBe(200);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(new Headers(init?.headers).has("content-type")).toBe(false);
  });

  it("refuses a request naming its model twice in the query, so the provider never runs a model nobody priced", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=nova-3&model=base`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("writes a rewritten model into the query", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: ["POST /v1/listen"] });
    await env.DB.prepare("UPDATE app SET config_json = json_set(config_json, '$.routing.model_rewrites', json('{\"fast\":\"nova-3\"}')) WHERE id = ?").bind(appId).run();
    clearCaches();
    fetchSpy.mockResolvedValue(transcript(60));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/listen?model=fast&punctuate=true`, key, new Uint8Array([1]), { "content-type": "audio/wav" });
    expect(response.status).toBe(200);
    const sent = new URL(String(fetchSpy.mock.calls[0]![0]));
    expect(sent.searchParams.get("model")).toBe("nova-3");
    expect(sent.searchParams.get("punctuate")).toBe("true");
    expect(await chargesOf(appId)).toMatchObject([{ model: "nova-3", cost_nano: 4_300_000 }]);
  });
});

describe("POST /run/{model...}", () => {
  it("lists a short set of image models priced per megapixel, the unit fal's header reports", () => {
    expect(listPrice("fal", "fal-ai/flux/schnell")!.rates).toEqual({ per_unit: 3_000_000 });
    expect(listPrice("fal", "fal-ai/flux/dev")!.rates).toMatchObject({ per_unit: 25_000_000 });
    expect(listPrice("fal", "fal-ai/flux-pro/v1.1")!.rates).toMatchObject({ per_unit: 40_000_000 });
  });

  it("routes any model in the path; whether it is priced is decided when the call is resolved", () => {
    expect(compiled(fal).match("POST", "run/fal-ai/flux/dev")).toMatchObject({ kind: "declared", endpoint: "POST /run/{model...}" });
    expect(billing(fal.endpoints[0]!, priceSources({ type: "fal", rates: null }), "fal-ai/flux/dev")).toMatchObject({ problem: null });
    expect(billing(fal.endpoints[0]!, priceSources({ type: "fal", rates: null }), "fal-ai/other/model")).toMatchObject({ problem: "no_price" });
  });

  it("calls fal.run with the model in the path and bills the units fal reports", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    fetchSpy.mockResolvedValue(Response.json({ images: [{ url: "https://fal.media/x.png" }] }, { headers: { "x-fal-billable-units": "4" } }));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/dev`, key, JSON.stringify({ prompt: "a cat", num_images: 2 }), {
      "content-type": "application/json",
    });
    expect(response.status).toBe(200);
    const [input, init] = fetchSpy.mock.calls[0]!;
    expect(String(input)).toBe("https://fal.run/fal-ai/flux/dev");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Key ${SECRET}`);
    // 4 megapixels at $0.025 each.
    expect(await chargesOf(appId)).toMatchObject([
      { provider_endpoint: "POST /run/{model...}", model: "fal-ai/flux/dev", status: "ok", unit: "model_units", measured: "complete", cost_nano: 100_000_000 },
    ]);
  });

  it("bills one unit per image as an estimate when fal sends no units and the request names no size, never as free", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    fetchSpy.mockResolvedValue(Response.json({ images: [{ url: "https://fal.media/x.png" }] }));
    await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/schnell`, key, JSON.stringify({ prompt: "a cat", num_images: 3 }), { "content-type": "application/json" });
    expect(await chargesOf(appId)).toMatchObject([{ unit: "model_units", measured: "estimated", price_is_estimate: 1, cost_nano: 9_000_000 }]);
  });

  it("works the units out from the requested size when fal sends none: megapixels rounded up, per image", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    fetchSpy.mockImplementation(async () => Response.json({ images: [] }));
    const sizes: [unknown, number, number][] = [
      // 2048 × 2048 is 4 megapixels; two images are 8 units at $0.025.
      [{ width: 2048, height: 2048 }, 2, 200_000_000],
      // 1440 × 1440 is 1.98 megapixels, rounded up to 2 (T15).
      [{ width: 1440, height: 1440 }, 1, 50_000_000],
      // A size name: 1024 × 576, one unit.
      ["landscape_16_9", 1, 25_000_000],
      // A size name fal may add later counts one unit per image.
      ["cinema_wide", 2, 50_000_000],
    ];
    for (const [image_size, num_images] of sizes) {
      await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/dev`, key, JSON.stringify({ prompt: "a cat", image_size, num_images }), { "content-type": "application/json" });
    }
    expect((await chargesOf(appId)).map((charge) => [charge.cost_nano, charge.measured])).toEqual(sizes.map(([, , cost]) => [cost, "estimated"]));
  });

  it("takes fal's default side, 512, for a width or height a size object leaves out", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    fetchSpy.mockImplementation(async () => Response.json({ images: [] }));
    // 2048 × 512 is exactly one megapixel; 512 × 3000 rounds up to two.
    for (const image_size of [{ width: 2048 }, { height: 3000 }]) {
      await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/dev`, key, JSON.stringify({ prompt: "a cat", image_size }), { "content-type": "application/json" });
    }
    expect((await chargesOf(appId)).map((charge) => charge.cost_nano)).toEqual([25_000_000, 50_000_000]);
  });

  it("keeps the image count beside the megapixels, so a customer's price per image saves and bills", async () => {
    const own = { "fal-ai/flux/dev": { per_image: 10_000_000 } };
    expect(billing(fal.endpoints[0]!, priceSources({ type: "fal", rates: own }), "fal-ai/flux/dev")).toMatchObject({ problem: null });
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] }, own);
    fetchSpy.mockResolvedValue(Response.json({ images: [] }));
    await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/dev`, key, JSON.stringify({ prompt: "a cat", num_images: 2 }), { "content-type": "application/json" });
    expect(await chargesOf(appId)).toMatchObject([{ unit: "images", price_source: "customer_rate", price_is_estimate: 1, cost_nano: 20_000_000 }]);
  });

  it("bills the units fal reports over the size the request names", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    fetchSpy.mockResolvedValue(Response.json({ images: [] }, { headers: { "x-fal-billable-units": "1" } }));
    await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/flux/dev`, key, JSON.stringify({ prompt: "a cat", image_size: { width: 2048, height: 2048 } }), {
      "content-type": "application/json",
    });
    expect(await chargesOf(appId)).toMatchObject([{ measured: "complete", price_is_estimate: 0, cost_nano: 25_000_000 }]);
  });

  it("refuses a model with no price, before sending anything", async () => {
    const { appId, slug, key } = await setup("fal", { provider_endpoints: ["POST /run/{model...}"] });
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/run/fal-ai/unpriced/model`, key, JSON.stringify({ prompt: "x" }), { "content-type": "application/json" });
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

/** Deepgram's spoken answer: the recording, with the characters it counted in `dg-char-count`. */
function speech(chars: string | null): Response {
  const headers: Record<string, string> = { "content-type": "audio/mpeg", "dg-request-id": "dg-req-2", "dg-model-name": "aura-2-thalia-en" };
  if (chars !== null) headers["dg-char-count"] = chars;
  return new Response(new Uint8Array([0xff, 0xf3, 0x44, 0xc4]), { headers });
}

const SPEAK = "POST /v1/speak";
const speakOp = () => deepgram.endpoints.find((op) => providerEndpointOf(op) === SPEAK)!;
const TEXT = "Hello from the gateway cost test.";

/** The cross-check lines `lines` logged. */
function crossCheckLogs(lines: MockInstance<typeof console.log>): Record<string, unknown>[] {
  return lines.mock.calls.map(([line]) => {
      try {
        return JSON.parse(String(line)) as Record<string, unknown>;
      } catch {
        return {};
      }
    })
    .filter((line) => line.message === "header_cross_check_differs");
}

describe("Deepgram text to speech: voices priced by family", () => {
  it("matches v1/speak and serves it now", () => {
    expect(compiled(deepgram).match("POST", "v1/speak")).toMatchObject({ kind: "declared", endpoint: SPEAK });
    expect(servedNow(speakOp())).toBe(true);
  });

  it("reads each voice as its family's entry: Aura-2 by its prefix, Aura-1 by each of its voices", () => {
    expect(listedAs("deepgram", "aura-2-thalia-en")).toEqual({ type: "deepgram", model: "aura-2" });
    expect(listedAs("deepgram", "aura-2-izanami-ja")).toEqual({ type: "deepgram", model: "aura-2" });
    expect(listedAs("deepgram", "aura-asteria-en")).toEqual({ type: "deepgram", model: "aura-1" });
    expect(listedAs("deepgram", "aura-zeus-en")).toEqual({ type: "deepgram", model: "aura-1" });
    // A later family never falls back to Aura-1's lower rate, and other ids are read as written.
    expect(listedAs("deepgram", "aura-3-thalia-en")).toEqual({ type: "deepgram", model: "aura-3-thalia-en" });
    expect(listedAs("deepgram", "aura-2-")).toEqual({ type: "deepgram", model: "aura-2-" });
    expect(listedAs("deepgram", "nova-3")).toEqual({ type: "deepgram", model: "nova-3" });
    // Families are the provider's own: another type's ids are never read by them.
    expect(listedAs("elevenlabs", "aura-2-thalia-en")).toEqual({ type: "elevenlabs", model: "aura-2-thalia-en" });
  });

  it("prices Aura-2 at $30 and Aura-1 at $15 per million characters, and nothing else it does not list", () => {
    const sources = priceSources({ type: "deepgram", rates: null });
    expect(billing(speakOp(), sources, "aura-2-thalia-en", undefined, "save")).toMatchObject({ problem: null, price: { source: "list_rate", price: { rates: { per_million_characters: 30_000_000_000 } } } });
    expect(billing(speakOp(), sources, "aura-luna-en", undefined, "save")).toMatchObject({ problem: null, price: { price: { rates: { per_million_characters: 15_000_000_000 } } } });
    expect(billing(speakOp(), sources, "aura-3-thalia-en")).toMatchObject({ problem: "no_price" });
    // A voice is speech: never billable on transcription, and a transcription model never on speech.
    expect(billing(deepgram.endpoints[0]!, sources, "aura-2-thalia-en")).toMatchObject({ problem: "wrong_unit" });
    expect(billing(speakOp(), sources, "nova-3")).toMatchObject({ problem: "wrong_unit" });
    // A charge priced later, by the sweep, reads the family too.
    expect(billingForCharge(sources, "aura-2-thalia-en", speakOp())).toMatchObject({ source: "list_rate" });
    expect(listedUnitRate("deepgram", "aura-2-thalia-en", "characters")).toBe(30_000);
  });

  it("keeps a customer's own rate keyed by the voice it names", () => {
    const sources = priceSources({ type: "deepgram", rates: { "aura-2-thalia-en": { per_million_characters: 27_000_000_000 } } });
    expect(billing(speakOp(), sources, "aura-2-thalia-en")).toMatchObject({ price: { source: "customer_rate", price: { rates: { per_million_characters: 27_000_000_000 } } } });
    expect(billing(speakOp(), sources, "aura-2-andromeda-en")).toMatchObject({ price: { source: "list_rate" } });
  });

  it("saves an app that lists a voice by its family's price, and refuses one with no family price", async () => {
    const { slug } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    const config = (models?: string[]) => ({
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [slug]: { provider_endpoints: [SPEAK], ...(models !== undefined ? { models } : {}) } } },
    });
    await expect(checkAppConfig(env.DB, ACCOUNT_ID, config(["aura-2-thalia-en", "aura-asteria-en"]))).resolves.toBeDefined();
    await expect(checkAppConfig(env.DB, ACCOUNT_ID, config())).resolves.toBeDefined();
    await expect(checkAppConfig(env.DB, ACCOUNT_ID, config(["aura-3-thalia-en"]))).rejects.toMatchObject({ code: "pricing_not_configured", data: { model: "aura-3-thalia-en" } });
  });

  it("compares dg-char-count with the request's characters, in the same unit, and only logs a difference", () => {
    const op = speakOp();
    const request = requestUsage(op, { body: { text: TEXT }, query: new URLSearchParams() });
    const listedRate = (unit: Unit) => listedUnitRate("deepgram", "aura-2-thalia-en", unit);
    const lines = vi.spyOn(console, "log").mockImplementation(() => undefined);
    // The same count: billed exactly, the header not kept as a second count.
    const same = attemptUsage(op, { requestUsage: request, listedRate }, null, new Headers({ "dg-char-count": "33" }))!;
    expect(same).toMatchObject({ units: { characters: 33 } });
    expect(same.secondaryUnits).toBeUndefined();
    expect(same.estimatedUnits).toBeUndefined();
    expect(crossCheckLogs(lines)).toEqual([]);
    // Within 2: rounding, not logged. A small gap past it is logged, since both count characters.
    attemptUsage(op, { requestUsage: request, listedRate }, null, new Headers({ "dg-char-count": "35" }));
    expect(crossCheckLogs(lines)).toEqual([]);
    attemptUsage(op, { requestUsage: request, listedRate }, null, new Headers({ "dg-char-count": "36" }));
    expect(crossCheckLogs(lines)).toEqual([expect.objectContaining({ header_amount: 36, amount: 33, expected_amount: 33 })]);
    lines.mockClear();
    // Far from it: still billed by the request, and logged.
    expect(attemptUsage(op, { requestUsage: request, listedRate }, null, new Headers({ "dg-char-count": "90" }))).toMatchObject({ units: { characters: 33 } });
    expect(crossCheckLogs(lines)).toEqual([expect.objectContaining({ header_unit: "characters", header_amount: 90, amount: 33, expected_amount: 33 })]);
    // No header: the request's count alone, exact.
    expect(attemptUsage(op, { requestUsage: request, listedRate }, null, new Headers())?.estimatedUnits).toBeUndefined();
  });
});

describe("Deepgram text to speech through the proxy", () => {
  it("sends the text as JSON with the voice in the query and the key as a token, passes the audio through, and bills the characters at Aura-2's rate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    fetchSpy.mockResolvedValue(speech("33"));
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/speak?model=aura-2-thalia-en&encoding=mp3`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "x-end-user-id": "user-1", "content-type": "application/json" },
        body: JSON.stringify({ text: TEXT }),
      }),
      env,
      ctx,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect([...bytes]).toEqual([0xff, 0xf3, 0x44, 0xc4]);
    const [input, init] = fetchSpy.mock.calls[0]!;
    expect(String(input)).toBe("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=mp3");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Token ${SECRET}`);
    expect(JSON.parse(await new Response(init?.body).text())).toEqual({ text: TEXT });
    // 33 characters at $30 per million, exact.
    expect(await chargesOf(appId)).toMatchObject([
      { provider_endpoint: SPEAK, model: "aura-2-thalia-en", status: "ok", unit: "characters", units: 33, price_source: "list_rate", measured: "complete", price_is_estimate: 0, cost_nano: 990_000 },
    ]);
  });

  it("bills Deepgram's default voice, Aura-1's asteria, when the request names none", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    fetchSpy.mockResolvedValue(speech("33"));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/speak`, key, JSON.stringify({ text: TEXT }), { "content-type": "application/json" });
    expect(response.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.deepgram.com/v1/speak");
    // 33 characters at $15 per million.
    expect(await chargesOf(appId)).toMatchObject([{ model: "aura-asteria-en", unit: "characters", units: 33, price_is_estimate: 0, cost_nano: 495_000 }]);
  });

  it("refuses a voice with no family price before Deepgram is called", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    const { response, text } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/speak?model=aura-3-thalia-en`, key, JSON.stringify({ text: TEXT }), { "content-type": "application/json" });
    expect(response.status).toBe(400);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "pricing_not_configured" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("removes a callback, so the recording comes back now", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    fetchSpy.mockResolvedValue(speech("33"));
    const callback = encodeURIComponent("https://callback.example.com/hook");
    await send(`/v2/apps/${appId}/proxy/${slug}/v1/speak?model=aura-2-thalia-en&callback=${callback}&callback_method=PUT`, key, JSON.stringify({ text: TEXT }), {
      "content-type": "application/json",
    });
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en");
    expect(await chargesOf(appId)).toMatchObject([{ status: "ok", cost_nano: 990_000 }]);
  });

  it("bills a request that opts out of Deepgram's model improvement program at the voice's rate, as an estimate", async () => {
    const { appId, slug, key } = await setup("deepgram", { provider_endpoints: [SPEAK] });
    fetchSpy.mockResolvedValue(speech("33"));
    const { response } = await send(`/v2/apps/${appId}/proxy/${slug}/v1/speak?model=aura-2-thalia-en&mip_opt_out=true`, key, JSON.stringify({ text: TEXT }), {
      "content-type": "application/json",
    });
    expect(response.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("mip_opt_out=true");
    const charges = await chargesOf(appId);
    expect(charges).toMatchObject([{ unit: "characters", price_is_estimate: 1, cost_nano: 990_000 }]);
    expect(JSON.parse(String(charges[0]!.measures_json))).toMatchObject({ estimate_reasons: "unpriced_option" });
    // Turned off, it is no option at all.
    const off = await setup("deepgram", { provider_endpoints: [SPEAK] });
    fetchSpy.mockResolvedValue(speech("33"));
    await send(`/v2/apps/${off.appId}/proxy/${off.slug}/v1/speak?model=aura-2-thalia-en&mip_opt_out=false`, off.key, JSON.stringify({ text: TEXT }), { "content-type": "application/json" });
    expect(await chargesOf(off.appId)).toMatchObject([{ price_is_estimate: 0 }]);
  });
});
