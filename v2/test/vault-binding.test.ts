/**
 * The gateway's one interface to the vault (`src/vault/client.ts`), run both
 * through the real `VAULT` service binding (the vault Worker as it is
 * uploaded, `vitest.config.ts`) and as a local call (`test/local-vault.ts`):
 * the two must behave the same.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayError } from "../src/core/errors.ts";
import { setVaultForTests, vault, vaultAnswer, type VaultClient } from "../src/vault/client.ts";
import { localVault, TEST_VAULT_ENV } from "./local-vault.ts";
import { additionalData, sealAs, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, newRoot, openChallengeWithRoot, sealRootToCredential } from "../vault/src/split.js";
import { challengeData } from "../vault/src/keys.js";

const KEY = "sk-test-binding-key-9876";
const BASE = "https://llm.example.com/proxy/";
const IDENTITY: [string, string, string, string, string, string] = ["acct_bind", "conn_bind", "openai", BASE, "", ""];

/** The binding's client: the test default (the local call) put aside for it. */
function bound(): VaultClient {
  setVaultForTests(null);
  try {
    return vault(env);
  } finally {
    setVaultForTests(localVault);
  }
}

afterEach(() => vi.restoreAllMocks());

describe.each([
  ["through the binding", bound],
  ["as a local call", () => localVault(env)],
])("the vault %s", (_name, client) => {
  it("reports its own settings as ok", async () => {
    expect(await client().status()).toBe("ok");
  });

  it("says only whether an app's share is the one its keyslot was made for (split keys, phase 3)", async () => {
    const share = "shr_abcdefghij0123456789.the-share-secret-0123456789abcdef";
    const publicKey = await credentialPublicKey(share);
    expect(await client().credentialMatches(share, publicKey)).toBe(true);
    expect(await client().credentialMatches(`${share}x`, publicKey)).toBe(false);
    expect(await client().credentialMatches(share, "not-a-key")).toBe(false);
    expect(await client().credentialMatches("", publicKey)).toBe(false);
  });

  it("seals a keyslot the browser made, and gives back only a passkey's (split keys, phase 2)", async () => {
    const vaultClient = client();
    const root = await newRoot();
    const sealedFor = async (identity: [string, string, string]) =>
      sealRootToCredential(root.privateKey, await credentialPublicKey(`secret of ${identity[1]}`), additionalData(secretContext("keySlot", identity)));
    const passkey: [string, string, string] = ["acct_bind", "psk_bind", "passkey"];
    const inner = await sealedFor(passkey);
    const blob = await vaultClient.sealKeySlot(passkey, inner);
    expect(blob.startsWith("local1.")).toBe(true);
    expect(await vaultClient.openPasskeySlot(passkey, blob)).toBe(inner);
    // Bound to its passkey: it does not open as another one's.
    await expect(vaultClient.openPasskeySlot(["acct_bind", "psk_other", "passkey"], blob)).rejects.toThrow();
    // An app key's keyslot never leaves the vault this way.
    const appKey: [string, string, string] = ["acct_bind", "key_bind", "api_key"];
    const appKeyBlob = await vaultClient.sealKeySlot(appKey, await sealedFor(appKey));
    await expect(vaultClient.openPasskeySlot(appKey, appKeyBlob)).rejects.toThrow("only a passkey's keyslot");
    // Only a sealed root of the right size, and only for a credential kind.
    await expect(vaultClient.sealKeySlot(passkey, `${inner}A`)).rejects.toThrow("not a keyslot");
    await expect(vaultClient.sealKeySlot(passkey, "agwsplit1.AAAA.AAAA")).rejects.toThrow("not a keyslot");
    await expect(vaultClient.sealKeySlot(["acct_bind", "x_bind", "session"], inner)).rejects.toThrow("not a keyslot identity");

  });

  it("seals a root challenge that only the root opens, bound to its account, id and purpose, and gives back only its answer's hash (split keys, phase 2)", async () => {
    const root = await newRoot();
    const { sealed, answerHash } = await client().sealChallenge("acct_bind", "chl_bind", "add_passkey", root.publicKey);
    const answer = await openChallengeWithRoot(root.privateKey, challengeData("acct_bind", "chl_bind", "add_passkey"), sealed);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(answer)));
    expect(answerHash).toBe(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    for (const [account, id, purpose] of [["acct_other", "chl_bind", "add_passkey"], ["acct_bind", "chl_other", "add_passkey"], ["acct_bind", "chl_bind", "remove_passkey"]] as const) {
      await expect(openChallengeWithRoot(root.privateKey, challengeData(account, id, purpose), sealed)).rejects.toThrow();
    }
    await expect(openChallengeWithRoot((await newRoot()).privateKey, challengeData("acct_bind", "chl_bind", "add_passkey"), sealed)).rejects.toThrow();
    await expect(client().sealChallenge("acct_bind", "chl_bind", "unlock" as never, root.publicKey)).rejects.toThrow("invalid challenge purpose");
  });

  it("with split keys, seals to the root, sends only with the app's credential, and copies for later work (plan step 8j)", async () => {
    const vaultClient = client();
    const root = await newRoot();
    const secret = "agw_binding_app_key";
    const slotIdentity = ["acct_bind", "key_bind", "api_key"];
    const inner = await sealRootToCredential(root.privateKey, await credentialPublicKey(secret), additionalData(secretContext("keySlot", slotIdentity)));
    const slot = await sealAs(TEST_VAULT_ENV, "keySlot", slotIdentity, inner);
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY, root.publicKey);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      Response.json({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) }),
    );
    const send = (credential?: { secret: string; slot: string; slotIdentity: string[] }, key = { blob, identity: IDENTITY as readonly string[] }) =>
      vaultClient.call({
        url: `${BASE}v1/chat/completions`,
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: "{}",
        credentials: { providerKey: { ...key, header: "authorization", format: "Bearer {key}" } as never, ...(credential === undefined ? {} : { credential }) },
      });
    await expect(send()).rejects.toBeInstanceOf(GatewayError);
    const credential = { secret, slot, slotIdentity };
    const seen = (await (await send(credential)).json()) as { headers: Record<string, string> };
    expect(seen.headers.authorization).toBe(`Bearer ${KEY}`);
    // A copy for work with no app request opens with no credential, at the same address only.
    const copies = await vaultClient.storeCopy({ providerKey: { blob, identity: IDENTITY }, credential }, Date.now() + 60_000);
    const copied = (await (await send(undefined, copies.providerKey!)).json()) as { headers: Record<string, string> };
    expect(copied.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("seals, sends with the key, and passes the answer back without the key header", async () => {
    const vaultClient = client();
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY);
    expect(blob).toMatch(/^local1\./u);
    // The local call sends from this Worker; the binding's vault answers with its echo stand-in.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      return Response.json({ url: String(input), headers: Object.fromEntries(headers) }, { headers: { authorization: headers.get("authorization") ?? "" } });
    });
    const response = await vaultClient.call({
      url: `${BASE}v1/chat/completions`,
      method: "POST",
      headers: new Headers({ "content-type": "application/json" }),
      body: "{}",
      credentials: { providerKey: { blob, identity: IDENTITY, header: "authorization", format: "Bearer {key}" } },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("authorization")).toBeNull();
    const seen = (await response.json()) as { url: string; headers: Record<string, string> };
    expect(seen.url).toBe(`${BASE}v1/chat/completions`);
    expect(seen.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen.headers["x-agw-vault"]).toBeUndefined();
  });

  it("refuses a call to another address as a 502 provider_unavailable", async () => {
    const vaultClient = client();
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const call = vaultClient.call({
      url: "https://evil.test/v1",
      method: "POST",
      headers: new Headers(),
      body: "{}",
      credentials: { providerKey: { blob, identity: IDENTITY, header: "authorization", format: "Bearer {key}" } },
    });
    await expect(call).rejects.toBeInstanceOf(GatewayError);
    await expect(call).rejects.toMatchObject({ status: 502, code: "provider_unavailable" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says which texts echo the key, and only yes or no", async () => {
    const vaultClient = client();
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY);
    const credentials = { providerKey: { blob, identity: IDENTITY, header: "authorization", format: "Bearer {key}" } };
    expect(await vaultClient.holds(credentials, [`bad header: Bearer ${KEY}`, "nothing here", ""])).toEqual([true, false, false]);
  });

  it("refuses a built-in key in a header its provider does not take keys in, which an answer could echo", async () => {
    const vaultClient = client();
    const builtIn: [string, string, string, string, string, string] = ["acct_bind", "conn_bind", "fal", "", "", ""];
    const blob = await vaultClient.seal("providerKey", builtIn, KEY);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const call = vaultClient.call({
      url: "https://queue.fal.run/fal-ai/flux/dev",
      method: "POST",
      headers: new Headers(),
      body: "{}",
      credentials: { providerKey: { blob, identity: builtIn, header: "origin", format: "{key}" } },
    });
    await expect(call).rejects.toMatchObject({ status: 502, code: "provider_unavailable" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("seals a key again only for its provider's own address, in the same account, connection and type", async () => {
    const vaultClient = client();
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY);
    const moved = await vaultClient.reseal("providerKey", IDENTITY, ["acct_bind", "conn_bind", "openai", "", "", ""], blob);
    expect(moved).toMatch(/^local1\./u);
    expect(moved).not.toContain(KEY);
    // Whatever the gateway asks, the vault moves a key nowhere else.
    for (const to of [
      ["acct_bind", "conn_bind", "openai", "https://evil.test/", "", ""],
      ["acct_other", "conn_bind", "openai", "", "", ""],
      ["acct_bind", "conn_other", "openai", "", "", ""],
      ["acct_bind", "conn_bind", "anthropic", "", "", ""],
    ] as [string, string, string, string, string, string][]) {
      await expect(vaultClient.reseal("providerKey", IDENTITY, to, blob), to.join("|")).rejects.toThrow();
    }
  });

  it("never passes on a provider's own x-agw-vault headers, so a provider cannot fake a vault refusal", async () => {
    const vaultClient = client();
    const blob = await vaultClient.seal("providerKey", IDENTITY, KEY);
    // The local call sends from this Worker; the binding's vault reaches its own stand-in with the same answer.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { headers: { "x-agw-vault-error": "destination_refused", "x-agw-vault": "{}" } }));
    const response = await vaultClient.call({
      url: `${BASE}reserved`,
      method: "POST",
      headers: new Headers(),
      body: "{}",
      credentials: { providerKey: { blob, identity: IDENTITY, header: "authorization", format: "Bearer {key}" } },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-agw-vault-error")).toBeNull();
    expect(response.headers.get("x-agw-vault")).toBeNull();
  });
});

describe("a vault refusal", () => {
  it("is logged by its code only when it is one the vault uses", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refusal = (code: string) => new Response(null, { status: 502, headers: { "x-agw-vault-error": code } });
    expect(() => vaultAnswer(refusal("destination_refused"))).toThrow(GatewayError);
    expect(() => vaultAnswer(refusal("<script>anything-a-provider-says"))).toThrow(GatewayError);
    const lines = logged.mock.calls.map(([line]) => String(line));
    expect(lines.some((line) => line.includes('"vault":"destination_refused"'))).toBe(true);
    expect(lines.some((line) => line.includes("anything-a-provider-says"))).toBe(false);
    expect(lines.some((line) => line.includes('"vault":"unknown"'))).toBe(true);
  });
});
