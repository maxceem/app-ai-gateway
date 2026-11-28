/**
 * Split keys, phase 2 (plan step 8j), on a live v2 deployment whose test
 * account has them off, as every account does until it turns them on:
 *
 * - the account's state says they are off, with the salt its passkeys use;
 * - a key, an iOS share or a passkey the browser makes, and the root
 *   challenge that adding or removing a passkey needs, are only for a person
 *   signed in to the console, never for a management key;
 * - an App Attest app lists its iOS shares (none), and an app-key app has none.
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

/** Shaped as the browser sends it; nothing here is a real key, share or root. */
const PUBLIC_KEY = "A".repeat(43);
const SEALED_ROOT = `agwsplit1.${"A".repeat(43)}.${"A".repeat(64)}`;
const ROOT_PROOF = { challenge_id: "chl_aaaaaaaaaaaaaaaaaaaa", answer: "A".repeat(43) };

test("split keys are off for the account, and what the browser makes is only for a person in the console", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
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

  const sessionOnly = [
    ["POST", `/v2/admin/apps/${keyApp}/keys/sealed`, { id: "key_aaaaaaaaaaaaaaaaaaaa", name: "Smoke", key_hash: "0".repeat(64), key_prefix: "agw_AAAAAAAA", public_key: PUBLIC_KEY, sealed_root: SEALED_ROOT }],
    ["POST", `/v2/admin/apps/${attestApp}/key-shares`, { id: "shr_aaaaaaaaaaaaaaaaaaaa", name: "Smoke", public_key: PUBLIC_KEY, sealed_root: SEALED_ROOT }],
    ["POST", "/v2/admin/split-keys/challenges", { purpose: "add_passkey" }],
    [
      "POST",
      "/v2/admin/split-keys/passkeys",
      { id: "psk_aaaaaaaaaaaaaaaaaaaa", name: "Smoke", credential_id: "A".repeat(27), public_key: PUBLIC_KEY, sealed_root: SEALED_ROOT, root_proof: ROOT_PROOF },
    ],
    ["POST", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/unlock", undefined],
    ["POST", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/remove", { root_proof: ROOT_PROOF }],
  ] as const;
  for (const [method, path, body] of sessionOnly) {
    const refused = await admin(method, path, body);
    expectStatus(refused, 403, "a management key's split-key call");
    expectCode(refused.body, "session_required", "a management key's split-key call");
  }

  const shares = await admin("GET", `/v2/admin/apps/${attestApp}/key-shares`);
  expectStatus(shares, 200, "the App Attest app's iOS shares");
  same(shares.body?.shares, [], "an App Attest app has iOS shares while split keys are off");
  expectStatus(await admin("POST", `/v2/admin/apps/${attestApp}/key-shares/shr_aaaaaaaaaaaaaaaaaaaa/revoke`), 404, "revoking an iOS share that does not exist");
  expectStatus(await admin("GET", `/v2/admin/apps/${keyApp}/key-shares`), 400, "an app-key app's iOS shares");
});
