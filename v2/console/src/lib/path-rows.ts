import type { CUSTOM_PATH_STYLES } from "@contracts/admin";
import type { ListedPath } from "@contracts/path-lines";

type Style = (typeof CUSTOM_PATH_STYLES)[number];

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

/**
 * What a listed endpoint is. An app's passthrough endpoint is always
 * `passthrough`: sent as it is, with no price. A custom provider's plain
 * endpoint may have a flat price per request; its endpoints may also speak a
 * built-in API style, priced by model, or be its one live WebSocket
 * endpoint, priced by the minute.
 */
export type PathKind = "passthrough" | "websocket" | Style;

/** The words each kind of endpoint shows as. */
export const KIND_LABELS: Record<PathKind, string> = {
  passthrough: "Passthrough",
  "openai-chat": "OpenAI chat completions",
  "openai-completions": "OpenAI completions",
  "openai-responses": "OpenAI responses",
  "anthropic-messages": "Anthropic messages",
  "openai-embeddings": "OpenAI embeddings",
  "openai-images": "OpenAI images",
  "openai-transcription": "OpenAI transcription",
  "openai-speech": "OpenAI speech",
  websocket: "Live WebSocket",
};

/** One listed endpoint as the form edits it: the price is kept as typed. */
export interface PathRow {
  key: string;
  method: Method;
  path: string;
  price: string;
  kind: PathKind;
}

let next = 0;
const newKey = () => `path-${(next += 1)}`;

export const emptyPathRow = (): PathRow => ({ key: newKey(), method: "GET", path: "", price: "", kind: "passthrough" });

/** The saved endpoints as rows. With none, one empty row to start from, unless `blank` is false. */
export function rowsOfPaths(paths: readonly ListedPath[], blank = true): PathRow[] {
  if (paths.length === 0) return blank ? [emptyPathRow()] : [];
  return paths.map((path) => {
    const kind: PathKind = path.websocket === true ? "websocket" : (path.style ?? "passthrough");
    const price = path.websocket === true ? path.per_minute : path.per_request;
    return { key: newKey(), method: path.method, path: path.path, price: price === undefined ? "" : String(price), kind };
  });
}

/** A row with nothing typed in it: left out, not a mistake. */
export const blankRow = (row: PathRow) => row.path.trim() === "" && row.price.trim() === "";

/** The price as typed, read as dollars: a "$" before it is fine. Null when it is not a number of zero or more. */
function priceOf(text: string): number | null {
  const bare = text.trim().replace(/^\$/u, "");
  const price = Number(bare);
  return bare !== "" && Number.isFinite(price) && price >= 0 ? price : null;
}

/**
 * The endpoint a row stands for, whatever its price says: null while it has
 * no path. Its method follows its kind. Only a custom provider's own
 * endpoints have a price: an app's passthrough endpoint has none.
 */
export function listedOf(row: PathRow, custom: boolean): ListedPath | null {
  const path = row.path.trim();
  if (path === "") return null;
  const price = custom ? priceOf(row.price) : null;
  if (row.kind === "websocket") return { method: "GET", path, websocket: true, ...(price !== null ? { per_minute: price } : {}) };
  if (row.kind !== "passthrough") return { method: "POST", path, style: row.kind };
  return { method: row.method, path, ...(price !== null ? { per_request: price } : {}) };
}

/** What is wrong with a row, and the field it is in. */
export interface PathProblem {
  on: "path" | "price";
  text: string;
}

/**
 * What is wrong with each row, or null. A blank row has nothing wrong. The
 * server still checks the rest, such as where `{name}` may stand.
 */
export function pathRowProblems(rows: readonly PathRow[], custom: boolean, keyOf: (path: ListedPath) => string): (PathProblem | null)[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    if (blankRow(row)) return null;
    const path = row.path.trim();
    if (path === "") return { on: "path", text: "Add the path." };
    if (/\s/u.test(path)) return { on: "path", text: "A path has no spaces." };
    if (row.kind === "websocket" && row.price.trim() === "") return { on: "price", text: "A live WebSocket endpoint needs a price a minute." };
    // An API-style endpoint is priced by its models: a price typed before its kind changed is not sent, so not checked.
    const priced = custom && (row.kind === "passthrough" || row.kind === "websocket");
    if (priced && row.price.trim() !== "" && priceOf(row.price) === null) return { on: "price", text: "Write the price in dollars, such as 0.002." };
    const key = keyOf(listedOf(row, custom)!);
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return count > 0 ? { on: "path", text: "This endpoint is listed twice." } : null;
  });
}

/** The endpoints to save, without blank rows; null while any row has a problem. */
export function pathsOfRows(rows: readonly PathRow[], custom: boolean, keyOf: (path: ListedPath) => string): ListedPath[] | null {
  if (pathRowProblems(rows, custom, keyOf).some((problem) => problem !== null)) return null;
  return rows.filter((row) => !blankRow(row)).map((row) => listedOf(row, custom)!);
}

/**
 * Whether the rows list other endpoints than the saved ones: blank rows aside,
 * and a price as typed, so `0.50` and `0.5` differ only until saved. With
 * nothing changed, saving would change nothing.
 */
export function rowsChanged(rows: readonly PathRow[], saved: readonly ListedPath[], custom: boolean): boolean {
  const shape = (row: PathRow) => {
    const method = row.kind === "websocket" ? "GET" : row.kind === "passthrough" ? row.method : "POST";
    const price = custom && row.kind !== "passthrough" && row.kind !== "websocket" ? "" : custom ? row.price.trim().replace(/^\$/u, "") : "";
    return [row.kind, method, row.path.trim(), price].join("\n");
  };
  const now = rows.filter((row) => !blankRow(row)).map(shape);
  const before = rowsOfPaths(saved).filter((row) => !blankRow(row)).map(shape);
  return now.length !== before.length || now.some((entry, index) => entry !== before[index]);
}
