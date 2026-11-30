/**
 * The per-request App Attest proof: where an App Attest application's
 * `verify_on` is `every_request`, every request its gateway token is sent
 * with carries an assertion the install's key signed over that very request.
 *
 * The header is
 *
 *     X-AppAttest-Proof: v1.<timestamp>.<nonce>.<assertion>
 *
 * with the timestamp in decimal unix seconds, the nonce sixteen random bytes
 * and the assertion `DCAppAttestService.generateAssertion`'s CBOR, both
 * base64url without padding. What the device signs is the SHA-256 of the lines
 * {@link requestClientData} joins, so the assertion covers the application,
 * the method, the path and query exactly as sent, the body, the token, and
 * the device's timestamp. A token copied off the wire is worthless without the
 * key, and a proof copied with it is worthless for any other request — and,
 * because the install's limiter refuses a counter it has seen, for the same
 * one again. That counter window is the whole of the replay protection: the
 * timestamp is signed, so it cannot be altered, but it is not compared with
 * the gateway's clock, and a device whose clock is wrong is not refused.
 */

import { and, eq } from "drizzle-orm";
import { MAX_ASSERTION_LENGTH } from "../contracts/auth.ts";
import { GatewayError } from "../core/errors.ts";
import { readOrKnown, STALE_READ_MAX_MS } from "../core/stale-read.ts";
import { ttlCache } from "../core/ttl-cache.ts";
import type { AppRecord, GatewayIdentity } from "../core/types.ts";
import { database } from "../db/index.ts";
import { appAttestKey, type AttestEnvironment } from "../db/schema.ts";

/** The header a proof arrives in, lowercased as `Headers` reads it. */
export const PROOF_HEADER = "x-appattest-proof";

/** The first line of every client data string, which names this format and its version. */
export const REQUEST_PROOF_DOMAIN = "appaigateway-request-v1";

const encoder = new TextEncoder();

export interface ParsedProof {
  timestamp: number;
  /** As received: it is signed as text. */
  timestampText: string;
  nonce: string;
  assertion: string;
}

function malformed(): never {
  throw new GatewayError(403, "attest_failed", "X-AppAttest-Proof is malformed");
}

/** A proof header, or `attest_failed` naming it malformed. Checks shape only. */
export function parseProof(header: string): ParsedProof {
  const parts = header.trim().split(".");
  if (parts.length !== 4) malformed();
  const [version, timestampText, nonce, assertion] = parts as [string, string, string, string];
  if (version !== "v1") malformed();
  if (!/^[0-9]{1,12}$/u.test(timestampText)) malformed();
  // Sixteen bytes are twenty-two base64url characters without padding.
  if (!/^[A-Za-z0-9_-]{22}$/u.test(nonce)) malformed();
  if (assertion.length === 0 || assertion.length > MAX_ASSERTION_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(assertion)) {
    malformed();
  }
  return { timestamp: Number(timestampText), timestampText, nonce, assertion };
}

/** Base64url without padding, the encoding every hash in the client data uses. */
export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  // The view itself, not a copy: a signed body can be 20 MiB. Bodies are read
  // into ordinary ArrayBuffers, never shared ones.
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/**
 * The exact text a device signs for one request: these lines joined by `\n`,
 * with no trailing newline. The Swift package builds the same string; its
 * golden test and this module's pin the bytes on both sides.
 */
export async function requestClientData(input: {
  appId: string;
  method: string;
  /** The URL's path and query exactly as sent, e.g. `/v2/apps/a/proxy/openai/v1/responses?x=1`. */
  pathAndQuery: string;
  body: Uint8Array;
  token: string;
  timestamp: string;
  nonce: string;
}): Promise<string> {
  return [
    REQUEST_PROOF_DOMAIN,
    input.appId,
    input.method.toUpperCase(),
    input.pathAndQuery,
    base64url(await sha256(input.body)),
    base64url(await sha256(encoder.encode(input.token))),
    input.timestamp,
    input.nonce,
  ].join("\n");
}

/**
 * The URL a client signed, for a request the Worker handed on to its own
 * handlers under another path: only `../v1-apps/` does, which answers v1's
 * app paths with v2's routes. Kept by request object, so only code in this
 * Worker can set it, never a client.
 */
const signedUrls = new WeakMap<Request, string>();

/** Names the URL `request`'s proof was signed over, when it is not `request.url`. */
export function signedAs(request: Request, url: string): void {
  signedUrls.set(request, url);
}

/** The URL a request's proof is checked against. */
export function signedUrl(request: Request): string {
  return signedUrls.get(request) ?? request.url;
}

/** One registered key as a proof is checked against it. */
interface RegisteredKey {
  publicKey: string;
  environment: AttestEnvironment;
}

/**
 * Registered keys by `(app, key id)`, as pending reads so concurrent requests
 * of one install share one. A minute is how long a deleted key could still be
 * read here; an environment an application withdraws is checked against the
 * application's own configuration on every request, so it is not.
 */
const keyCache = ttlCache<string, Promise<RegisteredKey | null>>({
  name: "app-attest-key",
  ttlMs: 60_000,
  maxEntries: 50_000,
});

/**
 * The last registered key D1 actually answered, kept past the cache's TTL so a
 * D1 stall can be ridden out with it; see `../core/stale-read`. Only a key that
 * was found: an unknown one is always looked up again.
 */
const lastKnownKey = ttlCache<string, RegisteredKey>({
  name: "app-attest-key-last-known",
  ttlMs: STALE_READ_MAX_MS,
  maxEntries: 50_000,
});

const keyCacheKey = (appId: string, keyId: string): string => JSON.stringify([appId, keyId]);

/** Forgets one key in this isolate, for the registration that just replaced it. */
export function invalidateRegisteredKey(appId: string, keyId: string): void {
  keyCache.delete(keyCacheKey(appId, keyId));
  lastKnownKey.delete(keyCacheKey(appId, keyId));
}

/** Exported for tests; nothing in the Worker calls it but this file. */
export function registeredKey(env: Env, appId: string, keyId: string): Promise<RegisteredKey | null> {
  const cacheKey = keyCacheKey(appId, keyId);
  const known = lastKnownKey.peek(cacheKey);
  const cached = keyCache.get(cacheKey);
  if (cached !== undefined) {
    // A lookup that has answered is the answer; one still in flight is waited
    // for no longer than the request that started it waits.
    if (known === undefined || known.storedAt >= keyCache.peek(cacheKey)!.storedAt) return cached;
    return readOrKnown<RegisteredKey | null>("app_attest_key", known, () => cached);
  }
  return readOrKnown<RegisteredKey | null>("app_attest_key", known, () => {
    const startedAt = Date.now();
    const pending = database(env.DB).query.appAttestKey.findFirst({
      columns: { publicKey: true, environment: true },
      where: and(eq(appAttestKey.appId, appId), eq(appAttestKey.keyId, keyId)),
    }).then((row) => row ?? null);
    keyCache.set(cacheKey, pending, { storedAt: startedAt });
    void pending.then(
      (key) => {
        if (keyCache.peek(cacheKey)?.value !== pending) return;
        // A key D1 no longer has is never brought back by a later stall.
        if (key === null) lastKnownKey.delete(cacheKey);
        else lastKnownKey.set(cacheKey, key, { storedAt: startedAt });
      },
      () => {
        if (keyCache.peek(cacheKey)?.value === pending) keyCache.delete(cacheKey);
      },
    );
    return pending;
  });
}

/**
 * Verifies one request's proof against the install its token names, and
 * answers the assertion's counter for the install's limiter to judge.
 *
 * In the order that costs least for what it refuses: the header's shape, the
 * key and its environment, and only then the signature.
 */
export async function verifyRequestProof(input: {
  env: Env;
  app: AppRecord;
  identity: GatewayIdentity;
  header: string;
  method: string;
  url: string;
  body: Uint8Array;
  token: string;
}): Promise<number> {
  const { app, identity } = input;
  const authentication = app.authentication;
  if (authentication.type !== "apple_app_attest" || identity.authMethod !== "attest") {
    throw new GatewayError(403, "attest_failed", "This application does not sign requests with App Attest");
  }
  const proof = parseProof(input.header);
  const key = await registeredKey(input.env, app.id, identity.installId);
  if (!key) throw new GatewayError(403, "attest_failed", "No matching registered App Attest key");
  // An assertion carries no aaguid, so the environment recorded at
  // registration is the only record of it; withdrawing one stops its keys on
  // their next request.
  if (!authentication.app_attest.environments.includes(key.environment)) {
    throw new GatewayError(403, "attest_failed", "The registered App Attest environment is no longer allowed");
  }
  // The path and query as the runtime's WHATWG parser left them, which is
  // also the form the Swift package normalizes its URL to before signing; the
  // shared fixtures in app-ai-gateway-swift/Tests pin the two together.
  const url = new URL(input.url);
  const clientData = await requestClientData({
    appId: app.id,
    method: input.method,
    pathAndQuery: `${url.pathname}${url.search}`,
    body: input.body,
    token: input.token,
    timestamp: proof.timestampText,
    nonce: proof.nonce,
  });
  const { verifyAppAssertion } = await import("./app-assertion");
  return verifyAppAssertion({
    rpId: `${authentication.app_attest.team_id}.${authentication.app_attest.bundle_id}`,
    assertion: proof.assertion,
    publicKeyPem: key.publicKey,
    clientDataHash: await sha256(encoder.encode(clientData)),
  });
}
