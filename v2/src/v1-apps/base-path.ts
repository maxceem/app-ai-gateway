/**
 * `V1_APPS_BASE_PATH`: where this Worker answers the app routes of apps built
 * for v1 (`./index.ts`). Read by the Worker, and checked by the deploy
 * (`scripts/deploy-lib.ts`), so it uses nothing but plain TypeScript.
 *
 * - Unset or empty: off.
 * - `/`: `/v1/apps/{app}/…`, the paths v1 itself serves.
 * - `/v1-check` (any path of plain segments, no trailing `/`):
 *   `/v1-check/v1/apps/{app}/…`, for a test build of an app whose base URL
 *   ends in that path.
 */

/** The variable's name. */
export const V1_APPS_BASE_PATH = "V1_APPS_BASE_PATH";

/** One path segment: letters, digits, `-`, `_`, `.` and `~`, never `.` or `..` alone. */
const SEGMENT = /^[A-Za-z0-9._~-]+$/u;

/**
 * What goes in front of `/v1/apps/` in a served path: `""` for `/`, the value
 * itself for a longer path, `null` for a value that is not a base path.
 */
export function v1AppsPrefix(value: string): string | null {
  if (value === "/") return "";
  if (!value.startsWith("/") || value.endsWith("/") || value.length > 200) return null;
  const segments = value.slice(1).split("/");
  return segments.every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..") ? value : null;
}

/** Why a configured value can't be deployed, or null when it can (unset included). */
export function v1AppsBasePathProblem(value: unknown): string | null {
  if (value === undefined || value === "") return null;
  if (typeof value === "string" && v1AppsPrefix(value) !== null) return null;
  return (
    `${V1_APPS_BASE_PATH} must be "/" or a path such as "/v1-check": it starts with "/", has no "/" at the end, ` +
    `and each part holds only letters, digits, "-", "_", "." and "~". Remove it to turn the v1 app routes off.`
  );
}
