import { describe, expect, it } from "vitest";
import { CONSOLE_PAGES, isConsolePath } from "../src/console-pages.ts";

type Glob = ImportMeta & { glob<T>(pattern: string, options: { query: string; import: string; eager: true }): Record<string, T> };

/** The console's router, as written. */
const appSource = Object.values((import.meta as Glob).glob<string>("../console/src/App.tsx", { query: "?raw", import: "default", eager: true }))[0]!;

/** The console's own static files, by name (`console/public/`). */
const PUBLIC_FILES = Object.keys((import.meta as Glob).glob<string>("../console/public/*", { query: "?raw", import: "default", eager: true })).map(
  (path) => path.split("/").at(-1)!,
);

/** Every page path the console's router declares, read from its source. */
function routerPages(): string[] {
  return [...appSource.matchAll(/\bpath="([^"]+)"/gu)].map((match) => match[1]!).filter((path) => path !== "*");
}

describe("the console's pages", () => {
  // Otherwise reloading the page, or arriving at it from a link, gets the
  // API's JSON 404 instead of the console (as `/billing` and `/checkout` did).
  it("serves every page the console's router declares", () => {
    const pages = routerPages();
    expect(pages.length).toBeGreaterThan(10);
    for (const page of pages) expect(isConsolePath(page.replaceAll(/:[^/]+/gu, "x")), page).toBe(true);
  });

  // The static files sit at the root beside the API: none may share a first
  // segment with a path the Worker serves, or a file could answer in its place.
  it("keeps the console's static files apart from the Worker's paths", () => {
    expect(PUBLIC_FILES).toContain("favicon.svg");
    const statics = new Set([...PUBLIC_FILES.filter((name) => name !== "_headers"), "assets", "index.html", "models.json"]);
    const workerRoots = ["v2", "v1", "mcp", "oauth", ".well-known"];
    const pageRoots = CONSOLE_PAGES.map((page) => page.split("/")[1]!);
    for (const root of [...workerRoots, ...pageRoots]) expect(statics.has(root), root).toBe(false);
  });
});
