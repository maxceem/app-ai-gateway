/**
 * The console's pages, at the root of the console's host as v1's were,
 * exactly as its router declares them (`console/src/App.tsx`). A `:name`
 * segment matches any one segment. Only these get the console's document: any
 * other unknown path, such as an API path called the wrong way or a missing
 * file, stays a JSON 404. A test fails when the router gains a page this list
 * lacks.
 */
const CONSOLE_PAGES = [
  "/",
  "/login",
  "/signup",
  "/oauth/consent",
  "/device",
  "/approve/:id",
  "/reveal/:id",
  "/app-key/:id",
  "/access",
  "/settings",
  "/settings/:section",
  // Split keys setup, while an account prepares for split keys.
  "/split-keys",
  "/apps",
  "/apps/:app",
  "/apps/:app/:tab",
  "/apps/:app/:tab/:section",
  "/providers",
  // One provider, which goes on to its settings. v1's sidebar addresses (`/providers/gateways`) match it too,
  // and the console sends them on to `/providers`.
  "/providers/:provider",
  "/providers/:provider/:tab",
  "/keys",
  "/billing",
  "/checkout",
  "/pay",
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
