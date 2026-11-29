/**
 * Split keys, phases 2, 4 and 5 (plan step 8j), on a live v2 deployment whose
 * test account has them off, as every account does until it turns them on:
 *
 * - the account's state says they are off, with the salt its passkeys use;
 * - an App Attest app lists its iOS shares (none), and an app-key app has none;
 * - the account reports no move, and a management key cannot start one
 *   (phase 4);
 * - the account reports no signing key, and a management key can't add or
 *   remove a passkey, list the credentials a rotation re-seals to, or rotate
 *   the root (phase 5);
 * - a key an agent or the CLI asks for is made on the server as before, with
 *   no key left for the person to make in the console (phase 5b: that
 *   happens only once split keys are on).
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

test("split keys are off for the account, and an App Attest app lists its iOS shares", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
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

  const shares = await admin("GET", `/v2/admin/apps/${attestApp}/key-shares`);
  expectStatus(shares, 200, "the App Attest app's iOS shares");
  same(shares.body?.shares, [], "an App Attest app has iOS shares while split keys are off");
  expectStatus(await admin("POST", `/v2/admin/apps/${attestApp}/key-shares/shr_aaaaaaaaaaaaaaaaaaaa/revoke`), 404, "revoking an iOS share that does not exist");
  expectStatus(await admin("GET", `/v2/admin/apps/${keyApp}/key-shares`), 400, "an app-key app's iOS shares");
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
    public_key: "A".repeat(43),
    sealed_root: `agwsplit1.${"A".repeat(43)}.${"A".repeat(64)}`,
    tag: "A".repeat(86),
    root_public_key: "A".repeat(43),
  };
  for (const [method, path, body, what] of [
    ["POST", "/v2/admin/split-keys/passkeys", passkey, "a management key adding a passkey"],
    ["DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa", undefined, "a management key removing a passkey"],
    ["GET", "/v2/admin/split-keys/credentials", undefined, "a management key listing the credentials"],
    [
      "POST",
      "/v2/admin/split-keys/rotate",
      {
        root_public_key: "A".repeat(43),
        new_root_public_key: "B".repeat(43),
        new_signing_public_key: "C".repeat(43),
        signature: "A".repeat(86),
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

test("with split keys off, a key an agent asks for is made on the server as before, with nothing left to make in the console", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const app = await createApp("Smoke split keys (reserved key)", { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } });
  const path = `/v2/admin/reserved/apps/${app}/keys`;
  const reserved = await admin("POST", path, { name: "Smoke reserved key" });
  expectStatus(reserved, 200, "reserving a key");
  same(reserved.body?.state, "reserved", "the key is not reserved");
  const created = await admin("POST", path, { name: "Smoke reserved key", handle: reserved.body?.handle });
  expectStatus(created, 200, "creating the reserved key");
  same(created.body?.state, "created", "the reserved key is not created");
  check(typeof created.body?.api_key?.id === "string", "the server made no key while split keys are off");
  same(created.body?.key_to_make, undefined, "a key is left to make in the console while split keys are off");
  const status = await admin("GET", `/v2/admin/operations/${checkId(created.body?.id, "the operation id")}`);
  expectStatus(status, 200, "the operation");
  same(status.body?.result?.key_to_make, undefined, "the operation leaves a key to make while split keys are off");
});
