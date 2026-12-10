import { randomBytes } from "node:crypto";
import type { z } from "zod";
import type { CliErrorDetails } from "./errors.ts";

export { VERSION } from "./manifest.ts";
/**
 * The hosted gateway. The CLI talks to a gateway's console host: its OAuth
 * server (at the root), its tool list and its management API (under `/v2`)
 * all answer there.
 */
export const CLOUD = "https://console.appaigateway.com";

/**
 * The environment variable that, when set, is the management credential for
 * every command, ahead of whatever the state file holds. It is what an agent or
 * a CI job uses: nothing is written to disk, and nothing needs a browser.
 */
export const MANAGEMENT_KEY_ENV = "AGW_MANAGEMENT_KEY";

/**
 * Everything a failure has to say, in the shape the error envelope prints.
 *
 * `details` is declared rather than free-form: it reaches stdout, and
 * `CliErrorDetailsSchema` is what parses it on the way out, so a field that has
 * not been written down as public cannot be attached here by accident.
 */
export class CliError extends Error {
  readonly code: string;
  readonly nextAction: string;
  readonly exitCode: number;
  readonly details: CliErrorDetails | undefined;
  /** The headers the refusal arrived with, where the gateway answered one; never printed. */
  headers?: Headers;

  constructor(
    code: string,
    message: string,
    nextAction = "Run agw --help for usage.",
    exitCode = 2,
    details?: CliErrorDetails,
  ) {
    super(message);
    this.code = code;
    this.nextAction = nextAction;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/**
 * A failure reading or writing this machine's own CLI storage, raised where the
 * storage is touched. A gateway answer can carry the same code (`invalid_state`)
 * but is never this class, so only these get the advice to move the state file
 * aside.
 */
export class LocalStateError extends CliError {}

/** A state directory this CLI will not use: not a real directory, or not the user's own. */
export class LocalDirectoryError extends LocalStateError {}

export function fail(
  code: string,
  message: string,
  nextAction?: string,
  exitCode?: number,
  details?: CliErrorDetails,
): never {
  throw new CliError(code, message, nextAction, exitCode, details);
}

export const randomToken = (): string => randomBytes(32).toString("base64url");

export function origin(value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    fail("invalid_url", "Supply a valid gateway HTTPS URL.");
  }
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.pathname !== "/" && u.pathname !== "")
  )
    fail(
      "invalid_url",
      "The gateway URL must be an origin without credentials, path, query or fragment.",
    );
  if (
    u.protocol !== "https:" &&
    !(
      u.protocol === "http:" &&
      // The gateway's own loopback rule: `localhost` and names under it (RFC 6761).
      (["127.0.0.1", "[::1]"].includes(u.hostname) ||
        /^(?:localhost|(?:[^.]+\.)+localhost)$/u.test(u.hostname))
    )
  )
    fail(
      "invalid_url",
      "A gateway must use HTTPS; HTTP is allowed only on loopback.",
    );
  return u.origin;
}

/** Parses caller-supplied input, reporting every issue the way `agw` does. */
export function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) fail("invalid_input", describeIssues(r.error.issues));
  return r.data;
}

/** A parse's issues as `agw` reports them: each one's path and message. */
export function describeIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
}
