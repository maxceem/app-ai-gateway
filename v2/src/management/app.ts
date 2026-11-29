/**
 * Everything that is not an app's own call or MCP: the management API
 * (`/v2/admin/*`), the CLI's tool catalog (`/v2/cli/*`), sign-in
 * (`/v2/auth/*`), the OAuth server (`/v2/oauth/*` and its discovery
 * documents) and the console's pages (`/v2/console/*`).
 *
 * The entry module (`../index.ts`) loads this on first use, so none of it,
 * nor the sign-in library, nor the management schemas, is evaluated on a
 * provider request's cold start (v1's lazy loading, kept). A test checks that
 * the entry module cannot reach it statically.
 *
 * Errors are this app's to map and the entry module's to format: a cf-auth
 * refusal becomes the gateway's own error here, and is thrown on for the entry
 * module's `onError`.
 */
import type { AuthState, CfAuth } from "@maxceem/cf-auth";
import { Hono } from "hono";
import { gatewayErrorOf } from "../auth/identity.ts";
import { GatewayError } from "../core/errors.ts";
import { adminAuth, type AdminVariables } from "../admin/actor.ts";
import {
  createManagementKey,
  getAdminSession,
  listAccounts,
  listCredentials,
  revokeCredential,
  selectAccount,
} from "../admin/access.ts";
import {
  checkApp,
  createApp,
  createAppKey,
  deleteApp,
  getApp,
  listAppKeys,
  listApps,
  patchApp,
  revokeAppKey,
  updateApp,
  validateApp,
  validateAppDraft,
} from "../admin/apps.ts";
import {
  cancelSubscription,
  changePlan,
  getBillingStatus,
  listBillingPlans,
  resumeSubscription,
  startCheckout,
} from "../admin/billing.ts";
import { callCliTool, listCliTools } from "../admin/cli-tools.ts";
import {
  createReservedApp,
  createReservedAppKey,
  getOperation,
  openProviderHandoff,
  openProviderKeyHandoff,
  revealOperation,
} from "../admin/handoffs.ts";
import { listModelPrices } from "../admin/prices.ts";
import {
  addPasskey,
  addSealedAppKey,
  approvePasskey,
  createAppKeyShare,
  finishSplitKeys,
  getSplitKeys,
  listAppKeyShares,
  listSplitKeyCredentials,
  removePasskey,
  revokeAppKeyShare,
  rotateSplitKeyRoot,
  turnOffSplitKeys,
  turnOnSplitKeys,
  unlockAppKey,
  unlockPasskey,
} from "../admin/split-keys.ts";
import { getAppSnippet } from "../admin/app-snippet.ts";
import { listProviderTypes } from "../admin/provider-types.ts";
import { sendSupportMessage } from "../admin/support.ts";
import { createProvider, deleteProvider, getProvider, listProviders, testProvider, updateProvider } from "../admin/providers.ts";
import { blockAppUser, getAppUser, listAppSeenUsers, listAppUsers, unblockAppUser } from "../admin/users.ts";
import { listAppJobs } from "../admin/jobs.ts";
import { getAccountUsage, getAppUsage, getAppUsageBreakdown, getAppUsageTimeseries, listAppCharges } from "../admin/usage.ts";
import { getAppAuthEventSummary, listAppAuthEvents, listAppRejectionEvents } from "../admin/diagnostics.ts";
import { getAppConversationFile, listAppConversations } from "../admin/conversations.ts";
import { CATALOG, type OperationName } from "../contracts/catalog.ts";
import { honoPath } from "../contracts/client-catalog.ts";
import { managementAnalytics } from "./analytics.ts";
import { consoleRoutes } from "./console-routes.ts";
import { identityRoutes } from "./identity-routes.ts";
import { oauthRoutes } from "./oauth-routes.ts";

type ManagementEnv = { Bindings: Env; Variables: { identity: Promise<CfAuth>; authState: AuthState } };

const app = new Hono<ManagementEnv>();

// First, so every management call is seen, its refusals included (only where the deployment binds the dataset).
app.use("*", managementAnalytics);

const path = (name: OperationName): string => honoPath(CATALOG[name].path);

const admin = new Hono<{ Bindings: Env; Variables: AdminVariables }>();
admin.use("/v2/admin/*", adminAuth);
admin.get(path("getAdminSession"), getAdminSession);
admin.get(path("listAccounts"), listAccounts);
admin.post(path("selectAccount"), selectAccount);
admin.get(path("listCredentials"), listCredentials);
admin.post(path("createManagementKey"), createManagementKey);
admin.post(path("revokeCredential"), revokeCredential);
admin.get(path("listApps"), listApps);
admin.post(path("createApp"), createApp);
admin.get(path("getApp"), getApp);
admin.put(path("updateApp"), updateApp);
admin.patch(path("patchApp"), patchApp);
admin.delete(path("deleteApp"), deleteApp);
admin.post(path("validateApp"), validateApp);
admin.post(path("validateAppDraft"), validateAppDraft);
admin.get(path("checkApp"), checkApp);
admin.get(path("getAppSnippet"), getAppSnippet);
admin.get(path("listAppKeys"), listAppKeys);
admin.post(path("createAppKey"), createAppKey);
admin.post(path("revokeAppKey"), revokeAppKey);
// Split keys (plan step 8j, phase 2): keys and iOS shares the browser makes, and the passkeys that unlock them.
admin.post(path("addSealedAppKey"), addSealedAppKey);
admin.get(path("listAppKeyShares"), listAppKeyShares);
admin.post(path("createAppKeyShare"), createAppKeyShare);
admin.post(path("revokeAppKeyShare"), revokeAppKeyShare);
admin.get(path("getSplitKeys"), getSplitKeys);
admin.post(path("unlockPasskey"), unlockPasskey);
// Split keys, phase 5: more passkeys and team members, the way back with an app key, and the credentials a rotation re-seals to.
admin.post(path("addPasskey"), addPasskey);
admin.post(path("approvePasskey"), approvePasskey);
admin.delete(path("removePasskey"), removePasskey);
admin.post(path("unlockAppKey"), unlockAppKey);
admin.get(path("listSplitKeyCredentials"), listSplitKeyCredentials);
admin.post(path("rotateSplitKeyRoot"), rotateSplitKeyRoot);
// Split keys (phase 4): moving between modes.
admin.post(path("turnOnSplitKeys"), turnOnSplitKeys);
admin.post(path("finishSplitKeys"), finishSplitKeys);
admin.post(path("turnOffSplitKeys"), turnOffSplitKeys);
admin.get(path("listAppUsers"), listAppUsers);
admin.get(path("listAppSeenUsers"), listAppSeenUsers);
admin.get(path("listAppJobs"), listAppJobs);
admin.get(path("getAccountUsage"), getAccountUsage);
admin.get(path("getAppUsage"), getAppUsage);
admin.get(path("getAppUsageTimeseries"), getAppUsageTimeseries);
admin.get(path("getAppUsageBreakdown"), getAppUsageBreakdown);
admin.get(path("listAppCharges"), listAppCharges);
admin.get(path("getAppAuthEventSummary"), getAppAuthEventSummary);
admin.get(path("listAppAuthEvents"), listAppAuthEvents);
admin.get(path("listAppRejectionEvents"), listAppRejectionEvents);
admin.get(path("listAppConversations"), listAppConversations);
admin.get(path("getAppConversationFile"), getAppConversationFile);
admin.get(path("getAppUser"), getAppUser);
admin.post(path("blockAppUser"), blockAppUser);
admin.post(path("unblockAppUser"), unblockAppUser);
admin.get(path("listModelPrices"), listModelPrices);
admin.get(path("listProviderTypes"), listProviderTypes);
admin.get(path("listProviders"), listProviders);
admin.post(path("testProvider"), testProvider);
admin.post(path("createProvider"), createProvider);
admin.get(path("getProvider"), getProvider);
admin.put(path("updateProvider"), updateProvider);
admin.delete(path("deleteProvider"), deleteProvider);
// What an agent hands to a person: a key entered in a browser, a create made once.
admin.post(path("openProviderHandoff"), openProviderHandoff);
admin.post(path("openProviderKeyHandoff"), openProviderKeyHandoff);
admin.post(path("createReservedApp"), createReservedApp);
admin.post(path("createReservedAppKey"), createReservedAppKey);
admin.get(path("getOperation"), getOperation);
admin.post(path("revealOperation"), revealOperation);
// Human support (deployments with plans and a help desk only; 404 elsewhere).
admin.post(path("sendSupportMessage"), sendSupportMessage);
// The billing page (hosted deployments only; 404 elsewhere).
admin.get(path("listBillingPlans"), listBillingPlans);
admin.get(path("getBillingStatus"), getBillingStatus);
admin.post(path("startCheckout"), startCheckout);
admin.post(path("changePlan"), changePlan);
admin.post(path("resumeSubscription"), resumeSubscription);
admin.post(path("cancelSubscription"), cancelSubscription);
// The CLI's tool catalog: the list is public, a call is the caller's.
admin.get(path("listCliTools"), listCliTools);
admin.post(path("callCliTool"), adminAuth, callCliTool);

app.route("/", admin);
app.route("/", identityRoutes);
app.route("/", oauthRoutes);
app.route("/", consoleRoutes);

// Thrown, so the entry module formats it as every other error.
app.notFound(() => {
  throw new GatewayError(404, "not_found", "Nothing is served at this path.");
});
app.onError((error) => {
  throw gatewayErrorOf(error);
});

export default app;
