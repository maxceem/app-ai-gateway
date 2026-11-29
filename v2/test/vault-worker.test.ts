/**
 * The vault Worker's own rules (`v2/vault/src/`, plan step 8i): a key goes
 * only to the address it is sealed for, the vault's host table matches the
 * provider descriptions, its contexts match the gateway's, and an answer
 * never carries the key header back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedUrl, callProvider, cloudflareOrigin, useCloudflareStandIn, holds, keyHeaderAllowed, readCredentials, under, VAULT_ERROR_HEADER } from "../vault/src/call.js";
import { CLOUDFLARE_SLUGS, KEY_HEADERS, PROVIDER_HOSTS } from "../vault/src/hosts.js";
import { CONTEXT_NAMES, open, reseal, seal, sealAs, secretContext as vaultContext, vaultStatus } from "../vault/src/seal.js";
import { createKmsClient } from "@maxceem/cf-kms/client";
import { KMS_TIMEOUT_MS } from "../vault/src/kms.js";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { keyOrigin } from "../src/providers/connections.ts";
import { openSecret, sealSecret, secretContext, SECRET_KINDS, secretIdentityLength } from "../src/vault/secrets.ts";
import { TEST_VAULT_ENV } from "./local-vault.ts";
import { vaultAnswer } from "../src/vault/client.ts";

const vaultEnv = TEST_VAULT_ENV as Record<string, unknown>;
const KEY = "sk-test-vault-key-1234";

afterEach(() => vi.restoreAllMocks());

/**
 * A sealed provider key's call credentials. A built-in type's is placed in
 * `authorization`; a custom one is sealed with that placement.
 */
async function providerKey(ids: [string, string, string, string]) {
  const identity = [...ids, ...(ids[2] === "custom" ? ["authorization", "Bearer {key}"] : ["", ""])];
  return { providerKey: { blob: await seal(vaultEnv, "providerKey", identity, KEY), identity, header: "authorization", format: "Bearer {key}" } };
}

describe("where a key may go", () => {
  it("keeps a call under the address the key is sealed for, as written and once parsed", () => {
    const base = "https://llm.example.com/proxy/";
    expect(under(`${base}v1/chat/completions?x=1`, base)).toBe(`${base}v1/chat/completions?x=1`);
    // Another host, a user part, or a path that climbs out of the base: refused.
    for (const url of [
      "https://llm.example.com.evil.test/proxy/v1",
      "https://llm.example.com@evil.test/proxy/v1",
      "https://user@llm.example.com/proxy/v1",
      `${base}../admin`,
      `${base}%2e%2e/admin`,
      `${base}v1/%2E/x`,
      `${base}..\\admin`,
      `${base}v1\\..\\..\\admin`,
      "http://llm.example.com/proxy/v1",
      "https://llm.example.com/other/v1",
    ]) {
      expect(under(url, base), url).toBeNull();
    }
    // A double slash stays on the same host and under the base: the host can never change.
    expect(new URL(under(`${base}/evil.test/x`, base)!).host).toBe("llm.example.com");
  });

  it("sends a key sealed for the provider's own address only to that provider type's hosts", () => {
    const credentials = (type: string) => ({ providerKey: { blob: "b", identity: ["a", "c", type, "", "", ""], header: "authorization", format: "Bearer {key}" } });
    expect(allowedUrl("https://queue.fal.run/fal-ai/x", credentials("fal"))).toBe("https://queue.fal.run/fal-ai/x");
    expect(allowedUrl("https://fal.run/fal-ai/x", credentials("fal"))).toBe("https://fal.run/fal-ai/x");
    expect(allowedUrl("https://openrouter.ai/api/v1/chat/completions", credentials("openrouter"))).not.toBeNull();
    // OpenRouter's key goes under its API path only, never elsewhere on its host.
    expect(allowedUrl("https://openrouter.ai/settings/keys", credentials("openrouter"))).toBeNull();
    expect(allowedUrl("https://api.openai.com/v1/x", credentials("fal"))).toBeNull();
    expect(allowedUrl("https://api.openai.com@evil.test/v1/x", credentials("openai"))).toBeNull();
    // A dot segment is refused even where it would land on the same host: servers read them differently.
    expect(allowedUrl("https://api.openai.com/v1/../../x", credentials("openai"))).toBeNull();
    // A type the table does not list, such as a custom provider, has no own hosts.
    expect(allowedUrl("https://api.openai.com/v1/x", credentials("custom"))).toBeNull();
    expect(allowedUrl("https://api.openai.com/v1/x", credentials("__proto__"))).toBeNull();
  });

  it("sends a Cloudflare token only under the account and gateway it is sealed for, and both credentials must agree", () => {
    const token = { blob: "t", identity: ["a", "c", "cf-acct", "cf-gw"] };
    const gateway = "https://gateway.ai.cloudflare.com/v1/cf-acct/cf-gw/";
    expect(allowedUrl(`${gateway}openai/chat/completions`, { cloudflareToken: token })).toBe(`${gateway}openai/chat/completions`);
    expect(allowedUrl("https://gateway.ai.cloudflare.com/v1/cf-acct/other/openai", { cloudflareToken: token })).toBeNull();
    expect(allowedUrl(`${gateway}../other/openai`, { cloudflareToken: token })).toBeNull();
    // A provider key sealed for the same gateway goes with it; one sealed for the provider's own host does not.
    const key = { blob: "k", identity: ["a", "c", "openai", gateway, "", ""], header: "authorization", format: "Bearer {key}" };
    expect(allowedUrl(`${gateway}openai/x`, { cloudflareToken: token, providerKey: key })).toBe(`${gateway}openai/x`);
    expect(allowedUrl(`${gateway}openai/x`, { cloudflareToken: token, providerKey: { ...key, identity: ["a", "c", "openai", "", "", ""] } })).toBeNull();
    expect(allowedUrl(`${gateway}openai/x`, {})).toBeNull();
  });

  it("with a test deployment's stand-in, sends Cloudflare-routed calls only there, by the same rules, and never to Cloudflare", () => {
    const origin = "https://mock.example.workers.dev/";
    const token = { blob: "t", identity: ["a", "c", "cf-acct", "cf-gw"] };
    const gateway = `${origin}v1/cf-acct/cf-gw/`;
    const real = "https://gateway.ai.cloudflare.com/v1/cf-acct/cf-gw/";
    // Sealed as the gateway seals a Cloudflare-routed key: under Cloudflare's own origin.
    const sealedFor = keyOrigin({ type: "openai", baseUrl: null, cloudflareGateway: { accountId: "cf-acct", gatewayId: "cf-gw" } });
    expect(sealedFor).toBe(real);
    const key = { blob: "k", identity: ["a", "c", "openai", sealedFor, "", ""], header: "authorization", format: "Bearer {key}" };
    // The stand-in gets the call, with the provider's path check kept, for a key, a token, or both.
    expect(allowedUrl(`${gateway}openai/x`, { providerKey: key }, origin)).toBe(`${gateway}openai/x`);
    expect(allowedUrl(`${gateway}openai/x`, { cloudflareToken: token }, origin)).toBe(`${gateway}openai/x`);
    expect(allowedUrl(`${gateway}openai/x`, { cloudflareToken: token, providerKey: key }, origin)).toBe(`${gateway}openai/x`);
    expect(allowedUrl(`${gateway}fal/fal-ai/flux`, { providerKey: key }, origin)).toBeNull();
    expect(allowedUrl(`${origin}v1/cf-acct/other/openai/x`, { cloudflareToken: token }, origin)).toBeNull();
    expect(allowedUrl(`${origin}v1/cf-acct/other/openai/x`, { providerKey: key }, origin)).toBeNull();
    // Cloudflare itself is refused while the stand-in is on, for a key and for a token.
    for (const path of ["openai/x", "fal/x"]) {
      expect(allowedUrl(`${real}${path}`, { providerKey: key }, origin)).toBeNull();
      expect(allowedUrl(`${real}${path}`, { cloudflareToken: token }, origin)).toBeNull();
    }
    // The stand-in is the smoke mock, which also serves direct connections, even one whose base URL is its `v1/`.
    for (const base of [origin, `${origin}v1/`]) {
      const direct = { ...key, identity: ["a", "c", "openai", base, "", ""] };
      expect(allowedUrl(`${base}chat/completions`, { providerKey: direct }, origin)).toBe(`${base}chat/completions`);
    }
    // Without it, the stand-in is just another host: no Cloudflare-routed key or token goes there.
    expect(allowedUrl(`${gateway}openai/x`, { cloudflareToken: token })).toBeNull();
    expect(allowedUrl(`${gateway}openai/x`, { providerKey: key })).toBeNull();
  });

  it("sets the stand-in only from the test entry point; the normal one never reads it", () => {
    expect(cloudflareOrigin()).toBe("https://gateway.ai.cloudflare.com/");
    // The vault's files, as text, read when the test is built.
    type Glob = ImportMeta & { glob<T>(pattern: string, options: { query: string; import: string; eager: true }): Record<string, T> };
    const sources = (import.meta as Glob).glob<string>("../vault/src/*.js", { query: "?raw", import: "default", eager: true });
    const entry = (import.meta as Glob).glob<string>("../vault/test-entry.js", { query: "?raw", import: "default", eager: true });
    const testEntry = Object.values(entry)[0] ?? "";
    expect(Object.keys(sources)).toContain("../vault/src/index.js");
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toContain("TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN");
      // Defined in call.js, called nowhere in src/.
      expect(text.split("useCloudflareStandIn(").length - 1, file).toBe(file.endsWith("/call.js") ? 1 : 0);
    }
    expect(testEntry).toContain("useCloudflareStandIn(env.TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN)");
    try {
      useCloudflareStandIn("https://mock.example.workers.dev");
      expect(cloudflareOrigin()).toBe("https://mock.example.workers.dev/");
      useCloudflareStandIn(undefined);
      expect(cloudflareOrigin()).toBe("https://mock.example.workers.dev/");
    } finally {
      useCloudflareStandIn("https://gateway.ai.cloudflare.com/");
    }
  });

  it("sends a key sealed for a Cloudflare AI Gateway only under its own provider's path there", () => {
    const gateway = "https://gateway.ai.cloudflare.com/v1/cf-acct/cf-gw/";
    const key = (type: string) => ({ blob: "k", identity: ["a", "c", type, gateway, "", ""], header: "authorization", format: "Bearer {key}" });
    expect(allowedUrl(`${gateway}openai/chat/completions`, { providerKey: key("openai") })).toBe(`${gateway}openai/chat/completions`);
    // AI Gateway passes `/fal/...` on to fal: an OpenAI key never goes there.
    expect(allowedUrl(`${gateway}fal/fal-ai/flux`, { providerKey: key("openai") })).toBeNull();
    expect(allowedUrl(`${gateway}google-ai-studio/v1beta/models`, { providerKey: key("openai") })).toBeNull();
    // A type with no AI Gateway path is never sent through it.
    expect(allowedUrl(`${gateway}fal/fal-ai/flux`, { providerKey: key("fal") })).toBeNull();
    expect(allowedUrl(`${gateway}google-ai-studio/v1beta/models`, { providerKey: { ...key("gemini"), header: "x-goog-api-key", format: "{key}" } })).not.toBeNull();
  });

  it("seals a base URL that is exactly one of the provider's own hosts for the provider's own address", () => {
    expect(keyOrigin({ type: "fal", baseUrl: "https://queue.fal.run/", cloudflareGateway: null })).toBe("");
    expect(keyOrigin({ type: "openrouter", baseUrl: "https://openrouter.ai/api/", cloudflareGateway: null })).toBe("");
    // A regional or other declared host stays a custom address, sealed under itself.
    expect(keyOrigin({ type: "mistral", baseUrl: "https://api.eu.mistral.ai/", cloudflareGateway: null })).toBe("https://api.eu.mistral.ai/");
    expect(keyOrigin({ type: "custom", baseUrl: "https://api.openai.com/", cloudflareGateway: null })).toBe("https://api.openai.com/");
  });
});

describe("the vault's tables", () => {
  it("names exactly the provider descriptions' own hosts", () => {
    const declared = Object.fromEntries(
      Object.values(BUILT_IN_PROVIDERS).map((provider) => [provider.type, [...new Set(Object.values(provider.hosts))].sort()]),
    );
    const table = Object.fromEntries(Object.entries(PROVIDER_HOSTS).map(([type, hosts]) => [type, [...hosts].sort()]));
    expect(table).toEqual(declared);
  });

  it("takes each built-in type's key only in the headers its own description uses for keys", () => {
    const declared = Object.fromEntries(
      Object.values(BUILT_IN_PROVIDERS).map((provider) => {
        const headers = new Set([provider.auth.header.toLowerCase()]);
        for (const auth of Object.values(provider.cloudflareGateway?.authByStyle ?? {})) headers.add(auth!.header.toLowerCase());
        return [provider.type, [...headers].sort()];
      }),
    );
    const table = Object.fromEntries(Object.entries(KEY_HEADERS).map(([type, headers]) => [type, [...headers].sort()]));
    expect(table).toEqual(declared);
    // fal runs other people's apps and passes other headers on: its key goes only in `authorization`.
    expect(keyHeaderAllowed("fal", "authorization")).toBe(true);
    expect(keyHeaderAllowed("fal", "x-api-key")).toBe(false);
    expect(keyHeaderAllowed("gemini", "authorization")).toBe(false);
  });

  it("names each built-in type's Cloudflare AI Gateway path as its description does", () => {
    const declared = Object.fromEntries(
      Object.values(BUILT_IN_PROVIDERS).flatMap((provider) => (provider.cloudflareGateway === undefined ? [] : [[provider.type, provider.cloudflareGateway.slug]])),
    );
    expect({ ...CLOUDFLARE_SLUGS }).toEqual(declared);
  });

  it("seals and opens under the same contexts as the gateway", async () => {
    expect(Object.keys(CONTEXT_NAMES).sort()).toEqual([...SECRET_KINDS].sort());
    for (const kind of SECRET_KINDS) {
      const identity = Array.from({ length: secretIdentityLength(kind) }, (_, index) => `id-${index}`);
      expect(vaultContext(kind, identity)).toEqual(secretContext(kind, identity as never));
      // A blob either side seals opens on the other.
      expect(await openSecret(TEST_VAULT_ENV, kind, identity as never, await sealAs(vaultEnv, kind, identity, "s1"))).toBe("s1");
      expect(await open(vaultEnv, kind, identity, await sealSecret(TEST_VAULT_ENV, kind, identity as never, "s2"))).toBe("s2");
    }
  });

  it("opens a blob only under the identity it is sealed to, and re-seals without returning the key", async () => {
    const from = ["a", "c", "openai", "https://llm.example.com/", "", ""];
    const to = ["a", "c", "openai", "", "", ""];
    const blob = await seal(vaultEnv, "providerKey", from, KEY);
    await expect(open(vaultEnv, "providerKey", to, blob)).rejects.toThrow(/does not open/u);
    await expect(open(vaultEnv, "providerKey", ["a", "other", "openai", from[3]!, "", ""], blob)).rejects.toThrow(/does not open/u);
    const moved = await reseal(vaultEnv, "providerKey", from, to, blob);
    expect(await open(vaultEnv, "providerKey", to, moved)).toBe(KEY);
    // A Cloudflare token is never sealed again.
    const tokenIdentity = ["a", "c", "cf-acct", "cf-gw"];
    const token = await seal(vaultEnv, "cloudflareGatewayToken", tokenIdentity, "cf-token-abcdefgh");
    await expect(reseal(vaultEnv, "cloudflareGatewayToken", tokenIdentity, tokenIdentity, token)).rejects.toThrow();
  });
});

describe("a call", () => {
  it("adds the key, never follows a redirect, and never passes the key header back", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      return new Response("moved", { status: 302, headers: { location: "https://evil.test/", authorization: headers.get("authorization") ?? "" } });
    });
    const response = await callProvider(vaultEnv, {
      url: "https://api.openai.com/v1/models",
      method: "GET",
      headers: new Headers({ "x-agw-vault": "{}", "content-type": "application/json" }),
      body: null,
      credentials: await providerKey(["a", "c", "openai", ""]),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("authorization")).toBeNull();
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(new Headers(init?.headers).has("x-agw-vault")).toBe(false);
  });

  it("sends a custom provider's key only in the header sealed with it, whatever the caller names", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
    const identity = ["a", "c", "custom", "https://llm.example.com/", "x-my-key", "Key {key}"];
    const blob = await seal(vaultEnv, "providerKey", identity, KEY);
    // The caller asks for a header a proxy could reflect back: the vault uses only the sealed one.
    const sent = await callProvider(vaultEnv, {
      url: "https://llm.example.com/v1",
      method: "GET",
      headers: new Headers(),
      body: null,
      credentials: { providerKey: { blob, identity, header: "x-forwarded-host", format: "{key}" } },
    });
    expect(sent.status).toBe(200);
    const headers = new Headers(fetchSpy.mock.calls[0]![1]?.headers);
    expect(headers.get("x-my-key")).toBe(`Key ${KEY}`);
    expect(headers.has("x-forwarded-host")).toBe(false);
    // Another placement in the identity does not open the blob.
    const moved = await callProvider(vaultEnv, {
      url: "https://llm.example.com/v1",
      method: "GET",
      headers: new Headers(),
      body: null,
      credentials: { providerKey: { blob, identity: ["a", "c", "custom", "https://llm.example.com/", "x-forwarded-host", "{key}"] } },
    });
    expect(moved.headers.get(VAULT_ERROR_HEADER)).toBe("credential_unavailable");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("never serves a key opened under one address for a call that names another, with the same blob", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
    const sealed = await providerKey(["a", "c", "custom", "https://first.example.com/"]);
    // Opened properly first, so it is in the vault's cache.
    expect((await callProvider(vaultEnv, { url: "https://first.example.com/v1", method: "GET", headers: new Headers(), body: null, credentials: sealed })).status).toBe(200);
    // The same blob, under another address it was never sealed for, with a URL that matches that address.
    const moved = { providerKey: { ...sealed.providerKey, identity: ["a", "c", "custom", "https://evil.example.com/", "authorization", "Bearer {key}"] } };
    const answer = await callProvider(vaultEnv, { url: "https://evil.example.com/v1", method: "GET", headers: new Headers(), body: null, credentials: moved });
    expect(answer.headers.get(VAULT_ERROR_HEADER)).toBe("credential_unavailable");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("never passes an echoed Cloudflare token back", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      new Response("ok", { headers: { "cf-aig-authorization": new Headers(init?.headers).get("cf-aig-authorization") ?? "" } }));
    const identity = ["a", "c", "cf-acct", "cf-gw"];
    const cloudflareToken = { blob: await seal(vaultEnv, "cloudflareGatewayToken", identity, "cf-token-abcdefgh"), identity };
    const answer = await callProvider(vaultEnv, {
      url: "https://gateway.ai.cloudflare.com/v1/cf-acct/cf-gw/openai/chat/completions",
      method: "POST",
      headers: new Headers(),
      body: "{}",
      credentials: { cloudflareToken },
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cf-aig-authorization")).toBeNull();
  });

  it("answers `holds` only for well-formed credentials that open under their own identity", async () => {
    const sealed = await providerKey(["a", "c", "openai", ""]);
    expect(await holds(vaultEnv, sealed, [`x ${KEY} y`, "no"])).toEqual([true, false]);
    const tampered = { providerKey: { ...sealed.providerKey, identity: ["a", "other", "openai", "", "", ""] } };
    await expect(holds(vaultEnv, tampered, [KEY])).rejects.toThrow();
    await expect(holds(vaultEnv, { providerKey: { blob: 1 } }, [KEY])).rejects.toThrow();
    await expect(holds(vaultEnv, sealed, [1])).rejects.toThrow();
    expect(readCredentials({})).toBeNull();
  });

  it("refuses, sending nothing, a call to another address or with a key that does not open", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const sealed = await providerKey(["a", "c", "openai", ""]);
    const elsewhere = await callProvider(vaultEnv, { url: "https://evil.test/v1", method: "POST", headers: new Headers(), body: "{}", credentials: sealed });
    expect(elsewhere.headers.get(VAULT_ERROR_HEADER)).toBe("destination_refused");
    const broken = { providerKey: { ...sealed.providerKey, identity: ["a", "other", "openai", "", "", ""] } };
    const unopened = await callProvider(vaultEnv, { url: "https://api.openai.com/v1", method: "POST", headers: new Headers(), body: "{}", credentials: broken });
    expect(unopened.headers.get(VAULT_ERROR_HEADER)).toBe("credential_unavailable");
    const malformed = await callProvider(vaultEnv, {
      url: "https://api.openai.com/v1",
      method: "POST",
      headers: new Headers(),
      body: "{}",
      credentials: { providerKey: { ...sealed.providerKey, format: "no placeholder" } },
    });
    expect(malformed.headers.get(VAULT_ERROR_HEADER)).toBe("bad_request");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

/**
 * A stand-in cf-kms deployment: it issues data keys, wraps each under an id
 * with a dot in it (as cf-kms's own wrapped keys have), and unwraps one only
 * for the context it was issued for and the right token.
 */
function fakeKms(token = "kms-token") {
  const issued = new Map<string, { key: string; context: string }>();
  const canonical = (context: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(context).sort(([a], [b]) => (a < b ? -1 : 1))));
  const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${token}`) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    const body = JSON.parse(String(init?.body)) as { encryptionContext: Record<string, string>; wrappedKey?: string };
    if (url.pathname.endsWith("/v1/generate-data-key")) {
      const key = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const wrappedKey = `v1.${crypto.randomUUID()}`;
      issued.set(wrappedKey, { key, context: canonical(body.encryptionContext) });
      return Response.json({ plaintextKey: key, wrappedKey, kekVersion: 1 });
    }
    const found = issued.get(body.wrappedKey ?? "");
    if (found === undefined || found.context !== canonical(body.encryptionContext)) return Response.json({ error: { code: "decrypt_failed" } }, { status: 400 });
    return Response.json({ plaintextKey: found.key, kekVersion: 1 });
  });
  return { calls };
}

const KMS_ENV: Record<string, unknown> = { SECRET_VAULT_MODE: "kms", SECRET_VAULT_KMS_URL: "https://kms.example.test", SECRET_VAULT_KMS_TOKEN: "kms-token" };
const IDS = ["acct_kms", "conn_kms", "openai", "", "", ""];

describe("kms mode", () => {
  it("seals and opens through cf-kms, only under the identity it is sealed to", async () => {
    fakeKms();
    const env = { ...KMS_ENV };
    const blob = await seal(env, "providerKey", IDS, KEY);
    expect(blob).toMatch(/^cfkms-env1\./u);
    expect(blob).not.toContain(KEY);
    expect(await open(env, "providerKey", IDS, blob)).toBe(KEY);
    await expect(open(env, "providerKey", ["acct_kms", "conn_other", "openai", "", "", ""], blob)).rejects.toThrow(/does not open/u);
  });

  it("names a cf-kms it can't connect to as a KMS failure, so a save answers 503, not 500 (13a review)", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await expect(seal({ ...KMS_ENV }, "providerKey", IDS, KEY)).rejects.toThrow("cf-kms: unreachable");
  });

  it("reads and writes the same envelope as the cf-kms package the migration script uses", async () => {
    fakeKms();
    const env = { ...KMS_ENV };
    const context = vaultContext("providerKey", IDS);
    const packaged = createKmsClient({ url: "https://kms.example.test", token: "kms-token" });
    expect(await open(env, "providerKey", IDS, await packaged.encryptSecret(KEY, context))).toBe(KEY);
    expect(await packaged.decryptSecret(await seal(env, "providerKey", IDS, KEY), context)).toBe(KEY);
  });

  it("keeps the two modes' blobs apart", async () => {
    fakeKms();
    const local = await seal(vaultEnv, "providerKey", IDS, KEY);
    const kms = await seal({ ...KMS_ENV }, "providerKey", IDS, KEY);
    await expect(open({ ...KMS_ENV }, "providerKey", IDS, local)).rejects.toThrow(/kms mode/u);
    await expect(open(vaultEnv, "providerKey", IDS, kms)).rejects.toThrow(/local mode/u);
  });

  it("sends a call with a key it opens through cf-kms", async () => {
    const kms = fakeKms();
    // Sealed by another isolate's client, so this one has to ask cf-kms to open it.
    const blob = await seal({ ...KMS_ENV }, "providerKey", IDS, KEY);
    const env = { ...KMS_ENV };
    const sent: Headers[] = [];
    const fetchKms = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input).startsWith("https://kms.example.test/")) return fetchKms(input, init);
      sent.push(new Headers(init?.headers));
      return new Response("ok");
    });
    const answer = await callProvider(env, {
      url: "https://api.openai.com/v1/models",
      method: "GET",
      headers: new Headers(),
      body: null,
      credentials: { providerKey: { blob, identity: IDS, header: "authorization", format: "Bearer {key}" } },
    });
    expect(answer.status).toBe(200);
    expect(sent[0]?.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(kms.calls).toContain("/v1/decrypt");
  });

  it("refuses to seal with a kms URL that has a fragment, sending nothing", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      calls.push(String(input));
      return Response.json({});
    });
    await expect(seal({ ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://kms.example.test/#setup" }, "providerKey", IDS, KEY)).rejects.toThrow(/https URL/u);
    expect(calls).toEqual([]);
  });

  it.each([
    ["answers 5xx", () => Response.json({ error: { code: "internal" } }, { status: 503 })],
    ["fails on the network", () => Promise.reject(new TypeError("network down"))],
    ["answers something that is not JSON", () => new Response("<html>bad gateway</html>", { status: 200 })],
    ["answers 500 with no error code", () => Response.json({}, { status: 500 })],
    ["answers 200 without the key it was asked for", () => Response.json({ kekVersion: 1 })],
  ] as const)("sends nothing to the provider, and answers a refusal the gateway turns into 502, when cf-kms %s", async (_name, answer) => {
    // Sealed while cf-kms worked; opened by a fresh isolate's client, which must ask it.
    fakeKms();
    const blob = await seal({ ...KMS_ENV }, "providerKey", IDS, KEY);
    const sent: string[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      if (String(input).startsWith("https://kms.example.test/")) return answer();
      sent.push(String(input));
      return new Response("ok");
    });
    const response = await callProvider({ ...KMS_ENV }, {
      url: "https://api.openai.com/v1/models",
      method: "GET",
      headers: new Headers(),
      body: null,
      credentials: { providerKey: { blob, identity: IDS, header: "authorization", format: "Bearer {key}" } },
    });
    expect(response.headers.get(VAULT_ERROR_HEADER)).toBe("credential_unavailable");
    expect(() => vaultAnswer(response)).toThrow(expect.objectContaining({ status: 502, code: "provider_unavailable" }));
    expect(sent).toEqual([]);
  });

  it("ends a stalled cf-kms call at its own time limit, as a refusal, before sending anything (Gemini Neon review)", async () => {
    fakeKms();
    const blob = await seal({ ...KMS_ENV }, "providerKey", IDS, KEY);
    const sent: string[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(
      (input, init) =>
        new Promise<Response>((resolve, reject) => {
          if (!String(input).startsWith("https://kms.example.test/")) {
            sent.push(String(input));
            resolve(new Response("ok"));
            return;
          }
          // cf-kms never answers: only the abort ends it.
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = callProvider({ ...KMS_ENV }, {
        url: "https://api.openai.com/v1/models",
        method: "GET",
        headers: new Headers(),
        body: null,
        credentials: { providerKey: { blob, identity: IDS, header: "authorization", format: "Bearer {key}" } },
      });
      await vi.advanceTimersByTimeAsync(KMS_TIMEOUT_MS + 1);
      const response = await pending;
      expect(response.headers.get(VAULT_ERROR_HEADER)).toBe("credential_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toEqual([]);
  });

  it("refuses a kms blob whose parts are not base64 as a blob that does not open, keeping open()'s errors", async () => {
    await expect(open({ ...KMS_ENV }, "providerKey", IDS, "cfkms-env1.v1.wrapped.AAAAA.AAAAA")).rejects.toThrow(/does not open/u);
  });

  it("reaches a cf-kms deployment under a path, at that path", async () => {
    const kms = fakeKms();
    const env = { ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://kms.example.test/base" };
    const blob = await seal(env, "providerKey", IDS, KEY);
    expect(await open({ ...env }, "providerKey", IDS, blob)).toBe(KEY);
    expect(kms.calls).toEqual(["/base/v1/generate-data-key", "/base/v1/decrypt"]);
  });

  it("answers `misconfigured` when cf-kms refuses the vault's token", async () => {
    fakeKms();
    const blob = await seal({ ...KMS_ENV }, "providerKey", IDS, KEY);
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ error: { code: "unauthorized" } }, { status: 401 }));
    const response = await callProvider({ ...KMS_ENV }, {
      url: "https://api.openai.com/v1/models",
      method: "GET",
      headers: new Headers(),
      body: null,
      credentials: { providerKey: { blob, identity: IDS, header: "authorization", format: "Bearer {key}" } },
    });
    expect(response.headers.get(VAULT_ERROR_HEADER)).toBe("misconfigured");
  });

  it("never follows a redirect from cf-kms, so the token is never sent anywhere else", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push(String(input));
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 307, headers: { location: "https://elsewhere.example.test/v1/generate-data-key" } });
    });
    await expect(seal({ ...KMS_ENV }, "providerKey", IDS, KEY)).rejects.toThrow(/redirect_refused/u);
    expect(calls).toEqual(["https://kms.example.test/v1/generate-data-key"]);
  });

  it.each([
    ["complete local settings", vaultEnv, "ok"],
    ["complete kms settings", KMS_ENV, "ok"],
    ["no mode", {}, "misconfigured"],
    ["a local mode with no key", { SECRET_VAULT_MODE: "local" }, "misconfigured"],
    ["kms over plain http", { ...KMS_ENV, SECRET_VAULT_KMS_URL: "http://kms.example.test" }, "misconfigured"],
    ["kms without a token", { SECRET_VAULT_MODE: "kms", SECRET_VAULT_KMS_URL: "https://kms.example.test" }, "misconfigured"],
    ["kms with a local key left over", { ...KMS_ENV, SECRET_VAULT_LOCAL_KEK_V1: "x" }, "misconfigured"],
    ["a local key that is not 32 bytes of base64", { SECRET_VAULT_MODE: "local", SECRET_VAULT_LOCAL_KEK_V1: "bm90LTMyLWJ5dGVz" }, "misconfigured"],
    ["a local key that is not base64", { SECRET_VAULT_MODE: "local", SECRET_VAULT_LOCAL_KEK_V1: "%%%" }, "misconfigured"],
    ["an older local key that is not usable", { ...vaultEnv, SECRET_VAULT_LOCAL_KEK_V2: "short" }, "misconfigured"],
    ["a kms URL that does not parse", { ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://" }, "misconfigured"],
    ["a kms URL with a fragment", { ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://kms.example.test/#setup" }, "misconfigured"],
    ["a kms URL with a query", { ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://kms.example.test/?env=prod" }, "misconfigured"],
    ["a kms URL with a path", { ...KMS_ENV, SECRET_VAULT_KMS_URL: "https://kms.example.test/base/" }, "ok"],
    ["local mode with a kms setting left over", { ...vaultEnv, SECRET_VAULT_KMS_URL: "https://kms.example.test" }, "misconfigured"],
  ])("reports %s as %s", (_name, settings, expected) => {
    expect(vaultStatus({ ...settings })).toBe(expected);
  });
});
