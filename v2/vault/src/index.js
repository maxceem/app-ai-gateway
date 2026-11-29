// @ts-check
/**
 * The vault Worker: the only Worker that opens provider keys outside a live
 * session. Plain JavaScript with no npm packages, uploaded as it is.
 *
 * The gateway reaches it through one service binding (`VAULT`):
 * - `fetch`: one call to a provider, with the sealed credentials in the
 *   `x-agw-vault` header (`./call.js`);
 * - `holds`: which texts echo a call's credentials, for stored conversations;
 * - `seal`: a new credential, sealed as soon as it arrives (to the account's
 *   root as well, for an account with split keys on);
 * - `storeCopy`: copies of a call's credentials for work with no app request
 *   (split keys, plan step 8j);
 * - `reseal`: a credential sealed again for a new address, without leaving;
 * - `credentialMatches`: whether an app's credential (an iOS share) is the one
 *   its keyslot was made for (split keys, phase 3);
 * - `sealKeySlot`: a keyslot the browser made, sealed with the KEK once its
 *   root-made tag checks out (phase 5); `openPasskeySlot`: a passkey's
 *   keyslot without the KEK layer, for the browser to open with the passkey
 *   (split keys, phase 2); and `openAppKeySlot`: the same for an app key,
 *   for a browser that holds the key, when every passkey is lost (phase 5);
 * - `rotateKeySlots`: the new root's keyslots, once the rotation request is
 *   signed with the old root and each credential's tags check out (phase 5);
 *
 * No entrypoint ever gives back a provider key or Cloudflare token, sealed or
 * not, inner or outer, to be passed on to a browser or any holder of a root:
 * the only values that leave for the browser are a passkey's or app key's
 * keyslot, still sealed to that credential (`./keys.js`). A root holder who
 * could read the sealed values could open every provider key, and a console
 * sign-in alone can become a root holder by turning split keys on.
 * - `newAccountRoot`, `sealToRoot` and `enrollKey`: moving an account to
 *   split keys (phase 4, `./move.js`), each giving back only sealed values;
 * - `status`: whether its settings let it seal and open, for the health check.
 *
 * The relay reaches it through another entrypoint, `RelayKeys`, that only the
 * relay is bound to: it opens a live session's key (`./relay.js`). The deploy
 * refuses a gateway bound to it.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { callFromRequest, holds, storeCopy } from "./call.js";
import { reseal, seal, vaultStatus } from "./seal.js";
import { credentialMatches } from "./split.js";
import { openAppKeySlot, openPasskeySlot, rotateKeySlots, sealKeySlot } from "./keys.js";
import { enrollKey, newAccountRoot, sealToRoot } from "./move.js";
import { sessionKey } from "./relay.js";

/** @extends {WorkerEntrypoint<import("./seal.js").VaultEnv>} */
export default class Vault extends WorkerEntrypoint {
  /**
   * @override
   * @param {Request} request
   */
  fetch(request) {
    return callFromRequest(this.env, request);
  }

  /**
   * @param {string} kind
   * @param {string[]} identity
   * @param {string} plaintext
   * @param {string} [rootPublicKey] the account's, when split keys are on
   */
  seal(kind, identity, plaintext, rootPublicKey) {
    return seal(this.env, kind, identity, plaintext, rootPublicKey);
  }

  /**
   * @param {unknown} credentials
   * @param {number} expiresAt
   */
  storeCopy(credentials, expiresAt) {
    return storeCopy(this.env, credentials, expiresAt);
  }

  /**
   * @param {unknown} credentials
   * @param {string[]} texts
   */
  holds(credentials, texts) {
    return holds(this.env, credentials, texts);
  }

  /**
   * @param {string} kind
   * @param {string[]} from
   * @param {string[]} to
   * @param {string} blob
   */
  reseal(kind, from, to, blob) {
    return reseal(this.env, kind, from, to, blob);
  }

  /**
   * @param {string} secret
   * @param {string} publicKey
   */
  credentialMatches(secret, publicKey) {
    return credentialMatches(secret, publicKey);
  }

  /**
   * @param {string[]} identity
   * @param {string} inner
   * @param {{ publicKey: string, tag: string, signingPublicKey: string }} [tagged]
   */
  sealKeySlot(identity, inner, tagged) {
    return sealKeySlot(this.env, identity, inner, tagged);
  }

  /**
   * @param {string[]} identity
   * @param {string} blob
   */
  openPasskeySlot(identity, blob) {
    return openPasskeySlot(this.env, identity, blob);
  }

  /**
   * @param {string[]} identity
   * @param {string} blob
   */
  openAppKeySlot(identity, blob) {
    return openAppKeySlot(this.env, identity, blob);
  }

  /**
   * @param {unknown} rotation
   * @param {unknown[]} slots
   */
  rotateKeySlots(rotation, slots) {
    return rotateKeySlots(this.env, rotation, slots);
  }

  /**
   * @param {string} accountId
   * @param {string} passkeyId
   * @param {string} passkeyPublicKey
   */
  newAccountRoot(accountId, passkeyId, passkeyPublicKey) {
    return newAccountRoot(this.env, accountId, passkeyId, passkeyPublicKey);
  }

  /**
   * @param {string} kind
   * @param {string[]} identity
   * @param {string} blob
   * @param {string} rootPublicKey
   */
  sealToRoot(kind, identity, blob, rootPublicKey) {
    return sealToRoot(this.env, kind, identity, blob, rootPublicKey);
  }

  /**
   * @param {string} secret
   * @param {string[]} slotIdentity
   * @param {string} rootCopy
   * @param {string} rootPublicKey
   */
  enrollKey(secret, slotIdentity, rootCopy, rootPublicKey) {
    return enrollKey(this.env, secret, slotIdentity, rootCopy, rootPublicKey);
  }

  status() {
    return vaultStatus(this.env);
  }
}

/**
 * The relay's own entrypoint (plan step 9a): the key for a live session, from
 * its ticket. Only the relay is bound to it.
 * @extends {WorkerEntrypoint<import("./seal.js").VaultEnv>}
 */
export class RelayKeys extends WorkerEntrypoint {
  /**
   * @param {string} ticket
   * @param {{ restart?: boolean }} [options] a restart may go on past the ticket's expiry, not past the seal's
   */
  sessionKey(ticket, options) {
    return sessionKey(this.env, ticket, { restart: options?.restart === true });
  }
}
