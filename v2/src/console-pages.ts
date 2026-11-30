/**
 * The console's pages, at the root of the console's host as v1's were,
 * exactly as its router declares them (`console/src/App.tsx`). A `:name`
 * segment matches any one segment. Only these get the console's document: any
 * other unknown path, such as an API path called the wrong way or a missing
 * file, stays a JSON 404. A test fails when the router gains a page this list
 * lacks.
 *
 * The console's static files sit at the root too (`/assets/*`, `/favicon.svg`,
 * `/models.json`). None of them shares a first segment with a path the Worker
 * serves (`/v2`, `/v1`, `/mcp`, `/oauth`, `/.well-known`), and a test holds
 * that, so a file can never answer in place of the API.
 */
export const CONSOLE_PAGES = [
  "/",
  "/login",
  "/signup",
  "/oauth/consent",
  "/device",
  "/approve/:id",
  "/reveal/:id",
  "/access",
  "/settings",
  "/settings/:section",
  "/apps",
  "/apps/:app",
  "/apps/:app/:tab",
  "/providers",
  "/prices",
  "/billing",
  "/checkout",
  "/verify-email",
] as const;

const PAGE_SEGMENTS = CONSOLE_PAGES.map((page) => page.slice(1).split("/"));

/** Whether `pathname` is one of the console's pages. One trailing slash is the same page, as the router reads it. */
export function isConsolePath(pathname: string): boolean {
  const segments = (pathname.length > 1 ? pathname.replace(/\/$/u, "") : pathname).slice(1).split("/");
  // A file name is never a page, even under one.
  if (segments.at(-1)?.includes(".")) return false;
  return PAGE_SEGMENTS.some(
    (page) =>
      page.length === segments.length &&
      page.every((part, index) => (part.startsWith(":") ? segments[index] !== "" : part === segments[index])),
  );
}
