import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { setVaultForTests, vaultStatus } from "../src/vault/client.ts";
import { SecretVaultConfigurationError } from "../src/vault/index.ts";
import { openSecret, sealSecret } from "../src/vault/secrets.ts";
import { localVault, TEST_VAULT_ENV } from "./local-vault.ts";

describe("the v2 Worker", () => {
  it("answers the health check", async () => {
    const response = await exports.default.fetch("https://gateway.test/v2/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "app-ai-gateway", api: "v2", vault: "ok", email: "off" });
  });

  it.each([
    ["reports misconfigured", () => Promise.resolve("misconfigured" as const)],
    ["cannot be reached", () => Promise.reject(new Error("binding gone"))],
  ])("reports a vault that %s as misconfigured, and still answers", async (_name, status) => {
    setVaultForTests((vaultEnv) => ({ ...localVault(vaultEnv), status }));
    try {
      const response = await exports.default.fetch("https://gateway.test/v2/healthz");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, vault: "misconfigured" });
    } finally {
      setVaultForTests(localVault);
    }
  });

  it("reports a vault whose status never answers as misconfigured, at the 1 s limit", async () => {
    setVaultForTests((vaultEnv) => ({ ...localVault(vaultEnv), status: () => new Promise(() => undefined) }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The health answer's own reading of the vault (`vaultStatus`), run here so the fake clock reaches it.
      const pending = vaultStatus(env);
      await vi.advanceTimersByTimeAsync(999);
      let settled = false;
      void pending.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await pending).toBe("misconfigured");
    } finally {
      vi.useRealTimers();
      setVaultForTests(localVault);
    }
  });

  it("holds none of the vault's settings, so it cannot open a key (plan step 8i)", async () => {
    expect(Object.keys(env).filter((name) => name.startsWith("SECRET_VAULT"))).toEqual([]);
    const identity: [string, string, string, string, string, string] = ["acct", "conn", "openai", "", "", ""];
    const blob = await sealSecret(TEST_VAULT_ENV, "providerKey", identity, "sk-only-the-vault-opens-this");
    await expect(Promise.resolve().then(() => openSecret(env, "providerKey", identity, blob))).rejects.toBeInstanceOf(SecretVaultConfigurationError);
  });

  it.each(["/v2", "/v2/", "/v2/apps/a/nothing", "/v1/healthz", "/", "/v2/mcp"])(
    "answers %s with a JSON 404",
    async (path) => {
      const response = await exports.default.fetch(`https://gateway.test${path}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
    },
  );

  // A browser loading one of the console's pages, which have no file of their
  // own: the Worker hands it to the console's static files, which route it.
  // The test runs without a console build, so the files answer 404, but not
  // with the API's JSON.
  it.each(["/", "/access", "/oauth/consent?id=x", "/device?user_code=ABCD-EFGH", "/settings/password", "/login/", "/settings/password/", "/apps", "/apps/my-app/limits", "/providers", "/providers/gateways", "/keys", "/prices", "/billing", "/checkout?plan=pro", "/approve/5ee48248-54f1", "/reveal/5ee48248-54f1", "/verify-email"])(
    "hands a browser's %s to the console",
    async (path) => {
      const response = await exports.default.fetch(`https://gateway.test${path}`, {
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      expect(response.headers.get("content-type") ?? "").not.toContain("application/json");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    },
  );

  // Only the console's own pages: an API path called the wrong way, or a
  // missing file, stays the API's JSON 404 even for a browser.
  it.each([
    "/v2/apps/a/auth/challenge",
    "/v2/access",
    "/assets/missing.js",
    "/nothing-here",
    "/login/missing.js",
    "/login/extra",
    "/settings/account/extra",
    "/settings/v1.2",
    "/login//",
    "/apps/my-app/limits/extra",
  ])(
    "answers a browser's %s with the API's JSON 404",
    async (path) => {
      const response = await exports.default.fetch(`https://gateway.test${path}`, {
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
    },
  );

  it("still answers a script calling a page's path with the API's JSON 404", async () => {
    const response = await exports.default.fetch("https://gateway.test/oauth/consent", {
      headers: { accept: "application/json" },
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
  });

  it("keeps the OAuth endpoints with the Worker, beside the consent page", async () => {
    const response = await exports.default.fetch("https://gateway.test/oauth/token", {
      method: "POST",
      headers: { accept: "text/html" },
    });
    // Not the console's host, so the OAuth server answers its own JSON 404.
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
  });
});

describe("the gateway's release (v1's CLI capabilities)", () => {
  async function capabilities(): Promise<Record<string, unknown>> {
    const response = await exports.default.fetch(new Request("https://gateway.test/v2/console/capabilities"));
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  it("reports its release, the one the CLI is released with", async () => {
    const gateway = (await import("../package.json")).version;
    const cli = (await import("../cli/package.json")).version;
    expect(cli).toBe(gateway);
    expect((await capabilities()).serverVersion).toBe(gateway);
  });

});
