/**
 * The browser's split-key crypto against the vault's own entrypoints, both
 * ways (plan step 8j): a passkey keyslot the vault seals opens here, and an
 * app key or iOS share made here opens a provider key in the vault. And a
 * keyslot holding another root is refused before anything is made with it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SealedAppKeyCreateRequestSchema, KeyShareCreateRequestSchema } from "@contracts/split-keys";
import { keyForRequest, openPasskeySlot as vaultOpenPasskeySlot, sealKeySlot } from "@vault/keys.js";
import { newAccountRoot } from "@vault/move.js";
import { additionalData, seal, secretContext } from "@vault/seal.js";
import { credentialMatches, newRoot, sealRootToCredential } from "@vault/split.js";
import { fakePasskeys } from "@/test/passkeys";
import {
  checkRoot,
  newAppKey,
  newShare,
  openPasskeySlot,
  passkeyPublicKey,
  withUnlockedRoot,
  type SplitKeys,
} from "./split-keys";

/** A local vault with a key made for this file only. */
const VAULT_ENV = {
  SECRET_VAULT_MODE: "local",
  SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION: "1",
  SECRET_VAULT_LOCAL_KEK_V1: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
};
const ACCOUNT = "acct_split_console";
const PASSKEY = "psk_aaaaaaaaaaaaaaaaaaaa";
const PROVIDER_KEY = "sk-console-interop-0123456789";
const SALT = "c2FsdC1mb3ItdGhlLXNwbGl0LWtleXMtdGVzdHMtMDE";

const passkeySlotData = (passkeyId = PASSKEY) => additionalData(secretContext("keySlot", [ACCOUNT, passkeyId, "passkey"]));

/** Turning split keys on, as the vault does it: the root sealed to the passkey's public key. */
async function turnedOn(prf: Uint8Array) {
  const made = await newAccountRoot(VAULT_ENV, ACCOUNT, PASSKEY, await passkeyPublicKey(prf));
  // What `unlockPasskey` answers: the keyslot without its KEK layer.
  const sealedRoot = await vaultOpenPasskeySlot(VAULT_ENV, [ACCOUNT, PASSKEY, "passkey"], made.passkeySlot);
  return { rootPublicKey: made.rootPublicKey, sealedRoot };
}

/** A provider key sealed to the root, as Finish leaves it. */
const providerIdentity = [ACCOUNT, "conn_1", "openai", "", "", ""];
const sealedProviderKey = (rootPublicKey: string) => seal(VAULT_ENV, "providerKey", providerIdentity, PROVIDER_KEY, rootPublicKey);

afterEach(() => vi.unstubAllGlobals());

describe("the vault's keyslots, opened in the browser", () => {
  it("opens the passkey's keyslot the vault sealed at turn-on, and its root is the account's", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const { rootPublicKey, sealedRoot } = await turnedOn(prf);
    const root = await openPasskeySlot(prf, sealedRoot, ACCOUNT, PASSKEY);
    await expect(checkRoot(root, rootPublicKey)).resolves.toBeUndefined();
  });

});

describe("credentials made in the browser, used in the vault", () => {
  async function unlockedRoot() {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const { rootPublicKey, sealedRoot } = await turnedOn(prf);
    return { root: await openPasskeySlot(prf, sealedRoot, ACCOUNT, PASSKEY), rootPublicKey };
  }

  it("makes an app key whose keyslot opens a provider key in the vault, and sends only what the server checks", async () => {
    const { root, rootPublicKey } = await unlockedRoot();
    const { key, body } = await newAppKey(root, ACCOUNT, rootPublicKey, "CI");
    expect(SealedAppKeyCreateRequestSchema.parse(body)).toEqual(body);
    expect(key).toMatch(/^agw_[0-9A-Za-z]{48}$/u);
    expect(JSON.stringify(body)).not.toContain(key.slice(12));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    expect(body.key_hash).toBe(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    expect(await credentialMatches(key, body.public_key)).toBe(true);

    const slotIdentity = [ACCOUNT, body.id, "api_key"];
    const slot = await sealKeySlot(VAULT_ENV, slotIdentity, body.sealed_root);
    const blob = await sealedProviderKey(rootPublicKey);
    await expect(keyForRequest(VAULT_ENV, "providerKey", providerIdentity, blob, { credential: { secret: key, slot, slotIdentity } })).resolves.toBe(PROVIDER_KEY);
    // Bound to its own id and kind: under another it opens nothing.
    const asShare = [ACCOUNT, body.id, "ios_share"];
    await expect(
      keyForRequest(VAULT_ENV, "providerKey", providerIdentity, blob, {
        credential: { secret: key, slot: await sealKeySlot(VAULT_ENV, asShare, body.sealed_root), slotIdentity: asShare },
      }),
    ).rejects.toThrow();
  });

  it("makes an iOS share whose keyslot opens a provider key in the vault", async () => {
    const { root, rootPublicKey } = await unlockedRoot();
    const { share, body } = await newShare(root, ACCOUNT, rootPublicKey, "Release 1.0");
    expect(KeyShareCreateRequestSchema.parse(body)).toEqual(body);
    expect(share).toMatch(new RegExp(`^${body.id}\\.[A-Za-z0-9_-]{43}$`, "u"));
    expect(JSON.stringify(body)).not.toContain(share.slice(body.id.length + 1));
    expect(await credentialMatches(share, body.public_key)).toBe(true);

    const slotIdentity = [ACCOUNT, body.id, "ios_share"];
    const slot = await sealKeySlot(VAULT_ENV, slotIdentity, body.sealed_root);
    await expect(
      keyForRequest(VAULT_ENV, "providerKey", providerIdentity, await sealedProviderKey(rootPublicKey), { credential: { secret: share, slot, slotIdentity } }),
    ).resolves.toBe(PROVIDER_KEY);
  });
});

describe("unlocking for one action", () => {

  /** The account's state and its one passkey, with the vault's keyslot behind the unlock route. */
  async function account(plantedRoot = false) {
    const passkeys = fakePasskeys();
    const credentialId = passkeys.add();
    const prf = await passkeys.prfOf(credentialId, SALT);
    const { rootPublicKey, sealedRoot } = await turnedOn(prf);
    const planted = await newRoot();
    const answer = plantedRoot ? await sealRootToCredential(planted.privateKey, await passkeyPublicKey(prf), passkeySlotData()) : sealedRoot;
    const split: SplitKeys = {
      account_id: ACCOUNT,
      mode: "on",
      root_public_key: rootPublicKey,
      prf_salt: SALT,
      passkeys: [{ id: PASSKEY, name: "Laptop", credential_id: credentialId, created_at: "2026-11-29T00:00:00.000Z" }],
      migration: null,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
      String(input).endsWith("/unlock") ? Response.json({ sealed_root: answer }) : Response.json(split),
    );
    vi.stubGlobal("fetch", fetchMock);
    return { split, passkeys, fetchMock, rootPublicKey };
  }

  it("asks for the passkey first, gives the account's root to the action, and wipes it after", async () => {
    const { split, passkeys, fetchMock, rootPublicKey } = await account();
    let seen: Uint8Array | null = null;
    const result = await withUnlockedRoot(split, async (root, publicKey) => {
      expect(publicKey).toBe(rootPublicKey);
      await expect(checkRoot(root, rootPublicKey)).resolves.toBeUndefined();
      seen = root;
      return "made";
    });
    expect(result).toBe("made");
    expect(passkeys.get.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]!);
    expect(seen!.every((byte) => byte === 0)).toBe(true);
    // The PRF output, the root and the passkey's key never leave the page: nothing is sent but the two reads.
    expect(fetchMock.mock.calls.map(([input, init]) => `${init?.method ?? "GET"} ${String(input)}`).sort()).toEqual([
      "GET /v2/admin/split-keys",
      `POST /v2/admin/split-keys/passkeys/${PASSKEY}/unlock`,
    ]);
    expect(fetchMock.mock.calls.every(([, init]) => init?.body === undefined)).toBe(true);
  });

  it("refuses a keyslot that holds another root, and never runs the action", async () => {
    const { split } = await account(true);
    const action = vi.fn(async () => "made");
    await expect(withUnlockedRoot(split, action)).rejects.toThrow(/not your account's/u);
    expect(action).not.toHaveBeenCalled();
  });

  it("wipes the root when the action fails, and sends nothing when the prompt is closed", async () => {
    const { split, passkeys, fetchMock } = await account();
    let seen: Uint8Array | null = null;
    await expect(
      withUnlockedRoot(split, async (root) => {
        seen = root;
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(seen!.every((byte) => byte === 0)).toBe(true);

    fetchMock.mockClear();
    passkeys.state.refuse = true;
    await expect(withUnlockedRoot(split, async () => "made")).rejects.toThrow(/closed or timed out/u);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says a supported browser is needed when the passkey gives no PRF output", async () => {
    const { split } = await account();
    fakePasskeys({ prf: false }).add(split.passkeys[0]!.credential_id);
    await expect(withUnlockedRoot(split, async () => "made")).rejects.toThrow(/can't use split keys/u);
  });

  it("refuses a PRF output shorter than 32 bytes (Gemini Neon, #282 round 1)", async () => {
    const { split, fetchMock } = await account();
    fakePasskeys({ short: true }).add(split.passkeys[0]!.credential_id);
    await expect(withUnlockedRoot(split, async () => "made")).rejects.toThrow(/can't use split keys/u);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says a supported browser is needed, before any prompt, without passkeys or X25519 (Gemini Neon, #282 round 1)", async () => {
    const { split, passkeys } = await account();
    vi.stubGlobal("PublicKeyCredential", undefined);
    await expect(withUnlockedRoot(split, async () => "made")).rejects.toThrow(/can't use split keys/u);
    expect(passkeys.get).not.toHaveBeenCalled();

    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "importKey").mockImplementation(((format: KeyFormat, key: BufferSource | JsonWebKey, algorithm: AlgorithmIdentifier, ...rest: [boolean, KeyUsage[]]) =>
      (algorithm as { name?: string }).name === "X25519"
        ? Promise.reject(new DOMException("no X25519", "NotSupportedError"))
        : importKey(format as "raw", key as BufferSource, algorithm, ...rest)) as typeof crypto.subtle.importKey);
    await expect(passkeyPublicKey(crypto.getRandomValues(new Uint8Array(32)))).rejects.toThrow(/can't use split keys/u);
  });

  it("refuses when the state read after the prompt has split keys off (Gemini Neon, #282 round 1)", async () => {
    const { split, fetchMock } = await account();
    const unlock = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith("/unlock") ? unlock(input, init) : Response.json({ ...split, mode: "off", root_public_key: null }),
    );
    const action = vi.fn(async () => "made");
    await expect(withUnlockedRoot(split, action)).rejects.toThrow(/turned off meanwhile/u);
    expect(action).not.toHaveBeenCalled();
  });

  it("sends nothing while the action holds the root, and the root is wiped before the caller sends (Sol, #282 round 1)", async () => {
    const { split, fetchMock } = await account();
    let seen: Uint8Array | null = null;
    let sentBefore = -1;
    await withUnlockedRoot(split, async (root) => {
      seen = root;
      sentBefore = fetchMock.mock.calls.length;
      await Promise.resolve();
      return "sealed";
    });
    expect(fetchMock.mock.calls.length).toBe(sentBefore);
    expect(seen!.every((byte) => byte === 0)).toBe(true);
  });
});
