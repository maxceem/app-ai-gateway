/**
 * First requests for an app (`getAppSnippet`): built from its routes, its
 * endpoints and the provider endpoint declarations, with a model serving admits, in
 * the body the proxy reads, and as curl that never holds a credential. The
 * generated requests are sent through the proxy, as an app would send them.
 */
import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { SAMPLE_MODELS } from "../src/admin/app-snippet.ts";
import { markSplitKeysDefault } from "../src/vault/split-keys.ts";
import { PRICE_FILE } from "../src/pricing/price-file.ts";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedManagementKey } from "./helpers.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

const ORIGIN = "https://gateway.test";
const PROVIDER_KEY = "sk-live-secret-abcd";

type Example = Record<string, any>;

/** One request to the Worker, its answer read before the work it left behind is awaited (a streamed answer needs reading). */
async function call(request: Request): Promise<{ status: number; text: string }> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, text };
}

async function request(key: string, method: string, path: string, body?: unknown) {
  const { status, text } = await call(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status, body: JSON.parse(text) as Record<string, any> };
}

async function provider(key: string, fields: Record<string, unknown> = {}): Promise<string> {
  const created = await request(key, "POST", "/v2/admin/providers", {
    type: "openai",
    name: "OpenAI",
    slug: `openai-${crypto.randomUUID().slice(0, 6)}`,
    secret: PROVIDER_KEY,
    ...fields,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.provider.slug as string;
}

async function snippetFor(key: string, config: unknown) {
  const app = await request(key, "POST", "/v2/admin/apps", { name: "Snippet", config });
  expect(app.status, JSON.stringify(app.body)).toBe(201);
  const appId = app.body.app.id as string;
  const answer = await request(key, "GET", `/v2/admin/apps/${appId}/snippet`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return {
    appId,
    appKey: app.body.api_key?.key as string | undefined,
    ...(answer.body as { app_id: string; base_url: string; examples: Example[]; notes: string[]; exchange?: string }),
  };
}

/** An example sent as an app sends it: its URL, headers, and body, form or raw file, with the app key. */
async function send(example: Example, appKey: string) {
  const headers = new Headers({ ...example.headers, authorization: `Bearer ${appKey}` });
  let body: BodyInit | undefined;
  if (example.body !== undefined) body = JSON.stringify(example.body);
  else if (example.file?.field !== undefined) {
    const form = new FormData();
    for (const [name, value] of Object.entries(example.form ?? {})) form.append(name, value as string);
    form.append(example.file.field, new Blob([new Uint8Array(256).fill(1)], { type: "audio/mpeg" }), example.file.name);
    // As bytes with the form's own content type, as a client sends it.
    const encoded = new Request("https://local.invalid", { method: "POST", body: form });
    headers.set("content-type", encoded.headers.get("content-type")!);
    body = new Uint8Array(await encoded.arrayBuffer());
  } else if (example.file !== undefined) body = new Blob([new Uint8Array(256).fill(1)]);
  return call(new Request(example.url, { method: example.method, headers, ...(body === undefined ? {} : { body }) }));
}

/** The form the provider was sent, by the proxy's last upstream call. */
async function sentForm(): Promise<FormData> {
  const [, init] = fetchSpy.mock.calls.at(-1)!;
  const headers = new Headers(init?.headers);
  return new Request("https://local.invalid", { method: "POST", body: init?.body as BodyInit, headers: { "content-type": headers.get("content-type")! } }).formData();
}

describe("first requests for an app", () => {
  it("gives one curl per well-known request a route serves, each with the endpoint's curated sample model", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const { appId, base_url, examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: {
        providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions", "POST /chat/completions", "POST /v1/embeddings", "POST /v1/audio/transcriptions", "POST /v1/audio/speech", "WS /v1/realtime"] } },
      },
    });
    expect(base_url).toBe(ORIGIN);
    const chatModel = SAMPLE_MODELS.openai!["POST /v1/chat/completions"]!;
    // v1's other chat path, POST /chat/completions, speaks the style POST /v1/chat/completions already shows; speech and live sessions are not covered.
    expect(examples.map((example) => [example.provider_endpoint, example.model, example.caveat])).toEqual([
      ["POST /v1/chat/completions", chatModel, undefined],
      ["POST /v1/embeddings", SAMPLE_MODELS.openai!["POST /v1/embeddings"], undefined],
      ["POST /v1/audio/transcriptions", SAMPLE_MODELS.openai!["POST /v1/audio/transcriptions"], undefined],
    ]);
    const [chat, , transcription] = examples;
    expect(chat).toMatchObject({
      provider: slug,
      style: "openai-chat",
      method: "POST",
      url: `${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`,
      headers: { "x-end-user-id": "user-123", "Content-Type": "application/json" },
      // A small output limit of its own, in the field OpenAI's Chat Completions reads.
      body: { model: chatModel, messages: [{ role: "user", content: "Hello!" }], max_completion_tokens: 256 },
    });
    expect(chat!.text).toBe(
      [
        `curl '${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions'`,
        `-H "Authorization: Bearer $APP_AI_GATEWAY_KEY"`,
        `-H 'x-end-user-id: user-123'`,
        `-H 'Content-Type: application/json'`,
        `-d '{"model":"${chatModel}","messages":[{"role":"user","content":"Hello!"}],"max_completion_tokens":256}'`,
      ].join(" \\\n  "),
    );
    // A form, by the proxy's rule: the model as a text field, the file apart.
    expect(transcription).toMatchObject({ form: { model: SAMPLE_MODELS.openai!["POST /v1/audio/transcriptions"] }, file: { field: "file", name: "audio.mp3" } });
    expect(transcription!.text).toContain(`--form-string 'model=${SAMPLE_MODELS.openai!["POST /v1/audio/transcriptions"]}' \\\n  -F 'file=@audio.mp3'`);
    // The same request as code to run: the curl again, Node.js and Python, each reading the key from the same variable.
    expect(chat!.curl).toBe(chat!.text);
    expect(chat!.node).toContain(`const response = await fetch("${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions", {`);
    expect(chat!.node).toContain("Authorization: `Bearer ${process.env.APP_AI_GATEWAY_KEY}`,");
    expect(chat!.node).toContain(`"x-end-user-id": "user-123",`);
    expect(chat!.python).toContain(`"Authorization": f"Bearer {os.environ['APP_AI_GATEWAY_KEY']}",`);
    expect(chat!.python).toContain(`"max_completion_tokens": 256,`);
    expect(transcription!.node).toContain(`form.append("file", await openAsBlob("audio.mp3"), "audio.mp3");`);
    expect(transcription!.python).toContain(`files={"file": open("audio.mp3", "rb")},`);
    expect(chat!.swift).toBeUndefined();
    expect(notes).toContainEqual(expect.stringContaining("Set APP_AI_GATEWAY_KEY to one of this app's keys"));
    // The notes for every example, apart from those about one route.
    const { setup } = (await request(key, "GET", `/v2/admin/apps/${appId}/snippet`)).body;
    expect(setup).toEqual(["Set APP_AI_GATEWAY_KEY to one of this app's keys. Keep the key on your server: anyone who has it can call the app.", "Each request names its end user in x-end-user-id; user-123 stands for yours."]);
    expect(notes).toContainEqual(`${slug}: POST /v1/audio/speech and WS /v1/realtime have no example here. Send them as the provider's own API reference describes, to ${ORIGIN}/v2/apps/${appId}/proxy/${slug}/.`);
    expect(JSON.stringify(examples)).not.toContain(PROVIDER_KEY);
  });

  it("prefers the curated sample when the app admits it, and labels the app's own model where only that is admitted", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const sample = SAMPLE_MODELS.openai!["POST /v1/chat/completions"]!;
    const both = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-5.4-pro", sample] } } },
    });
    expect(both.examples.map((example) => [example.model, example.caveat])).toEqual([[sample, undefined]]);

    const own = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-5.4-pro"] } } },
    });
    const [example] = own.examples;
    const caveat = "Uses this app's configured model gpt-5.4-pro: it works if gpt-5.4-pro supports this provider endpoint.";
    expect(example).toMatchObject({ model: "gpt-5.4-pro", caveat });
    // Plain text beside the command, repeated in the notes; never part of what runs.
    expect(example!.text.startsWith("curl '")).toBe(true);
    expect(own.notes).toContainEqual(`${slug}: POST /v1/chat/completions: ${caveat}`);
  });

  it("counts the sample as curated only while the app's rewrites leave it as it is", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const sample = SAMPLE_MODELS.openai!["POST /v1/chat/completions"]!;
    const { examples } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: [sample] } }, model_rewrites: { [sample]: "gpt-5.4-pro" } },
    });
    expect(examples).toEqual([
      expect.objectContaining({ model: sample, caveat: `Uses this app's configured model ${sample}, sent as gpt-5.4-pro: it works if gpt-5.4-pro supports this provider endpoint.` }),
    ]);
  });

  it("writes no command for a model with a control character, and keeps a quote or $(...) inside single quotes", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const sample = SAMPLE_MODELS.openai!["POST /v1/chat/completions"]!;
    const broken = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["bad\nalias"] } }, model_rewrites: { "bad\nalias": sample } },
    });
    expect(broken.examples).toEqual([]);
    expect(broken.notes).toContainEqual(`${slug}: POST /v1/chat/completions has no example: a value it would send holds a control or invisible character, such as a line break or a zero-width joiner.`);

    // A Unicode format character, such as a zero-width joiner, the same.
    const joined = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt‍mini"] } }, model_rewrites: { "gpt‍mini": sample } },
    });
    expect(joined.examples).toEqual([]);
    expect(joined.notes).toContainEqual(`${slug}: POST /v1/chat/completions has no example: a value it would send holds a control or invisible character, such as a line break or a zero-width joiner.`);

    const hostile = "it's $(touch pwned)";
    const quoted = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: [hostile] } }, model_rewrites: { [hostile]: sample } },
    });
    const [example] = quoted.examples;
    expect(example!.model).toBe(hostile);
    // The single quote is closed, escaped and reopened: the $(...) stays inside quotes.
    expect(example!.text).toContain(`-d '{"model":"it'\\''s $(touch pwned)","messages":[{"role":"user","content":"Hello!"}],"max_completion_tokens":256}'`);
  });

  it("asks for a small output of its own, never the route's whole cap: a DeepSeek route capped at 500000 sends 256", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { type: "deepseek", name: "DeepSeek", slug: `deepseek-${crypto.randomUUID().slice(0, 6)}` });
    const { examples } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /chat/completions"], max_output_tokens: 500000 } } },
    });
    expect(examples[0]!.body).toMatchObject({ model: SAMPLE_MODELS.deepseek!["POST /chat/completions"], max_tokens: 256 });
  });

  it("names no curated sample at a custom base URL: the app's own model with its caveat, or a note", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { slug: `hosted-${crypto.randomUUID().slice(0, 6)}`, baseUrl: "https://llm.example.net/v1/" });
    const any = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } },
    });
    expect(any.examples).toEqual([]);
    expect(any.notes).toContainEqual(`${slug}: POST /v1/chat/completions has no example: pick a model for it and list it in the route.`);
    const named = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: [SAMPLE_MODELS.openai!["POST /v1/chat/completions"]!] } } },
    });
    expect(named.examples).toEqual([expect.objectContaining({ model: SAMPLE_MODELS.openai!["POST /v1/chat/completions"], caveat: expect.stringContaining("configured model") })]);
  });

  it("gives a note, not a command, where the end user's header is one the example itself sends, whatever its case", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { type: "anthropic", name: "Anthropic", slug: `anthropic-${crypto.randomUUID().slice(0, 6)}` });
    const { examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "header", header: "Anthropic-Version" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/messages"] } } },
    });
    expect(examples).toEqual([]);
    expect(notes).toContainEqual(`${slug}: POST /v1/messages has no example: this app names its end user in anthropic-version, a header the request itself must send.`);

    // The same for an endpoint that sends it.
    const endpoint = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "header", header: "anthropic-version" } },
      routing: { providers: {} },
      custom_endpoints: { ask: { provider: slug, provider_endpoint: "POST /v1/messages", model: SAMPLE_MODELS.anthropic!["POST /v1/messages"]! } },
    });
    expect(endpoint.examples).toEqual([]);
    expect(endpoint.notes).toContainEqual("The Custom Endpoint ask has no example: this app names its end user in anthropic-version, a header the request itself must send.");
  });

  it("skips a model whose path the gateway's own matcher would refuse, and asks for another", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { type: "gemini", name: "Gemini", slug: `gemini-${crypto.randomUUID().slice(0, 6)}` });
    const { examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1beta/models/{model}:generateContent"], models: ["team/gemini"] } }, model_rewrites: { "team/gemini": SAMPLE_MODELS.gemini!["POST /v1beta/models/{model}:generateContent"]! } },
    });
    expect(examples).toEqual([]);
    expect(notes).toContainEqual(`${slug}: POST /v1beta/models/{model}:generateContent has no example: pick a model for it and list it in the route.`);
  });

  it("keeps the curated samples to models our price list has, still listed and not retiring", () => {
    for (const [type, samples] of Object.entries(SAMPLE_MODELS)) {
      // OpenRouter is not in our price list: it reports each request's cost.
      if (type === "openrouter") continue;
      for (const [endpoint, model] of Object.entries(samples)) {
        const entry = PRICE_FILE[type]?.[model] as { unlisted_since?: string; retirement_date?: string } | undefined;
        expect(entry, `${type} ${endpoint}: ${model}`).toBeDefined();
        expect(entry!.unlisted_since, `${type} ${endpoint}: ${model}`).toBeUndefined();
        expect(entry!.retirement_date, `${type} ${endpoint}: ${model}`).toBeUndefined();
      }
    }
  });

  it("gives an endpoint with fixed parameters a note, never a command", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const { appId, examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } },
      custom_endpoints: { tuned: { provider: slug, provider_endpoint: "POST /v1/chat/completions", model: "gpt-4o-mini", params: { temperature: 0 } } },
    });
    expect(examples.map((example) => example.custom_endpoint)).toEqual([undefined]);
    expect(notes).toContainEqual(
      `The Custom Endpoint tuned sets fixed parameters, so it has no example here. Send its request as its provider's own API reference describes, without a model, to ${ORIGIN}/v2/apps/${appId}/endpoints/tuned.`,
    );
  });

  it("asks for a model where none the route allows is admitted for the endpoint", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const { examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions", "POST /v1/audio/transcriptions"], models: ["gpt-4o-mini"] } } },
    });
    expect(examples.map((example) => example.provider_endpoint)).toEqual(["POST /v1/chat/completions"]);
    expect(notes).toContainEqual(`${slug}: POST /v1/audio/transcriptions has no example: pick a model for it and list it in the route.`);
  });

  it("sends its generated requests through the proxy, JSON and upload alike, and they are served", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const { examples, appKey } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions", "POST /v1/audio/transcriptions"], models: ["gpt-4o-mini", "whisper-1"] } } },
    });
    const [chat, transcription] = examples;

    fetchSpy.mockResolvedValueOnce(Response.json({ id: "c1", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    const chatResponse = await send(chat!, appKey!);
    expect(chatResponse.status, chatResponse.text).toBe(200);
    expect(JSON.parse(await new Response(fetchSpy.mock.calls.at(-1)![1]!.body as BodyInit).text())).toMatchObject({ model: "gpt-4o-mini" });

    fetchSpy.mockResolvedValueOnce(Response.json({ text: "Hello.", usage: { type: "duration", seconds: 3 } }));
    const uploaded = await send(transcription!, appKey!);
    expect(uploaded.status, uploaded.text).toBe(200);
    expect((await sentForm()).get("model")).toBe("whisper-1");
  });

  it("puts a model in the path where the endpoint reads it there: the endpoint's sample when the route allows any", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { type: "gemini", name: "Gemini", slug: `gemini-${crypto.randomUUID().slice(0, 6)}` });
    const { appId, examples } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1beta/models/{model}:generateContent"] } } },
    });
    const [generate] = examples;
    expect(generate!.model).toBe(SAMPLE_MODELS.gemini!["POST /v1beta/models/{model}:generateContent"]);
    expect(generate!.url).toBe(`${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1beta/models/${generate!.model}:generateContent`);
    expect(generate!.body).toEqual({ contents: [{ role: "user", parts: [{ text: "Hello!" }] }], generationConfig: { maxOutputTokens: 256 } });
  });

  it("never asks for more output than the route or the endpoint allows", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key, { type: "anthropic", name: "Anthropic", slug: `anthropic-${crypto.randomUUID().slice(0, 6)}` });
    const { examples } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/messages"], max_output_tokens: 128 } } },
      custom_endpoints: { short: { provider: slug, provider_endpoint: "POST /v1/messages", model: "claude-sonnet-4-5", max_output_tokens: 100 } },
    });
    const [route, endpoint] = examples;
    expect(route).toMatchObject({ provider_endpoint: "POST /v1/messages", model: SAMPLE_MODELS.anthropic!["POST /v1/messages"], headers: { "anthropic-version": "2023-06-01" } });
    expect(route!.body.max_tokens).toBe(128);
    expect(endpoint).toMatchObject({ custom_endpoint: "short", provider_endpoint: "POST /v1/messages", model: null });
    expect(endpoint!.body.max_tokens).toBe(100);
  });

  it("gives an image edit, fill-in-the-middle, ElevenLabs and a custom provider's path a note, never a command", async () => {
    const key = await seedManagementKey();
    const openai = await provider(key);
    const mistral = await provider(key, { type: "mistral", name: "Mistral", slug: `mistral-${crypto.randomUUID().slice(0, 6)}` });
    const eleven = await provider(key, { type: "elevenlabs", name: "ElevenLabs", slug: `elevenlabs-${crypto.randomUUID().slice(0, 6)}` });
    const custom = await provider(key, {
      type: "custom",
      name: "My LLM",
      slug: `my-llm-${crypto.randomUUID().slice(0, 6)}`,
      baseUrl: "https://llm.example.com/v1/",
      auth: { header: "x-api-key", format: "Key {key}" },
      passthrough: [{ method: "POST", path: "chat/completions", style: "openai-chat" }],
      pricing: { "local-llm": { input: 1, output: 2 } },
    });
    for (const endpoints of [["POST /v1/images/edits", "POST /v1/images/generations"], ["POST /v1/images/generations", "POST /v1/images/edits"]]) {
      const { appId, examples, notes } = await snippetFor(key, {
        authentication: { type: "api_key", end_user: { source: "none" } },
        routing: {
          providers: {
            [openai]: { provider_endpoints: endpoints, models: ["gpt-image-1.5"] },
            [mistral]: { provider_endpoints: ["POST /v1/fim/completions"], models: ["codestral-latest"] },
            [eleven]: { provider_endpoints: ["POST /v1/speech-to-text"], models: ["scribe_v2"] },
            [custom]: { provider_endpoints: ["POST /chat/completions"] },
          },
        },
      });
      expect(examples.map((example) => example.provider_endpoint), endpoints.join()).toEqual(["POST /v1/images/generations"]);
      const proxy = `${ORIGIN}/v2/apps/${appId}/proxy`;
      expect(notes).toEqual(
        expect.arrayContaining([
          `${openai}: POST /v1/images/edits has no example here. Send it as the provider's own API reference describes, to ${proxy}/${openai}/.`,
          `${mistral}: POST /v1/fim/completions has no example here. Send it as the provider's own API reference describes, to ${proxy}/${mistral}/.`,
          `${eleven}: POST /v1/speech-to-text has no example here. Send it as the provider's own API reference describes, to ${proxy}/${eleven}/.`,
          `${custom}: POST /chat/completions has no example here. Send it as the provider's own API reference describes, to ${proxy}/${custom}/.`,
        ]),
      );
    }
  });

  it("gives a custom provider's image-edit endpoint a note, never a command", async () => {
    const key = await seedManagementKey();
    const custom = await provider(key, {
      type: "custom",
      name: "Images",
      slug: `images-${crypto.randomUUID().slice(0, 6)}`,
      baseUrl: "https://img.example.com/v1/",
      auth: { header: "x-api-key", format: "Key {key}" },
      passthrough: [{ method: "POST", path: "images/edits", style: "openai-images" }],
      pricing: { "img-model": { per_image: 0.04 } },
    });
    const { appId, examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [custom]: { provider_endpoints: ["POST /images/edits"] } } },
      custom_endpoints: { edit: { provider: custom, provider_endpoint: "POST /images/edits", model: "img-model" } },
    });
    expect(examples).toEqual([]);
    expect(notes).toContainEqual(
      `The Custom Endpoint edit has no example here. Send its request as its provider's own API reference describes, without a model, to ${ORIGIN}/v2/apps/${appId}/endpoints/edit.`,
    );
  });

  it("gives no example on a disabled connection, for its routes and its endpoints, only a note", async () => {
    const key = await seedManagementKey();
    const created = await request(key, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug: `off-${crypto.randomUUID().slice(0, 6)}`, secret: PROVIDER_KEY });
    const slug = created.body.provider.slug as string;
    const { appId } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-4o-mini"] } } },
      custom_endpoints: { support: { provider: slug, provider_endpoint: "POST /v1/chat/completions", model: "gpt-4o-mini" } },
    });
    expect((await request(key, "PUT", `/v2/admin/providers/${created.body.provider.id}`, { revision: 1, status: "disabled" })).status).toBe(200);
    const answer = await request(key, "GET", `/v2/admin/apps/${appId}/snippet`);
    expect(answer.body.examples).toEqual([]);
    expect(answer.body.notes).toEqual(
      expect.arrayContaining([
        `The route ${slug} uses the provider connection ${slug}, which is disabled: turn it on to get an example.`,
        `The Custom Endpoint support uses the provider connection ${slug}, which is disabled: turn it on to get an example.`,
      ]),
    );
  });

  it("gives a disabled app no request to run, only a note that it is disabled", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const app = await request(key, "POST", "/v2/admin/apps", {
      name: "Off",
      status: "disabled",
      config: { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-4o-mini"] } } } },
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const answer = await request(key, "GET", `/v2/admin/apps/${app.body.app.id}/snippet`);
    expect(answer.body.examples).toEqual([]);
    expect(answer.body.notes).toEqual([expect.stringMatching(/^This app is disabled: every request to it is refused\./u)]);
  });

  it("names a sample model only for an endpoint the curated list has; elsewhere a note asks for one", async () => {
    const key = await seedManagementKey();
    const router = await provider(key, { type: "openrouter", name: "OpenRouter", slug: `openrouter-${crypto.randomUUID().slice(0, 6)}` });
    const vercel = await provider(key, { type: "vercel", name: "Vercel", slug: `vercel-${crypto.randomUUID().slice(0, 6)}` });
    const deepseek = await provider(key, { type: "deepseek", name: "DeepSeek", slug: `deepseek-${crypto.randomUUID().slice(0, 6)}` });
    const { appId, examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "none" } },
      routing: {
        providers: {
          [router]: { provider_endpoints: ["POST /v1/chat/completions"] },
          [vercel]: { provider_endpoints: ["POST /v1/chat/completions"] },
          [deepseek]: { provider_endpoints: ["POST /chat/completions", "POST /beta/completions"] },
        },
      },
    });
    expect(examples.map((example) => [example.provider_endpoint, example.model])).toEqual([
      ["POST /v1/chat/completions", SAMPLE_MODELS.openrouter!["POST /v1/chat/completions"]],
      ["POST /chat/completions", SAMPLE_MODELS.deepseek!["POST /chat/completions"]],
    ]);
    expect(notes).toContainEqual(`${vercel}: POST /v1/chat/completions has no example: pick a model for it and list it in the route.`);
    expect(notes).toContainEqual(`${deepseek}: POST /beta/completions has no example here. Send it as the provider's own API reference describes, to ${ORIGIN}/v2/apps/${appId}/proxy/${deepseek}/.`);
  });

  it("describes an iOS app's whole request without curl, pointing to the Swift SDK", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const { appId, examples, notes } = await snippetFor(key, {
      authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.snippet" } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions", "POST /v1/audio/transcriptions"] } } },
    });
    const [chat, transcription] = examples;
    expect(chat!.text).toBe(
      [
        `POST ${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`,
        "X-App-Version: 1.0",
        "Content-Type: application/json",
        "(The Swift SDK adds the gateway token and the App Attest proof.)",
        "",
        JSON.stringify({ model: SAMPLE_MODELS.openai!["POST /v1/chat/completions"], messages: [{ role: "user", content: "Hello!" }], max_completion_tokens: 256 }, null, 2),
      ].join("\n"),
    );
    expect(transcription!.text).toContain("Content-Type: multipart/form-data");
    expect(transcription!.text.endsWith(`\nmodel: ${SAMPLE_MODELS.openai!["POST /v1/audio/transcriptions"]}\nfile: the file audio.mp3`)).toBe(true);
    expect(notes[0]).toMatch(/App Attest, which curl cannot do.*Swift SDK/u);
    // As Swift for the SDK, which signs it; never as curl or a script that sends a key.
    expect(chat!.swift).toContain(`appID: "${appId}",\n    baseURL: URL(string: "${ORIGIN}")!,\n    authMode: .appAttestInstall\n)`);
    expect(chat!.swift).toContain(`provider: "${slug}",\n        providerPath: "v1/chat/completions",`);
    expect(chat!.swift).not.toContain("publishableKey");
    expect(transcription!.swift).toContain(`contentType: "multipart/form-data; boundary=\\(boundary)"`);
    expect([chat!.curl, chat!.node, chat!.python]).toEqual([undefined, undefined, undefined]);
  });

  it("gives an iOS app whose users sign in the issuer's token in Swift, and its publishable key once split keys are on", async () => {
    const accountId = `acct_${crypto.randomUUID().slice(0, 8)}`;
    const key = await seedManagementKey({ accountId });
    const slug = await provider(key);
    const issuer = { jwks_url: "https://issuer.example.com/jwks", issuer: ["https://issuer.example.com"], audience: ["snippet"], user_id_claim: "sub", required_claims: [], max_token_lifetime_seconds: 3600 };
    const app = await request(key, "POST", "/v2/admin/apps", {
      name: "Snippet",
      config: {
        authentication: { type: "apple_app_attest", end_user: { source: "issuer", issuer }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.snippet" } },
        routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } },
      },
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    await markSplitKeysDefault(env.DB, accountId);
    const answer = await request(key, "GET", `/v2/admin/apps/${app.body.app.id}/snippet`);
    const swift = answer.body.examples[0].swift as string;
    expect(swift).toContain("authMode: .appAttest(issuerTokenProvider: { forceRefresh in");
    expect(swift).toContain(`    }),\n    publishableKey: "<this app's publishable key>"\n)`);
  });

  it("exchanges for a gateway token in each example where users sign in with an issuer, and sends the request with it", async () => {
    const key = await seedManagementKey();
    const slug = await provider(key);
    const issuer = { jwks_url: "https://issuer.example.com/jwks", issuer: ["https://issuer.example.com"], audience: ["snippet"], user_id_claim: "sub", required_claims: [], max_token_lifetime_seconds: 3600 };
    const { appId, examples, notes } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "issuer", issuer } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-4o-mini"] } } },
    });
    const curl = examples[0]!.text as string;
    expect(curl.split("\n").slice(0, 6)).toEqual([
      `APP_AI_GATEWAY_TOKEN="$(curl --silent --show-error --fail '${ORIGIN}/v2/apps/${appId}/auth/token' \\`,
      `    -H 'Content-Type: application/json' \\`,
      `    -d "{\\"api_key\\":\\"$APP_AI_GATEWAY_KEY\\",\\"issuer_token\\":\\"$ISSUER_TOKEN\\"}" \\`,
      `    | sed -n 's/.*"access_token":"\\([^"]*\\)".*/\\1/p')"`,
      `curl '${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions' \\`,
      `  -H "Authorization: Bearer $APP_AI_GATEWAY_TOKEN" \\`,
    ]);
    expect(notes[0]).not.toContain("curl");
    // The scripts exchange the same way, and send the gateway token they get.
    expect(examples[0]!.node).toContain("body: JSON.stringify({ api_key: process.env.APP_AI_GATEWAY_KEY, issuer_token: process.env.ISSUER_TOKEN }),");
    expect(examples[0]!.node).toContain("Authorization: `Bearer ${token}`,");
    expect(examples[0]!.python).toContain(`token = exchange.json()["access_token"]`);
    expect(examples[0]!.python).toContain(`"Authorization": f"Bearer {token}",`);
  });

  it("runs an issuer app's example through the Worker: the exchange gives a token, and the request with X-App-Version is served", async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "snippet", alg: "RS256" };
    const now = Math.floor(Date.now() / 1000);
    const userToken = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "snippet" })
      .setIssuer("https://issuer.example.com")
      .setAudience("snippet")
      .setSubject("user-1")
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(pair.privateKey);
    const key = await seedManagementKey();
    const slug = await provider(key);
    const issuer = { jwks_url: "https://issuer.example.com/jwks", issuer: ["https://issuer.example.com"], audience: ["snippet"], user_id_claim: "sub", required_claims: [], max_token_lifetime_seconds: 3600 };
    const { appId, appKey, examples } = await snippetFor(key, {
      authentication: { type: "api_key", end_user: { source: "issuer", issuer } },
      routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } },
    });
    const [chat] = examples;
    expect(chat!.headers).toMatchObject({ "X-App-Version": "1.0" });
    const exchangeUrl = `${ORIGIN}/v2/apps/${appId}/auth/token`;
    expect(chat!.text).toContain(`'${exchangeUrl}'`);

    // The issuer's keys, then the provider's answer.
    fetchSpy.mockImplementation(async (input) =>
      String(input) === issuer.jwks_url ? Response.json({ keys: [jwk] }) : Response.json({ id: "c1", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
    );
    const exchanged = await call(
      new Request(exchangeUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: appKey, issuer_token: userToken }) }),
    );
    expect(exchanged.status, exchanged.text).toBe(200);
    const { access_token: token } = JSON.parse(exchanged.text) as { access_token: string };
    const served = await call(
      new Request(chat!.url, { method: chat!.method, headers: { ...chat!.headers, authorization: `Bearer ${token}` }, body: JSON.stringify(chat!.body) }),
    );
    expect(served.status, served.text).toBe(200);
  });

  it("answers app_not_found for another account's real app, and for one that does not exist", async () => {
    const owner = await seedManagementKey({ accountId: `acct-owner-${crypto.randomUUID().slice(0, 8)}` });
    const created = await request(owner, "POST", "/v2/admin/apps", { name: "Theirs", config: { authentication: { type: "api_key", end_user: { source: "none" } } } });
    expect(created.status).toBe(201);
    const appId = created.body.app.id as string;
    expect((await request(owner, "GET", `/v2/admin/apps/${appId}/snippet`)).status).toBe(200);

    const stranger = await seedManagementKey({ accountId: `acct-other-${crypto.randomUUID().slice(0, 8)}`, grant: "read" });
    const refused = await request(stranger, "GET", `/v2/admin/apps/${appId}/snippet`);
    expect(refused.status).toBe(404);
    expect(refused.body.error.code).toBe("app_not_found");
    expect(JSON.stringify(refused.body)).not.toContain("Theirs");
    expect((await request(stranger, "GET", "/v2/admin/apps/no-such-app/snippet")).body.error.code).toBe("app_not_found");
  });
});
