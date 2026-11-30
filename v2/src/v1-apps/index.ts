/**
 * v1 apps: this Worker answers the app routes of apps built for v1, so an
 * installed iOS app on Swift package 1.x, or a server app written for v1,
 * keeps working without a new release once v1's traffic reaches v2.
 *
 * It is off unless `V1_APPS_BASE_PATH` is set:
 * - `/v1-check` (any path of plain parts): `/v1-check/v1/apps/{app}/…`, for a
 *   test build of an app whose base URL ends in that path;
 * - `/`: `/v1/apps/{app}/…`, the paths v1 itself serves.
 *
 * A request to one of the seven v1 app routes (`auth/challenge`,
 * `auth/register`, `auth/token`, `auth/failure`, `me`, `proxy/{provider}/…`
 * and `endpoints/{slug}`) is handed to v2's own handler in this Worker, as
 * `/v2/apps/{app}/…`, with the same method, headers, body and query. It goes
 * through the same routes, middleware and checks as a v2 request. Any other
 * path is left as it came, and v2 answers it with its usual 404. Where v1 and
 * v2 differ, this file translates the answer on the way out (`v1Answer`).
 *
 * Unset, it costs one variable read per request.
 *
 * To remove it, once no app calls v1's paths:
 * - delete this folder, `test/v1-apps.test.ts` and `smoke/v1-apps.smoke.ts`;
 * - in `src/index.ts`, remove the import of `withV1Apps` and unwrap `fetch`;
 * - in `src/client-auth/request-proof.ts`, remove `signedAs` and `signedUrl`,
 *   and in `src/client-auth/client-auth.ts` pass `request.url` again;
 * - remove `V1_APPS_BASE_PATH` from `README.md` ("Apps built for v1" and its
 *   row in "What is here"), from the smoke variables in its "Commands", and
 *   from the self-hosting guides (`docs/content/docs/self-hosting/
 *   configuration.mdx`, its section and its summary row, and `updating.mdx`);
 * - remove `V1_APPS_BASE_PATH` from the `vars` of each deployment's profile
 *   (`wrangler.<profile>.jsonc`), and from any Worker set in the dashboard;
 * - remove the Worker routes that send `/v1/apps/*` or `/v1-check/*` to this
 *   Worker.
 */
import { signedAs } from "../client-auth/request-proof.ts";
import { log } from "../core/log.ts";

type Fetch = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/** One path part: letters, digits, `-`, `_`, `.` and `~`, never `.` or `..` alone. */
const SEGMENT = /^[A-Za-z0-9._~-]+$/u;

/** The seven v1 app routes, after `/v1/apps/`: the app id, then the route. */
const V1_ROUTE = /^[^/]+\/(?:auth\/(?:challenge|register|token|failure)|me|proxy\/.+|endpoints\/[^/]+)$/u;

/** `me`, whose answer is translated. */
const ME_ROUTE = /^[^/]+\/me$/u;

/**
 * What goes in front of `/v1/apps/`: `""` for `/`, the value itself for a
 * longer path, `null` for a value that is not a base path.
 */
function prefixOf(value: string): string | null {
  if (value === "/") return "";
  if (!value.startsWith("/") || value.endsWith("/") || value.length > 200) return null;
  return value.slice(1).split("/").every((part) => SEGMENT.test(part) && part !== "." && part !== "..") ? value : null;
}

/** The last value read, and what it means: a deployment has one, so it is worked out once per isolate. */
let known: { value: unknown; prefix: string | null } | undefined;

function prefixFor(value: unknown): string | null {
  if (known !== undefined && known.value === value) return known.prefix;
  const prefix = typeof value === "string" ? prefixOf(value) : null;
  // A value the routes can't use is logged once and leaves them off: never a guess at which paths to answer.
  if (prefix === null) log("warn", "v1_apps_base_path_invalid", { setting: "V1_APPS_BASE_PATH" });
  known = { value, prefix };
  return prefix;
}

/** The Worker's `fetch`, answering v1's app routes too where `V1_APPS_BASE_PATH` is set. */
export function withV1Apps(fetch: Fetch): Fetch {
  return async (request, env, ctx) => {
    const value = (env as { V1_APPS_BASE_PATH?: unknown }).V1_APPS_BASE_PATH;
    if (value === undefined || value === "") return fetch(request, env, ctx);
    const prefix = prefixFor(value);
    if (prefix === null) return fetch(request, env, ctx);
    const url = new URL(request.url);
    const start = `${prefix}/v1/apps/`;
    const rest = url.pathname.startsWith(start) ? url.pathname.slice(start.length) : "";
    if (!V1_ROUTE.test(rest)) return fetch(request, env, ctx);
    const forwarded = new Request(`${url.origin}/v2/apps/${rest}${url.search}`, request);
    // A Swift 1.x install signed the path it sent.
    signedAs(forwarded, request.url);
    return v1Answer(rest, await fetch(forwarded, env, ctx));
  };
}

function withoutLength(headers: Headers): Headers {
  const copy = new Headers(headers);
  copy.delete("content-length");
  return copy;
}

/**
 * v2's answer as a v1 client reads it. `me`: v1 always sent
 * `monthly_cost_usd` as a number. v2 sends `null` when the month's total
 * could not be read in time (and logs `budget_total_unread`), which an app
 * that decodes a number fails on. It is sent as `0` here, so the call still
 * answers, as v2's rules want.
 */
async function v1Answer(rest: string, response: Response): Promise<Response> {
  if (!ME_ROUTE.test(rest) || response.status !== 200) return response;
  const body = (await response.clone().json().catch(() => null)) as { limits?: { monthly_cost_usd?: unknown } } | null;
  if (body?.limits === undefined || body.limits.monthly_cost_usd !== null) return response;
  body.limits.monthly_cost_usd = 0;
  return new Response(JSON.stringify(body), { status: response.status, headers: withoutLength(response.headers) });
}
