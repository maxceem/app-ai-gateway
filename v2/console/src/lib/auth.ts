import { request } from "./api";
import { DEFAULT_LANDING, isSafeReturnPath, loginUrlFor } from "./auth-redirect";

/**
 * Better Auth's HTTP surface, mounted by the Worker at `/v2/auth`.
 *
 * The console talks to it with plain fetch rather than a client SDK: cf-auth
 * ships server-side only, and these five calls are the entire surface the
 * console needs.
 */
export const AUTH_BASE = "/v2/auth";

export interface SignInInput {
  email: string;
  password: string;
}

export interface SignUpInput extends SignInInput {
  name: string;
}

/** Better Auth's endpoints all take a JSON body and answer with one. */
function post<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: "POST", body: JSON.stringify(body) });
}

/**
 * Whether Better Auth says plainly that this browser is signed out: it answers
 * `get-session` for a browser with no live session with `200` and `null`
 * rather than a refusal. The console asks this before the management API, so a
 * signed-out visit makes no call that could only be refused. Any other answer
 * — a session, an error, a body it did not expect — is not "signed out", and
 * the management API decides as it always has.
 */
export async function plainlySignedOut(): Promise<boolean> {
  try {
    return (await request<unknown>(`${AUTH_BASE}/get-session`)) === null;
  } catch {
    return false;
  }
}

/**
 * The signed-in person's email, from Better Auth's `get-session`, or null when
 * the browser is signed out or the answer is anything else. It has no side
 * effects, so a page outside the console's shell can ask it.
 */
export async function signedInEmail(): Promise<string | null> {
  try {
    const session = await request<{ user?: { email?: unknown } } | null>(`${AUTH_BASE}/get-session`);
    const email = session?.user?.email;
    return typeof email === "string" && email.length > 0 ? email : null;
  } catch {
    return null;
  }
}

export function signInWithPassword(input: SignInInput): Promise<unknown> {
  return post(`${AUTH_BASE}/sign-in/email`, { ...input, rememberMe: true });
}

/**
 * Signs up with a password. `returnPath` is the console page the person was
 * headed for: where the verification email's link continues, when the
 * deployment sends one. Checked like every return path, never trusted.
 */
export function signUpWithPassword(input: SignUpInput, returnPath?: string): Promise<unknown> {
  const destination = isSafeReturnPath(returnPath) ? returnPath : DEFAULT_LANDING;
  return post(`${AUTH_BASE}/sign-up/email`, { ...input, callbackURL: destination });
}

/**
 * Better Auth rejects a bodyless POST: better-call answers 415 when the request
 * carries no `content-type`, and 500 when it declares JSON but sends nothing to
 * parse. Sign-out takes no input, so it is sent as an empty JSON object.
 */
export function signOut(): Promise<unknown> {
  return post(`${AUTH_BASE}/sign-out`, {});
}

export function changePassword(input: {
  currentPassword: string;
  newPassword: string;
  revokeOtherSessions?: boolean;
}): Promise<unknown> {
  return post(`${AUTH_BASE}/change-password`, input);
}

/**
 * Starts the Google flow. Better Auth answers with the provider URL instead of
 * redirecting, so the console performs the top-level navigation itself.
 *
 * Both outcomes are top-level navigations, so the destination the operator was
 * originally headed for has to survive in the URLs handed to the provider:
 * success returns there directly, and failure returns to sign-in still carrying
 * it, alongside the `?error=` the sign-in screen renders.
 *
 * `returnPath` reaches here from the query string, so it is sanitized rather
 * than trusted. The browser goes to both URLs directly, not through the
 * router.
 */
export async function startGoogleSignIn(returnPath?: string): Promise<void> {
  const destination = isSafeReturnPath(returnPath) ? returnPath : DEFAULT_LANDING;
  const result = await post<{ url?: string; redirect?: boolean }>(
    `${AUTH_BASE}/sign-in/social`,
    {
      provider: "google",
      callbackURL: destination,
      errorCallbackURL: loginUrlFor(destination),
    },
  );
  if (!result?.url) throw new Error("Google sign-in is unavailable right now.");
  window.location.assign(result.url);
}
