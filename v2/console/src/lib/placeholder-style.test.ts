import { describe, expect, it } from "vitest";

// Every source file of the console, as text.
const sources = import.meta.glob<string>(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true });

describe("placeholders", () => {
  it("take their font and size from index.css alone, so every field's placeholder looks the same", () => {
    const own = Object.entries(sources).flatMap(([file, text]) =>
      [...text.matchAll(/placeholder:(?:font-|text-(?:xs|sm|base|lg|\[))\S*/gu)].map((match) => `${file}: ${match[0]}`),
    );
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(own).toEqual([]);
  });
});
