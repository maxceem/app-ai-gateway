/**
 * Split keys, phases 2, 4 and 5 (plan step 8j), on a live v2 deployment whose
 * test account has them off, as every account does until it turns them on:
 *
 * - the account's state says they are off, with the salt its passkeys use;
 * - an App Attest app's keys are refused with `split_keys_off`, which says
 *   why, and an app-key app lists its keys at the same address;
 * - the account reports no move, and a management key cannot start one
 *   (phase 4);
 * - `on_by_default` and `turned_off_at` come only while split keys are off,
 *   and a management key can't turn split keys off;
 * - the account reports no signing key, and a management key can't add or
 *   remove a passkey, list the credentials a rotation re-seals to, or rotate
 *   the root (phase 5);
 * - an agent's app create that asks for no first key still gets its key from
 *   the server, with no Keys page to send the person to: that happens only
 *   once split keys are on (phase 5b);
 * - a key step, where a person makes an app key with their passkey, is
 *   refused with `split_keys_off`, for both kinds of app: the server makes
 *   keys itself then.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * Everything is made through the management API and removed afterwards.
 * Skipped when either is not set.
 */
import { after, test } from "node:test";
import { admin, check, checkId, cleanUp, expectCode, expectStatus, same, TEST_TIMEOUT_MS } from "./support.ts";

const skip = (process.env.V2_BASE_URL ?? "") === "" || (process.env.V2_MANAGEMENT_KEY ?? "") === "" ? "V2_BASE_URL and V2_MANAGEMENT_KEY are needed" : false;

const made: string[] = [];

after(async () => {
  if (skip !== false) return;
  await cleanUp(made.map((app) => () => admin("DELETE", `/v2/admin/apps/${app}?confirm=${app}`)));
});

async function createApp(name: string, config: unknown): Promise<string> {
  const created = await admin("POST", "/v2/admin/apps", { name, config });
  expectStatus(created, 201, "the app");
  const id = checkId(created.body?.app?.id, "the app id");
  made.push(id);
  return id;
}

test("split keys are off for the account, and an App Attest app's keys are refused with split_keys_off", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const state = await admin("GET", "/v2/admin/split-keys");
  expectStatus(state, 200, "the split-key state");
  same(state.body?.mode, "off", "split keys are not off");
  same(state.body?.root_public_key, null, "a root public key is reported while split keys are off");
  check(typeof state.body?.prf_salt === "string" && /^[A-Za-z0-9_-]{43}$/u.test(state.body.prf_salt), "the passkey salt is not 32 bytes in base64url");
  check(Array.isArray(state.body?.passkeys), "the passkeys are not a list");

  const keyApp = await createApp("Smoke split keys (app key)", { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } });
  const attestApp = await createApp("Smoke split keys (App Attest)", {
    authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.smoke" } },
    routing: { providers: {} },
  });

  // The test account has split keys off, and not on by default: the app-key app above got a first key from the server.
  for (const [method, path, body, what] of [
    ["GET", `/v2/admin/apps/${attestApp}/keys`, undefined, "listing an App Attest app's keys"],
    ["POST", `/v2/admin/apps/${attestApp}/keys`, { name: "Smoke" }, "making an App Attest app's key on the server"],
    ["POST", `/v2/admin/apps/${attestApp}/keys/shr_aaaaaaaaaaaaaaaaaaaa/revoke`, undefined, "revoking an App Attest app's key"],
  ] as const) {
    const refused = await admin(method, path, body);
    expectStatus(refused, 409, what);
    expectCode(refused.body, "split_keys_off", what);
    check(/split keys/iu.test(String(refused.body?.error?.message ?? "")), `the refusal of ${what} does not say why`);
  }
  const keys = await admin("GET", `/v2/admin/apps/${keyApp}/keys`);
  expectStatus(keys, 200, "an app-key app's keys");
  check(Array.isArray(keys.body?.keys) && keys.body.keys.length === 1, "an app-key app does not list its first key");
});

test("the state says whether split keys are on by default or were turned off, only while they are off, and a management key can't turn them off", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const state = await admin("GET", "/v2/admin/split-keys");
  expectStatus(state, 200, "the split-key state");
  const onByDefault: unknown = state.body?.on_by_default;
  const turnedOffAt: unknown = state.body?.turned_off_at;
  check(onByDefault === undefined || onByDefault === true, "on_by_default is neither absent nor true");
  check(turnedOffAt === undefined || (typeof turnedOffAt === "string" && !Number.isNaN(Date.parse(turnedOffAt))), "turned_off_at is not a time");
  check(onByDefault === undefined || turnedOffAt === undefined, "an account is both on by default and turned off");
  check(state.body?.mode === "off" || (onByDefault === undefined && turnedOffAt === undefined), "on_by_default or turned_off_at is reported while split keys are not off");

  const refused = await admin("POST", "/v2/admin/split-keys/turn-off", {});
  expectStatus(refused, 403, "a management key turning split keys off");
  expectCode(refused.body, "session_required", "a management key turning split keys off");
  same((await admin("GET", "/v2/admin/split-keys")).body?.turned_off_at, turnedOffAt, "a management key changed the turned-off choice");
});

test("the account is not moving to split keys, and a management key cannot start the move", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const state = await admin("GET", "/v2/admin/split-keys");
  expectStatus(state, 200, "the split-key state");
  same(state.body?.migration ?? null, null, "the account reports a move while split keys are off");

  // A well-formed passkey, so the refusal is about who asks.
  const passkey = { credential_id: "c21va2UtcGFzc2tleS1pZA", name: "Smoke passkey", public_key: "A".repeat(43) };
  const refused = await admin("POST", "/v2/admin/split-keys/turn-on", { passkey });
  expectStatus(refused, 403, "a management key turning split keys on");
  expectCode(refused.body, "session_required", "a management key turning split keys on");
  same((await admin("GET", "/v2/admin/split-keys")).body?.mode, "off", "split keys moved for the account");
});

test("the account has no signing key, and a management key cannot add or remove a passkey, or rotate the root", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const state = await admin("GET", "/v2/admin/split-keys");
  expectStatus(state, 200, "the split-key state");
  same(state.body?.signing_public_key, null, "a signing key is reported while split keys are off");

  // Well-formed bodies, so each refusal is about who asks.
  const passkey = {
    id: "psk_aaaaaaaaaaaaaaaaaaaa",
    credential_id: "c21va2UtcGFzc2tleS1pZA",
    name: "Smoke passkey",
    public_key: "A".repeat(1622),
    sealed_root: `agwsplit2.${"A".repeat(1494)}.${"A".repeat(64)}`,
    tag: "A".repeat(3227),
    root_public_key: "A".repeat(1622),
  };
  for (const [method, path, body, what] of [
    ["POST", "/v2/admin/split-keys/passkeys", passkey, "a management key adding a passkey"],
    ["DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa", undefined, "a management key removing a passkey"],
    ["GET", "/v2/admin/split-keys/credentials", undefined, "a management key listing the credentials"],
    [
      "POST",
      "/v2/admin/split-keys/rotate",
      {
        root_public_key: "A".repeat(1622),
        new_root_public_key: "B".repeat(1622),
        new_signing_public_key: "C".repeat(1750),
        signature: "A".repeat(3227),
        keyslots: [],
        dropped: [],
        remove_provider_keys: true,
      },
      "a management key rotating the root",
    ],
  ] as const) {
    const refused = await admin(method, path, body);
    expectStatus(refused, 403, what);
    expectCode(refused.body, "session_required", what);
  }
  same((await admin("GET", "/v2/admin/split-keys")).body?.passkeys, [], "a passkey was added");
});

test("with split keys off, an app an agent creates with no first key asked for still gets its key, with no Keys page named", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const document = { name: "Smoke split keys (agent app)", config: { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } }, without_first_key: true };
  const reserved = await admin("POST", "/v2/admin/reserved/apps", document);
  expectStatus(reserved, 200, "reserving the app");
  same(reserved.body?.state, "reserved", "the app is not reserved");
  const created = await admin("POST", "/v2/admin/reserved/apps", { ...document, handle: reserved.body?.handle });
  expectStatus(created, 200, "creating the reserved app");
  made.push(checkId(created.body?.app?.id, "the app id"));
  check(typeof created.body?.api_key?.id === "string", "the server made no first key while split keys are off");
  same(created.body?.make_key_at, undefined, "a Keys page is named while split keys are off");
});

test("with split keys off, a key step a person would make an app key on is refused with split_keys_off", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const server = await createApp("Smoke split keys (key step)", { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } });
  const ios = await createApp("Smoke split keys (key step, App Attest)", {
    authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.smoke" } },
    routing: { providers: {} },
  });
  for (const app of [server, ios]) {
    const refused = await admin("POST", `/v2/admin/apps/${app}/key-handoffs`, { name: "Smoke" });
    expectStatus(refused, 409, "a key step with split keys off");
    expectCode(refused.body, "split_keys_off", "a key step with split keys off");
  }
});
