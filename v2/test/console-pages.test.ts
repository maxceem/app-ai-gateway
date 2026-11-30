import { describe, expect, it } from "vitest";
import { isConsolePath } from "../src/console-pages.ts";

type Glob = ImportMeta & { glob<T>(pattern: string, options: { query: string; import: string; eager: true }): Record<string, T> };

/** The console's router, as written. */
const appSource = Object.values((import.meta as Glob).glob<string>("../console/src/App.tsx", { query: "?raw", import: "default", eager: true }))[0]!;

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
});
