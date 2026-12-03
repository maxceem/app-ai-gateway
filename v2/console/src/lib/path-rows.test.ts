import { describe, expect, it } from "vitest";
import { pathKey } from "@/pages/providers";
import { emptyPathRow, pathRowProblems, pathsOfRows, rowsOfPaths, type PathRow } from "./path-rows";

const row = (change: Partial<PathRow>): PathRow => ({ ...emptyPathRow(), ...change });

describe("listed endpoint rows", () => {
  it("read back as a custom provider's paths, each kind with its own price", () => {
    const paths = [
      { method: "GET" as const, path: "v1/search", per_request: 0.005 },
      { method: "DELETE" as const, path: "v1/files/{id}" },
      { method: "POST" as const, path: "chat/completions", style: "openai-chat" as const },
      { method: "GET" as const, path: "v1/live", websocket: true as const, per_minute: 0.06 },
    ];
    expect(pathsOfRows(rowsOfPaths(paths), true, pathKey)).toEqual(paths);
  });

  it("read back as an app's passthrough endpoints, which have no price", () => {
    const paths = [{ method: "GET" as const, path: "v1/files/{id}" }, { method: "POST" as const, path: "v1/moderations" }];
    expect(pathsOfRows(rowsOfPaths(paths), false, pathKey)).toEqual(paths);
    // Nothing typed as a price reaches an app's passthrough endpoint, and nothing about it is refused.
    expect(pathRowProblems([row({ path: "v1/a", price: "abc" })], false, pathKey)).toEqual([null]);
    expect(pathsOfRows([row({ path: "v1/a", price: "0.5" })], false, pathKey)).toEqual([{ method: "GET", path: "v1/a" }]);
  });

  it("start with one empty row, which is left out rather than refused, or with none when asked", () => {
    const rows = rowsOfPaths([]);
    expect(rows).toHaveLength(1);
    expect(pathsOfRows(rows, true, pathKey)).toEqual([]);
    expect(rowsOfPaths([], false)).toEqual([]);
  });

  it("take a price with or without a dollar sign, and send none for a path of an API style", () => {
    expect(pathsOfRows([row({ path: "v1/a", price: "$0.5" }), row({ path: "chat", price: "1", kind: "openai-chat" })], true, pathKey)).toEqual([
      { method: "GET", path: "v1/a", per_request: 0.5 },
      { method: "POST", path: "chat", style: "openai-chat" },
    ]);
  });

  it.each([
    [row({ price: "0.1" }), { on: "path", text: "Add the path." }],
    [row({ path: "v1/a b" }), { on: "path", text: "A path has no spaces." }],
    [row({ path: "v1/a", price: "-1" }), { on: "price", text: "Write the price in dollars, such as 0.002." }],
    [row({ path: "v1/a", price: "abc" }), { on: "price", text: "Write the price in dollars, such as 0.002." }],
    [row({ path: "v1/live", kind: "websocket" }), { on: "price", text: "A live WebSocket endpoint needs a price a minute." }],
  ])("say what is wrong with %j", (wrong, problem) => {
    expect(pathRowProblems([wrong], true, pathKey)).toEqual([problem]);
    expect(pathsOfRows([wrong], true, pathKey)).toBeNull();
  });

  it("refuse an endpoint listed twice, even with its id named differently", () => {
    const rows = [row({ path: "v1/files/{file_id}" }), row({ path: "/v1/files/{id}" })];
    expect(pathRowProblems(rows, false, pathKey)).toEqual([null, { on: "path", text: "This endpoint is listed twice." }]);
  });
});
