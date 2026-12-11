/**
 * Split keys in the browser (plan step 8j): a passkey unlocks the account's
 * root here, and app keys are made here with it, so the server never sees the
 * root or a new credential.
 *
 * What only this page holds, in memory:
 * - a passkey's PRF output and the key pair made from it;
 * - the account's root, for one action, then wiped;
 * - a new app key, until the person has copied it.
 *
 * Wiping is best effort: JavaScript can't wipe every copy (the vault's HPKE
 * code copies its inputs, and the browser keeps its own), so it only shortens
 * how long a value stays in this page's memory.
 *
 * None of them is logged, stored, put in a URL or sent anywhere. The server
 * gets public keys, a key's hash and prefix, keyslots (the root sealed to a
 * credential's public key) and root-made tags: signatures, made with the
 * signing key the root gives, over what each keyslot is for. A new root made
 * to rotate the old one is held the same way, for that one action.
 *
 * The crypto is the vault's own code (`@vault`, plain WebCrypto), so a keyslot
 * made here opens in the vault exactly as one the vault made, and the other
 * way round. Only the passkey's key pair and opening its keyslot are written
 * here, because the vault never does either.
 */
import type { OperationRequest, OperationResponse } from "@contracts/catalog";
import { expand, extract, openBase, publicKeyOf } from "@vault/hpke.js";
import { additionalData, secretContext } from "@vault/seal.js";
import { credentialPublicKey, fromBase64Url, newRoot, sealRootToCredential, toBase64Url } from "@vault/split.js";
import { rootSigningKey, signRotation, tagCredential, tagMatches } from "@vault/tag.js";
import { call } from "./api";

export type SplitKeys = OperationResponse<"getSplitKeys">;
export type SplitKeyCredential = OperationResponse<"listSplitKeyCredentials">["credentials"][number];
export type SplitKeyMode = SplitKeys["mode"];
type SlotKind = "api_key" | "ios_share" | "passkey";

/** Whether new credentials are made in this browser: while the account prepares for split keys, and once they are on. */
export const splitKeysActive = (split: SplitKeys | undefined): split is SplitKeys =>
  split?.mode === "migrating" || split?.mode === "on";

/**
 * Whether the account has split keys on by default and has not set them up
 * yet: its first app key sets them up, with a new passkey, in the
 * same dialog.
 */
export const firstPasskeyNeeded = (split: SplitKeys | undefined): split is SplitKeys => split?.mode === "off" && split.on_by_default === true;

/** Whether app keys are made in this browser: split keys on or preparing, or on by default. */
export const keysInBrowser = (split: SplitKeys | undefined): split is SplitKeys => splitKeysActive(split) || firstPasskeyNeeded(split);

/**
 * Whether the account is offered the move to split keys ("Migrate to V2"): it
 * existed before they were on by default, and nobody turned them off.
 */
export const offeredMigration = (split: SplitKeys | undefined): boolean =>
  split?.mode === "migrating" || (split?.mode === "off" && split.on_by_default !== true && split.turned_off_at === undefined);

/** A problem this file explains in plain words. Its message never holds a secret. */
export class SplitKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SplitKeyError";
  }
}

export const UNSUPPORTED_BROWSER =
  "This browser can't use split keys. They need a browser and a passkey that support the passkey PRF feature. Use a current version of Chrome, Edge, Safari or Firefox, with a passkey saved in iCloud Keychain, Google Password Manager or a security key that supports it.";

/**
 * Password managers that make passkeys themselves, by the AAGUID each one puts
 * in the passkeys it makes (from the community list, passkeydeveloper/
 * passkey-authenticator-aaguids). Used only to name the one that made a
 * passkey without PRF, so the person knows where to look.
 */
const PASSKEY_MANAGERS: Record<string, string> = {
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "b84e4048-15dc-4dd0-8640-f4f60813c8af": "NordPass",
  "0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6": "Keeper",
  "f3809540-7f14-49c1-a8b3-8f813b225541": "Enpass",
  "50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
  "b78a0a55-6ef8-d246-a042-ba0f6d55050c": "LastPass",
  "53414d53-554e-4700-0000-000000000000": "Samsung Pass",
  "fdb141b2-5d84-443e-8a35-4698c205a502": "KeePassXC",
  "eaecdef2-1c31-5634-8639-f1cbd9c00a08": "KeePassDX",
  "d3452668-01fd-4c12-926c-83a4204853aa": "Microsoft Password Manager",
};

export type PasskeyPlatform = "apple" | "android" | "chromeos" | "other";

/** The system this browser runs on, as far as it says: only to suggest where to save a passkey. */
function currentPlatform(): PasskeyPlatform {
  const agent = navigator as Navigator & { userAgentData?: { platform?: string } };
  const name = `${agent.userAgentData?.platform ?? ""} ${navigator.userAgent}`;
  if (/Mac|iPhone|iPad|iOS/u.test(name)) return "apple";
  if (/Android/u.test(name)) return "android";
  if (/CrOS|Chrome OS/u.test(name)) return "chromeos";
  return "other";
}

/**
 * Where to save a passkey that works with split keys, on this system: those
 * known to support PRF. Elsewhere (Windows, Linux), Google Password Manager
 * comes with Chrome, and a security key works everywhere.
 */
function saveElsewhere(platform: PasskeyPlatform): string {
  switch (platform) {
    case "apple":
      return "Try again, and save the passkey in iCloud Keychain (the Passwords app) or on a security key instead.";
    case "android":
    case "chromeos":
      return "Try again, and save the passkey in Google Password Manager or on a security key instead.";
    default:
      return "Try again in Chrome, and save the passkey in Google Password Manager, or use a security key instead.";
  }
}

/** How a person confirms a passkey on this system: what they will see in the prompt. */
export function passkeyConfirmation(platform: PasskeyPlatform = currentPlatform()): string {
  switch (platform) {
    case "apple":
      return "Use Face ID, Touch ID or a security key.";
    case "android":
      return "Use your fingerprint, face or screen lock, or a security key.";
    case "chromeos":
      return "Use your screen lock or a security key.";
    default:
      return "Use a passkey in Google Password Manager, in Chrome, or a security key.";
  }
}

/** A new passkey came back without PRF: it was made, but where it was saved can't take part. */
export function passkeyWithoutPrf(manager: string | null, platform: PasskeyPlatform = currentPlatform()): string {
  const instead = saveElsewhere(platform);
  return manager === null
    ? `Your passkey was made, but the place it was saved doesn't support the passkey PRF feature that split keys need. Some password managers don't support it yet. ${instead} You can delete the passkey that was just saved.`
    : `Your passkey was made in ${manager}, but ${manager} doesn't support the passkey PRF feature that split keys need. ${instead} If ${manager} opens, choose its option to use another device. You can delete the passkey ${manager} just saved.`;
}

/** A passkey that was asked for gave no PRF output: most often a password manager answered in place of the right one. */
export const PASSKEY_USED_WITHOUT_PRF =
  "This passkey can't be used for split keys. If a password manager opened, choose its option to use another device, and pick the passkey you made for split keys.";

const encoder = new TextEncoder();
/** What the vault and the server name these values with (`v2/vault/src/split.js`, the catalog). */
const PASSKEY_INFO = "agw passkey key v2";
const KEYSLOT_INFO = "agw split key v2 keyslot";
const SPLIT_PREFIX = "agwsplit2.";
const ROOT_BYTES = 32;

/**
 * Loads ML-KEM-768 and ML-DSA-44 for the vault's code (`./post-quantum.ts`)
 * once, the first time split keys seal, open or sign anything here. Never
 * before a passkey prompt: the prompt must stay inside the click.
 */
let postQuantum: Promise<unknown> | null = null;
function postQuantumReady(): Promise<unknown> {
  postQuantum ??= import("./post-quantum").catch((error: unknown) => {
    postQuantum = null;
    throw new SplitKeyError(`The split keys code could not be loaded. Check your connection and try again. (${error instanceof Error ? error.name : "error"})`);
  });
  return postQuantum;
}

/** A keyslot's additional data, built by the vault's own code: the account, the credential and its kind. */
function slotData(accountId: string, credentialId: string, kind: SlotKind): Uint8Array {
  return additionalData(secretContext("keySlot", [accountId, credentialId, kind]));
}

// ---------------------------------------------------------------------------
// Passkeys (WebAuthn with the PRF extension)

const RP_NAME = "App AI Gateway";

/** What a passkey prompt needs from the account's split-key state: the PRF salt, and the domain passkeys belong to. */
export type PasskeyScope = Pick<SplitKeys, "prf_salt" | "passkey_domain">;

/**
 * The domain passkeys belong to (their relying party id), when the deployment
 * names one and this page is on it or under it. Otherwise undefined, and the
 * browser uses this page's host name, as it would refuse a domain this page is
 * not under.
 */
export function passkeyRpId(scope: PasskeyScope, hostname: string = window.location.hostname): string | undefined {
  const domain = scope.passkey_domain;
  if (domain === undefined) return undefined;
  return hostname === domain || hostname.endsWith(`.${domain}`) ? domain : undefined;
}
const PROMPT_TIMEOUT_MS = 120_000;

/**
 * Whether this browser can take part at all: WebAuthn, and X25519 in
 * WebCrypto. Whether the passkey itself gives a PRF output shows only once it
 * is asked, so that is checked there too. There is no fallback.
 */
export async function browserSupportsSplitKeys(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) return false;
  // Fetched now, so it is here by the time a passkey has answered.
  void postQuantumReady().catch(() => undefined);
  try {
    await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  } catch {
    return false;
  }
  if ("getClientCapabilities" in PublicKeyCredential) {
    try {
      const capabilities = await PublicKeyCredential.getClientCapabilities();
      if (capabilities["extension:prf"] === false) return false;
    } catch {
      // Unknown: the prompt tells.
    }
  }
  return true;
}

/** A WebAuthn refusal in plain words. */
function promptProblem(error: unknown): Error {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") return new SplitKeyError("The passkey prompt was closed or timed out. Nothing was changed.");
  if (name === "NotSupportedError") return new SplitKeyError(UNSUPPORTED_BROWSER);
  if (name === "SecurityError") return new SplitKeyError("The browser refused to use a passkey on this address.");
  return new SplitKeyError("The passkey could not be used. Nothing was changed.");
}

type PrfOutputs = AuthenticationExtensionsPRFOutputs | undefined;

/** The PRF output, copied out, with the browser's own copy wiped. One shorter than 32 bytes is refused. */
function prfOutput(outputs: PrfOutputs): Uint8Array | null {
  const first = outputs?.results?.first;
  if (first === undefined) return null;
  const view = first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  const copy = Uint8Array.from(view);
  view.fill(0);
  if (copy.length < 32) {
    copy.fill(0);
    throw new SplitKeyError(UNSUPPORTED_BROWSER);
  }
  return copy;
}

/** Refuses at once, before any await, a browser with no passkeys at all. */
function requirePasskeys(): void {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) throw new SplitKeyError(UNSUPPORTED_BROWSER);
}

function prfInput(salt: string): AuthenticationExtensionsClientInputs {
  return { prf: { eval: { first: fromBase64Url(salt) } } };
}

/**
 * The password manager that made a new passkey, from the AAGUID in its
 * authenticator data, or null when it is not one we know (or the browser hid it).
 */
function passkeyManager(credential: PublicKeyCredential): string | null {
  try {
    const data = new Uint8Array((credential.response as AuthenticatorAttestationResponse).getAuthenticatorData());
    // rpIdHash (32), flags (1), counter (4), then the AAGUID (16) when the "attested credential data" flag is set.
    if (data.length < 53 || (data[32]! & 0x40) === 0) return null;
    const hex = Array.from(data.subarray(37, 53), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const aaguid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    return PASSKEY_MANAGERS[aaguid] ?? null;
  } catch {
    return null;
  }
}

function asPasskey(credential: Credential | null): PublicKeyCredential {
  if (credential === null || credential.type !== "public-key") throw new SplitKeyError("The browser did not return a passkey. Nothing was changed.");
  return credential as PublicKeyCredential;
}

/**
 * Makes a new passkey with the PRF extension, for turning split keys on.
 * `prf` is null when the authenticator gives its output only when the passkey
 * is used, not when it is made: then {@link evaluatePasskey} asks once more.
 */
export async function createPasskey(scope: PasskeyScope, person: { name: string; displayName: string }): Promise<{ credentialId: string; prf: Uint8Array | null }> {
  requirePasskeys();
  const rpId = passkeyRpId(scope);
  let credential: PublicKeyCredential;
  try {
    credential = asPasskey(
      await navigator.credentials.create({
        publicKey: {
          rp: { name: RP_NAME, ...(rpId === undefined ? {} : { id: rpId }) },
          // Random, so a new passkey never replaces another one on the authenticator.
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: person.name, displayName: person.displayName },
          // The server never checks passkey signatures: a wrong passkey simply can't open its keyslot.
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -257 },
          ],
          // Always with user verification: an authenticator gives another PRF output without it.
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
          attestation: "none",
          timeout: PROMPT_TIMEOUT_MS,
          extensions: prfInput(scope.prf_salt),
        },
      }),
    );
  } catch (error) {
    throw error instanceof SplitKeyError ? error : promptProblem(error);
  }
  const outputs = credential.getClientExtensionResults().prf;
  const prf = prfOutput(outputs);
  if (prf === null && outputs?.enabled !== true) throw new SplitKeyError(passkeyWithoutPrf(passkeyManager(credential)));
  return { credentialId: toBase64Url(new Uint8Array(credential.rawId)), prf };
}

/** Asks for one of these passkeys, and gives the PRF output for the account's salt. */
export async function evaluatePasskey(scope: PasskeyScope, credentialIds: readonly string[]): Promise<{ credentialId: string; prf: Uint8Array }> {
  requirePasskeys();
  const rpId = passkeyRpId(scope);
  let credential: PublicKeyCredential;
  try {
    credential = asPasskey(
      await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          ...(rpId === undefined ? {} : { rpId }),
          allowCredentials: credentialIds.map((id) => ({ type: "public-key", id: fromBase64Url(id) })),
          userVerification: "required",
          timeout: PROMPT_TIMEOUT_MS,
          extensions: prfInput(scope.prf_salt),
        },
      }),
    );
  } catch (error) {
    throw error instanceof SplitKeyError ? error : promptProblem(error);
  }
  const prf = prfOutput(credential.getClientExtensionResults().prf);
  if (prf === null) throw new SplitKeyError(PASSKEY_USED_WITHOUT_PRF);
  return { credentialId: toBase64Url(new Uint8Array(credential.rawId)), prf };
}

// ---------------------------------------------------------------------------
// Keys

/**
 * A passkey's X-Wing key pair from its PRF output, as the catalog describes
 * (`turnOnSplitKeys`): HKDF-SHA256 gives the 32-byte private key. A browser
 * without X25519 in WebCrypto gets the plain message, not WebCrypto's own
 * error.
 */
async function passkeyKeyPair(prf: Uint8Array) {
  await postQuantumReady();
  try {
    const prk = await extract(new Uint8Array(0), prf);
    const privateKey = await expand(prk, encoder.encode(PASSKEY_INFO), 32);
    prk.fill(0);
    try {
      return { privateKey, publicKey: await publicKeyOf(privateKey) };
    } catch (error) {
      privateKey.fill(0);
      throw error;
    }
  } catch (error) {
    if (error instanceof Error && error.name === "NotSupportedError") throw new SplitKeyError(UNSUPPORTED_BROWSER);
    throw error;
  }
}

/** The public key turning split keys on sends. The private key is wiped at once. */
export async function passkeyPublicKey(prf: Uint8Array): Promise<string> {
  const pair = await passkeyKeyPair(prf);
  pair.privateKey.fill(0);
  return toBase64Url(pair.publicKey);
}

/** The root a passkey's keyslot holds (`unlockPasskey`), opened with the passkey's PRF output. */
export async function openPasskeySlot(prf: Uint8Array, sealedRoot: string, accountId: string, passkeyId: string): Promise<Uint8Array> {
  const { privateKey } = await passkeyKeyPair(prf);
  try {
    return await openWithPasskeyKey(privateKey, sealedRoot, accountId, passkeyId);
  } finally {
    privateKey.fill(0);
  }
}

/** The same, with the passkey's private key already made from its PRF output. */
async function openWithPasskeyKey(privateKey: Uint8Array, sealedRoot: string, accountId: string, passkeyId: string): Promise<Uint8Array> {
  const parts = sealedRoot.startsWith(SPLIT_PREFIX) ? sealedRoot.slice(SPLIT_PREFIX.length).split(".") : [];
  let root: Uint8Array | null = null;
  try {
    if (parts.length !== 2) throw new Error("not a keyslot");
    root = await openBase({
      privateKey,
      enc: fromBase64Url(parts[0]!),
      info: encoder.encode(KEYSLOT_INFO),
      aad: slotData(accountId, passkeyId, "passkey"),
      ciphertext: fromBase64Url(parts[1]!),
    });
    if (root.length !== ROOT_BYTES) throw new Error("not a root");
    return root;
  } catch {
    root?.fill(0);
    throw new SplitKeyError("This passkey did not unlock your keys. Use the passkey that turned split keys on.");
  }
}

/**
 * Refuses a root that is not the account's (#280): a keyslot changed in the
 * stored data could hold another root, and anything sealed with it would
 * belong to whoever changed it. `root_public_key` is stored next to the
 * keyslot, so this catches a changed keyslot on its own, not someone who can
 * change both; phase 5's root-made tag is the real anchor.
 */
export async function checkRoot(root: Uint8Array, rootPublicKey: string | null): Promise<void> {
  await postQuantumReady();
  if (rootPublicKey !== null && toBase64Url(await publicKeyOf(root)) === rootPublicKey) return;
  throw new SplitKeyError(
    "Your passkey opened a root that is not your account's, so it was not used and nothing was made. The gateway's stored data may have been changed. Don't make new keys until this is checked.",
  );
}

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Random letters, every one as likely as the next, as the server makes them. */
function randomString(length: number, alphabet: string): string {
  const limit = 256 - (256 % alphabet.length);
  let result = "";
  while (result.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
      if (byte < limit && result.length < length) result += alphabet[byte % alphabet.length]!;
    }
  }
  return result;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A credential's root-made tag (`@vault/tag.js`): proof that someone who held
 * the root made its keyslot, which the server checks before storing it, and
 * a rotation checks before it re-seals to it. An app key's names its app.
 */
async function tagWith(root: Uint8Array, accountId: string, credentialId: string, kind: SlotKind, publicKey: string, appId: string | null): Promise<string> {
  return tagCredential((await rootSigningKey(root)).privateKey, accountId, credentialId, kind, publicKey, appId);
}

/** A new app key of an app, and what `addSealedAppKey` is sent for it. The key itself stays here. */
export async function newAppKey(root: Uint8Array, accountId: string, rootPublicKey: string, appId: string, name: string) {
  await postQuantumReady();
  const key = `sec_${randomString(48, BASE62)}`;
  const id = `key_${randomString(20, BASE36)}`;
  const publicKey = await credentialPublicKey(key);
  const body: OperationRequest<"addSealedAppKey"> = {
    id,
    name,
    key_hash: await sha256Hex(key),
    key_prefix: key.slice(0, 12),
    public_key: publicKey,
    sealed_root: await sealRootToCredential(root, publicKey, slotData(accountId, id, "api_key")),
    root_public_key: rootPublicKey,
    tag: await tagWith(root, accountId, id, "api_key", publicKey, appId),
  };
  return { key, body };
}

/**
 * A new publishable key of an iOS app, and what `addSealedAppKey` is sent for it. The
 * key itself stays here. The vault calls it an iOS share (kind `ios_share`).
 */
export async function newIosAppKey(root: Uint8Array, accountId: string, rootPublicKey: string, appId: string, name: string) {
  await postQuantumReady();
  const id = `pub_${randomString(20, BASE36)}`;
  const key = `${id}.${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const publicKey = await credentialPublicKey(key);
  const body: OperationRequest<"addSealedAppKey"> = {
    id,
    name,
    public_key: publicKey,
    sealed_root: await sealRootToCredential(root, publicKey, slotData(accountId, id, "ios_share")),
    root_public_key: rootPublicKey,
    tag: await tagWith(root, accountId, id, "ios_share", publicKey, appId),
  };
  return { key, body };
}

/**
 * What `addPasskey` is sent for a passkey made in this browser: the root
 * sealed to its public key, and its tag. Only its public key is needed here,
 * so its PRF output was wiped as soon as that was made.
 */
export async function newPasskeySlot(
  root: Uint8Array,
  accountId: string,
  rootPublicKey: string,
  passkey: { credentialId: string; name: string; publicKey: string },
): Promise<OperationRequest<"addPasskey">> {
  await postQuantumReady();
  const id = `psk_${randomString(20, BASE36)}`;
  return {
    id,
    credential_id: passkey.credentialId,
    name: passkey.name,
    public_key: passkey.publicKey,
    sealed_root: await sealRootToCredential(root, passkey.publicKey, slotData(accountId, id, "passkey")),
    tag: await tagWith(root, accountId, id, "passkey", passkey.publicKey, null),
    root_public_key: rootPublicKey,
  };
}

// ---------------------------------------------------------------------------
// Rotating the root

/** A rotation as this browser built it: the request, and the credentials it keeps and leaves out. */
export interface RotationPlan {
  body: OperationRequest<"rotateSplitKeyRoot">;
  kept: SplitKeyCredential[];
  dropped: SplitKeyCredential[];
}

/**
 * Builds a root rotation (`rotateSplitKeyRoot`) with the root this browser
 * unlocked, from the credentials as just read:
 *
 * 1. each credential's tag is checked with the signing key derived here from
 *    the unlocked root, never the stored signing key, so a credential planted
 *    in the stored data is left out;
 * 2. a new root is made here, and sealed to every credential that passed,
 *    with a new tag from the new root;
 * 3. the request is signed with the old root.
 *
 * The new root is wiped (best effort) before this returns: what it returns
 * holds only public keys, keyslots and signatures. At least one passkey must
 * pass, or nothing could unlock the new root.
 */
export async function planRotation(root: Uint8Array, accountId: string, rootPublicKey: string, credentials: readonly SplitKeyCredential[]): Promise<RotationPlan> {
  await postQuantumReady();
  const signing = await rootSigningKey(root);
  const kept: SplitKeyCredential[] = [];
  const dropped: SplitKeyCredential[] = [];
  for (const credential of credentials) {
    const valid = await tagMatches(signing.publicKey, credential.tag, accountId, credential.id, credential.kind, credential.public_key, credential.app_id);
    (valid ? kept : dropped).push(credential);
  }
  if (!kept.some((credential) => credential.kind === "passkey")) {
    throw new SplitKeyError("None of your passkeys checks out with your root, so a new root could not be unlocked. Nothing was changed.");
  }
  const next = await newRoot();
  try {
    const nextSigning = await rootSigningKey(next.privateKey);
    const keyslots = [];
    for (const credential of kept) {
      keyslots.push({
        kind: credential.kind,
        id: credential.id,
        sealed_root: await sealRootToCredential(next.privateKey, credential.public_key, slotData(accountId, credential.id, credential.kind)),
        tag: await tagWith(next.privateKey, accountId, credential.id, credential.kind, credential.public_key, credential.app_id),
      });
    }
    const signature = await signRotation(signing.privateKey, {
      accountId,
      rootPublicKey,
      newRootPublicKey: next.publicKey,
      newSigningPublicKey: nextSigning.publicKey,
    });
    return {
      body: {
        root_public_key: rootPublicKey,
        new_root_public_key: next.publicKey,
        new_signing_public_key: nextSigning.publicKey,
        signature,
        keyslots,
        dropped: dropped.map((credential) => ({ kind: credential.kind, id: credential.id, app_id: credential.app_id, public_key: credential.public_key })),
        remove_provider_keys: true,
      },
      kept,
      dropped,
    };
  } finally {
    next.privateKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Setting split keys up at the first key

/**
 * A passkey just made whose authenticator gives its PRF output only when it
 * is used: the person confirms with it in a second click, which sets split
 * keys up with it ({@link FirstPasskey}`.confirm`).
 */
export class PasskeyToConfirm extends SplitKeyError {
  constructor(readonly credentialId: string) {
    super("The passkey was made. Confirm with it to go on.");
    this.name = "PasskeyToConfirm";
  }
}

/** What setting split keys up needs: who the passkey is for, and a passkey made in an earlier click, if any. */
export interface FirstPasskey {
  person: { name: string; displayName: string };
  /** The credential id of a {@link PasskeyToConfirm}. */
  confirm: string | null;
}

/**
 * For an account with split keys on by default that has not set them up:
 * makes its first passkey, prepares with it and turns split keys on at once,
 * then unlocks the new root with the same passkey and gives it to `make`, as
 * {@link withUnlockedRoot} does. One passkey prompt, or two when the
 * authenticator gives its PRF output only on use ({@link PasskeyToConfirm}).
 *
 * Such an account has no app key made by the gateway, so turning on revokes
 * nothing. If it somehow has one, nothing is revoked: the account stays
 * preparing, and the person replaces it on the setup page.
 */
async function withFirstPasskey<T>(split: SplitKeys, first: FirstPasskey, make: (root: Uint8Array, rootPublicKey: string) => Promise<T>): Promise<T> {
  let credentialId: string;
  let prf: Uint8Array;
  if (first.confirm !== null) {
    ({ credentialId, prf } = await evaluatePasskey(split, [first.confirm]));
  } else {
    const made = await createPasskey(split, first.person);
    if (made.prf === null) throw new PasskeyToConfirm(made.credentialId);
    ({ credentialId, prf } = { credentialId: made.credentialId, prf: made.prf });
  }
  let pair: Awaited<ReturnType<typeof passkeyKeyPair>>;
  try {
    pair = await passkeyKeyPair(prf);
  } finally {
    prf.fill(0);
  }
  let root: Uint8Array | null = null;
  try {
    const prepared = await call("turnOnSplitKeys", {
      body: { passkey: { credential_id: credentialId, name: "Passkey", public_key: toBase64Url(pair.publicKey) } },
    });
    if ((prepared.migration?.unenrolled_api_keys.length ?? 0) > 0) {
      throw new SplitKeyError("Some apps still have keys made before split keys. Nothing was revoked: replace those keys on the Migrate to split keys page, then try again.");
    }
    await call("finishSplitKeys", { body: { unenrolled_api_keys: [] } });
    const passkey = prepared.passkeys.find((entry) => entry.credential_id === credentialId);
    if (passkey === undefined) throw new SplitKeyError("Split keys changed meanwhile, so nothing was made. Reload the page.");
    const [unlocked, current] = await Promise.all([call("unlockPasskey", { params: { passkey: passkey.id } }), call("getSplitKeys")]);
    if (current.mode !== "on") throw new SplitKeyError("Split keys changed meanwhile, so nothing was made. Reload the page.");
    root = await openWithPasskeyKey(pair.privateKey, unlocked.sealed_root, split.account_id, passkey.id);
    pair.privateKey.fill(0);
    await checkRoot(root, current.root_public_key);
    return await make(root, current.root_public_key!);
  } finally {
    pair.privateKey.fill(0);
    root?.fill(0);
  }
}

/**
 * The root for one action: unlocked with a passkey, or, for an account with
 * split keys on by default that has not set them up yet, made with its first
 * passkey ({@link withFirstPasskey}). `first` is needed only then.
 */
export function withRoot<T>(split: SplitKeys, make: (root: Uint8Array, rootPublicKey: string) => Promise<T>, first: FirstPasskey | null): Promise<T> {
  if (firstPasskeyNeeded(split)) {
    if (first === null) throw new SplitKeyError("Split keys are not set up yet. Reload the page.");
    return withFirstPasskey(split, first, make);
  }
  return withUnlockedRoot(split, make);
}

// ---------------------------------------------------------------------------
// Unlocking, for one action

/**
 * Unlocks the account's root with one of its passkeys, and gives it to
 * `make`, which seals what the action needs with it, here and with no
 * request. The root is wiped (best effort) as soon as `make` ends, so it is
 * not held while anything is sent: the caller sends what `make` returned.
 *
 * The passkey prompt is the first thing that happens, so it stays inside the
 * click that asked for it. The PRF output is wiped once the passkey's key is
 * made from it. The state is read again after the prompt: it must still have
 * split keys on or preparing, and the root is checked against its
 * `root_public_key` before `make` sees it.
 */
export async function withUnlockedRoot<T, Read = undefined>(
  split: SplitKeys,
  make: (root: Uint8Array, rootPublicKey: string, read: Read) => Promise<T>,
  options: {
    /** Only once split keys are on, as rotating needs. */
    onlyOn?: boolean;
    /** Another read, made right after the prompt beside the state's, whose answer `make` gets. */
    alsoRead?: () => Promise<Read>;
  } = {},
): Promise<T> {
  if (!splitKeysActive(split) || split.passkeys.length === 0) {
    throw new SplitKeyError("Split keys are off for this account, so there is nothing to unlock. Reload the page.");
  }
  const { credentialId, prf } = await evaluatePasskey(
    split,
    split.passkeys.map((passkey) => passkey.credential_id),
  );
  let privateKey: Uint8Array;
  try {
    privateKey = (await passkeyKeyPair(prf)).privateKey;
  } finally {
    prf.fill(0);
  }
  let root: Uint8Array | null = null;
  try {
    const passkey = split.passkeys.find((entry) => entry.credential_id === credentialId);
    if (passkey === undefined) throw new SplitKeyError("That passkey is not one of this account's. Use the passkey that turned split keys on.");
    const [unlocked, current, read] = await Promise.all([
      call("unlockPasskey", { params: { passkey: passkey.id } }),
      call("getSplitKeys"),
      options.alsoRead === undefined ? (undefined as Read) : options.alsoRead(),
    ]);
    if (!splitKeysActive(current)) throw new SplitKeyError("Split keys were turned off meanwhile, so nothing was made. Reload the page.");
    if (options.onlyOn === true && current.mode !== "on") throw new SplitKeyError("Split keys are not on now, so nothing was changed. Reload the page.");
    root = await openWithPasskeyKey(privateKey, unlocked.sealed_root, split.account_id, passkey.id);
    privateKey.fill(0);
    await checkRoot(root, current.root_public_key);
    return await make(root, current.root_public_key!, read);
  } finally {
    privateKey.fill(0);
    root?.fill(0);
  }
}
