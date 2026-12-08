/**
 * Split keys in the tests (plan step 8j). Turning them on through the API
 * goes through a move first (phase 4, `split-keys-modes.test.ts`); the other
 * tests make a split-key account here at once, as Finish leaves one: a root
 * key, its public key and signing key in D1, a keyslot with its root-made
 * tag for each app key, and provider keys sealed to the root.
 *
 * The files that touch provider keys run twice: once as they are, and once
 * in the `v2-split-keys` project (`vitest.config.ts`), where the test
 * account has split keys on, every seeded app key has a keyslot, and every
 * App Attest app gets an iOS share that its installs send at `/auth/token`
 * and their tokens carry (phase 3).
 */
import { env } from "cloudflare:workers";
import { additionalData, seal, sealAs, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, newRoot, sealRootToCredential } from "../vault/src/split.js";
import { rootSigningKey, signingPublicKey, tagCredential } from "../vault/src/tag.js";
import type { SecretIdentity } from "../src/vault/secrets.ts";
import { KeyShare } from "../src/vault/key-share.ts";
import type { KeySlotCredentialKind } from "../src/db/schema.ts";
import { TEST_VAULT_ENV } from "./local-vault.ts";
import { newPasskey } from "./split-keys-browser.ts";

/** Whether this run is the split-key one: the test account has split keys on. */
export const splitKeysOn = (env as unknown as { TEST_SPLIT_KEYS?: string }).TEST_SPLIT_KEYS === "1";

/**
 * An app create's body as the console sends it in the split-key run, asking
 * for no first key, which the server never makes with split keys on (phase
 * 2). The run with split keys off sends the body as it is.
 */
export function asConsoleCreate<T>(body: T): T {
  return splitKeysOn && typeof body === "object" && body !== null ? { ...body, without_first_key: true } : body;
}

const roots = new Map<string, { readonly privateKey: Uint8Array; readonly publicKey: string }>();

/** Turns split keys on for an account: a new root, and its public key in D1. Returns the public key. */
export async function enableSplitKeys(accountId: string): Promise<string> {
  const root = await newRoot();
  roots.set(accountId, root);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO account_key_root(account_id, public_key, signing_public_key, mode, migration_json, created_at, updated_at) VALUES (?, ?, ?, 'on', NULL, ?, ?)",
  )
    .bind(accountId, root.publicKey, await signingPublicKey(root.privateKey), now, now)
    .run();
  return root.publicKey;
}

/**
 * The account's root, as a browser holds it once a passkey unlocked it, for
 * the test that plays the browser's part (`./split-keys-browser.ts`) before
 * it has a passkey of its own.
 */
export function rootOf(accountId: string): Uint8Array {
  const root = roots.get(accountId);
  if (root === undefined) throw new Error(`split keys are not on for ${accountId}`);
  return root.privateKey;
}

/** Whether a test made this account a split-key one. */
export function hasSplitKeys(accountId: string): boolean {
  return roots.has(accountId);
}

/** A credential's root-made tag, as the browser signs it with the account's root (phase 5). */
export async function tagOf(accountId: string, credentialId: string, kind: KeySlotCredentialKind, publicKey: string, appId: string | null = null): Promise<string> {
  return tagCredential((await rootSigningKey(rootOf(accountId))).privateKey, accountId, credentialId, kind, publicKey, appId);
}

/**
 * A credential's keyslot, sealed: the root sealed to the credential's public
 * key, inside the KEK, with its tag when its app is known (an app key's or
 * share's tag names its app).
 */
async function makeKeySlot(
  accountId: string,
  credentialId: string,
  secret: string,
  kind: KeySlotCredentialKind = "api_key",
  appId: string | null = null,
): Promise<{ readonly blob: string; readonly publicKey: string; readonly tag: string | null }> {
  const root = roots.get(accountId);
  if (root === undefined) throw new Error(`split keys are not on for ${accountId}`);
  const identity = [accountId, credentialId, kind];
  const publicKey = await credentialPublicKey(secret);
  const inner = await sealRootToCredential(root.privateKey, publicKey, additionalData(secretContext("keySlot", identity)));
  const tag = kind !== "passkey" && appId === null ? null : await tagOf(accountId, credentialId, kind, publicKey, appId);
  return { blob: await sealAs(TEST_VAULT_ENV, "keySlot", identity, inner), publicKey, tag };
}

/**
 * A keyslot for an app key of a split-key account, stored, as the browser
 * will make it (phase 2).
 */
export async function addKeySlot(accountId: string, credentialId: string, secret: string): Promise<void> {
  const app = await env.DB.prepare("SELECT app_id FROM app_key WHERE id = ?").bind(credentialId).first<{ app_id: string }>();
  const { blob, publicKey, tag } = await makeKeySlot(accountId, credentialId, secret, "api_key", app?.app_id ?? null);
  await env.DB.prepare(
    "INSERT OR REPLACE INTO key_slot(id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at) VALUES (?, ?, 'api_key', ?, ?, ?, ?, ?)",
  )
    .bind(`slot_${credentialId}`, accountId, credentialId, publicKey, blob, tag, Date.now())
    .run();
}

/**
 * An iOS share for an App Attest app of a split-key account, stored as the
 * browser will make one (phase 2): its row, and its keyslot. Returns the
 * share, which only the app holds. It keeps the old `shr_` prefix on purpose:
 * keys made before publishable keys were named `pub_` must keep working, and
 * the suites that use this check that. Keys the console makes now are `pub_`.
 */
export async function addIosShare(accountId: string, appId: string, name = "test share"): Promise<{ readonly id: string; readonly share: string }> {
  const id = `shr_${Array.from(crypto.getRandomValues(new Uint8Array(20)), (byte) => "0123456789abcdefghijklmnopqrstuvwxyz"[byte % 36]).join("")}`;
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const share = `${id}.${secret}`;
  const { blob, publicKey, tag } = await makeKeySlot(accountId, id, share, "ios_share", appId);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO app_key_share(id, app_id, name, status, created_at) VALUES (?, ?, ?, 'active', ?)").bind(id, appId, name, now),
    env.DB.prepare(
      "INSERT INTO key_slot(id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at) VALUES (?, ?, 'ios_share', ?, ?, ?, ?, ?)",
    ).bind(`slot_${id}`, accountId, id, publicKey, blob, tag, now),
  ]);
  return { id, share };
}

const appShares = new Map<string, Promise<string | null>>();

/**
 * The iOS share an App Attest app's installs send in the split-key run: one
 * per app, made on first use. Null when the app's account has split keys off.
 */
export function shareForApp(appId: string): Promise<string | null> {
  if (!appShares.has(appId)) {
    appShares.set(
      appId,
      (async () => {
        const owner = await env.DB.prepare("SELECT account_id FROM app WHERE id = ?").bind(appId).first<{ account_id: string }>();
        if (owner === null || !roots.has(owner.account_id)) return null;
        return (await addIosShare(owner.account_id, appId)).share;
      })(),
    );
  }
  return appShares.get(appId)!;
}

/**
 * A provider key or Cloudflare token sealed the way saving it seals it: to
 * the account's root as well when split keys are on there.
 */
export function sealForTest<K extends "providerKey" | "cloudflareGatewayToken">(
  kind: K,
  identity: SecretIdentity<K>,
  plaintext: string,
): Promise<string> {
  return seal(TEST_VAULT_ENV, kind, [...identity], plaintext, roots.get(identity[0])?.publicKey);
}

const shares = new Map<string, Promise<KeyShare>>();

/** Forgets every root and share, for a test file that starts on empty storage (`./apply-migrations.ts`). */
export function forgetSplitKeys(): void {
  roots.clear();
  appShares.clear();
  shares.clear();
}

/**
 * A share that opens the account's keys, for tests that build a call by hand
 * rather than send a request: null when split keys are off there.
 */
export function testShare(accountId: string): Promise<KeyShare | null> {
  if (!roots.has(accountId)) return Promise.resolve(null);
  if (!shares.has(accountId)) {
    const secret = "agw_test_hand_built_call";
    shares.set(
      accountId,
      makeKeySlot(accountId, "key_hand_built", secret).then(({ blob }) => new KeyShare(secret, { blob, identity: [accountId, "key_hand_built", "api_key"] })),
    );
  }
  return shares.get(accountId)!;
}

/**
 * A passkey of a split-key account, stored as turning split keys on will add
 * the first one (phase 4): its row, and its keyslot inside the KEK. Returns
 * its id, WebAuthn credential id and PRF output, which only the passkey gives.
 */
export async function addPasskey(accountId: string, name = "Test passkey"): Promise<{ readonly id: string; readonly credentialId: string; readonly prf: Uint8Array }> {
  const { prf, body } = await newPasskey(rootOf(accountId), accountId, name);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO account_passkey(id, account_id, credential_id, name, created_at) VALUES (?, ?, ?, ?, ?)").bind(body.id, accountId, body.credential_id, name, now),
    env.DB.prepare(
      "INSERT INTO key_slot(id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at) VALUES (?, ?, 'passkey', ?, ?, ?, ?, ?)",
    ).bind(
      `slot_${body.id}`,
      accountId,
      body.id,
      body.public_key,
      await sealAs(TEST_VAULT_ENV, "keySlot", [accountId, body.id, "passkey"], body.sealed_root),
      await tagOf(accountId, body.id, "passkey", body.public_key),
      now,
    ),
  ]);
  return { id: body.id, credentialId: body.credential_id, prf };
}
