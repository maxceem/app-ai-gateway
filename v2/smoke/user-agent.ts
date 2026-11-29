/**
 * The name the smoke checks give themselves, in one place: loaded before them
 * (`--import ./smoke/user-agent.ts`, as `pnpm run smoke` does), it makes every
 * `fetch` they send carry the `user-agent` `agw-smoke/<version>`, unless a
 * request names another on purpose. The MCP check declares the same name as
 * its client. A deployment that records management analytics labels all of
 * these `smoke`, so its own checks can be told apart from its accounts' use
 * (v1's convention).
 *
 * It also gives each address a connection tries more time (`CONNECT_ATTEMPT_MS`).
 * Node tries a host's addresses in turn and gives each but the last a few
 * hundred milliseconds (500 ms in Node 26). On a busy machine that timer
 * fires before the connection's own event is handled, so each of those
 * addresses is dropped although it answered. When the last one cannot answer
 * either, the request fails with `UND_ERR_CONNECT_TIMEOUT` before anything
 * was sent: the smoke runs' network timeouts. The whole connection still has
 * its usual 10 s.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import release from "../package.json" with { type: "json" };

/** How long a connection tries one address of a host before the next (see above). */
export const CONNECT_ATTEMPT_MS = 2_500;
setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);

export const SMOKE_CLIENT = "agw-smoke";

export const USER_AGENT = `${SMOKE_CLIENT}/${release.version}`;

const WRAPPED = Symbol.for("agw-smoke.user-agent");

const scope = globalThis as typeof globalThis & { [WRAPPED]?: true };
if (scope[WRAPPED] === undefined) {
  scope[WRAPPED] = true;
  const plain = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
    return plain(input, { ...init, headers });
  };
}
