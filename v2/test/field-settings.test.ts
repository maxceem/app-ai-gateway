/**
 * No refused paths, and safe defaults for request fields (plan section 4.5,
 * D4; step 5d). An app may list any endpoint of a built-in provider the
 * gateway does not support as its own passthrough endpoint, admin paths
 * included. An endpoint the provider knows, such as a live-session token
 * mint, gets suggested field settings written into the app's settings when
 * it is first listed, which the customer may change or remove. The gateway
 * applies whatever the endpoint sets, over what the app sent. The provider
 * is mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { apiPrefixesOf, compilePassthrough, namedPartProblem, ProviderMatcher } from "../src/providers/matcher.ts";
import { LIVE_TOKEN_WINDOW_SECONDS, type FieldSetting } from "../src/providers/operation.ts";
import { applyFieldSettings, readPassthrough, storedPassthrough } from "../src/providers/passthrough.ts";
import { parseTemplate } from "../src/providers/path.ts";
import { clearCaches, loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS, seedAppKey, seedManagementKey, ledger } from "./helpers.ts";
import { asConsoleCreate } from "./split-keys.ts";

const ORIGIN = "https://gateway.test";
const SECRET = "sk-test-provider-key-4321";

let fetchSpy: MockInstance<typeof fetch>;

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const describedAs = (type: string) => BUILT_IN_PROVIDERS[type]!;

describe("matching", () => {
  it("serves every suggested path once listed, with no opt-in, and says which suggestion it is", () => {
    for (const description of Object.values(BUILT_IN_PROVIDERS)) {
      const matcher = new ProviderMatcher(description);
      for (const suggested of description.suggestedPaths ?? []) {
        expect(matcher.match(suggested.method, suggested.path)).toMatchObject({ kind: "refused", reason: "not_declared" });
        const [compiled] = compilePassthrough([{ method: suggested.method, path: suggested.path }]);
        const listed = matcher.match(suggested.method, suggested.path, { passthrough: [compiled!] });
        expect(listed, `${description.type} ${suggested.path}`).toMatchObject({ kind: "passthrough" });
        expect(matcher.suggestionFor(compiled!)).toEqual(suggested);
      }
    }
  });

  it.each([
    ["openai", "POST", "v1/organization/admin_api_keys"],
    ["deepgram", "POST", "v1/auth/grant"],
    ["elevenlabs", "GET", "v1/convai/agents/agent_1/link"],
    ["elevenlabs", "POST", "v1/single-use-token/batch_scribe"],
    ["openrouter", "GET", "v1/credits"],
  ] as const)("serves %s %s %s once listed: there are no refused paths", (type, method, path) => {
    const matcher = new ProviderMatcher(describedAs(type));
    expect(matcher.match(method, path)).toMatchObject({ kind: "refused", reason: "not_declared" });
    const [compiled] = compilePassthrough([{ method, path }]);
    expect(matcher.match(method, path, { passthrough: [compiled!] })).toMatchObject({ kind: "passthrough" });
    expect(matcher.suggestionFor(compiled!)).toBeNull();
  });
});

describe("the named-part rule", () => {
  const prefixes = (type: string) => apiPrefixesOf(describedAs(type));

  it.each([
    ["openai", "v1/files/{file_id}"],
    ["openai", "v1/threads/{thread_id}/messages/{message_id}"],
    ["elevenlabs", "v1/convai/conversations/{id}"],
    ["gemini", "v1beta/models/{model}:countTokens"],
    ["openai", "v1/realtime/client_secrets"],
    // BytePlus paths have no prefix: its base URL holds `api/v3`.
    ["bytedance", "files/{id}"],
    ["bytedance", "responses/{response_id}"],
    ["groq", "openai/v1/files/{file_id}"],
    ["elevenlabs", "v2/voices/{voice_id}"],
    ["gemini", "v1beta/files/{id}"],
    // A version segment second counts through it, with nothing declared.
    ["perplexity", "router/v1/files/{id}"],
    ["deepseek", "anthropic/v1/messages/{id}"],
    ["deepseek", "beta/completions/{id}"],
  ])("allows %s %s", (type, path) => expect(namedPartProblem(parseTemplate(path), prefixes(type))).toBeNull());

  it.each([
    ["openai", "{a}/b/c"],
    ["openai", "v1/{a}"],
    ["openai", "v1/{a}/{b}"],
    ["openai", "v1/threads/{id}/{x}"],
    // The part would stand where a provider endpoint's name is, after a longer API prefix.
    ["groq", "openai/v1/{endpoint}"],
    ["gemini", "v1beta/openai/{endpoint}"],
    ["gemini", "v1alpha/{endpoint}"],
    ["bytedance", "{endpoint}/x"],
    // Any leading version segment is the prefix, declared or not.
    ["elevenlabs", "v2/{endpoint}"],
    ["deepgram", "v2/{endpoint}"],
    ["together", "v2/{endpoint}"],
    // Through a version segment second in the listing, declared or not.
    ["huggingface", "together/v1/{endpoint}"],
    ["perplexity", "router/v1/{endpoint}"],
    ["moonshot", "anthropic/v1/{endpoint}"],
    ["deepseek", "beta/{endpoint}"],
  ])("refuses %s %s", (type, path) => expect(namedPartProblem(parseTemplate(path), prefixes(type))).not.toBeNull());

  it("reads a custom provider's listing after its base URL, counting only version segments as its prefix", () => {
    // At `https://api.replicate.com/v1/` the base URL already holds the version.
    expect(namedPartProblem(parseTemplate("predictions/{id}"), [])).toBeNull();
    expect(namedPartProblem(parseTemplate("api/items/{id}"), [])).toBeNull();
    expect(namedPartProblem(parseTemplate("v1/{endpoint}"), [])).not.toBeNull();
    expect(namedPartProblem(parseTemplate("{endpoint}/x"), [])).not.toBeNull();
    // A version segment second, or one ending in a digit, counts too.
    expect(namedPartProblem(parseTemplate("api/v1/{endpoint}"), [])).not.toBeNull();
    expect(namedPartProblem(parseTemplate("client/v4/{endpoint}"), [])).not.toBeNull();
    expect(namedPartProblem(parseTemplate("v1beta1/{endpoint}"), [])).not.toBeNull();
    // A dotted version, such as Microsoft Graph's `v1.0`, counts too.
    expect(namedPartProblem(parseTemplate("v1.0/{endpoint}"), [])).not.toBeNull();
    expect(namedPartProblem(parseTemplate("v1.0/me/{id}"), [])).toBeNull();
    expect(namedPartProblem(parseTemplate("api/v1/items/{id}"), [])).toBeNull();
    // Known limit: on a bare host with no version segment, `api/{name}` saves.
    expect(namedPartProblem(parseTemplate("api/{endpoint}"), [])).toBeNull();
  });

  it("suggests an endpoint under the prefix the listing starts with", () => {
    expect(namedPartProblem(parseTemplate("v2/{endpoint}"), [])).toContain("such as v2/files/{file_id}");
    expect(namedPartProblem(parseTemplate("{endpoint}/x"), [])).toContain("such as files/{file_id}");
  });

  it("never refuses a built-in provider's own declared paths", () => {
    for (const description of Object.values(BUILT_IN_PROVIDERS)) {
      for (const operation of description.operations) {
        const template = parseTemplate(operation.match.path, { multi: true });
        expect(namedPartProblem(template, apiPrefixesOf(description)), `${description.type} ${operation.match.path}`).toBeNull();
      }
    }
  });
});

describe("storing field settings", () => {
  it("writes them only when there are some, and reads them back", () => {
    const fields: FieldSetting[] = [
      { in: "body", name: "client_secret.expires_after", value: { seconds: 60 }, aliases: ["client_secret.expires_at"] },
      { in: "query", name: "include_conversation_id", value: "true" },
      { in: "body", name: "newSessionExpireTime", value: 60, as: "time_from_now" },
    ];
    expect(storedPassthrough([{ method: "POST", path: "v1/x", setFields: [] }])).not.toContain("set_fields");
    const stored = storedPassthrough([{ method: "POST", path: "v1/x", setFields: fields }]);
    expect(JSON.parse(stored!).paths[0].set_fields).toEqual([
      { in: "body", name: "client_secret.expires_after", value: { seconds: 60 }, aliases: ["client_secret.expires_at"] },
      { in: "query", name: "include_conversation_id", value: "true" },
      { in: "body", name: "newSessionExpireTime", value: 60, as: "time_from_now" },
    ]);
    expect(readPassthrough(stored)).toEqual([{ method: "POST", path: "v1/x", setFields: fields }]);
    // One that does not read is left out; the rest still work.
    expect(readPassthrough(JSON.stringify({ paths: [{ method: "POST", path: "x", set_fields: [{ in: "header", name: "a", value: 1 }, { in: "body", name: "b", value: 2 }] }] }))).toEqual([
      { method: "POST", path: "x", setFields: [{ in: "body", name: "b", value: 2 }] },
    ]);
  });
});

describe("applying field settings", () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const decode = (result: ReturnType<typeof applyFieldSettings>) =>
    result.body.kind === "set" ? (JSON.parse(new TextDecoder().decode(result.body.bytes)) as Record<string, any>) : null;

  it("writes nested fields over the app's, creating parents, and removes every other spelling", () => {
    const settings: FieldSetting[] = [{ in: "body", name: "client_secret.expires_after", value: { seconds: 60 }, aliases: ["client_secret.expires_at"] }];
    const sent = { model: "m", client_secret: { expires_at: { seconds: 600 }, other: 1 } };
    const result = applyFieldSettings(settings, encode(sent), "", 0);
    expect(decode(result)).toEqual({ model: "m", client_secret: { expires_after: { seconds: 60 }, other: 1 } });
    // The app's own object is never changed.
    expect(sent.client_secret.expires_at).toEqual({ seconds: 600 });
    expect(decode(applyFieldSettings(settings, encode({ client_secret: "x" }), "", 0))).toEqual({ client_secret: { expires_after: { seconds: 60 } } });
    expect(decode(applyFieldSettings(settings, new Uint8Array(), "", 0))).toEqual({ client_secret: { expires_after: { seconds: 60 } } });
    expect(decode(applyFieldSettings(settings, encode(null), "", 0))).toEqual({ client_secret: { expires_after: { seconds: 60 } } });
  });

  it("writes every field as the body's own, so a name such as __proto__ never reaches a prototype", () => {
    const result = applyFieldSettings([{ in: "body", name: "__proto__.enabled", value: false }], encode({}), "", 0);
    expect(new TextDecoder().decode((result.body as { bytes: Uint8Array }).bytes)).toBe('{"__proto__":{"enabled":false}}');
    expect(({} as Record<string, unknown>).enabled).toBeUndefined();
  });

  it("writes a time from now, in RFC 3339", () => {
    const now = Date.UTC(2026, 10, 21, 12, 0, 0);
    const result = applyFieldSettings([{ in: "body", name: "newSessionExpireTime", value: 60, as: "time_from_now", aliases: ["new_session_expire_time"] }], encode({ new_session_expire_time: "x", newSessionExpireTime: "y" }), "", now);
    expect(decode(result)).toEqual({ newSessionExpireTime: "2026-11-21T12:01:00.000Z" });
  });

  it("replaces every value of a query parameter and its aliases with the setting's", () => {
    const result = applyFieldSettings([{ in: "query", name: "include_conversation_id", value: "true", aliases: ["Include_Conversation_ID"] }], new Uint8Array(), "?agent_id=a&include_conversation_id=false&include_conversation_id=no&Include_Conversation_ID=false", 0);
    expect(result.search).toBe("?agent_id=a&include_conversation_id=true");
    expect(result.body).toEqual({ kind: "same" });
  });

  it("leaves a request with no body settings as it is, and calls a body that is not a JSON object unreadable", () => {
    expect(applyFieldSettings([], encode([1]), "?a=1", 0)).toEqual({ body: { kind: "same" }, search: "?a=1" });
    const settings: FieldSetting[] = [{ in: "body", name: "a", value: 1 }];
    expect(applyFieldSettings(settings, encode([1]), "", 0).body).toEqual({ kind: "unreadable" });
    expect(applyFieldSettings(settings, new TextEncoder().encode("not json"), "", 0).body).toEqual({ kind: "unreadable" });
  });
});

async function admin(key: string, method: string, path: string, body?: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const create = (fields: Record<string, unknown>) =>
  seedManagementKey().then((key) =>
    admin(key, "POST", "/v2/admin/providers", { name: String(fields.type), slug: `${String(fields.type)}-${crypto.randomUUID().slice(0, 6)}`, secret: SECRET, ...fields }),
  );

const AUTHENTICATION = { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } };

/**
 * A connection made through the API, and an app saved through the API that
 * lists `passthrough` on it as its own endpoints, as a customer would save
 * them. `list` is the app's stored list.
 */
async function listed(fields: Record<string, unknown>) {
  const { passthrough, ...connection } = fields;
  const management = await seedManagementKey();
  const type = String(connection.type);
  const slug = `${type}-${crypto.randomUUID().slice(0, 6)}`;
  const created = await admin(management, "POST", "/v2/admin/providers", { name: type, slug, secret: SECRET, ...connection });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const app = await admin(
    management,
    "POST",
    "/v2/admin/apps",
    asConsoleCreate({ name: `App ${slug}`, config: { authentication: AUTHENTICATION, routing: { providers: { [slug]: { operations: [], passthrough } } } } }),
  );
  const list = app.status === 201 ? (app.body.app.config.routing.providers[slug].passthrough as Record<string, any>[] | undefined) : undefined;
  return { ...app, slug, management, list };
}

/** `listed`, saved, with the app's key. */
async function connected(fields: Record<string, unknown>): Promise<{ appId: string; slug: string; key: string }> {
  const app = await listed(fields);
  expect(app.status, JSON.stringify(app.body)).toBe(201);
  const appId = app.body.app.id as string;
  // With split keys on the server makes no first key; one made as the browser makes it stands in.
  const key = (app.body.api_key?.key as string | undefined) ?? (await seedAppKey(appId)).key;
  return { appId, slug: app.slug, key };
}

async function send(method: string, path: string, key: string, body?: string, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "x-end-user-id": "user-1", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body }),
    }),
    env,
    ctx,
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, text, headers: response.headers };
}

const sentBody = (call: number) => JSON.parse(new TextDecoder().decode(fetchSpy.mock.calls[call]![1]!.body as Uint8Array)) as Record<string, unknown>;

async function chargesOf(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger().prepare("SELECT * FROM charge WHERE app_id = ? ORDER BY written_at, id").bind(appId).all();
  return results;
}

const CLIENT_SECRET_EXPIRY = { in: "body", name: "expires_after", value: { anchor: "created_at", seconds: LIVE_TOKEN_WINDOW_SECONDS } };

describe("saving an app's passthrough endpoint", () => {
  it("writes the provider's safe defaults into a newly listed endpoint, stored in the app's settings", async () => {
    const { status, body, slug, list } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(list).toEqual([{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [CLIENT_SECRET_EXPIRY] }]);
    const row = await env.DB.prepare("SELECT config_json FROM app WHERE id = ?").bind(body.app.id).first<{ config_json: string }>();
    expect(JSON.parse(row!.config_json).routing.providers[slug].passthrough).toEqual(list);
  });

  it("keeps the customer's own values, and sets none for an empty list", async () => {
    const own = { ...CLIENT_SECRET_EXPIRY, value: { anchor: "created_at", seconds: 120 } };
    const changed = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [own] }] });
    expect(changed.list).toEqual([{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [own] }]);
    const none = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [] }] });
    expect(none.list).toEqual([{ method: "POST", path: "v1/realtime/client_secrets" }]);
  });

  it("keeps removed defaults removed: they are written only when an endpoint is first listed", async () => {
    const created = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
    expect(created.list![0]!.set_fields).toEqual([CLIENT_SECRET_EXPIRY]);
    const save = (revision: number, passthrough: unknown) =>
      admin(created.management, "PUT", `/v2/admin/apps/${created.body.app.id}`, {
        revision,
        name: created.body.app.name,
        config: { authentication: AUTHENTICATION, routing: { providers: { [created.slug]: { operations: [], passthrough } } } },
      });
    const updated = await save(created.body.app.revision, [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [] }, { method: "GET", path: "v1/files/{file_id}" }]);
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    // Saved again with the field left out, as an older client might: not written back in.
    const again = await save(updated.body.app.revision, [{ method: "POST", path: "v1/realtime/client_secrets" }, { method: "GET", path: "v1/files/{file_id}" }]);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.app.config.routing.providers[created.slug].passthrough).toEqual([
      { method: "POST", path: "v1/realtime/client_secrets" },
      { method: "GET", path: "v1/files/{file_id}" },
    ]);
  });

  it("keeps a saved endpoint's settings when the list is sent again without them; an empty list clears them", async () => {
    const created = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
    const save = (revision: number, passthrough: unknown) =>
      admin(created.management, "PUT", `/v2/admin/apps/${created.body.app.id}`, {
        revision,
        name: created.body.app.name,
        config: { authentication: AUTHENTICATION, routing: { providers: { [created.slug]: { operations: [], passthrough } } } },
      });
    // An endpoint added beside it, with the saved one sent bare, as a hand-written file or an agent may send it.
    const resent = await save(created.body.app.revision, [{ method: "POST", path: "v1/realtime/client_secrets" }, { method: "GET", path: "v1/files/{file_id}" }]);
    expect(resent.status, JSON.stringify(resent.body)).toBe(200);
    expect(resent.body.app.config.routing.providers[created.slug].passthrough).toEqual([
      { method: "POST", path: "v1/realtime/client_secrets", set_fields: [CLIENT_SECRET_EXPIRY] },
      { method: "GET", path: "v1/files/{file_id}" },
    ]);
    const cleared = await save(resent.body.app.revision, [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [] }]);
    expect(cleared.body.app.config.routing.providers[created.slug].passthrough).toEqual([{ method: "POST", path: "v1/realtime/client_secrets" }]);
  });

  it("saves an admin path: the customer decides", async () => {
    const { status } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/organization/admin_api_keys" }] });
    expect(status).toBe(201);
  });

  it.each([
    ["v1/{a}/{b}", "can only stand for an id"],
    ["v1/threads/{id}/{x}", "need an endpoint's name between them"],
  ])("refuses %s by the named-part rule", async (path, says) => {
    const { status, body, slug } = await listed({ type: "openai", passthrough: [{ method: "GET", path }] });
    expect(status).toBe(400);
    expect(body.error.message).toContain(`config.routing.providers.${slug}.passthrough.0.path: `);
    expect(body.error.message).toContain(says);
  });

  it("allows two named parts where ids are", async () => {
    const { status } = await listed({ type: "openai", passthrough: [{ method: "GET", path: "v1/threads/{thread_id}/messages/{message_id}" }] });
    expect(status).toBe(201);
  });

  it("refuses a supported endpoint: the app allows it under supported endpoints instead", async () => {
    const { status, body, slug } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/chat/completions" }] });
    expect(status).toBe(400);
    expect(body.error.message).toBe(
      `config.routing.providers.${slug}.passthrough.0.path: POST v1/chat/completions is the openai.chat endpoint, which the gateway supports; allow it under supported endpoints instead`,
    );
  });

  it.each([
    [{ in: "query", name: "a", value: 1 }, "a string"],
    [{ in: "body", name: "a", value: 1.5, as: "time_from_now" }, "whole number of seconds"],
    [{ in: "body", name: "a" }, "value"],
    [{ in: "body", name: "a..b", value: 1 }, "not a field name"],
  ])("refuses a field setting %j", async (field, says) => {
    const { status, body } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/echo", set_fields: [field] }] });
    expect(status).toBe(400);
    expect(body.error.message).toContain(says);
  });

  it("refuses a field set twice, under its name or an alias", async () => {
    const { status, body } = await listed({
      type: "openai",
      passthrough: [{ method: "POST", path: "v1/echo", set_fields: [{ in: "body", name: "a", value: 1 }, { in: "body", name: "b", value: 2, aliases: ["a"] }] }],
    });
    expect(status).toBe(400);
    expect(body.error.message).toContain("is set twice");
  });

  it("reaches Cloudflare AI Gateway only through its setting, not a base URL", async () => {
    const { status, body } = await create({ type: "openai", baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/" });
    expect(status).toBe(400);
    expect(body.error.message).toContain("cloudflareGateway setting");
  });

  it.each([
    ["openai", "https://api.openai.com/v1/", "https://api.openai.com/"],
    ["openai", "https://eu.api.openai.com/v1/", "https://eu.api.openai.com/"],
    ["openrouter", "https://openrouter.ai/", "https://openrouter.ai/api/"],
    // Its in-region hosts keep its API path.
    ["openrouter", "https://eu.openrouter.ai/", "https://eu.openrouter.ai/api/"],
    ["openrouter", "https://us.openrouter.ai/v1/", "https://us.openrouter.ai/api/"],
    ["elevenlabs", "https://api.elevenlabs.io/v1/", "https://api.elevenlabs.io/"],
  ])("takes only the plain address on %s's own host", async (type, wrong, plain) => {
    const refused = await create({ type, baseUrl: wrong });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain(plain);
    expect((await create({ type, baseUrl: plain })).status).toBe(201);
  });

  it("keeps any path on a host that is not the provider's own", async () => {
    expect((await create({ type: "openai", baseUrl: "https://llm.example.net/openai/v1/" })).status).toBe(201);
  });
  it("refuses a built-in connection on another provider's host: its provider endpoints would get this provider's rules and prices", async () => {
    const { status, body } = await create({ type: "xai", baseUrl: "https://api.openai.com/" });
    expect(status).toBe(400);
    expect(body.error.message).toBe("baseUrl: api.openai.com is OpenAI's host; connect it as the openai provider type, or as a custom provider");
  });

  it.each([
    [[{ method: "POST", path: "v1/realtime/client_{kind}" }, { method: "POST", path: "v1/realtime/client_secrets" }]],
    [[{ method: "POST", path: "v1/realtime/client_secrets" }, { method: "POST", path: "v1/realtime/client_{kind}" }]],
  ])("keeps two endpoints that can match one request, in either order, and the exact one gets its defaults: %j", async (passthrough) => {
    const { status, body, list } = await listed({ type: "openai", passthrough });
    expect(status, JSON.stringify(body)).toBe(201);
    const exact = list!.find((entry) => entry.path === "v1/realtime/client_secrets");
    expect(exact!.set_fields).toEqual([CLIENT_SECRET_EXPIRY]);
  });

  it.each([
    [[{ in: "body", name: "options.enabled", value: true }, { in: "body", name: "options", value: { mode: "standard" } }], "one holds the other"],
    [[{ in: "body", name: "options", value: {} }, { in: "body", name: "other", value: 1, aliases: ["options.enabled"] }], "one holds the other"],
    [[{ in: "body", name: "options.enabled", value: true, aliases: ["options"] }], "one holds the other"],
  ])("refuses a field and a field inside it, aliases included: %j", async (set_fields, says) => {
    const { status, body } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/echo", set_fields }] });
    expect(status).toBe(400);
    expect(body.error.message).toContain(says);
  });

  it.each(["__proto__.enabled", "options.constructor", "prototype", "a.__proto__"])("refuses the reserved name %s, also as an alias", async (name) => {
    for (const set_fields of [[{ in: "body", name, value: false }], [{ in: "body", name: "plain", value: false, aliases: [name] }]]) {
      const { status, body } = await listed({ type: "openai", passthrough: [{ method: "POST", path: "v1/echo", set_fields }] });
      expect(status).toBe(400);
      expect(body.error.message).toContain("reserved name");
    }
  });

  it("refuses a body field on a GET endpoint, which is sent with no body, and keeps a query parameter there", async () => {
    const refused = await listed({ type: "openai", passthrough: [{ method: "GET", path: "v1/echo", set_fields: [{ in: "body", name: "a", value: 1 }] }] });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain("has no body");
    expect((await listed({ type: "openai", passthrough: [{ method: "GET", path: "v1/echo", set_fields: [{ in: "query", name: "a", value: "1" }] }] })).status).toBe(201);
  });

  it("keeps Gemini's key test: it lists the models", () => {
    expect(describedAs("gemini").probe).toEqual({ path: "v1beta/models" });
  });
});

describe("a mint reached through the Cloudflare AI Gateway setting", () => {
  const CLOUDFLARE = { cloudflareGateway: { accountId: "acct", gatewayId: "gw", token: "cf-token-test" } };

  it("is the same mint whichever way the path is spelled: the setting's prefix is read back", async () => {
    const saved = await listed({ type: "openai", ...CLOUDFLARE, passthrough: [{ method: "POST", path: "realtime/client_secrets" }] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.list![0]!.set_fields).toEqual([CLIENT_SECRET_EXPIRY]);

    const { appId, slug, key } = await connected({ type: "openai", ...CLOUDFLARE, passthrough: [{ method: "POST", path: "realtime/client_secrets" }] });
    fetchSpy.mockImplementation(async () => Response.json({ value: "ek" }, { headers: { "cache-control": "public, max-age=300" } }));
    const minted = await send("POST", `/v2/apps/${appId}/proxy/${slug}/realtime/client_secrets`, key, JSON.stringify({ expires_after: { seconds: 7200 } }), { "cf-aig-cache-ttl": "300" });
    expect(minted.status, minted.text).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/realtime/client_secrets");
    expect(sentBody(0).expires_after).toEqual({ anchor: "created_at", seconds: 60 });
    expect(new Headers(init!.headers).get("cf-aig-skip-cache")).toBe("true");
    expect(minted.headers.get("cache-control")).toBe("no-store");
    expect((await chargesOf(appId))[0]).toMatchObject({ operation: "live_token" });
  });
});

describe("serving a listing with field settings", () => {
  it("sets OpenAI's client secret to the suggested 60 seconds whatever the app asks, and charges a `live_token` call", async () => {
    const { appId, slug, key } = await connected({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
    fetchSpy.mockImplementation(async () => Response.json({ value: "ek_minted", expires_at: 1 }));
    const asked = JSON.stringify({ session: { type: "realtime" }, expires_after: { anchor: "created_at", seconds: 7200 } });
    const minted = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/client_secrets`, key, asked);
    expect(minted.status, minted.text).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(sentBody(0)).toEqual({ session: { type: "realtime" }, expires_after: { anchor: "created_at", seconds: 60 } });
    expect((await chargesOf(appId)).map((charge) => [charge.operation, charge.price_source])).toEqual([["live_token", "not_priced"]]);
  });

  it("sends the customer's own value, or the app's when the customer removed the setting", async () => {
    const changed = await connected({
      type: "openai",
      passthrough: [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [{ ...CLIENT_SECRET_EXPIRY, value: { anchor: "created_at", seconds: 120 } }] }],
    });
    fetchSpy.mockImplementation(async () => Response.json({ value: "ek" }));
    await send("POST", `/v2/apps/${changed.appId}/proxy/${changed.slug}/v1/realtime/client_secrets`, changed.key, JSON.stringify({ expires_after: { seconds: 7200 } }));
    expect(sentBody(0).expires_after).toEqual({ anchor: "created_at", seconds: 120 });
    const removed = await connected({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [] }] });
    const asked = JSON.stringify({ expires_after: { seconds: 7200 } });
    await send("POST", `/v2/apps/${removed.appId}/proxy/${removed.slug}/v1/realtime/client_secrets`, removed.key, asked);
    expect(new TextDecoder().decode(fetchSpy.mock.calls[1]![1]!.body as Uint8Array)).toBe(asked);
  });

  it("writes Gemini's window as a time from now, one use, and removes the other spelling", async () => {
    const now = Math.floor(Date.now() / 60_000) * 60_000 + 30_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const { appId, slug, key } = await connected({ type: "gemini", passthrough: [{ method: "POST", path: "v1alpha/auth_tokens" }] });
    fetchSpy.mockImplementation(async () => Response.json({ name: "auth_tokens/x" }));
    const asked = { uses: 0, expireTime: "2026-11-21T12:00:00Z", new_session_expire_time: "2026-11-21T12:00:00Z" };
    const { status, text } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1alpha/auth_tokens`, key, JSON.stringify(asked));
    expect(status, text).toBe(200);
    expect(sentBody(0)).toEqual({ uses: 1, expireTime: "2026-11-21T12:00:00Z", newSessionExpireTime: new Date(now + 60_000).toISOString() });
  });

  it("makes an ElevenLabs signed URL single use, replacing every value the app sent", async () => {
    const { appId, slug, key } = await connected({ type: "elevenlabs", passthrough: [{ method: "GET", path: "v1/convai/conversation/get-signed-url" }] });
    fetchSpy.mockImplementation(async () => Response.json({ signed_url: "wss://x" }));
    const { status } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/convai/conversation/get-signed-url?agent_id=a1&include_conversation_id=false&include_conversation_id=no`, key);
    expect(status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=a1&include_conversation_id=true");
  });

  it("refuses a request whose body cannot carry the settings, before it spends anything or calls the provider", async () => {
    const { appId, slug, key } = await connected({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
    const { status, text } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/client_secrets`, key, "[1]");
    expect(status).toBe(400);
    expect(text).toContain("expires_after");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await chargesOf(appId)).toEqual([]);
  });

  it("serves an admin path the customer listed", async () => {
    const { appId, slug, key } = await connected({ type: "openai", passthrough: [{ method: "GET", path: "v1/organization/users" }] });
    fetchSpy.mockImplementation(async () => Response.json({ data: [] }));
    const { status } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/organization/users`, key);
    expect(status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/organization/users");
  });

  describe("never caches a live-session mint", () => {
    const cacheHeaders = { "CF-AIG-Cache-TTL": "300", "cf-aig-skip-cache": "false" };

    it.each([
      ["through the Cloudflare AI Gateway setting", { cloudflareGateway: { accountId: "acct", gatewayId: "gw", token: "cf-token-test" } }, "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/realtime/client_secrets"],
      ["straight to the provider", {}, "https://api.openai.com/v1/realtime/client_secrets"],
    ])("asks Cloudflare to skip its cache %s", async (_how, extra, url) => {
      const { appId, slug, key } = await connected({ type: "openai", ...extra, passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
      fetchSpy.mockImplementation(async () => Response.json({ value: "ek" }));
      const { status } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/client_secrets`, key, "{}", cacheHeaders);
      expect(status).toBe(200);
      const [sentUrl, init] = fetchSpy.mock.calls[0]!;
      expect(String(sentUrl)).toBe(url);
      expect(new Headers(init!.headers).get("cf-aig-skip-cache")).toBe("true");
      expect(new Headers(init!.headers).get("cf-aig-cache-ttl")).toBeNull();
    });

    it("tells every cache after the gateway not to keep the answer", async () => {
      const { appId, slug, key } = await connected({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_secrets" }] });
      fetchSpy.mockImplementation(async () =>
        Response.json({ value: "ek" }, { headers: { "cache-control": "public, max-age=300", "cdn-cache-control": "max-age=300", "surrogate-control": "max-age=300" } }),
      );
      const { headers } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/client_secrets`, key, "{}");
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("cdn-cache-control")).toBeNull();
      expect(headers.get("surrogate-control")).toBeNull();
    });

    it("judges a mint by the path it serves, not by the listing's template", async () => {
      const { appId, slug, key } = await connected({ type: "openai", passthrough: [{ method: "POST", path: "v1/realtime/client_{kind}" }] });
      fetchSpy.mockImplementation(async () => Response.json({ value: "ek" }, { headers: { "cache-control": "public, max-age=300" } }));
      const { status, headers } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/client_secrets`, key, "{}", cacheHeaders);
      expect(status).toBe(200);
      const [, init] = fetchSpy.mock.calls[0]!;
      expect(new Headers(init!.headers).get("cf-aig-skip-cache")).toBe("true");
      expect(headers.get("cache-control")).toBe("no-store");
    });

    it("leaves a path that is not a mint as it was", async () => {
      const { appId, slug, key } = await connected({
        type: "openai",
        cloudflareGateway: { accountId: "acct", gatewayId: "gw", token: "cf-token-test" },
        passthrough: [{ method: "POST", path: "v1/echo" }],
      });
      fetchSpy.mockImplementation(async () => Response.json({ ok: true }, { headers: { "cache-control": "public, max-age=300" } }));
      const { headers } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/echo`, key, "{}", cacheHeaders);
      expect(headers.get("cache-control")).toBe("public, max-age=300");
      expect(new Headers(fetchSpy.mock.calls[0]![1]!.headers).get("cf-aig-cache-ttl")).toBe("300");
      expect((await chargesOf(appId))[0]).toMatchObject({ operation: "passthrough" });
    });
  });
});
