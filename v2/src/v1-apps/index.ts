/**
 * v1 apps: this Worker answers the app routes of apps built for v1, so an
 * installed iOS app on Swift package 1.x, or a server app written for v1,
 * keeps working without a new release once v1's traffic reaches v2.
 *
 * It is off unless `V1_APPS_BASE_PATH` is set (`./base-path.ts`). Then a
 * request to `{base path}/v1/apps/{app}/…` is handed to v2's own handlers in
 * this Worker, as `/v2/apps/{app}/…` (`./serve.ts`). Only the seven v1 app
 * routes are handed on: `auth/challenge`, `auth/register`, `auth/token`,
 * `auth/failure`, `me`, `proxy/{provider}/…` and `endpoints/{slug}`. Every
 * check v2 runs still runs. Where v1 and v2 differ, the translation is in
 * `./serve.ts`, at this edge only.
 *
 * Unset, it costs one variable read per request. Set, a request to any other
 * path costs one string comparison. The translation itself is loaded only by
 * a v1 request.
 *
 * To remove it, once no app calls v1's paths:
 * - delete this folder, `test/v1-apps*.test.ts` and `smoke/v1-apps.smoke.ts`;
 * - in `src/index.ts`, remove the import of `withV1Apps` and unwrap `fetch`;
 * - in `src/client-auth/request-proof.ts`, remove `signedAs` and `signedUrl`,
 *   and in `src/client-auth/client-auth.ts` pass `request.url` again;
 * - in `scripts/deploy-lib.ts`, remove the `V1_APPS_BASE_PATH` check, and its
 *   test in `scripts/deploy.test.ts`;
 * - remove `V1_APPS_BASE_PATH` from `README.md` and from the self-hosting
 *   guides (`docs/content/docs/self-hosting/configuration.mdx` and
 *   `updating.mdx`).
 */
import { log } from "../core/log.ts";
import { V1_APPS_BASE_PATH, v1AppsPrefix } from "./base-path.ts";

type Fetch = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/** The last value read, and what it means: a deployment has one, so this is read once per isolate. */
let known: { value: string; prefix: string | null } | undefined;

function prefixOf(value: string): string | null {
  if (known?.value === value) return known.prefix;
  const prefix = v1AppsPrefix(value);
  // The deploy refuses such a value; one set in the dashboard is logged once and leaves the routes off.
  if (prefix === null) log("warn", "v1_apps_base_path_invalid", { setting: V1_APPS_BASE_PATH });
  known = { value, prefix };
  return prefix;
}

/** Whether the URL's path starts with `path`. The URL is absolute, as a Worker receives it. */
function pathStartsWith(url: string, path: string): boolean {
  const start = url.indexOf("/", url.indexOf("//") + 2);
  return start !== -1 && url.startsWith(path, start);
}

/** The Worker's `fetch`, answering v1's app routes too where `V1_APPS_BASE_PATH` is set. */
export function withV1Apps(fetch: Fetch): Fetch {
  return (request, env, ctx) => {
    const value = (env as { V1_APPS_BASE_PATH?: unknown }).V1_APPS_BASE_PATH;
    if (typeof value !== "string" || value === "") return fetch(request, env, ctx);
    const prefix = prefixOf(value);
    if (prefix === null || !pathStartsWith(request.url, `${prefix}/v1/apps/`)) return fetch(request, env, ctx);
    return import("./serve.ts").then((module) => module.serveV1App(request, env, ctx, fetch, prefix));
  };
}
