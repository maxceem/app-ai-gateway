/**
 * fal models of every kind the price list may carry (image, video, audio,
 * 3D), priced per unit or per request. fal's `x-fal-billable-units` counts
 * the pricing page's base unit, so `units × per_unit` bills every kind. When
 * the header is missing, the request's estimate bills: never as free.
 * fal is mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { billing, priceSources } from "../src/pricing/billability.ts";
import { loadPriceFile, PRICE_LIST, type ModelPrice } from "../src/pricing/prices.ts";
import { fal } from "../src/providers/fal.ts";
import { requestUsage } from "../src/proxy/request-fields.ts";
import { sealForTest } from "./split-keys.ts";
import { ACCOUNT_ID, clearCaches, ledger, seedAccount, seedAppKey, seedRoutedApp } from "./helpers.ts";

const ORIGIN = "https://gateway.test";
const SECRET = "sk-test-fal-key-4321";
const RUN = "POST /run/{model...}";
const QUEUE = "POST /queue/{model...}";

/** Models as the price list will write them: free-text kinds, a rate per unit or per request. */
const MODELS = {
  // $0.10 per 1,000 characters: fal reports 1.5 units for 1,500 characters.
  "fal-ai/test/tts": { kind: "audio", per_unit: 0.1, author: "fal" },
  // $0.05 per 3D credit: 20 credits without textures.
  "fal-ai/test/mesh": { kind: "3d", per_unit: 0.05, author: "fal" },
  // $0.005 per request: fal sends no units header at all.
  "fal-ai/test/segment": { kind: "image", per_request: 0.005, author: "fal" },
} as const;

/** Adds the test models to our price list for one test. */
function listTestModels(): void {
  const added = loadPriceFile({ fal: MODELS }).get("fal")!;
  const list = PRICE_LIST.get("fal") as Map<string, ModelPrice>;
  for (const [model, price] of added) list.set(model, price);
  onTestFinished(() => {
    for (const model of added.keys()) list.delete(model);
  });
}

async function setup(endpoint: string) {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `fal-${id}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, "fal", "", "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, 'fal', ?, 'fal', 'active', ?, '4321', NULL, NULL, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, slug, blob, now, now)
    .run();
  const appId = await seedRoutedApp(
    { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
    { providers: { [slug]: { provider_endpoints: [endpoint] } } },
  );
  const { key } = await seedAppKey(appId);
  return { appId, slug, key };
}

async function call(method: string, path: string, key: string, body?: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "x-end-user-id": "user-1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    ctx,
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { response, json: (() => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } })() };
}

async function charges(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger().prepare("SELECT * FROM charge WHERE app_id = ? ORDER BY kind = 'correction', written_at, id").bind(appId).all();
  return results;
}

let fetchSpy: MockInstance<typeof fetch>;
let warnings: string[];

/** Whether a `warn` line with this message was logged. */
const warned = (message: string) => warnings.some((line) => line.includes(`"message":"${message}"`));

beforeEach(() => {
  clearCaches();
  warnings = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    warnings.push(String(line));
  });
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

describe("fal models priced per unit or per request, of any kind", () => {
  it("serves audio and 3D models: a free-text kind is never refused", () => {
    listTestModels();
    for (const model of Object.keys(MODELS)) {
      for (const endpoint of fal.endpoints) {
        expect(billing(endpoint, priceSources({ type: "fal", rates: null }), model), model).toMatchObject({ problem: null });
      }
    }
  });

  it("estimates one unit for a request that gives no measure of its own, and lets an image or video measure replace it", () => {
    const [run] = fal.endpoints;
    const units = (body: Record<string, unknown>, kind?: string) => requestUsage(run!, { body, query: new URLSearchParams() }, kind)?.units?.model_units;
    // Text to speech names no image or frame: one unit.
    expect(units({ text: "Hello" }, "audio")).toBe(1000);
    // An image count the gateway cannot read, or of 0, never brings it below one unit.
    expect(units({ prompt: "a cat", num_images: "many" }, "image")).toBe(1000);
    expect(units({ text: "Hello", num_images: 0 }, "audio")).toBe(1000);
    // A 2048 × 2048 image is 4 megapixels; 48 frames at 24 fps are 2 seconds.
    expect(units({ prompt: "a cat", image_size: { width: 2048, height: 2048 } }, "image")).toBe(4000);
    expect(units({ prompt: "a cat", num_frames: 48 }, "video")).toBe(2000);
  });

  it("bills an audio model by the units fal reports: 1.5 units for 1,500 characters", async () => {
    listTestModels();
    const { appId, slug, key } = await setup(RUN);
    fetchSpy.mockResolvedValue(Response.json({ audio: { url: "https://fal.media/a.mp3" } }, { headers: { "x-fal-billable-units": "1.5" } }));
    const { response } = await call("POST", `/v2/apps/${appId}/proxy/${slug}/run/fal-ai/test/tts`, key, { text: "x".repeat(1500) });
    expect(response.status).toBe(200);
    // 1.5 units at $0.10.
    expect(await charges(appId)).toMatchObject([{ model: "fal-ai/test/tts", unit: "model_units", units: 1500, measured: "complete", price_is_estimate: 0, cost_nano: 150_000_000 }]);
    expect(warned("usage_report_missing")).toBe(false);
  });

  it("bills one unit as an estimate, and warns, when fal sends no units for an audio or 3D model: never as free", async () => {
    listTestModels();
    const { appId, slug, key } = await setup(RUN);
    fetchSpy.mockImplementation(async () => Response.json({ ok: true }));
    // Image fields mean nothing to these models, so a client may send any value: none brings the charge to 0.
    await call("POST", `/v2/apps/${appId}/proxy/${slug}/run/fal-ai/test/tts`, key, { text: "Hello" });
    await call("POST", `/v2/apps/${appId}/proxy/${slug}/run/fal-ai/test/tts`, key, { text: "Hello", num_images: 0 });
    await call("POST", `/v2/apps/${appId}/proxy/${slug}/run/fal-ai/test/mesh`, key, { image_url: "https://example.com/a.png", num_images: "many" });
    const one = { unit: "model_units", units: 1000, measured: "estimated", price_is_estimate: 1 };
    expect(await charges(appId)).toMatchObject([
      { model: "fal-ai/test/tts", ...one, cost_nano: 100_000_000 },
      { model: "fal-ai/test/tts", ...one, cost_nano: 100_000_000 },
      { model: "fal-ai/test/mesh", ...one, cost_nano: 50_000_000 },
    ]);
    expect(warned("usage_report_missing")).toBe(true);
  });

  it("bills a model priced per request as one request when fal sends no units header, on a run", async () => {
    listTestModels();
    const { appId, slug, key } = await setup(RUN);
    fetchSpy.mockResolvedValue(Response.json({ masks: [] }));
    await call("POST", `/v2/apps/${appId}/proxy/${slug}/run/fal-ai/test/segment`, key, { image_url: "https://example.com/a.png", prompt: "cat" });
    expect(await charges(appId)).toMatchObject([{ model: "fal-ai/test/segment", unit: "requests", units: 1, cost_nano: 5_000_000 }]);
  });

  describe("on the queue", () => {
    function falAnswers(model: string, result: () => Response): void {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/status")) return Response.json({ status: "COMPLETED" });
        if (url.includes("/requests/")) return result();
        return Response.json({
          request_id: "req-1",
          status: "IN_QUEUE",
          status_url: `https://queue.fal.run/${model}/requests/req-1/status`,
          response_url: `https://queue.fal.run/${model}/requests/req-1`,
          cancel_url: `https://queue.fal.run/${model}/requests/req-1/cancel`,
        });
      });
    }

    async function job(model: string, body: unknown, result: () => Response) {
      listTestModels();
      const { appId, slug, key } = await setup(QUEUE);
      falAnswers(model, result);
      const { json } = await call("POST", `/v2/apps/${appId}/proxy/${slug}/queue/${model}`, key, body);
      const { response } = await call("GET", `/v2/apps/${appId}/jobs/${String(json!.request_id)}`, key);
      return { response, rows: await charges(appId) };
    }

    it("settles an audio job by the units fal bills: 10 seconds of audio is 10 units", async () => {
      const { rows } = await job("fal-ai/test/tts", { text: "Hello" }, () => Response.json({ audio: {} }, { headers: { "x-fal-billable-units": "10.0" } }));
      // Estimated at one unit, $0.10; settled at 10 units, $1.00.
      expect(rows).toMatchObject([
        { kind: "estimate", unit: "model_units", measured: "estimated", cost_nano: 100_000_000 },
        { kind: "correction", measured: "complete", cost_nano: 900_000_000 },
      ]);
    });

    it("keeps the one-unit estimate when an audio job's result has no units header, whatever image count it names", async () => {
      const { rows } = await job("fal-ai/test/tts", { text: "Hello", num_images: 0 }, () => Response.json({ audio: {} }));
      expect(rows).toMatchObject([{ kind: "estimate", unit: "model_units", units: 1000, measured: "estimated", cost_nano: 100_000_000 }]);
    });

    it("charges nothing for an audio job that failed with 0 units", async () => {
      const { response, rows } = await job("fal-ai/test/tts", { text: "Hello" }, () =>
        Response.json({ detail: [{ msg: "bad voice" }] }, { status: 422, headers: { "x-fal-billable-units": "0" } }),
      );
      expect(response.status).toBe(422);
      expect(rows.reduce((sum, row) => sum + Number(row.cost_nano), 0)).toBe(0);
      expect(rows[1]).toMatchObject({ kind: "correction", cost_nano: -100_000_000 });
    });

    it("settles a job priced per request as one request, exactly, when its result has no units header", async () => {
      const { rows } = await job("fal-ai/test/segment", { image_url: "https://example.com/a.png" }, () => Response.json({ masks: [] }));
      // A success is one request: the estimate was right, so the correction adds nothing.
      expect(rows).toMatchObject([
        { kind: "estimate", unit: "requests", measured: "estimated", cost_nano: 5_000_000 },
        { kind: "correction", unit: "requests", measured: "complete", cost_nano: 0 },
      ]);
    });
  });
});
