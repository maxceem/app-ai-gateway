/**
 * A custom provider's paths written as lines of text, as
 * `agw provider add --path` reads them. Each line is a method and a path,
 * then optionally `$<dollars>` per request, an API style, or `websocket` with
 * `$<dollars>/min`: a live WebSocket session priced per minute. Plain
 * functions with no Worker code, so the CLI imports them.
 */
import type { z } from "zod";
import { CUSTOM_PATH_STYLES, type PassthroughPathSchema } from "./admin.ts";

export type ListedPath = z.input<typeof PassthroughPathSchema>;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** The word that marks a custom provider's live WebSocket path, and how its price a minute ends. */
const WEBSOCKET_WORD = "websocket";
const PER_MINUTE = "/min";

/**
 * Lines back to listed paths. Returns the paths, or the first problem with
 * its line number.
 */
export function parsePathLines(text: string): { paths: ListedPath[] } | { problem: string } {
  const styles: readonly string[] = CUSTOM_PATH_STYLES;
  const paths: ListedPath[] = [];
  const lines = text.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "") continue;
    const where = `Line ${index + 1}`;
    const [method, path, ...rest] = line.split(/\s+/u);
    const upper = method!.toUpperCase();
    if (!(METHODS as readonly string[]).includes(upper)) return { problem: `${where}: start with GET, POST, PUT, PATCH or DELETE.` };
    if (path === undefined) return { problem: `${where}: add the path after the method.` };
    const entry: ListedPath = { method: upper as ListedPath["method"], path };
    for (const token of rest) {
      if (token.startsWith("$")) {
        const perMinute = token.endsWith(PER_MINUTE);
        const text = perMinute ? token.slice(1, token.length - PER_MINUTE.length) : token.slice(1);
        const price = Number(text);
        if (text === "" || !Number.isFinite(price) || price < 0) {
          return { problem: `${where}: a price is $ and a number, such as $0.002, or $0.06/min for a WebSocket path.` };
        }
        if (perMinute) entry.per_minute = price;
        else entry.per_request = price;
      } else if (styles.includes(token)) {
        entry.style = token as ListedPath["style"];
      } else if (token === WEBSOCKET_WORD) {
        entry.websocket = true;
      } else {
        return { problem: `${where}: ${token} is not a price or an API style (${styles.join(", ")}). A WebSocket path ends with ${WEBSOCKET_WORD} $0.06/min.` };
      }
    }
    paths.push(entry);
  }
  return { paths };
}
