/**
 * The browser's split-key crypto against the vault's own entrypoints, both
 * ways (plan step 8j): a passkey keyslot the vault seals opens here, and an
 * app key made here, for a server app or an iOS app, opens a provider key in the vault. And a
 * keyslot holding another root is refused before anything is made with it.
 * Root-made tags and a root rotation built here are checked by the vault's
 * own code too (phase 5).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PasskeyAddRequestSchema, SealedAppKeyCreateRequestSchema, SplitKeysRotateRequestSchema } from "@contracts/split-keys";
import { keyForRequest, openPasskeySlot as vaultOpenPasskeySlot, rotateKeySlots, sealKeySlot } from "@vault/keys.js";
import { newAccountRoot } from "@vault/move.js";
import { additionalData, seal, sealAs, secretContext } from "@vault/seal.js";
import { credentialMatches, newRoot, sealRootToCredential, toBase64Url } from "@vault/split.js";
import { publicKeyOf } from "@vault/hpke.js";
import { fakePasskeys } from "@/test/passkeys";
import {
  checkRoot,
  createPasskey,
  evaluatePasskey,
  newAppKey,
  newIosAppKey,
  newPasskeySlot,
  openPasskeySlot,
  PASSKEY_USED_WITHOUT_PRF,
  passkeyConfirmation,
  passkeyPublicKey,
  passkeyWithoutPrf,
  passkeyRpId,
  planRotation,
  withUnlockedRoot,
  type SplitKeyCredential,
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
  const passkeyKey = await passkeyPublicKey(prf);
  const made = await newAccountRoot(VAULT_ENV, ACCOUNT, PASSKEY, passkeyKey);
  // What `unlockPasskey` answers: the keyslot without its KEK layer.
  const sealedRoot = await vaultOpenPasskeySlot(VAULT_ENV, [ACCOUNT, PASSKEY, "passkey"], made.passkeySlot);
  return { rootPublicKey: made.rootPublicKey, sealedRoot, signingPublicKey: made.signingPublicKey, passkeyTag: made.passkeyTag, passkeyKey };
}

const APP = "backend-a1b2";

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
    const { rootPublicKey, sealedRoot, signingPublicKey } = await turnedOn(prf);
    return { root: await openPasskeySlot(prf, sealedRoot, ACCOUNT, PASSKEY), rootPublicKey, signingPublicKey };
  }

  it("makes an app key whose keyslot opens a provider key in the vault, and sends only what the server checks", async () => {
    const { root, rootPublicKey, signingPublicKey } = await unlockedRoot();
    const { key, body } = await newAppKey(root, ACCOUNT, rootPublicKey, APP, "CI");
    expect(SealedAppKeyCreateRequestSchema.parse(body)).toEqual(body);
    expect(key).toMatch(/^sec_[0-9A-Za-z]{48}$/u);
    expect(JSON.stringify(body)).not.toContain(key.slice(12));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    expect(body.key_hash).toBe(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    expect(await credentialMatches(key, body.public_key)).toBe(true);

    const slotIdentity = [ACCOUNT, body.id, "api_key"];
    const slot = await sealKeySlot(VAULT_ENV, slotIdentity, body.sealed_root, { publicKey: body.public_key, tag: body.tag, signingPublicKey, appId: APP });
    const blob = await sealedProviderKey(rootPublicKey);
    await expect(keyForRequest(VAULT_ENV, "providerKey", providerIdentity, blob, { credential: { secret: key, slot, slotIdentity } })).resolves.toBe(PROVIDER_KEY);
    // Bound to its own id and kind: under another it opens nothing.
    const asShare = [ACCOUNT, body.id, "ios_share"];
    await expect(
      keyForRequest(VAULT_ENV, "providerKey", providerIdentity, blob, {
        // Sealed with the KEK alone: the vault's tag check would already refuse it.
        credential: { secret: key, slot: await sealAs(VAULT_ENV, "keySlot", asShare, body.sealed_root), slotIdentity: asShare },
      }),
    ).rejects.toThrow();
  });

  it("makes an iOS app's key whose keyslot opens a provider key in the vault", async () => {
    const { root, rootPublicKey, signingPublicKey } = await unlockedRoot();
    const { key: share, body } = await newIosAppKey(root, ACCOUNT, rootPublicKey, APP, "Release 1.0");
    expect(SealedAppKeyCreateRequestSchema.parse(body)).toEqual(body);
    expect(body).not.toHaveProperty("key_hash");
    expect(share).toMatch(new RegExp(`^${body.id}\\.[A-Za-z0-9_-]{43}$`, "u"));
    expect(JSON.stringify(body)).not.toContain(share.slice(body.id.length + 1));
    expect(await credentialMatches(share, body.public_key)).toBe(true);

    const slotIdentity = [ACCOUNT, body.id, "ios_share"];
    const slot = await sealKeySlot(VAULT_ENV, slotIdentity, body.sealed_root, { publicKey: body.public_key, tag: body.tag, signingPublicKey, appId: APP });
    await expect(
      keyForRequest(VAULT_ENV, "providerKey", providerIdentity, await sealedProviderKey(rootPublicKey), { credential: { secret: share, slot, slotIdentity } }),
    ).resolves.toBe(PROVIDER_KEY);
  });
});

describe("root-made tags, checked by the vault", () => {
  it("tags a server app's key and an iOS app's key with their app, as the vault checks before it stores a keyslot", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const { rootPublicKey, sealedRoot, signingPublicKey } = await turnedOn(prf);
    const root = await openPasskeySlot(prf, sealedRoot, ACCOUNT, PASSKEY);
    const key = await newAppKey(root, ACCOUNT, rootPublicKey, APP, "CI");
    const share = await newIosAppKey(root, ACCOUNT, rootPublicKey, APP, "Release 1.0");
    for (const [kind, body] of [
      ["api_key", key.body],
      ["ios_share", share.body],
    ] as const) {
      const tagged = { publicKey: body.public_key, tag: body.tag, signingPublicKey, appId: APP };
      await expect(sealKeySlot(VAULT_ENV, [ACCOUNT, body.id, kind], body.sealed_root, tagged)).resolves.toMatch(/^local1\./u);
      // Not for another app, another kind, or with another root's signing key.
      await expect(sealKeySlot(VAULT_ENV, [ACCOUNT, body.id, kind], body.sealed_root, { ...tagged, appId: "other-app" })).rejects.toThrow(/tag/u);
      await expect(sealKeySlot(VAULT_ENV, [ACCOUNT, body.id, kind === "api_key" ? "ios_share" : "api_key"], body.sealed_root, tagged)).rejects.toThrow(/tag/u);
      const stranger = await newAccountRoot(VAULT_ENV, ACCOUNT, PASSKEY, await passkeyPublicKey(prf));
      await expect(sealKeySlot(VAULT_ENV, [ACCOUNT, body.id, kind], body.sealed_root, { ...tagged, signingPublicKey: stranger.signingPublicKey })).rejects.toThrow(/tag/u);
    }
  });

  it("adds a passkey whose tag the vault accepts, and whose keyslot opens the same root with the new passkey's PRF output", async () => {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const { rootPublicKey, sealedRoot, signingPublicKey } = await turnedOn(prf);
    const root = await openPasskeySlot(prf, sealedRoot, ACCOUNT, PASSKEY);
    const newPrf = crypto.getRandomValues(new Uint8Array(32));
    const body = await newPasskeySlot(root, ACCOUNT, rootPublicKey, { credentialId: "bmV3LXBhc3NrZXktaWQtMDE", name: "Phone", publicKey: await passkeyPublicKey(newPrf) });
    expect(PasskeyAddRequestSchema.parse(body)).toEqual(body);
    expect(body.root_public_key).toBe(rootPublicKey);
    const slot = await sealKeySlot(VAULT_ENV, [ACCOUNT, body.id, "passkey"], body.sealed_root, { publicKey: body.public_key, tag: body.tag, signingPublicKey });
    const unlocked = await vaultOpenPasskeySlot(VAULT_ENV, [ACCOUNT, body.id, "passkey"], slot);
    await expect(checkRoot(await openPasskeySlot(newPrf, unlocked, ACCOUNT, body.id), rootPublicKey)).resolves.toBeUndefined();
  });
});

describe("rotating the root in the browser, checked by the vault", () => {
  /** An account with a passkey and an app key, both tagged, and a key planted with a tag no root made. */
  async function credentialsOf() {
    const prf = crypto.getRandomValues(new Uint8Array(32));
    const on = await turnedOn(prf);
    const root = await openPasskeySlot(prf, on.sealedRoot, ACCOUNT, PASSKEY);
    const key = await newAppKey(root, ACCOUNT, on.rootPublicKey, APP, "CI");
    const planted = await newAppKey((await newRoot()).privateKey, ACCOUNT, on.rootPublicKey, APP, "Planted");
    const credentials: SplitKeyCredential[] = [
      { kind: "passkey", id: PASSKEY, app_id: null, public_key: on.passkeyKey, tag: on.passkeyTag },
      { kind: "api_key", id: key.body.id, app_id: APP, public_key: key.body.public_key, tag: key.body.tag },
      { kind: "api_key", id: planted.body.id, app_id: APP, public_key: planted.body.public_key, tag: planted.body.tag },
      { kind: "api_key", id: "key_untaggeduntaggedun", app_id: APP, public_key: planted.body.public_key, tag: null },
    ];
    return { prf, on, root, key, credentials };
  }

  it("keeps only credentials whose tag checks out with the unlocked root, and the vault accepts the request it builds", async () => {
    const { prf, on, root, key, credentials } = await credentialsOf();
    const plan = await planRotation(root, ACCOUNT, on.rootPublicKey, credentials);
    expect(SplitKeysRotateRequestSchema.parse(plan.body)).toEqual(plan.body);
    expect(plan.kept.map((credential) => credential.id)).toEqual([PASSKEY, key.body.id]);
    expect(plan.body.dropped).toEqual(credentials.slice(2).map(({ kind, id, app_id, public_key }) => ({ kind, id, app_id, public_key })));
    expect(plan.body.remove_provider_keys).toBe(true);
    expect(plan.body.new_root_public_key).not.toBe(on.rootPublicKey);

    // The vault checks the signature with the stored signing key, each stored tag, and each new tag, then seals.
    const blobs = await rotateKeySlots(
      VAULT_ENV,
      {
        accountId: ACCOUNT,
        rootPublicKey: on.rootPublicKey,
        signingPublicKey: on.signingPublicKey,
        newRootPublicKey: plan.body.new_root_public_key,
        newSigningPublicKey: plan.body.new_signing_public_key,
        signature: plan.body.signature,
      },
      plan.body.keyslots.map((slot) => {
        const stored = plan.kept.find((credential) => credential.id === slot.id)!;
        return { kind: slot.kind, id: slot.id, appId: stored.app_id, publicKey: stored.public_key, storedTag: stored.tag, inner: slot.sealed_root, tag: slot.tag };
      }),
    );
    // The passkey opens the new root; the app key opens a provider key sealed to it.
    const newRootOpened = await openPasskeySlot(prf, await vaultOpenPasskeySlot(VAULT_ENV, [ACCOUNT, PASSKEY, "passkey"], blobs[0]!), ACCOUNT, PASSKEY);
    expect(toBase64Url(await publicKeyOf(newRootOpened))).toBe(plan.body.new_root_public_key);
    const slotIdentity = [ACCOUNT, key.body.id, "api_key"];
    await expect(
      keyForRequest(VAULT_ENV, "providerKey", providerIdentity, await sealedProviderKey(plan.body.new_root_public_key), { credential: { secret: key.key, slot: blobs[1]!, slotIdentity } }),
    ).resolves.toBe(PROVIDER_KEY);
    // The request holds no root.
    expect(JSON.stringify(plan.body)).not.toContain(toBase64Url(root));
    expect(JSON.stringify(plan.body)).not.toContain(toBase64Url(newRootOpened));
  });

  it("is refused by the vault when signed by another root, and refuses to build one that keeps no passkey", async () => {
    const { on, root, credentials } = await credentialsOf();
    const plan = await planRotation(root, ACCOUNT, on.rootPublicKey, credentials);
    const stranger = await newAccountRoot(VAULT_ENV, ACCOUNT, PASSKEY, on.passkeyKey);
    await expect(
      rotateKeySlots(
        VAULT_ENV,
        {
          accountId: ACCOUNT,
          rootPublicKey: on.rootPublicKey,
          signingPublicKey: stranger.signingPublicKey,
          newRootPublicKey: plan.body.new_root_public_key,
          newSigningPublicKey: plan.body.new_signing_public_key,
          signature: plan.body.signature,
        },
        [],
      ),
    ).rejects.toThrow(/signed/u);
    await expect(planRotation(root, ACCOUNT, on.rootPublicKey, credentials.slice(1))).rejects.toThrow(/None of your passkeys/u);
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

  it("says the passkey can't be used when it gives no PRF output", async () => {
    const { split } = await account();
    fakePasskeys({ prf: false }).add(split.passkeys[0]!.credential_id);
    await expect(withUnlockedRoot(split, async () => "made")).rejects.toThrow(PASSKEY_USED_WITHOUT_PRF);
  });

  it("names the password manager that made a passkey without PRF, from its AAGUID, or says it in general", () => {
    expect(passkeyWithoutPrf("Bitwarden")).toMatch(/^Your passkey was made in Bitwarden, but Bitwarden doesn't support the passkey PRF feature that split keys need\./u);
    expect(passkeyWithoutPrf(null)).toMatch(/^Your passkey was made, but the place it was saved doesn't support the passkey PRF feature/u);
  });

  it("says how to confirm a passkey on the system the browser runs on", () => {
    expect(passkeyConfirmation("apple")).toBe("Use Face ID, Touch ID or a security key.");
    expect(passkeyConfirmation("android")).toBe("Use your fingerprint, face or screen lock, or a security key.");
    expect(passkeyConfirmation("other")).toBe("Use a passkey in Google Password Manager, in Chrome, or a security key.");
  });

  it("suggests where to save a passkey instead, for the system the browser runs on", () => {
    expect(passkeyWithoutPrf("Bitwarden", "apple")).toContain("save the passkey in iCloud Keychain (the Passwords app) or on a security key instead.");
    expect(passkeyWithoutPrf("Bitwarden", "android")).toContain("save the passkey in Google Password Manager or on a security key instead.");
    expect(passkeyWithoutPrf(null, "other")).toContain("Try again in Chrome, and save the passkey in Google Password Manager, or use a security key instead.");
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

describe("the domain passkeys belong to", () => {
  it("is the deployment's domain on its host or under it, and the page's own host elsewhere", () => {
    const scope = { prf_salt: SALT, passkey_domain: "example.com" };
    expect(passkeyRpId(scope, "example.com")).toBe("example.com");
    expect(passkeyRpId(scope, "console.next.example.com")).toBe("example.com");
    // A browser refuses a domain the page is not under, so the page's own host is used there.
    expect(passkeyRpId(scope, "gateway.workers.dev")).toBeUndefined();
    expect(passkeyRpId(scope, "badexample.com")).toBeUndefined();
    expect(passkeyRpId({ prf_salt: SALT }, "console.example.com")).toBeUndefined();
  });

  it("goes into every passkey prompt, and is left out without one", async () => {
    const passkeys = fakePasskeys();
    // The tests' page is at localhost.
    const scope = { prf_salt: SALT, passkey_domain: "localhost" };
    const made = await createPasskey(scope, { name: "Ada (Acme)", displayName: "Acme" });
    expect(passkeys.create.mock.calls[0]![0].publicKey!.rp.id).toBe("localhost");
    await evaluatePasskey(scope, [made.credentialId]);
    expect(passkeys.get.mock.calls[0]![0].publicKey!.rpId).toBe("localhost");

    await createPasskey({ prf_salt: SALT }, { name: "Ada (Acme)", displayName: "Acme" });
    expect(passkeys.create.mock.calls[1]![0].publicKey!.rp).toEqual({ name: "App AI Gateway" });
    await evaluatePasskey({ prf_salt: SALT }, [made.credentialId]);
    expect(passkeys.get.mock.calls[1]![0].publicKey!).not.toHaveProperty("rpId");
  });
});
