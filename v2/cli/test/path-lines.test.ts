import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePathLines } from "../../src/contracts/path-lines.ts";

test("a custom provider's path lines read a method, a path, and a price, an API style or a live WebSocket", () => {
  assert.deepEqual(parsePathLines("get v1/files/{id} $0.5\n\n  POST  chat/completions  openai-chat \nGET v1/live websocket $0.06/min"), {
    paths: [
      { method: "GET", path: "v1/files/{id}", per_request: 0.5 },
      { method: "POST", path: "chat/completions", style: "openai-chat" },
      { method: "GET", path: "v1/live", websocket: true, per_minute: 0.06 },
    ],
  });
  assert.deepEqual(parsePathLines(""), { paths: [] });
});

for (const [text, problem] of [
  ["HEAD v1/files", "Line 1: start with GET"],
  ["GET", "add the path"],
  ["GET v1/files $", "a price is $"],
  ["GET v1/files $-1", "a price is $"],
  ["POST chat speakers", "not a price or an API style"],
  ["GET v1/live websocket $/min", "a price is $"],
] as const) {
  test(`a path line says what is wrong with ${JSON.stringify(text)}`, () => {
    const parsed = parsePathLines(text);
    assert.ok("problem" in parsed && parsed.problem.includes(problem), JSON.stringify(parsed));
  });
}
