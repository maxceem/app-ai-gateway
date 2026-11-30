/**
 * One v1 app request, handed to v2's own handler in this Worker: the path
 * `{prefix}/v1/apps/{app}/{route}` becomes `/v2/apps/{app}/{route}`, with the
 * same method, headers, body and query. Nothing else of the request changes,
 * and it goes through the same routes, checks and middleware as a v2 request.
 *
 * A Swift 1.x install that signs every request signed the path it sent, so
 * the request proof is checked against the original URL (`signedAs`). The
 * route it reaches is fixed by that path, so a proof still covers exactly the
 * call it is spent on.
 *
 * What a v1 client reads that v2 answers otherwise is translated on the way
 * out (`translated`). Everything else is v2's answer as it is.
 */
import { signedAs } from "../client-auth/request-proof.ts";
import { ERROR_CODE_HEADER } from "../core/errors.ts";

type Fetch = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/** The seven v1 app routes, after `/v1/apps/`: the app id, then the route. */
const V1_ROUTE = /^[^/]+\/(?:auth\/(?:challenge|register|token|failure)|me|proxy\/.+|endpoints\/[^/]+)$/u;

/** `me`, whose answer is translated. */
const ME_ROUTE = /^[^/]+\/me$/u;

const V1_APPS = "/v1/apps/";

export async function serveV1App(request: Request, env: Env, ctx: ExecutionContext, fetch: Fetch, prefix: string): Promise<Response> {
  const url = new URL(request.url);
  const rest = url.pathname.slice(prefix.length + V1_APPS.length);
  if (!V1_ROUTE.test(rest)) return routeNotFound();
  const forwarded = new Request(`${url.origin}/v2/apps/${rest}${url.search}`, request);
  signedAs(forwarded, request.url);
  return translated(rest, await fetch(forwarded, env, ctx));
}

/**
 * v1's answer for a path it serves nothing at (v1's `ROUTE_NOT_FOUND`). v2
 * says `not_found`, a code Swift 1.x does not know.
 */
function routeNotFound(): Response {
  return Response.json(
    { error: { code: "invalid_request", message: "Route not found" } },
    { status: 404, headers: { [ERROR_CODE_HEADER]: "invalid_request" } },
  );
}

/**
 * v2's answer as a v1 client reads it.
 *
 * - A path v2 serves nothing at, such as a `GET` to a Custom Endpoint: v1's
 *   404 body (`routeNotFound`).
 * - `me`: v1 always sent `monthly_cost_usd` as a number. v2 sends `null`
 *   when the month's total could not be read in time (and logs
 *   `budget_total_unread`), which an app that decodes a number fails on. It
 *   is sent as `0` here, so the call still answers, as v2's rules want.
 */
async function translated(rest: string, response: Response): Promise<Response> {
  if (response.status === 404 && response.headers.get(ERROR_CODE_HEADER) === "not_found") return routeNotFound();
  if (!ME_ROUTE.test(rest) || response.status !== 200) return response;
  const body = (await response.clone().json().catch(() => null)) as { limits?: { monthly_cost_usd?: unknown } } | null;
  if (body?.limits === undefined || body.limits.monthly_cost_usd !== null) return response;
  body.limits.monthly_cost_usd = 0;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(body), { status: response.status, headers });
}
