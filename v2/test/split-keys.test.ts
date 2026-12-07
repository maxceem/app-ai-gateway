/**
 * Split keys (plan step 8j): phase 1, the crypto core in the vault, its
 * storage and the request path for an app key; and phase 3, the app's share
 * at `/auth/token`, sealed into its token. The other files that touch
 * provider keys run again with split keys on (`vitest.config.ts`); this one
 * checks what only split keys do.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { hashApiKey } from "../src/client-auth/api-keys.ts";
import { issueGatewayToken } from "../src/client-auth/gateway-token.ts";
import { KeyShare } from "../src/vault/key-share.ts";
import { OPEN_WORK_HANDLERS, runSweep } from "../src/ledger/sweep.ts";
import { MAX_STORED_COPY_MS, storeCopy } from "../vault/src/call.js";
import { forgetOpenedKeys, keyForRequest } from "../vault/src/keys.js";
import { additionalData, open, reseal, seal, sealAs, secretContext } from "../vault/src/seal.js";
import { SPLIT_PREFIX, checkKeySlotValue, credentialPublicKey, isSplit, newRoot, openRootWithCredential, sealRootToCredential } from "../vault/src/split.js";
import { assertionClientData, sha256 } from "../src/client-auth/app-assertion.ts";
import { ACCOUNT_ID, attestAuthentication, clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, ledger, loadManagement, registerTestInstall, seedAccount, seedAppKey, seedManagementKey, seedRoutedApp, testAssertion, type TestInstall } from "./helpers.ts";
import { TEST_VAULT_ENV } from "./local-vault.ts";
import { addIosShare, enableSplitKeys, hasSplitKeys, sealForTest } from "./split-keys.ts";


// HPKE with X-Wing, SHA-3 and ML-DSA-44 themselves: `split-keys-pq.test.ts`.

describe("a credential's key pair", () => {
  it("comes from the secret alone, and never from the hash the database keeps", async () => {
    const secret = "agw_credential_one";
    expect(await credentialPublicKey(secret)).toBe(await credentialPublicKey(secret));
    expect(await credentialPublicKey(secret)).not.toBe(await credentialPublicKey("agw_credential_two"));
    // The auth hash, used as a secret, leads to another key: a copy of the database gives no keyslot's key.
    expect(await credentialPublicKey(await hashApiKey(secret))).not.toBe(await credentialPublicKey(secret));
  });
});

const ACCOUNT = "acct_split";
const SLOT_IDENTITY = [ACCOUNT, "key_1", "api_key"];
const IDENTITY: [string, string, string, string, string, string] = [ACCOUNT, "conn_1", "openai", "", "", ""];
const PROVIDER_KEY = "sk-provider-split-1234";
const APP_SECRET = "agw_app_key_secret";

/** A split-key account in the vault alone: a root, a provider key sealed to it, and one app key's keyslot. */
async function splitAccount(account = ACCOUNT) {
  const root = await newRoot();
  const identity: [string, string, string, string, string, string] = [account, "conn_1", "openai", "", "", ""];
  const slotIdentity = [account, "key_1", "api_key"];
  const blob = await seal(TEST_VAULT_ENV, "providerKey", identity, PROVIDER_KEY, root.publicKey);
  const inner = await sealRootToCredential(root.privateKey, await credentialPublicKey(APP_SECRET), additionalData(secretContext("keySlot", slotIdentity)));
  const slot = await sealAs(TEST_VAULT_ENV, "keySlot", slotIdentity, inner);
  return { root, identity, blob, slot, credential: { secret: APP_SECRET, slot, slotIdentity } };
}

describe("the vault with split keys", () => {
  beforeEach(() => forgetOpenedKeys());

  it("seals a key to the root inside the KEK: the KEK alone opens only the sealed value", async () => {
    const { blob } = await splitAccount();
    const kekLayer = await open(TEST_VAULT_ENV, "providerKey", IDENTITY, blob);
    expect(isSplit(kekLayer)).toBe(true);
    expect(kekLayer).not.toContain(PROVIDER_KEY);
  });

  it("opens a key only with the credential the request brought", async () => {
    const { blob, credential } = await splitAccount();
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential })).resolves.toBe(PROVIDER_KEY);
    forgetOpenedKeys();
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob)).rejects.toThrow(/credential/u);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential: { ...credential, secret: "agw_wrong" } })).rejects.toThrow();
  });

  it("never serves an opened key from its cache to a request without that credential", async () => {
    const { blob, credential } = await splitAccount();
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential })).resolves.toBe(PROVIDER_KEY);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob)).rejects.toThrow();
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential: { ...credential, secret: "agw_wrong" } })).rejects.toThrow();
    // The right one is still served, from the cache or not.
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential })).resolves.toBe(PROVIDER_KEY);
  });

  it("never opens one account's key with another account's keyslot", async () => {
    const mine = await splitAccount();
    const theirs = await splitAccount("acct_other");
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, mine.blob, { credential: theirs.credential })).rejects.toThrow(/another account/u);
    // Nor a keyslot relabelled as this account's: its seal is bound to the account it was made for.
    await expect(
      keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, mine.blob, { credential: { ...theirs.credential, slotIdentity: SLOT_IDENTITY } }),
    ).rejects.toThrow();
  });

  it("never opens a key sealed for one connection or address under another", async () => {
    const { blob, credential } = await splitAccount();
    const elsewhere: [string, string, string, string, string, string] = [ACCOUNT, "conn_1", "openai", "https://elsewhere.example/", "", ""];
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", elsewhere, blob, { credential })).rejects.toThrow();
  });

  it("refuses a value in an older split-key format, and never sends it on as a key", async () => {
    const { blob, slot, credential } = await splitAccount();
    const older = await sealAs(TEST_VAULT_ENV, "providerKey", IDENTITY, `agwsplit1.${"A".repeat(43)}.${"A".repeat(40)}`);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, older, { credential })).rejects.toThrow();
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, older)).rejects.toThrow();
    await expect(seal(TEST_VAULT_ENV, "providerKey", IDENTITY, "agwsplit1.value")).rejects.toThrow("not a credential");
    // Nor does a current value under another prefix open: only agwsplit2. does.
    const relabel = (text: string) => `agwsplit1.${text.slice(SPLIT_PREFIX.length)}`;
    const renamed = await sealAs(TEST_VAULT_ENV, "providerKey", IDENTITY, relabel(await open(TEST_VAULT_ENV, "providerKey", IDENTITY, blob)));
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, blob, { credential })).resolves.toBe(PROVIDER_KEY);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, renamed, { credential })).rejects.toThrow();
    const inner = await open(TEST_VAULT_ENV, "keySlot", credential.slotIdentity, slot);
    expect(checkKeySlotValue(inner)).toBe(inner);
    expect(() => checkKeySlotValue(relabel(inner))).toThrow("not a keyslot");
  });

  it("opens a key saved without split keys as before, with or without a credential", async () => {
    const { credential } = await splitAccount();
    const plain = await seal(TEST_VAULT_ENV, "providerKey", IDENTITY, PROVIDER_KEY);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, plain)).resolves.toBe(PROVIDER_KEY);
    await expect(keyForRequest(TEST_VAULT_ENV, "providerKey", IDENTITY, plain, { credential })).resolves.toBe(PROVIDER_KEY);
  });

  it("refuses to seal a key that looks like a sealed value, and never moves a split key without the key", async () => {
    const { blob } = await splitAccount();
    await expect(seal(TEST_VAULT_ENV, "providerKey", IDENTITY, `${SPLIT_PREFIX}abc.def`)).rejects.toThrow();
    await expect(reseal(TEST_VAULT_ENV, "providerKey", IDENTITY, IDENTITY, blob)).rejects.toThrow(/needs the key again/u);
    // The gateway seals only provider keys and tokens: never a keyslot or a stored copy.
    await expect(seal(TEST_VAULT_ENV, "keySlot", SLOT_IDENTITY, "x")).rejects.toThrow();
  });

  it("opens the root from a keyslot only with the credential's own secret", async () => {
    const { root, slot } = await splitAccount();
    const inner = await open(TEST_VAULT_ENV, "keySlot", SLOT_IDENTITY, slot);
    const aad = additionalData(secretContext("keySlot", SLOT_IDENTITY));
    expect(await openRootWithCredential(APP_SECRET, aad, inner)).toEqual(root.privateKey);
    await expect(openRootWithCredential("agw_wrong", aad, inner)).rejects.toThrow();
  });
});

describe("stored copies for work with no app request", () => {
  beforeEach(() => forgetOpenedKeys());
  afterEach(() => vi.useRealTimers());

  it("opens without a credential until it expires, and never after", async () => {
    const { blob, credential } = await splitAccount();
    const expiresAt = Date.now() + 60 * 60_000;
    const copies = await storeCopy(TEST_VAULT_ENV, { providerKey: { blob, identity: IDENTITY }, credential }, expiresAt);
    const copy = copies.providerKey!;
    expect(copy.identity).toEqual([...IDENTITY, String(expiresAt)]);
    await expect(keyForRequest(TEST_VAULT_ENV, "storedProviderKey", copy.identity, copy.blob)).resolves.toBe(PROVIDER_KEY);
    // Bound to its expiry: a later one written over it does not open.
    await expect(keyForRequest(TEST_VAULT_ENV, "storedProviderKey", [...IDENTITY, String(expiresAt + 3_600_000)], copy.blob)).rejects.toThrow();
    // Checked before the cache, so a copy never outlives its own time.
    vi.useFakeTimers({ toFake: ["Date"], now: expiresAt + 1 });
    await expect(keyForRequest(TEST_VAULT_ENV, "storedProviderKey", copy.identity, copy.blob)).rejects.toThrow(/expired/u);
  });

  it("is made only with the app's credential, for at most 3 hours, and never from another copy", async () => {
    const { blob, credential } = await splitAccount();
    const providerKey = { blob, identity: IDENTITY };
    await expect(storeCopy(TEST_VAULT_ENV, { providerKey }, Date.now() + 60_000)).rejects.toThrow();
    await expect(storeCopy(TEST_VAULT_ENV, { providerKey, credential }, Date.now() + MAX_STORED_COPY_MS + 60_000)).rejects.toThrow(/3 hours/u);
    await expect(storeCopy(TEST_VAULT_ENV, { providerKey, credential }, Date.now() - 1)).rejects.toThrow();
    const copy = (await storeCopy(TEST_VAULT_ENV, { providerKey, credential }, Date.now() + 60_000)).providerKey!;
    await expect(storeCopy(TEST_VAULT_ENV, { providerKey: copy, credential }, Date.now() + 60_000)).rejects.toThrow(/never copied again/u);
  });
});

describe("the key share", () => {
  it("never prints its secret", () => {
    const share = new KeyShare("agw_super_secret_value", { blob: "local1.x", identity: [ACCOUNT, "key_1", "api_key"] });
    expect(JSON.stringify({ share })).not.toContain("agw_super_secret_value");
    expect(String(share)).not.toContain("agw_super_secret_value");
    expect({ ...share }).not.toHaveProperty("secret");
    expect(share.forVault().secret).toBe("agw_super_secret_value");
  });
});

// ---------------------------------------------------------------------------
// Through the gateway, for the test account with split keys on.

const ORIGIN = "https://gateway.test";
const SECRET = "sk-test-split-provider-key";

async function seedSplitConnection(type = "openai"): Promise<{ id: string; slug: string }> {
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `${type}-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, type, "", "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, '-key', NULL, NULL, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, type, slug, type, blob, now, now)
    .run();
  return { id, slug };
}

async function call(path: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
  await response.clone().text();
  await waitOnExecutionContext(ctx);
  return response;
}

function chat(authorization: string, extra: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { authorization, "content-type": "application/json", ...extra },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
  };
}

async function admin(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

let fetchSpy: MockInstance<typeof fetch>;

describe("requests for an account with split keys on", () => {
  beforeAll(async () => {
    // The management code loads slowly on its first request.
    await loadManagement();
    await seedAccount();
    if (!hasSplitKeys(ACCOUNT_ID)) await enableSplitKeys(ACCOUNT_ID);
  }, LOAD_MANAGEMENT_TIMEOUT_MS);

  beforeEach(() => {
    clearCaches();
    forgetOpenedKeys();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => vi.restoreAllMocks());

  async function app(slug: string, operations = ["openai.chat"]) {
    const appId = await seedRoutedApp({ type: "api_key", end_user: { source: "none" } }, { providers: { [slug]: { operations } } });
    return { appId, key: await seedAppKey(appId) };
  }

  it("sends the provider key for a request whose app key has a keyslot", async () => {
    const { slug } = await seedSplitConnection();
    const { appId, key } = await app(slug);
    fetchSpy.mockResolvedValue(Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const response = await call(`/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, chat(`Bearer ${key.key}`));
    expect(response.status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  it("sends nothing for an app key with no keyslot: its account's keys do not open", async () => {
    const { slug } = await seedSplitConnection();
    const { appId, key } = await app(slug);
    await env.DB.prepare("DELETE FROM key_slot WHERE credential_id = ?").bind(key.id).run();
    clearCaches();
    const response = await call(`/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, chat(`Bearer ${key.key}`));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "provider_unavailable" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe("the app's share at /auth/token (phase 3)", () => {
    async function attestApp() {
      const { slug } = await seedSplitConnection();
      const appId = await seedRoutedApp(attestAuthentication({ verify_on: "token_exchange" }), { providers: { [slug]: { operations: ["openai.chat"] } } });
      return { slug, appId, install: await registerTestInstall(appId) };
    }

    /** One exchange, as the install sends it, with this share (or none). */
    async function exchange(install: TestInstall, keyShare: string | undefined): Promise<Response> {
      const challengeResponse = await call(`/v2/apps/${install.appId}/auth/challenge`, { method: "POST" });
      const { challenge } = (await challengeResponse.json()) as { challenge: string };
      install.counter += 1;
      const assertion = await testAssertion({
        privateKey: install.privateKey,
        counter: install.counter,
        clientDataHash: await sha256(assertionClientData(install.appId, challenge, install.keyId)),
      });
      return call(`/v2/apps/${install.appId}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key_id: install.keyId, challenge, assertion: assertion.toString("base64"), ...(keyShare === undefined ? {} : { publishable_key: keyShare }) }),
      });
    }

    const tokenOf = async (response: Response) => ((await response.json()) as { access_token: string }).access_token;
    const ask = (appId: string, slug: string, token: string) =>
      call(`/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, chat(`Bearer ${token}`, { "x-app-version": "1.0" }));
    const answered = () =>
      fetchSpy.mockImplementation(async () => Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));

    it("seals an install's share into its token, and the token's requests open the account's keys", async () => {
      const { slug, appId, install } = await attestApp();
      const { id, share } = await addIosShare(ACCOUNT_ID, appId);
      const exchanged = await exchange(install, share);
      expect(exchanged.status).toBe(200);
      answered();
      const response = await ask(appId, slug, await tokenOf(exchanged));
      expect(response.status).toBe(200);
      expect(new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
      // The share's last use is recorded for the console.
      const row = await env.DB.prepare("SELECT last_used_at FROM app_key_share WHERE id = ?").bind(id).first<{ last_used_at: number | null }>();
      expect(row?.last_used_at).toEqual(expect.any(Number));
    });

    it("refuses a missing, wrong, malformed or other app's share with 401 at the exchange, before any call", async () => {
      const { appId, install } = await attestApp();
      const { share } = await addIosShare(ACCOUNT_ID, appId);
      const other = await attestApp();
      const { share: othersShare } = await addIosShare(ACCOUNT_ID, other.appId);
      const [id] = share.split(".");
      for (const sent of [undefined, `${id}.${"x".repeat(43)}`, "not-a-share", othersShare]) {
        const response = await exchange(install, sent);
        expect(response.status, String(sent)).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "auth_required" } });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      // The right one still works.
      expect((await exchange(install, share)).status).toBe(200);
    });

    it("sends nothing for a token with no share, as one minted before phase 3", async () => {
      const { slug, appId, install } = await attestApp();
      const { token } = await issueGatewayToken(env.JWT_SECRET, { appId, userId: install.userId, authMethod: "attest", installId: install.keyId });
      const response = await ask(appId, slug, token);
      expect(response.status).toBe(502);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refuses a revoked share at the exchange at once; its tokens stop once the short cache runs out", async () => {
      const { slug, appId, install } = await attestApp();
      const { id, share } = await addIosShare(ACCOUNT_ID, appId);
      const token = await tokenOf(await exchange(install, share));
      answered();
      expect((await ask(appId, slug, token)).status).toBe(200);
      await env.DB.batch([
        env.DB.prepare("UPDATE app_key_share SET status = 'revoked' WHERE id = ?").bind(id),
        env.DB.prepare("DELETE FROM key_slot WHERE credential_kind = 'ios_share' AND credential_id = ?").bind(id),
      ]);
      expect((await exchange(install, share)).status).toBe(401);
      // Not instantly for a token already issued: until its isolate's cache entry runs out.
      expect((await ask(appId, slug, token)).status).toBe(200);
      clearCaches();
      forgetOpenedKeys();
      const refused = await ask(appId, slug, token);
      expect(refused.status).toBe(401);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("deletes an app's shares and their keyslots with the app", async () => {
      const management = await seedManagementKey();
      const { appId } = await attestApp();
      const { id } = await addIosShare(ACCOUNT_ID, appId);
      expect((await admin(management, "DELETE", `/v2/admin/apps/${appId}?confirm=${appId}`)).status).toBe(200);
      const left = await env.DB.prepare(
        "SELECT (SELECT COUNT(*) FROM app_key_share WHERE id = ?1) + (SELECT COUNT(*) FROM key_slot WHERE credential_id = ?1) AS n",
      )
        .bind(id)
        .first<{ n: number }>();
      expect(left?.n).toBe(0);
    });
  });

  it("seals a key saved through the API to the account's root", async () => {
    const management = await seedManagementKey();
    const created = await admin(management, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug: `openai-${crypto.randomUUID().slice(0, 6)}`, secret: SECRET });
    expect(created.status).toBe(201);
    const id = created.body.provider.id as string;
    const row = await env.DB.prepare("SELECT secret_blob FROM provider_connection WHERE id = ?").bind(id).first<{ secret_blob: string }>();
    expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", [ACCOUNT_ID, id, "openai", "", "", ""], row!.secret_blob))).toBe(true);
    // And an app key of the account opens it.
    const { appId, key } = await app(created.body.provider.slug as string);
    fetchSpy.mockResolvedValue(Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    expect((await call(`/v2/apps/${appId}/proxy/${created.body.provider.slug}/v1/chat/completions`, chat(`Bearer ${key.key}`))).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  it("deletes a key's keyslot when the key is revoked, and every keyslot of a deleted app", async () => {
    const management = await seedManagementKey();
    const { slug } = await seedSplitConnection();
    const { appId, key } = await app(slug);
    const other = await seedAppKey(appId);
    const slots = async () =>
      (await env.DB.prepare("SELECT credential_id FROM key_slot WHERE credential_id IN (?, ?) ORDER BY credential_id").bind(key.id, other.id).all()).results.length;
    expect(await slots()).toBe(2);
    expect((await admin(management, "POST", `/v2/admin/apps/${appId}/keys/${key.id}/revoke`)).status).toBe(200);
    expect(await slots()).toBe(1);
    expect((await admin(management, "DELETE", `/v2/admin/apps/${appId}?confirm=${appId}`)).status).toBe(200);
    expect(await slots()).toBe(0);
  });

  it("needs the key again to move a stored key back to the provider's own address", async () => {
    const management = await seedManagementKey();
    const created = await admin(management, "POST", "/v2/admin/providers", {
      type: "openai",
      name: "OpenAI",
      slug: `openai-${crypto.randomUUID().slice(0, 6)}`,
      secret: SECRET,
      baseUrl: "https://llm.example.com/v1",
    });
    expect(created.status).toBe(201);
    const { id, revision } = created.body.provider;
    expect(await admin(management, "PUT", `/v2/admin/providers/${id}`, { revision, baseUrl: null })).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect(await admin(management, "PUT", `/v2/admin/providers/${id}`, { revision, baseUrl: null, secret: SECRET })).toMatchObject({ status: 200 });
  });

  it("keeps a copy of a fal job's key on its check row, which opens with no credential", async () => {
    const { slug, id } = await seedSplitConnection("fal");
    const { appId, key } = await app(slug, ["fal.queue"]);
    fetchSpy.mockResolvedValue(
      Response.json({
        request_id: "req-1",
        status: "IN_QUEUE",
        status_url: "https://queue.fal.run/fal-ai/flux/requests/req-1/status",
        response_url: "https://queue.fal.run/fal-ai/flux/requests/req-1",
      }),
    );
    const response = await call(`/v2/apps/${appId}/proxy/${slug}/queue/fal-ai/flux/dev`, {
      method: "POST",
      headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a cat" }),
    });
    expect(response.status).toBe(200);
    const { results } = await ledger().prepare("SELECT detail_json FROM open_work WHERE app_id = ? AND kind = 'job_check'").bind(appId).all<{ detail_json: string }>();
    expect(results).toHaveLength(1);
    const copy = (JSON.parse(results[0]!.detail_json) as { keyCopies: { providerKey: { blob: string; identity: string[] } } }).keyCopies.providerKey;
    expect(copy.identity.slice(0, 6)).toEqual([ACCOUNT_ID, id, "fal", "", "", ""]);
    const expiresAt = Number(copy.identity[6]);
    expect(expiresAt).toBeGreaterThan(Date.now() + 60 * 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + MAX_STORED_COPY_MS);
    forgetOpenedKeys();
    await expect(keyForRequest(TEST_VAULT_ENV, "storedProviderKey", copy.identity, copy.blob)).resolves.toBe(SECRET);

    // The sweep checks the job with that copy: no app request brings a credential then.
    fetchSpy.mockReset();
    fetchSpy.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith("/status")
        ? Response.json({ status: "COMPLETED" })
        : Response.json({ images: [{}] }, { headers: { "x-fal-billable-units": "1" } }),
    );
    await runSweep(env, ledger(), { now: Date.now() + 10 * 60_000 });
    expect(fetchSpy).toHaveBeenCalled();
    for (const [, init] of fetchSpy.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe(`Key ${SECRET}`);
    const { results: kinds } = await ledger().prepare("SELECT kind FROM charge WHERE app_id = ? ORDER BY kind").bind(appId).all<{ kind: string }>();
    expect(kinds.map((row) => row.kind)).toEqual(["correction", "estimate"]);
  });

  it("ends a job's check, keeping the estimate, when its key copy could not be made", async () => {
    const { slug } = await seedSplitConnection("fal");
    const { appId, key } = await app(slug, ["fal.queue"]);
    fetchSpy.mockResolvedValue(Response.json({ request_id: "req-2", status: "IN_QUEUE" }));
    const response = await call(`/v2/apps/${appId}/proxy/${slug}/queue/fal-ai/flux/dev`, {
      method: "POST",
      headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "a dog" }),
    });
    expect(response.status).toBe(200);
    const row = await ledger().prepare("SELECT id, detail_json FROM open_work WHERE app_id = ? AND kind = 'job_check'").bind(appId).first<{ id: string; detail_json: string }>();
    const detail = { ...(JSON.parse(row!.detail_json) as Record<string, unknown>), keyCopies: "missing" };
    await ledger().prepare("UPDATE open_work SET detail_json = ? WHERE id = ?").bind(JSON.stringify(detail), row!.id).run();
    fetchSpy.mockReset();
    await runSweep(env, ledger(), { now: Date.now() + 10 * 60_000 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await ledger().prepare("SELECT id FROM open_work WHERE id = ?").bind(row!.id).first()).toBeNull();
    const { results: kinds } = await ledger().prepare("SELECT kind FROM charge WHERE app_id = ?").bind(appId).all<{ kind: string }>();
    expect(kinds.map((one) => one.kind)).toEqual(["estimate"]);
  });
});

describe("key copies go with their check (Sol round 1)", () => {
  const COPY = { providerKey: { blob: "local1.1.x.y", identity: [ACCOUNT_ID, "conn", "fal", "", "", ""] } };

  async function row(id: string, keyCopies: unknown, dueAt: number): Promise<void> {
    await ledger()
      .prepare(
        `INSERT INTO open_work (id, kind, account_id, app_id, owner_type, owner_id, charge_id, detail_json, due_at, tries, created_at)
         VALUES (?, 'job_check', ?, 'app_copies', 'job', ?, NULL, ?, ?, 0, 0)`,
      )
      .bind(id, ACCOUNT_ID, id, JSON.stringify({ jobId: `signed_${id}`, maxTries: 1, keyCopies }), dueAt)
      .run();
  }

  async function detail(id: string): Promise<Record<string, unknown> | null> {
    const found = await ledger().prepare("SELECT detail_json FROM open_work WHERE id = ?").bind(id).first<{ detail_json: string }>();
    return found === null ? null : (JSON.parse(found.detail_json) as Record<string, unknown>);
  }

  beforeAll(() => seedAccount());

  it("removes a check's copies when it gives up, keeping the rest for the console", async () => {
    const id = `job:give_up_${crypto.randomUUID().slice(0, 6)}`;
    const until = String(Date.now() + 60 * 60_000);
    await row(id, { providerKey: { ...COPY.providerKey, identity: [...COPY.providerKey.identity, until] } }, 0);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handlers = { ...OPEN_WORK_HANDLERS, job_check: async () => ({ done: false as const, reason: "not done" }) };
    await runSweep(env, ledger(), { now: Date.now(), handlers });
    const gaveUp = await ledger().prepare("SELECT gave_up_at FROM open_work WHERE id = ?").bind(id).first<{ gave_up_at: number | null }>();
    expect(gaveUp?.gave_up_at).not.toBeNull();
    expect(await detail(id)).toEqual({ jobId: `signed_${id}`, maxTries: 1, keyCopies: "removed" });
    vi.restoreAllMocks();
  });

  it("removes copies past their expiry on every sweep, even on a row not yet due, and leaves the rest", async () => {
    const expired = `job:expired_${crypto.randomUUID().slice(0, 6)}`;
    const current = `job:current_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const later = now + 60 * 60_000;
    await row(expired, { providerKey: { ...COPY.providerKey, identity: [...COPY.providerKey.identity, String(now - 1)] } }, later);
    await row(current, { providerKey: { ...COPY.providerKey, identity: [...COPY.providerKey.identity, String(later)] } }, later);
    await runSweep(env, ledger(), { now });
    expect((await detail(expired))?.keyCopies).toBe("removed");
    expect((await detail(expired))?.jobId).toBe(`signed_${expired}`);
    expect((await detail(current))?.keyCopies).toMatchObject({ providerKey: { blob: COPY.providerKey.blob } });
  });
});
