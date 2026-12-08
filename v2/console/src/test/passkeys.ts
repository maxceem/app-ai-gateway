import { onTestFinished, vi } from "vitest";
import { fromBase64Url, toBase64Url } from "@vault/split.js";

/**
 * A stand-in for the browser's passkeys (WebAuthn with the PRF extension),
 * for the console's split-key tests: no real prompt, and each passkey's PRF
 * output is HMAC-SHA256 of the salt under that passkey's own secret, so it is
 * the same every time for the same passkey and salt, as a real one is.
 *
 * - `prfAtCreate: false` plays an authenticator that gives its output only
 *   when the passkey is used (`enabled: true`, no `results`).
 * - `prf: false` plays one without PRF at all (`enabled: false`).
 * - `short: true` plays one whose PRF output is shorter than 32 bytes.
 * - `aaguid` puts that AAGUID in a new passkey's authenticator data, as a
 *   password manager that makes passkeys does.
 * - `refuse` makes the next prompt fail as a closed one does.
 */
export function fakePasskeys(options: { prfAtCreate?: boolean; prf?: boolean; short?: boolean; aaguid?: string } = {}) {
  const secrets = new Map<string, Uint8Array>();
  const state = { refuse: false, pick: null as string | null };

  async function prfFor(credentialId: string, salt: BufferSource): Promise<ArrayBuffer> {
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(secrets.get(credentialId)!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const output = await crypto.subtle.sign("HMAC", key, salt);
    return options.short ? output.slice(0, 16) : output;
  }

  /** rpIdHash, flags with "attested credential data" set, counter, then the AAGUID. */
  const authenticatorData = () => {
    const data = new Uint8Array(53);
    data[32] = 0x45;
    if (options.aaguid !== undefined) data.set(Uint8Array.from(options.aaguid.replaceAll("-", "").match(/../gu)!, (pair) => parseInt(pair, 16)), 37);
    return data.buffer;
  };

  const answer = (credentialId: string, prf: AuthenticationExtensionsPRFOutputs) => ({
    type: "public-key",
    id: credentialId,
    rawId: fromBase64Url(credentialId).buffer,
    response: { getAuthenticatorData: authenticatorData },
    getClientExtensionResults: () => ({ prf }),
  });

  const create = vi.fn(async (request: CredentialCreationOptions) => {
    if (state.refuse) {
      state.refuse = false;
      throw new DOMException("closed", "NotAllowedError");
    }
    const id = toBase64Url(crypto.getRandomValues(new Uint8Array(20)));
    secrets.set(id, crypto.getRandomValues(new Uint8Array(32)));
    if (options.prf === false) return answer(id, { enabled: false });
    if (options.prfAtCreate === false) return answer(id, { enabled: true });
    return answer(id, { enabled: true, results: { first: await prfFor(id, request.publicKey!.extensions!.prf!.eval!.first) } });
  });

  const get = vi.fn(async (request: CredentialRequestOptions) => {
    if (state.refuse) {
      state.refuse = false;
      throw new DOMException("closed", "NotAllowedError");
    }
    const allowed = (request.publicKey!.allowCredentials ?? []).map((entry) => toBase64Url(new Uint8Array(entry.id as ArrayBuffer)));
    const id = state.pick ?? allowed.find((candidate) => secrets.has(candidate));
    if (id === undefined) throw new DOMException("no passkey", "NotAllowedError");
    if (options.prf === false) return answer(id, {});
    return answer(id, { results: { first: await prfFor(id, request.publicKey!.extensions!.prf!.eval!.first) } });
  });

  const hadCredentials = Object.getOwnPropertyDescriptor(navigator, "credentials");
  Object.defineProperty(navigator, "credentials", { configurable: true, value: { create, get } });
  vi.stubGlobal("PublicKeyCredential", class PublicKeyCredential {});
  onTestFinished(() => {
    if (hadCredentials) Object.defineProperty(navigator, "credentials", hadCredentials);
    else delete (navigator as { credentials?: unknown }).credentials;
  });

  return {
    create,
    get,
    state,
    /** A passkey that already exists, as one made at turn-on. */
    add(credentialId = toBase64Url(crypto.getRandomValues(new Uint8Array(20)))) {
      secrets.set(credentialId, crypto.getRandomValues(new Uint8Array(32)));
      return credentialId;
    },
    /** The PRF output a passkey gives for a salt, as the browser would read it. */
    async prfOf(credentialId: string, salt: string): Promise<Uint8Array> {
      return new Uint8Array(await prfFor(credentialId, fromBase64Url(salt)));
    },
  };
}
