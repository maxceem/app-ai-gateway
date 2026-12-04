import { describe, expect, it } from "vitest";

// Every source file of the console, as text.
const sources = import.meta.glob<string>(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true });

describe("problem messages", () => {
  it("are said through `Problem`, so every form shows them by the same rule", () => {
    // A red line of small text under a field is a field's problem. `Problem` decides when it shows.
    const own = Object.entries(sources).flatMap(([file, text]) =>
      [...text.matchAll(/<p className="text-(?:xs|sm) text-destructive">/gu)].map((match) => `${file}: ${match[0]}`),
    );
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(own).toEqual([]);
  });
});
