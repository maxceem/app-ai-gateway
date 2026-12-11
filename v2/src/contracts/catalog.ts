/**
 * Every v2 API operation, declared once.
 *
 * Each entry says its method, path, parameters, bodies and the text of the
 * published document. The OpenAPI document (`./openapi.ts`), the Worker's
 * routes, the console and the CLI all derive from it. Adding an endpoint means
 * adding an entry here and mounting its handler.
 *
 * Plain `zod`, never `@hono/zod-openapi`: the console and the CLI import this
 * module, and must not pull in Hono with it.
 *
 * Provider requests (`/v2/apps/{app}/proxy/{provider}/...`) are not listed
 * here. They follow the provider descriptions in `src/providers/`.
 */
import { z } from "zod";
import {
  AppCreateRequestSchema,
  AppDeleteResponseSchema,
  AppKeyCreateRequestSchema,
  AppKeySchema,
  AppKeyListResponseSchema,
  AppKeyRevokeResponseSchema,
  AppListResponseSchema,
  AppResponseSchema,
  AppUpdateRequestSchema,
  AppCheckResponseSchema,
  AppSnippetResponseSchema,
  AppDraftValidateResponseSchema,
  AppPatchRequestSchema,
  AppValidateRequestSchema,
  AppValidateResponseSchema,
  CreatedAppKeySchema,
  CreatedAppResponseSchema,
  EndUserBlockResponseSchema,
  EndUserListQuerySchema,
  SeenUserListQuerySchema,
  SeenUserListResponseSchema,
  JobListQuerySchema,
  ConversationFileListSchema,
  ConversationFileQuerySchema,
  ConversationListQuerySchema,
  JobListResponseSchema,
  EndUserListResponseSchema,
  EndUserQuerySchema,
  EndUserResponseSchema,
  PriceListResponseSchema,
  ProviderTypeListResponseSchema,
  ProviderCreateRequestSchema,
  ProviderDeleteResponseSchema,
  ProviderListResponseSchema,
  ProviderResponseSchema,
  ProviderTestRequestSchema,
  ProviderTestResponseSchema,
  ProviderUpdateRequestSchema,
} from "./admin.ts";
import {
  AccountListResponseSchema,
  AccountSelectRequestSchema,
  AdminSessionResponseSchema,
  ConsentAllowRequestSchema,
  ConsentDetailsResponseSchema,
  ConsentProofSchema,
  ConsentRedirectResponseSchema,
  ConfirmEmailVerificationRequestSchema,
  ConfirmEmailVerificationResponseSchema,
  ConsoleCapabilitiesSchema,
  CreatedManagementKeyResponseSchema,
  CredentialListResponseSchema,
  CredentialResponseSchema,
  DeviceAnswerResponseSchema,
  DeviceApproveRequestSchema,
  DeviceCodeRequestSchema,
  DeviceDetailsResponseSchema,
  DeviceLookupRequestSchema,
  DeviceLookupResponseSchema,
  ManagementKeyCreateRequestSchema,
  SendVerificationEmailRequestSchema,
  SendVerificationEmailResponseSchema,
} from "./access.ts";
import { SupportMessageRequestSchema, SupportMessageResponseSchema } from "./support.ts";
import {
  BillingCancelRequestSchema,
  BillingCancelResponseSchema,
  BillingChangeRequestSchema,
  BillingResumeRequestSchema,
  BillingChangeResponseSchema,
  BillingCheckoutRequestSchema,
  BillingCheckoutResponseSchema,
  BillingPlansResponseSchema,
  BillingStatusResponseSchema,
} from "./billing.ts";
import { CLIENT_CATALOG } from "./client-catalog.ts";
import {
  AppKeyHandoffCompleteRequestSchema,
  AppKeyHandoffDetailsResponseSchema,
  AppKeyHandoffRequestSchema,
  HandoffAnswerResponseSchema,
  HandoffDetailsResponseSchema,
  HandoffProofSchema,
  HandoffSubmitRequestSchema,
  OpenedAppKeyHandoffResponseSchema,
  OpenedHandoffResponseSchema,
  OperationStatusResponseSchema,
  ProviderHandoffRequestSchema,
  ProviderKeyHandoffRequestSchema,
  ReservedAppKeyRequestSchema,
  ReservedAppKeyResponseSchema,
  ReservedAppRequestSchema,
  ReservedAppResponseSchema,
  RevealedOperationResponseSchema,
} from "./handoffs.ts";
import {
  AccountUsageResponseSchema,
  AppUsageResponseSchema,
  ChargeListQuerySchema,
  ChargeListResponseSchema,
  UsageBreakdownQuerySchema,
  UsageBreakdownResponseSchema,
  UsageMonthQuerySchema,
  UsageRangeQuerySchema,
  UsageTimeseriesResponseSchema,
} from "./usage.ts";
import {
  AuthEventListQuerySchema,
  AuthEventListResponseSchema,
  AuthEventSummaryQuerySchema,
  AuthEventSummaryResponseSchema,
  RejectionEventListQuerySchema,
  RejectionEventListResponseSchema,
} from "./diagnostics.ts";
import { CliToolCallRequestSchema, CliToolCallResponseSchema, CliToolCatalogResponseSchema } from "./cli.ts";
import {
  PasskeyAddRequestSchema,
  PasskeyUnlockResponseSchema,
  SealedAppKeyCreateRequestSchema,
  SplitKeyCredentialsResponseSchema,
  SplitKeysRotateRequestSchema,
  SplitKeysRotateResponseSchema,
  SplitKeysFinishRequestSchema,
  SplitKeysFinishResponseSchema,
  SplitKeysResponseSchema,
  SplitKeysTurnOffRequestSchema,
  SplitKeysTurnOnRequestSchema,
} from "./split-keys.ts";
import type { OperationSpec } from "./operation.ts";

export { ErrorResponseSchema, HealthResponseSchema, type ErrorResponse, type HttpMethod, type OperationSpec, type SecurityKind } from "./operation.ts";

const APP_PARAM = { app: { description: "The app id." } } as const;

const PROVIDER_PARAM = { id: { description: "The provider connection id." } } as const;

const USER_PARAMS = { app: { description: "The app id." }, user: { description: "The end user id." } } as const;

/** Errors a create can answer with when the account's plan sets a ceiling. */
const PLAN_CAP_ERRORS = {
  402: "The account can't create this right now.",
  409: "A limit on the account is reached (`billing_plan_limit_reached`, with `limit` and `used`).",
  503: "The account's limits could not be read, so nothing was saved. Retry shortly.",
} as const;

/** Errors every management route can answer with. */
const ADMIN_ERRORS = {
  400: "The request is invalid.",
  401: "A valid management key, OAuth token or console sign-in is required.",
  403: "The credential has only the read grant, or its owner is not an account owner or admin. A console tab naming an account the person is not a member of (`x-account-id`) is refused with `account_forbidden`.",
  404: "The app, key or provider connection does not exist in this account.",
} as const;

/** Errors the operations only a person signed in to the console may call can answer with. */
const SESSION_ONLY_ERRORS = {
  400: "The request is invalid.",
  401: "A valid console sign-in is required.",
  403: "Only a person signed in to the console can do this (`session_required`), the account role is too low, or the tab names an account the person is not a member of (`account_forbidden`).",
  404: "Not found.",
} as const;

const BILLING_ACTION_ERRORS = {
  ...SESSION_ONLY_ERRORS,
  403: "Only a person signed in to the console can do this (`session_required`), only an owner or admin can (`forbidden`), or the billing service does not allow it for this account (`billing_action_forbidden`).",
  404: "This deployment has no billing (`not_found`), or the plan or price does not exist (`billing_not_found`).",
  409: "Nothing was changed. The account already has a live or just-paid subscription, an earlier checkout is still open or being paid, or the subscription is paused (`billing_conflict`). Or the subscription is not the one the dialog showed (`subscription_changed`), or the plan's price changed since it was shown (`price_changed`): reload and check before trying again.",
  502: "The billing service could not be reached, or answered a payment page outside the configured payment hosts (`billing_unavailable`).",
  504: "Starting a checkout: the billing service did not answer in time, so the outcome is unknown (`billing_outcome_unknown`). Check the billing status before trying again.",
} as const;

/** Errors the console's own pages can answer with. */
const CONSOLE_PAGE_ERRORS = {
  400: "The request is invalid.",
  403: "The request did not come from the console's own page, or the proof or code is wrong.",
  404: "Not served here (only on the console's origin, with OAuth set up), or nothing pending has this id.",
  409: "Someone else already answered it, or it was denied.",
  410: "It expired.",
  429: "Too many attempts from this network address. Carries Retry-After.",
} as const;

const CONSENT_PARAM = { id: { description: "The authorization id from the consent link." } } as const;
const OPERATION_PARAM = { id: { description: "The operation's id, as the call that opened or reserved it answered." } } as const;

/** Errors a reserved create can answer with, beside the create's own. */
const RESERVATION_ERRORS = {
  404: "`operation_not_found`: this server never gave out that handle. Otherwise the app does not exist in this account.",
  409: "`operation_mismatch`: the handle was reserved for other arguments or another account. `already_completed`: it was executed too long ago to repeat its answer. `conflict`: another call is executing it; nothing was written. `billing_plan_limit_reached`: a limit on the account is reached.",
  410: "`operation_expired`: the reservation lapsed, 15 minutes after it was made, before it was executed.",
} as const;
const DEVICE_PARAM = { id: { description: "The id the code lookup answered." } } as const;

/** Errors the split-key operations a browser calls with what it made can answer with (plan step 8j). */
const SPLIT_KEY_ERRORS = {
  ...SESSION_ONLY_ERRORS,
  403: "Only a person signed in to the console can do this (`session_required`), only an owner or admin can (`forbidden`), or the tab names an account the person is not a member of (`account_forbidden`).",
  409: "Split keys are off for this account (`split_keys_off`), the id is already taken or the account's root is not the one the browser used (`conflict`), or a limit on the account is reached (`billing_plan_limit_reached`, with `limit` and `used`).",
} as const;

/** What an iOS app's keys answer while split keys are off: App Attest alone checks its installs then. */
const IOS_KEYS_OFF =
  "An iOS app has publishable keys only with split keys: while they are off for the account, App Attest alone checks each install, and the app's keys are refused with `split_keys_off`.";

/** What a server-made key answers on an account with split keys on. */
const SERVER_KEY_REFUSED = "With split keys on, the server never makes an app key: it is made in the console (`split_keys_unsupported`).";

const PASSKEY_PARAM = { passkey: { description: "The passkey's id." } } as const;

export const CATALOG = {
  ...CLIENT_CATALOG,
  listApps: {
    method: "GET",
    path: "/v2/admin/apps",
    tags: ["Admin applications"],
    summary: "List apps",
    security: "management",
    response: AppListResponseSchema,
    responseDescription: "Every app of the account.",
    errors: ADMIN_ERRORS,
  },

  createApp: {
    method: "POST",
    path: "/v2/admin/apps",
    tags: ["Admin applications"],
    summary: "Create an app",
    description:
      "Send `name`, `config` and an optional `status`. The gateway assigns the id: the name made URL-safe plus a random suffix. Every provider connection, provider endpoint and model the config names is checked, and a model with no price is refused with `pricing_not_configured`. An app-key app gets its first key, shown once as `api_key`. On an account with split keys on the server makes no key: such a create needs `without_first_key: true` (the app then has no key until the console adds one with `addSealedAppKey`), and is otherwise refused with `split_keys_unsupported`. While the account prepares for split keys, `without_first_key: true` makes no key either, and a create without it gets its first key as before.",
    security: "management",
    request: AppCreateRequestSchema,
    status: 201,
    response: CreatedAppResponseSchema,
    responseDescription: "The app, and its first key for an app-key app.",
    errors: { ...ADMIN_ERRORS, ...PLAN_CAP_ERRORS, 409: `${PLAN_CAP_ERRORS[409]} ${SERVER_KEY_REFUSED}` },
  },

  getApp: {
    method: "GET",
    path: "/v2/admin/apps/{app}",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Get an app",
    security: "management",
    response: AppResponseSchema,
    responseDescription: "The app.",
    errors: ADMIN_ERRORS,
  },

  updateApp: {
    method: "PUT",
    path: "/v2/admin/apps/{app}",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Update an app",
    description:
      "Needs `revision`, the one the app was read at: a stale one answers `409 app_revision_conflict`, a missing one `400 app_revision_required`. The config is checked as on create.",
    security: "management",
    request: AppUpdateRequestSchema,
    response: AppResponseSchema,
    responseDescription: "The updated app.",
    errors: { ...ADMIN_ERRORS, 409: "The app changed since it was read." },
  },

  patchApp: {
    method: "PATCH",
    path: "/v2/admin/apps/{app}",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Change part of an app",
    description:
      "Applies `operations` in order to the app as `getApp` answers it, then saves the result exactly as `PUT` would: the same checks, the same errors, and nothing written unless every operation applies and the result is accepted. Each operation is RFC 6902 `add`, `replace` or `remove` at a JSON Pointer under `/name`, `/status` or `/config`, for example `{\"op\": \"replace\", \"path\": \"/config/limits/per_app/requests/per_minute\", \"value\": 600}`. A value is written as given: `null` sets a limit to unlimited, and only `remove` deletes. Needs `revision`, as `PUT` does. An operation that cannot apply answers `400 invalid_request` naming its index.",
    security: "management",
    request: AppPatchRequestSchema,
    response: AppResponseSchema,
    responseDescription: "The app after the change.",
    errors: { ...ADMIN_ERRORS, 409: "The app changed since it was read." },
  },

  validateApp: {
    method: "POST",
    path: "/v2/admin/apps/{app}/validate",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Check an edit of an app without saving it",
    description:
      "Judged as an update of this app would be. After a provider connection is deleted, an edit may keep that connection's routing entry only if the entry is unchanged; an added or changed entry for it is refused. Needs only the read grant: nothing is saved.",
    security: "management",
    request: AppValidateRequestSchema,
    response: AppValidateResponseSchema,
    responseDescription: "The edit would be accepted.",
    errors: ADMIN_ERRORS,
  },

  validateAppDraft: {
    method: "POST",
    path: "/v2/admin/app-drafts/validate",
    tags: ["Admin applications"],
    summary: "Check a new app's settings without saving them",
    description: "Judged as a create would be, against the account's current provider connections and prices. Needs only the read grant.",
    security: "management",
    request: AppValidateRequestSchema,
    response: AppDraftValidateResponseSchema,
    responseDescription: "The settings would be accepted.",
    errors: ADMIN_ERRORS,
  },

  checkApp: {
    method: "GET",
    path: "/v2/admin/apps/{app}/check",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Check whether an app is ready to serve requests",
    description:
      "Checks the stored config as an update would, and lists every provider connection its routes and Custom Endpoints name, with its status (a disabled one as disabled, a deleted one as missing). `ready` means the app is active and at least one connection its routes or Custom Endpoints use can be reached: one that is active, or, for a Custom Endpoint, a first connection turned off with an active fallback. It checks connection status only, not that a request will serve: only a successful app request confirms it. The example requests (`getAppSnippet`) are built from the settings and send nothing; they can be the starting point when the person has asked for a test. It sends no provider request, and `limitations` says what it did not try. A stored config that would no longer be accepted answers `400` with the reason.",
    security: "management",
    response: AppCheckResponseSchema,
    responseDescription: "What the check found, and what it did not try.",
    errors: ADMIN_ERRORS,
  },

  deleteApp: {
    method: "DELETE",
    path: "/v2/admin/apps/{app}",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Delete an app",
    description: "Pass `?confirm=<app-id>`. The app, its keys, end users and App Attest keys are deleted. Its usage history stays.",
    security: "management",
    query: z.object({ confirm: z.string() }),
    response: AppDeleteResponseSchema,
    responseDescription: "The app was deleted.",
    errors: ADMIN_ERRORS,
  },

  listAppKeys: {
    method: "GET",
    path: "/v2/admin/apps/{app}/keys",
    params: APP_PARAM,
    tags: ["Admin app keys"],
    summary: "List an app's keys",
    description: `A server app's secret keys, or an iOS app's publishable keys. A server app sends its secret key with every request, and keeps it secret. An iOS app includes its publishable key, which is safe to ship in the app, and sends it when it gets a token at \`/auth/token\`, only with split keys: then the key lets the gateway open your provider keys for the app's requests. ${IOS_KEYS_OFF}`,
    security: "management",
    response: AppKeyListResponseSchema,
    responseDescription: "The app's keys, without the keys themselves. \`last_used_at\` of an iOS app's key is when an install last sent it.",
    errors: { ...ADMIN_ERRORS, 409: IOS_KEYS_OFF },
  },

  createAppKey: {
    method: "POST",
    path: "/v2/admin/apps/{app}/keys",
    params: APP_PARAM,
    tags: ["Admin app keys"],
    summary: "Create an app key",
    security: "management",
    description:
      "A person makes each app key in the console with their passkey (`addSealedAppKey`), and an agent asks them for one with `openAppKeyHandoff`. This route makes a server app's secret key only where the gateway makes keys itself; otherwise it is refused with `split_keys_unsupported`.",
    request: AppKeyCreateRequestSchema,
    status: 201,
    response: CreatedAppKeySchema,
    responseDescription: "The new key, shown once.",
    errors: { ...ADMIN_ERRORS, ...PLAN_CAP_ERRORS, 409: `${PLAN_CAP_ERRORS[409]} ${SERVER_KEY_REFUSED} ${IOS_KEYS_OFF}` },
  },

  addSealedAppKey: {
    method: "POST",
    path: "/v2/admin/apps/{app}/keys/sealed",
    params: APP_PARAM,
    tags: ["Admin app keys"],
    summary: "Add an app key the browser made",
    description:
      "For an account with split keys on, or preparing for them. The console unlocks the account's root with a passkey, makes the key, derives the key's X-Wing key pair (X25519 joined with ML-KEM-768) from it, and seals the root to the key's public key. It sends only the key's id, public key, that keyslot and the key's root-made tag (`tag`, which names the key's app): the key itself and the root never reach the server. The key pair's 32-byte X-Wing private key is HKDF-SHA256 of the whole key, with an empty salt and the info `agw credential key v2`. The server stores the key only if its tag checks out.\n\nA server app's secret key is `sec_` and 48 letters or digits (older keys start with `agw_`), with an id `key_` and 20 lower-case letters or digits; the console also sends its hash and prefix. An iOS app's publishable key is its id (`pub_` and 20 lower-case letters or digits), a dot, and 32 to 128 base64url characters from at least 32 random bytes; it has no hash or prefix. The app sends it at `/auth/token` (`publishable_key`). To rotate an iOS app's publishable key, ship an app version with a new one, then revoke the old one.",
    security: "session",
    request: SealedAppKeyCreateRequestSchema,
    status: 201,
    response: AppKeySchema,
    responseDescription: "The new key, without the key itself.",
    errors: SPLIT_KEY_ERRORS,
  },

  revokeAppKey: {
    method: "POST",
    path: "/v2/admin/apps/{app}/keys/{key}/revoke",
    params: { ...APP_PARAM, key: { description: "The key id." } },
    tags: ["Admin app keys"],
    summary: "Revoke an app key",
    description:
      "A server app's secret key is refused within a minute, once the gateway's key cache runs out. An iOS app's publishable key goes into no new token: once split keys are on, token exchanges that send it are refused; while the account prepares, they still succeed, without it. Tokens it already gave keep opening keys until the gateway's one-minute cache runs out, and work that already holds sealed keys (jobs, live sessions) keeps them until its own expiry.",
    security: "management",
    response: AppKeyRevokeResponseSchema,
    responseDescription: "The revoked key.",
    errors: { ...ADMIN_ERRORS, 409: IOS_KEYS_OFF },
  },

  getSplitKeys: {
    method: "GET",
    path: "/v2/admin/split-keys",
    tags: ["Admin split keys"],
    summary: "Get the account's split-key state and passkeys",
    description:
      "With split keys on, a stolen copy of the gateway's data cannot open the account's provider keys: they open only with a credential the account holds (an app key or a passkey in the console). The passkeys listed here only unlock keys in the console; they are not a way to sign in.",
    security: "management",
    response: SplitKeysResponseSchema,
    responseDescription: "The account's split-key mode, its root's public key, and its passkeys.",
    errors: ADMIN_ERRORS,
  },

  unlockPasskey: {
    method: "POST",
    path: "/v2/admin/split-keys/passkeys/{passkey}/unlock",
    params: PASSKEY_PARAM,
    tags: ["Admin split keys"],
    summary: "Get a passkey's keyslot, to unlock the account's root in the browser",
    description:
      "The browser evaluates the passkey's PRF extension with the account's `prf_salt` (`getSplitKeys`) and derives an X-Wing key pair from the output: its 32-byte X-Wing private key is HKDF-SHA256 of the output, with an empty salt and the info `agw passkey key v2`. With it, it opens the answer, and so holds the account's root for as long as the page keeps it. It needs the root to make an app key. The server never sees the PRF output and never checks the passkey's signatures: a wrong passkey simply cannot open its keyslot. Signing in does not change. The first passkey is added when split keys are turned on (`turnOnSplitKeys`); more with `addPasskey`.",
    security: "session",
    response: PasskeyUnlockResponseSchema,
    responseDescription: "The passkey's keyslot, still sealed to the passkey.",
    errors: { ...SPLIT_KEY_ERRORS, 404: "No passkey of this account has this id.", 409: "Split keys are off for this account (`split_keys_off`)." },
  },

  addPasskey: {
    method: "POST",
    path: "/v2/admin/split-keys/passkeys",
    tags: ["Admin split keys"],
    summary: "Add a passkey, with the account's root",
    description:
      "For another device, or another person of the account, added by someone who can already unlock. In the same browser, the new passkey is made with the PRF extension and evaluated with the account's `prf_salt`; the browser derives its X-Wing public key from the PRF output, which never reaches the server. It unlocks the account's root with an existing passkey, seals the root to the new public key (bound to the account, the new passkey's id and `passkey`), and signs the passkey's root-made tag. The server stores it only if the tag checks out with the account's `signing_public_key`, so a console sign-in without the root can't add a passkey that unlocks. The browser picks the id (`psk_` and 20 lower-case letters or digits), since the keyslot is bound to it.",
    security: "session",
    request: PasskeyAddRequestSchema,
    status: 201,
    response: SplitKeysResponseSchema,
    responseDescription: "The account's split-key state, with the new passkey.",
    errors: {
      ...SPLIT_KEY_ERRORS,
      400: "The request is invalid, or the tag was not made with the account's root for this passkey (`invalid_request`).",
      409: "Split keys are off for this account (`split_keys_off`), the passkey or id is taken already, or the account's root is not the one the browser used (`conflict`).",
    },
  },

  removePasskey: {
    method: "DELETE",
    path: "/v2/admin/split-keys/passkeys/{passkey}",
    params: PASSKEY_PARAM,
    tags: ["Admin split keys"],
    summary: "Remove a passkey",
    description:
      "Removes a passkey's keyslot, so it unlocks nothing. Its id stays taken until split keys are turned off, so it can't be added again. The last one can't be removed while split keys are on or moving: turn split keys off instead. Removing a passkey doesn't change the root; to make sure a removed passkey's copy of the root is worth nothing, rotate the root.",
    security: "session",
    response: SplitKeysResponseSchema,
    responseDescription: "The account's split-key state, without the passkey.",
    errors: {
      ...SPLIT_KEY_ERRORS,
      404: "No passkey of this account has this id.",
      409: "It is the account's last passkey (`conflict`).",
    },
  },

  listSplitKeyCredentials: {
    method: "GET",
    path: "/v2/admin/split-keys/credentials",
    tags: ["Admin split keys"],
    summary: "List every credential that holds the account's root",
    description:
      "Every active app key and passkey that has a keyslot, with its app, public key and root-made tag. Rotating the root in the browser checks each tag with the signing key the old root gives, and seals the new root only to the credentials whose tag checks out.",
    security: "session",
    response: SplitKeyCredentialsResponseSchema,
    responseDescription: "The account's credentials with keyslots.",
    errors: { ...SPLIT_KEY_ERRORS, 409: "Split keys are off for this account (`split_keys_off`)." },
  },

  turnOnSplitKeys: {
    method: "POST",
    path: "/v2/admin/split-keys/turn-on",
    tags: ["Admin split keys"],
    summary: "Prepare for split keys, with the first passkey",
    description:
      "Starts preparing for split keys (`mode` becomes `migrating`). The console registers a passkey with the PRF extension, evaluates it with the account's `prf_salt` (`getSplitKeys`), and sends the passkey's credential id, a name, and the X-Wing public key it derives from the PRF output, which never reaches the server. The vault makes the account's root and seals it only to that public key, as the passkey's keyslot; no other copy of the root is kept. While the account prepares, split keys protect nothing yet: the provider keys stay sealed as with split keys off, and every app key, iOS app and stored key keeps working as before. New app keys are made in the console, each with its keyslot, to replace the old ones before split keys are turned on (`finishSplitKeys`). An old app key never gets a keyslot. A passkey belongs to the console's address: moving the console to another domain loses the unlock.",
    security: "session",
    request: SplitKeysTurnOnRequestSchema,
    response: SplitKeysResponseSchema,
    responseDescription: "The account's split-key state, now `migrating`, with its first passkey.",
    errors: { ...SPLIT_KEY_ERRORS, 409: "Split keys are already on for this account, or it is already preparing for them (`conflict`)." },
  },

  finishSplitKeys: {
    method: "POST",
    path: "/v2/admin/split-keys/finish",
    tags: ["Admin split keys"],
    summary: "Turn split keys on, after preparing",
    description:
      "Turns split keys on at once (`mode` becomes `on`). In one pass, every provider key and Cloudflare token is sealed to the root in place of the one the vault's key alone opens. Every app key in `migration.unenrolled_api_keys` (`getSplitKeys`) is revoked, since it has no keyslot, and an iOS app's token exchange without an app key is refused from now on: pass the listed ids to confirm. This is the one step that stops credentials that used to work. A gateway token that carries its credential keeps working; one issued without it stops working until the app exchanges it again. A fal job still running then is no longer found, and keeps its estimated charge.",
    security: "session",
    request: SplitKeysFinishRequestSchema,
    response: SplitKeysFinishResponseSchema,
    responseDescription: "Split keys are on, and the app keys revoked.",
    errors: {
      ...SPLIT_KEY_ERRORS,
      409: "Split keys are off for this account (`split_keys_off`); they are on already, a key without a keyslot is not in the list, or a connection or key changed while it ran: read the state again and try again (`conflict`).",
      503: "A stored key could not be sealed to the root; nothing was changed (`service_unavailable`).",
    },
  },

  turnOffSplitKeys: {
    method: "POST",
    path: "/v2/admin/split-keys/turn-off",
    tags: ["Admin split keys"],
    summary: "Turn split keys off",
    description:
      "Goes back to split keys off, and remembers that someone chose it (`turned_off_at`). For an account that never set them up, nothing else changes: an account with split keys on by default (`on_by_default`) then has them off, and its app keys are made by the gateway again. Otherwise the root, every keyslot and the passkeys are deleted. iOS apps' app keys are deleted too; gateway tokens that carry one keep working without it. While the account prepares nothing else changes: the keys the vault's key alone opens were never replaced, so every request keeps working. Once split keys are on, the stored provider keys and Cloudflare tokens open only with the root, so they are removed too, which needs `remove_provider_keys: true`. Every request through those connections then fails (`provider_unavailable`, the provider credential is missing) until each key is entered again, sealed as with split keys off. Other edits to such a connection, or deleting it, still work. A connection that goes through Cloudflare AI Gateway keeps its gateway: when only its token is entered again, your gateway uses the keys stored in Cloudflare, or the provider answers `401`. No Worker ever sees the root.",
    security: "session",
    request: SplitKeysTurnOffRequestSchema,
    response: SplitKeysResponseSchema,
    responseDescription: "The account's split-key state, now `off`.",
    errors: {
      ...SPLIT_KEY_ERRORS,
      400: "Once split keys are on, the body lacks `remove_provider_keys: true` (`invalid_request`).",
      409: "Split keys were already turned off for this account (`split_keys_off`), or they changed meanwhile (`conflict`).",
    },
  },

  rotateSplitKeyRoot: {
    method: "POST",
    path: "/v2/admin/split-keys/rotate",
    tags: ["Admin split keys"],
    summary: "Rotate the account's root",
    description:
      "After a suspected leak of the root or of a credential. Only once split keys are on; while preparing, turn split keys off and prepare again instead. The browser unlocks the current root with a passkey, makes a new root, and lists the credentials (`listSplitKeyCredentials`). It checks each one's tag with the current root's signing key, seals the new root to every credential whose tag checks out, signs each a new tag, and signs the request with the current root. In one write, the server replaces the root, its signing key and every keyslot, and removes every stored provider key and Cloudflare token, as turning split keys off once they are on does: the new root can't open them, and no Worker ever sees a root or a provider key to re-seal them. So every request through each connection fails (`provider_unavailable`, the provider credential is missing) until its key is entered again, which seals it to the new root; another isolate may take up to a minute to use the new root. Credentials without a valid tag lose their keyslot: in the same write their app keys are revoked and their passkeys removed, so nothing active is left without one, and the answer lists them. Rotate the old provider keys at each provider too, and enter the new ones: copies sealed to the old root stay in the gateway's restore points for up to 30 days. Copies already in use keep working until they expire, within about an hour: open relay sessions, fal job checks and ElevenLabs conversation lookups. A stalled database can keep serving cached keys for up to 15 minutes.",
    security: "session",
    request: SplitKeysRotateRequestSchema,
    response: SplitKeysRotateResponseSchema,
    responseDescription: "The new root, the credentials that lost their keyslot, and the connections whose key must be entered again.",
    errors: {
      ...SPLIT_KEY_ERRORS,
      400: "The request is invalid, isn't signed with the current root, a tag doesn't check out, or no passkey is kept (`invalid_request`).",
      409: "Split keys are off for this account (`split_keys_off`); they are still moving, the current root is another one, or a credential was added or removed meanwhile (`conflict`).",
    },
  },

  listAppUsers: {
    method: "GET",
    path: "/v2/admin/apps/{app}/users",
    params: APP_PARAM,
    tags: ["Admin end users"],
    summary: "List an app's end users",
    description:
      "Users that sign-in recorded, most recently seen first, with each user's usage in `month`. User ids that only the app's charges or refusals name, such as a server app's end-user header, are listed by listAppSeenUsers. Usage per user is kept 90 days, so a month further back shows only what is left of it.",
    security: "management",
    query: EndUserListQuerySchema,
    response: EndUserListResponseSchema,
    responseDescription: "One page of end users.",
    errors: ADMIN_ERRORS,
  },

  listAppSeenUsers: {
    method: "GET",
    path: "/v2/admin/apps/{app}/seen-users",
    params: APP_PARAM,
    tags: ["Admin end users"],
    summary: "List user ids only an app's usage names",
    description:
      "User ids that the app's charges or refusals name but sign-in never recorded (`is_virtual`), such as a server app's end-user header, with each one's usage in `month`. In id order, a page at a time: pass `next_cursor` back as `cursor`. Users that listAppUsers lists are left out, so a page can hold fewer than `limit`.",
    security: "management",
    query: SeenUserListQuerySchema,
    response: SeenUserListResponseSchema,
    responseDescription: "One page of user ids only usage names.",
    errors: ADMIN_ERRORS,
  },

  getAppUser: {
    method: "GET",
    path: "/v2/admin/apps/{app}/users/{user}",
    params: USER_PARAMS,
    tags: ["Admin end users"],
    summary: "Get an end user",
    security: "management",
    query: EndUserQuerySchema,
    response: EndUserResponseSchema,
    responseDescription: "The end user, with their usage in `month`. Usage per user is kept 90 days, so a month further back shows only what is left of it.",
    errors: ADMIN_ERRORS,
  },

  blockAppUser: {
    method: "POST",
    path: "/v2/admin/apps/{app}/users/{user}/block",
    params: USER_PARAMS,
    tags: ["Admin end users"],
    summary: "Block an end user",
    description:
      "Refuses the user's sign-in and requests, and stops their live sessions at the next checkpoint. Takes effect within ten seconds everywhere. A virtual user has no row and answers 404.",
    security: "management",
    response: EndUserBlockResponseSchema,
    responseDescription: "The user's new block state.",
    errors: ADMIN_ERRORS,
  },

  unblockAppUser: {
    method: "POST",
    path: "/v2/admin/apps/{app}/users/{user}/unblock",
    params: USER_PARAMS,
    tags: ["Admin end users"],
    summary: "Unblock an end user",
    security: "management",
    response: EndUserBlockResponseSchema,
    responseDescription: "The user's new block state.",
    errors: ADMIN_ERRORS,
  },

  listAppJobs: {
    method: "GET",
    path: "/v2/admin/apps/{app}/jobs",
    params: APP_PARAM,
    tags: ["Admin jobs"],
    summary: "List an app's jobs",
    description:
      "Jobs the app submitted through the gateway in the last 89 days, such as fal queue jobs, newest first. Each shows the estimate charged at submit, what the provider's final figure corrected it by, and where it stands. Older jobs are only in the usage totals: their charges are kept 90 days.",
    security: "management",
    query: JobListQuerySchema,
    response: JobListResponseSchema,
    responseDescription: "One page of jobs.",
    errors: ADMIN_ERRORS,
  },

  getAccountUsage: {
    method: "GET",
    path: "/v2/admin/usage",
    tags: ["Admin usage"],
    summary: "Get the account's usage for a month",
    description:
      "Totals for the whole account in one UTC month, and a line per app, deleted apps included: their usage is kept. `first_usage_day` is null when the account has never made a call.",
    security: "management",
    query: UsageMonthQuerySchema,
    response: AccountUsageResponseSchema,
    responseDescription: "The account's month.",
    errors: ADMIN_ERRORS,
  },

  getAppUsage: {
    method: "GET",
    path: "/v2/admin/apps/{app}/usage",
    params: APP_PARAM,
    tags: ["Admin usage"],
    summary: "Get an app's usage for a month",
    description: "One UTC month's totals for one app, from the day totals (and month totals for days older than 400).",
    security: "management",
    query: UsageMonthQuerySchema,
    response: AppUsageResponseSchema,
    responseDescription: "The app's month.",
    errors: ADMIN_ERRORS,
  },

  getAppUsageTimeseries: {
    method: "GET",
    path: "/v2/admin/apps/{app}/usage/timeseries",
    params: APP_PARAM,
    tags: ["Admin usage"],
    summary: "Get an app's usage per day",
    description: "Totals per UTC day and provider type over a day range of at most 400 days.",
    security: "management",
    query: UsageRangeQuerySchema,
    response: UsageTimeseriesResponseSchema,
    responseDescription: "Daily buckets, oldest first.",
    errors: ADMIN_ERRORS,
  },

  getAppUsageBreakdown: {
    method: "GET",
    path: "/v2/admin/apps/{app}/usage/breakdown",
    params: APP_PARAM,
    tags: ["Admin usage"],
    summary: "Get an app's usage by one dimension",
    description:
      "Totals grouped by one dimension, largest cost first. model, provider, connection, status and unit come from the day totals, over a range of at most 400 days. user, install, provider_endpoint, custom_endpoint, price_source, measured and app_version come from the charges, kept 90 days, over a range of at most 31 days. A correction groups under its own price_source and measured, so a charge priced later shows its first price_source with no cost and the price's with the cost. v1's provider_slug is connection here (its label is the slug), cost_source is price_source, route is provider_endpoint, and endpoint is custom_endpoint. A provider_endpoint row also names its provider_type and connection, as the same endpoint text can belong to several providers. v1's provider_gateway, credential_source, model_author and service_mode have no breakdown: v2 records none of them on a charge.",
    security: "management",
    query: UsageBreakdownQuerySchema,
    response: UsageBreakdownResponseSchema,
    responseDescription: "One row per value.",
    errors: ADMIN_ERRORS,
  },

  listAppCharges: {
    method: "GET",
    path: "/v2/admin/apps/{app}/charges",
    params: APP_PARAM,
    tags: ["Admin usage"],
    summary: "List an app's charges",
    description:
      "The ledger's rows, newest first: each upstream attempt, session slice and job estimate, and each correction as its own row naming the charge it corrects. Charges are kept 90 days; older usage is only in the totals. Without filters, or with owner or user, a range covers up to 400 days and by default all charges kept. Every other filter has no index of its own: unless owner or user is given too, it is read inside at most 31 days, by default the last 30.",
    security: "management",
    query: ChargeListQuerySchema,
    response: ChargeListResponseSchema,
    responseDescription: "One page of charges.",
    errors: ADMIN_ERRORS,
  },

  getAppAuthEventSummary: {
    method: "GET",
    path: "/v2/admin/apps/{app}/auth-events/summary",
    params: APP_PARAM,
    tags: ["Admin diagnostics"],
    summary: "Summarize an app's sign-in health",
    description:
      "Over a trailing window of UTC days ending today: sign-in attempts per day by event, outcome and reason; the networks failures came from; failed charges and sampled refusals per day; the token-exchange success rate; how long users waited for an entitlement claim to reach the issuer; and how many are waiting now. Events are kept 90 days.",
    security: "management",
    query: AuthEventSummaryQuerySchema,
    response: AuthEventSummaryResponseSchema,
    responseDescription: "The app's sign-in health over the window.",
    errors: ADMIN_ERRORS,
  },

  listAppAuthEvents: {
    method: "GET",
    path: "/v2/admin/apps/{app}/auth-events",
    params: APP_PARAM,
    tags: ["Admin diagnostics"],
    summary: "List an app's sign-in attempts",
    description:
      "One row per sign-in attempt, successful or refused: challenges nobody used, App Attest registrations and token exchanges, with the outcome and reason. Newest first, kept 90 days. Only events recorded while this account owned the app are shown. Without filters, or with user, from and to each bound the read on their own, so to alone reads every event kept up to that day. An event or outcome filter has no index of its own: unless user is given too, it is read inside at most 31 days, by default the last 30.",
    security: "management",
    query: AuthEventListQuerySchema,
    response: AuthEventListResponseSchema,
    responseDescription: "One page of sign-in attempts.",
    errors: ADMIN_ERRORS,
  },

  listAppRejectionEvents: {
    method: "GET",
    path: "/v2/admin/apps/{app}/rejection-events",
    params: APP_PARAM,
    tags: ["Admin diagnostics"],
    summary: "List an app's refused requests",
    description:
      "Samples of the requests the gateway refused before they reached a provider: a limit, a model or path the app does not allow, a blocked user. At most one sample a minute per caller (and per reason, for a refusal caused by the app's settings), so counts are not exact totals. The requested model is shown only when it names a model the gateway knows, and as unrecognized otherwise: a caller's own text is never stored. Newest first, kept 90 days. Only refusals recorded while this account owned the app are shown. Without filters, or with user, from and to each bound the read on their own. A reason or scope filter has no index of its own: unless user is given too, it is read inside at most 31 days, by default the last 30.",
    security: "management",
    query: RejectionEventListQuerySchema,
    response: RejectionEventListResponseSchema,
    responseDescription: "One page of refusal samples.",
    errors: ADMIN_ERRORS,
  },

  listAppConversations: {
    method: "GET",
    path: "/v2/admin/apps/{app}/conversations",
    params: APP_PARAM,
    tags: ["Admin conversations"],
    summary: "List an app's stored conversation files",
    description:
      "The batches of stored conversations of an app with `conversations.store` on, oldest first, by the UTC day of their earliest record. Each file is gzipped JSON lines, one call and its answer per line. Media the app keeps (`conversations.keep`) is stored beside them as `<YYYY-MM-DD>/media/<sha256>.<ext>`, and named in the records as `agw-media:<name>`.",
    security: "management",
    query: ConversationListQuerySchema,
    response: ConversationFileListSchema,
    responseDescription: "One page of stored conversation files.",
    errors: ADMIN_ERRORS,
  },

  getAppConversationFile: {
    method: "GET",
    path: "/v2/admin/apps/{app}/conversations/file",
    params: APP_PARAM,
    tags: ["Admin conversations"],
    summary: "Download a stored conversation file",
    description:
      "One file the listing names, or media a record names: a batch answers as application/gzip, media as its own type. Always a download, never a page.",
    security: "management",
    query: ConversationFileQuerySchema,
    response: z.unknown(),
    responseDescription: "The file's bytes.",
    file: true,
    errors: ADMIN_ERRORS,
  },

  getAppSnippet: {
    method: "GET",
    path: "/v2/admin/apps/{app}/snippet",
    params: APP_PARAM,
    tags: ["Admin applications"],
    summary: "Get first requests for an app",
    description:
      "Example requests the app can send today, built from its routes and Custom Endpoints and the operation descriptions: one per API style each provider route serves, and one per Custom Endpoint. An app called with an app key gets each as a curl command, a Node.js script and a Python script, each reading the key from `$APP_AI_GATEWAY_KEY`; none holds a key. An iOS app signs every request with App Attest, which curl cannot do: it gets each request described, and as Swift for the Swift SDK.",
    security: "management",
    response: AppSnippetResponseSchema,
    responseDescription: "The example requests, and notes on sending them.",
    errors: ADMIN_ERRORS,
  },

  listModelPrices: {
    method: "GET",
    path: "/v2/admin/prices",
    tags: ["Admin models"],
    summary: "List model prices",
    description:
      "Our price list, in dollars per million units, by provider type and model. A model the provider no longer lists keeps its price, marked `unlisted_since`. A model the provider now serves as another names it in `routes_to` (`model`, and `from`, the day that starts), and from 00:00 UTC that day bills at that model's price.",
    security: "management",
    response: PriceListResponseSchema,
    responseDescription: "The price list this deployment bills with.",
    errors: ADMIN_ERRORS,
  },

  listProviderTypes: {
    method: "GET",
    path: "/v2/admin/provider-types",
    tags: ["Admin providers"],
    summary: "List provider types",
    description:
      "Every provider type a connection can be added for, with the API styles its operations speak, read from the provider descriptions this deployment runs. `custom` is a provider the gateway does not know: it needs a base URL and how its key is sent, and speaks the styles its listed paths name.",
    security: "management",
    response: ProviderTypeListResponseSchema,
    responseDescription: "The provider types, built-in ones by label, then custom.",
    errors: ADMIN_ERRORS,
  },

  listProviders: {
    method: "GET",
    path: "/v2/admin/providers",
    tags: ["Admin providers"],
    summary: "List provider connections",
    security: "management",
    response: ProviderListResponseSchema,
    responseDescription: "Every provider connection of the account, without keys.",
    errors: ADMIN_ERRORS,
  },

  createProvider: {
    method: "POST",
    path: "/v2/admin/providers",
    tags: ["Admin providers"],
    summary: "Create a provider connection",
    description:
      "Stores a provider key, sealed and write-only: only its hint is ever returned. The slug defaults to the type and is unique in the account. `baseUrl` sends the requests to another host (self-hosted servers, regional hosts, Azure OpenAI), priced from our list. `pricing` sets your own prices per model, in dollars per million units.",
    security: "management",
    request: ProviderCreateRequestSchema,
    status: 201,
    response: ProviderResponseSchema,
    responseDescription: "The provider connection.",
    errors: {
      ...ADMIN_ERRORS,
      ...PLAN_CAP_ERRORS,
      409: "The slug is already in use, or a limit on the account's provider connections is reached (`billing_plan_limit_reached`).",
    },
  },

  testProvider: {
    method: "POST",
    path: "/v2/admin/providers/test",
    tags: ["Admin providers"],
    summary: "Test a provider key without saving it",
    description:
      "Sends the provider one free request that needs a valid key, to the same host live requests would use, and reports what it answered. Nothing is stored, and saving a connection never runs this test. Only `rejected` says the key is probably wrong: a key restricted so it cannot list models may also get it, because some providers answer 401 for a missing permission.",
    security: "management",
    request: ProviderTestRequestSchema,
    response: ProviderTestResponseSchema,
    responseDescription: "What the test found.",
    errors: ADMIN_ERRORS,
  },

  getProvider: {
    method: "GET",
    path: "/v2/admin/providers/{id}",
    params: PROVIDER_PARAM,
    tags: ["Admin providers"],
    summary: "Get a provider connection",
    security: "management",
    response: ProviderResponseSchema,
    responseDescription: "The provider connection, without its key.",
    errors: ADMIN_ERRORS,
  },

  updateProvider: {
    method: "PUT",
    path: "/v2/admin/providers/{id}",
    params: PROVIDER_PARAM,
    tags: ["Admin providers"],
    summary: "Update, rotate or disable a provider connection",
    description:
      "Needs `revision`. A new non-null `baseUrl` needs `secret` in the same request: a stored key is never sent to a new origin. `baseUrl: null` returns to the provider's own origin. `status: disabled` pauses the connection and keeps its key and slug.",
    security: "management",
    request: ProviderUpdateRequestSchema,
    response: ProviderResponseSchema,
    responseDescription: "The updated provider connection.",
    errors: { ...ADMIN_ERRORS, 409: "The connection changed since it was read." },
  },

  deleteProvider: {
    method: "DELETE",
    path: "/v2/admin/providers/{id}",
    params: PROVIDER_PARAM,
    tags: ["Admin providers"],
    summary: "Delete a provider connection",
    description: "Deletes the connection and its key. Apps that use it start failing with provider_not_configured within a minute.",
    security: "management",
    response: ProviderDeleteResponseSchema,
    responseDescription: "The provider connection was deleted.",
    errors: ADMIN_ERRORS,
  },
  openProviderHandoff: {
    method: "POST",
    path: "/v2/admin/provider-handoffs",
    tags: ["Admin providers"],
    summary: "Open adding a provider connection whose key a person enters",
    description:
      "For an agent, which must never hold a provider key. Send `type` and `name`, and optionally `slug`, `baseUrl`, `pricing` and `cloudflareGateway` with `accountId` and `gatewayId` only; any other field is refused. It is checked now, as `createProvider` would check it, and nothing is created: the answer's `url` is a console page where a person enters the key and approves, within 15 minutes. Give the URL to the person, and read the operation with `getOperation` until it completes. Answers a `notice` when an identical request was made in the last hour.",
    security: "management",
    request: ProviderHandoffRequestSchema,
    status: 201,
    response: OpenedHandoffResponseSchema,
    responseDescription: "The operation and the link a person approves it on.",
    errors: { ...ADMIN_ERRORS, ...PLAN_CAP_ERRORS, 409: "A connection with that slug exists, or a limit on the account is reached.", 429: "Too many operations started by this account. Carries Retry-After." },
  },

  openProviderKeyHandoff: {
    method: "POST",
    path: "/v2/admin/providers/{id}/key-handoffs",
    params: PROVIDER_PARAM,
    tags: ["Admin providers"],
    summary: "Open replacing a provider connection's key, which a person enters",
    description:
      "For an agent, which must never hold a provider key. Send the revision the connection was read at. The answer's `url` is a console page where a person enters the new key and approves, within 15 minutes. A connection changed in between is refused rather than overwritten.",
    security: "management",
    request: ProviderKeyHandoffRequestSchema,
    status: 201,
    response: OpenedHandoffResponseSchema,
    responseDescription: "The operation and the link a person approves it on.",
    errors: { ...ADMIN_ERRORS, 409: "The connection changed since it was read; read it again.", 429: "Too many operations started by this account. Carries Retry-After." },
  },

  createReservedApp: {
    method: "POST",
    path: "/v2/admin/reserved/apps",
    tags: ["Admin applications"],
    summary: "Create an app once, in two calls",
    description:
      "For an agent, which may retry but must create once, and must never see a key. Without `handle`, the document is checked as `createApp` checks it and the creation is reserved: nothing is created. With the same document and the answer's `handle`, the app is created, once; repeating that call answers the same app again, with `replayed: true`. An app-key app's first key is never in the answer: `reveal_url` names the console page where a person signed in as an owner or admin sees it once, within 15 minutes. On an account with split keys on, the server makes no key: an app-key app is refused with `split_keys_unsupported` unless the document has `without_first_key: true`. With it, the app is created with no key (`api_key` null), and `make_key_at` names the app's Keys page in the console, where a person makes the key with their passkey. While the account prepares for split keys, and with them off, `without_first_key` is ignored and the first key is made as always.",
    security: "management",
    request: ReservedAppRequestSchema,
    response: ReservedAppResponseSchema,
    responseDescription: "The reservation, or the app it created.",
    errors: { ...ADMIN_ERRORS, ...PLAN_CAP_ERRORS, ...RESERVATION_ERRORS, 409: `${RESERVATION_ERRORS[409]} ${SERVER_KEY_REFUSED}` },
  },

  createReservedAppKey: {
    method: "POST",
    path: "/v2/admin/reserved/apps/{app}/keys",
    params: APP_PARAM,
    tags: ["Admin app keys"],
    summary: "Create an app key once, in two calls",
    description:
      "As `createReservedApp`, for another key of an app-key app. The key's value is never in the answer: `reveal_url` names the page where a person sees it once. Where the gateway does not make keys itself, it is refused with `split_keys_unsupported`: ask a person for the key with `openAppKeyHandoff` instead.",
    security: "management",
    request: ReservedAppKeyRequestSchema,
    response: ReservedAppKeyResponseSchema,
    responseDescription: "The reservation, or the key it created, without its value.",
    errors: { ...ADMIN_ERRORS, ...PLAN_CAP_ERRORS, ...RESERVATION_ERRORS, 409: `${RESERVATION_ERRORS[409]} ${SERVER_KEY_REFUSED}` },
  },

  openAppKeyHandoff: {
    method: "POST",
    path: "/v2/admin/apps/{app}/key-handoffs",
    params: APP_PARAM,
    tags: ["Admin app keys"],
    summary: "Open making an app key, which a person makes with their passkey",
    description:
      "For an account with split keys on, where a person makes each app key in the console and the gateway never sees it. Send the key's `name`. The answer's `url` is the console page for this step: a person signed in as an owner or admin makes the key there with their passkey, within 15 minutes, and copies it from the page. Read the operation with `getOperation` until it completes: its `result` names the key (`app_id` and `api_key`), never its value. A person who declines makes it `expired` with `denied: true`. With split keys off for the account, a server app's key is made with `createAppKey` instead, and this is refused with `split_keys_off`. Answers a `notice` when an identical request was made in the last hour.",
    security: "management",
    request: AppKeyHandoffRequestSchema,
    status: 201,
    response: OpenedAppKeyHandoffResponseSchema,
    responseDescription: "The operation and the page where a person makes the key.",
    errors: {
      ...ADMIN_ERRORS,
      ...PLAN_CAP_ERRORS,
      409: `${PLAN_CAP_ERRORS[409]} \`split_keys_off\`: split keys are off for this account, so a server app's key is made with \`createAppKey\`, and an iOS app has no keys.`,
      429: "Too many operations started by this account. Carries Retry-After.",
    },
  },

  getAppKeyHandoff: {
    method: "POST",
    path: "/v2/admin/apps/{app}/key-handoffs/{id}",
    params: { ...APP_PARAM, ...OPERATION_PARAM },
    tags: ["Admin app keys"],
    summary: "Read a step that asks for a new app key",
    description: "For the console's key step page. The proof comes from the page's address.",
    security: "session",
    request: HandoffProofSchema,
    response: AppKeyHandoffDetailsResponseSchema,
    responseDescription: "The step and the name it asks for.",
    errors: { ...SESSION_ONLY_ERRORS, 404: "Nothing is waiting for this app at this address, or the proof is wrong." },
  },

  completeAppKeyHandoff: {
    method: "POST",
    path: "/v2/admin/apps/{app}/key-handoffs/{id}/complete",
    params: { ...APP_PARAM, ...OPERATION_PARAM },
    tags: ["Admin app keys"],
    summary: "Tell a step which app key a person made for it",
    description:
      "For the console's key step page, right after it adds the key with `addSealedAppKey`. Only an active key of the app made after the step opened completes it. Completing one already completed answers `completed` again.",
    security: "session",
    request: AppKeyHandoffCompleteRequestSchema,
    response: HandoffAnswerResponseSchema,
    responseDescription: "Completed: whoever opened the step can now read the key's name and id.",
    errors: {
      ...SESSION_ONLY_ERRORS,
      404: "Nothing is waiting for this app at this address, the proof is wrong, or the key is not one made for it.",
      409: "It was declined or withdrawn.",
      410: "It lapsed.",
      429: "Too many answers to this step. Carries Retry-After.",
    },
  },

  denyAppKeyHandoff: {
    method: "POST",
    path: "/v2/admin/apps/{app}/key-handoffs/{id}/deny",
    params: { ...APP_PARAM, ...OPERATION_PARAM },
    tags: ["Admin app keys"],
    summary: "Decline a step that asks for a new app key",
    description: "Whoever opened the step is told on its next read. No key is made.",
    security: "session",
    request: HandoffProofSchema,
    response: HandoffAnswerResponseSchema,
    responseDescription: "Declined.",
    errors: { ...SESSION_ONLY_ERRORS, 404: "Nothing is waiting for this app at this address, or the proof is wrong." },
  },

  getOperation: {
    method: "GET",
    path: "/v2/admin/operations/{id}",
    params: OPERATION_PARAM,
    tags: ["Admin operations"],
    summary: "Get where an operation stands",
    description:
      "Any credential of the account that opened the operation may read it; any other is answered `404 operation_not_found`. A pending one reports when it lapses, a completed one what it created, and one a person declined `expired` with `denied: true`. It never returns a secret: a key the operation created is revealed only on the page `reveal_url` names.",
    security: "management",
    response: OperationStatusResponseSchema,
    responseDescription: "Where the operation stands.",
    errors: { ...ADMIN_ERRORS, 404: "`operation_not_found`: no operation of your account has this id." },
  },

  revealOperation: {
    method: "POST",
    path: "/v2/admin/operations/{id}/reveal",
    params: OPERATION_PARAM,
    tags: ["Admin operations"],
    summary: "Reveal the key an operation created, once",
    description:
      "Console sign-in only, from the console's own page, by an owner or admin of the operation's account. Answers the key a reserved create made, once, within 15 minutes of its creation: a second reveal is `409 already_revealed`, and one after the window, or for a key revoked since, is `410 operation_expired`.",
    security: "session",
    response: RevealedOperationResponseSchema,
    responseDescription: "The key, shown this once.",
    errors: {
      ...SESSION_ONLY_ERRORS,
      404: "`operation_not_found`: no operation of your account has this id.",
      409: "`already_revealed`: it was revealed already.",
      410: "`operation_expired`: it can no longer be revealed.",
    },
  },

  listCliTools: {
    method: "GET",
    path: "/v2/cli/tools",
    tags: ["CLI"],
    summary: "List the tools the CLI builds its commands from",
    description:
      "The MCP server's tools, each with the command `agw` offers it as, the input fields it takes positionally, and how its result is shown. The CLI keeps this list and builds every command it does not implement itself from it, so a tool added to the gateway is a command of every installed CLI without a release. The list is the same for every caller of one deployment, so it needs no credential.",
    security: "public",
    response: CliToolCatalogResponseSchema,
    responseDescription: "The tools and the revision that names this list.",
  },

  callCliTool: {
    method: "POST",
    path: "/v2/cli/tools/{tool}",
    params: { tool: { description: "The tool's name, as listCliTools returns it." } },
    tags: ["CLI"],
    summary: "Run one tool, as the CLI does",
    description:
      "Runs one MCP tool with the arguments in the body, through the same operations, authorization and refusals as an MCP `tools/call`: a read needs any credential, and a change needs what that change needs over the API. A refusal is an HTTP error with the gateway's error code. Every answer, a refusal included, carries the list's revision in `Agw-Tools-Revision`; a CLI holding another one fetches the list again. Send the tool's `guard` from your list in `Agw-Tool-Guard`: when it differs from the tool's current one, the call is refused with `409 tool_changed` before anything runs.",
    security: "management",
    request: CliToolCallRequestSchema,
    response: CliToolCallResponseSchema,
    responseDescription: "The tool's structured result and its one-line summary.",
    errors: {
      ...ADMIN_ERRORS,
      404: "`tool_not_found`: this deployment has no tool of that name. Any other code: what the tool names does not exist.",
      409: "`tool_changed`: the tool has become destructive or needs more of the CLI since the caller's list; nothing ran. Otherwise the change conflicts with the current state.",
    },
  },

  getAdminSession: {
    method: "GET",
    path: "/v2/admin/session",
    tags: ["Admin access"],
    summary: "Who is calling",
    description: "The caller's sign-in, the account it acts in, its role and grant, and the accounts a console session may switch to.",
    security: "management",
    response: AdminSessionResponseSchema,
    responseDescription: "The caller.",
    errors: { 401: ADMIN_ERRORS[401] },
  },

  listAccounts: {
    method: "GET",
    path: "/v2/admin/accounts",
    tags: ["Admin access"],
    summary: "List your accounts",
    description: "Every account the person signed in to the console belongs to.",
    security: "session",
    response: AccountListResponseSchema,
    responseDescription: "The accounts, with the person's role in each.",
    errors: SESSION_ONLY_ERRORS,
  },

  selectAccount: {
    method: "POST",
    path: "/v2/admin/accounts/select",
    tags: ["Admin access"],
    summary: "Switch the console to another account",
    security: "session",
    request: AccountSelectRequestSchema,
    response: AdminSessionResponseSchema,
    responseDescription: "The session, now acting in that account.",
    errors: SESSION_ONLY_ERRORS,
  },

  listCredentials: {
    method: "GET",
    path: "/v2/admin/credentials",
    tags: ["Admin access"],
    summary: "List management keys, CLI logins and MCP connections",
    description: "Every credential that acts for this account, revoked ones included, newest first.",
    security: "session",
    response: CredentialListResponseSchema,
    responseDescription: "The credentials. Secrets are never shown.",
    errors: SESSION_ONLY_ERRORS,
  },

  createManagementKey: {
    method: "POST",
    path: "/v2/admin/management-keys",
    tags: ["Admin access"],
    summary: "Create a management key",
    description: "For scripts, CI and direct API calls. Needs an owner or admin. The key is shown once, in this answer.",
    security: "session",
    request: ManagementKeyCreateRequestSchema,
    status: 201,
    response: CreatedManagementKeyResponseSchema,
    responseDescription: "The key, shown once.",
    errors: SESSION_ONLY_ERRORS,
  },

  revokeCredential: {
    method: "POST",
    path: "/v2/admin/credentials/{id}/revoke",
    params: { id: { description: "The credential id." } },
    tags: ["Admin access"],
    summary: "Revoke a management key, CLI login or MCP connection",
    description: "It stops working at once. Needs an owner or admin.",
    security: "session",
    response: CredentialResponseSchema,
    responseDescription: "The revoked credential.",
    errors: SESSION_ONLY_ERRORS,
  },

  getConsoleCapabilities: {
    method: "GET",
    path: "/v2/console/capabilities",
    tags: ["Console"],
    summary: "What this deployment offers the console",
    security: "public",
    response: ConsoleCapabilitiesSchema,
    responseDescription: "The deployment's sign-in options.",
  },

  getOauthConsent: {
    method: "POST",
    path: "/v2/console/oauth/consents/{id}",
    params: CONSENT_PARAM,
    tags: ["Console"],
    summary: "Read an OAuth consent request",
    description: "What the consent page shows. The proof comes from the consent link's fragment, so it is sent in the body, never in a URL.",
    security: "public",
    request: ConsentProofSchema,
    response: ConsentDetailsResponseSchema,
    responseDescription: "The client, the grant it asked for, and the accounts the signed-in person may pick.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  allowOauthConsent: {
    method: "POST",
    path: "/v2/console/oauth/consents/{id}/allow",
    params: CONSENT_PARAM,
    tags: ["Console"],
    summary: "Allow an OAuth client into one of your accounts",
    security: "session",
    request: ConsentAllowRequestSchema,
    response: ConsentRedirectResponseSchema,
    responseDescription: "Where to send the browser: back to the client, with its code.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  denyOauthConsent: {
    method: "POST",
    path: "/v2/console/oauth/consents/{id}/deny",
    params: CONSENT_PARAM,
    tags: ["Console"],
    summary: "Decline an OAuth client",
    security: "public",
    request: ConsentProofSchema,
    response: ConsentRedirectResponseSchema,
    responseDescription: "Where to send the browser: back to the client, with access_denied.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  lookupDeviceCode: {
    method: "POST",
    path: "/v2/console/device/lookup",
    tags: ["Console"],
    summary: "Find a CLI sign-in by the code it shows",
    description: "Counted per network address, so codes cannot be guessed in bulk.",
    security: "session",
    request: DeviceLookupRequestSchema,
    response: DeviceLookupResponseSchema,
    responseDescription: "The pending sign-in. Send its id with the code from now on.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  getDeviceRequest: {
    method: "POST",
    path: "/v2/console/device/{id}",
    params: DEVICE_PARAM,
    tags: ["Console"],
    summary: "Read a CLI sign-in request",
    security: "session",
    request: DeviceCodeRequestSchema,
    response: DeviceDetailsResponseSchema,
    responseDescription: "The client, the grant it asked for, the code to compare, and the accounts the person may pick.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  approveDeviceRequest: {
    method: "POST",
    path: "/v2/console/device/{id}/approve",
    params: DEVICE_PARAM,
    tags: ["Console"],
    summary: "Allow a CLI sign-in into one of your accounts",
    security: "session",
    request: DeviceApproveRequestSchema,
    response: DeviceAnswerResponseSchema,
    responseDescription: "Approved. The CLI's next poll gets its tokens.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  denyDeviceRequest: {
    method: "POST",
    path: "/v2/console/device/{id}/deny",
    params: DEVICE_PARAM,
    tags: ["Console"],
    summary: "Decline a CLI sign-in",
    security: "public",
    request: DeviceCodeRequestSchema,
    response: DeviceAnswerResponseSchema,
    responseDescription: "Declined. The CLI's next poll is told access_denied.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  getHandoff: {
    method: "POST",
    path: "/v2/console/handoffs/{id}",
    params: OPERATION_PARAM,
    tags: ["Console"],
    summary: "What a browser step asks a person to approve",
    description: "For the console's approval page. The proof comes from the approval link's fragment, and is the whole authority: whoever holds the link may answer it.",
    security: "public",
    request: HandoffProofSchema,
    response: HandoffDetailsResponseSchema,
    responseDescription: "The step and what it would change.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  submitHandoff: {
    method: "POST",
    path: "/v2/console/handoffs/{id}/submit",
    params: OPERATION_PARAM,
    tags: ["Console"],
    summary: "Enter the key a browser step asks for, and approve it",
    description: "The write runs as the credential that opened the step, and the key is never answered. Approving one already approved answers `completed` again.",
    security: "public",
    request: HandoffSubmitRequestSchema,
    response: HandoffAnswerResponseSchema,
    responseDescription: "Approved: the connection is added, or its key replaced.",
    errors: { ...CONSOLE_PAGE_ERRORS, 409: "It was declined, the connection changed, a connection with that slug exists, or a limit on the account is reached.", 429: "Too many answers to this step. Carries Retry-After." },
  },

  denyHandoff: {
    method: "POST",
    path: "/v2/console/handoffs/{id}/deny",
    params: OPERATION_PARAM,
    tags: ["Console"],
    summary: "Decline a browser step",
    description: "Anyone holding the link may decline it. The agent that opened it is told on its next read.",
    security: "public",
    request: HandoffProofSchema,
    response: HandoffAnswerResponseSchema,
    responseDescription: "Declined.",
    errors: CONSOLE_PAGE_ERRORS,
  },

  /*
   * Email verification, on a deployment that sends email (v1's). Both are the
   * console's own and run on its origin alone.
   */
  sendVerificationEmail: {
    method: "POST",
    path: "/v2/console/email-verification/send",
    tags: ["Console"],
    summary: "Email verification: send a link",
    description: "Sends a verification link to the address of the person signed in to this browser, for their console session only. Where the deployment verifies email addresses, an account's apps serve requests only once an owner has verified theirs; reading and changing settings never waits for it. A link lasts 24 hours, and a sign-up with a password sends the first one itself. Counted per person.",
    security: "public",
    request: SendVerificationEmailRequestSchema,
    response: SendVerificationEmailResponseSchema,
    responseDescription: "Whether a link went out, and to which address.",
    errors: {
      401: "No person is signed in to this browser (`session_required`).",
      403: "The request did not come from the console's own page.",
      404: "Not served here (only on the console's origin).",
      409: "This deployment does not verify email addresses, or the sign-in has no address of its own (`conflict`).",
      429: "Too many links were sent for this sign-in. Carries Retry-After.",
      503: "The deployment could not send the email (`email_unavailable`).",
    },
  },

  confirmEmailVerification: {
    method: "POST",
    path: "/v2/console/email-verification/confirm",
    tags: ["Console"],
    summary: "Email verification: confirm a link",
    description: "Verifies the address a verification link was sent to. The link alone is the proof, so no sign-in is needed; it is bound to the sign-in and the address it was sent for, and stops working once it expires or the address changes. Confirming a link again answers the same.",
    security: "public",
    request: ConfirmEmailVerificationRequestSchema,
    response: ConfirmEmailVerificationResponseSchema,
    responseDescription: "The address verified, and where to continue.",
    errors: {
      400: "The link is malformed, has expired, or no longer matches the sign-in's address (`invalid_request`).",
      403: "The request did not come from the console's own page.",
      404: "Not served here (only on the console's origin).",
    },
  },

  /*
   * The billing page's operations: hosted deployments only, and kept out of
   * the published API document (`hidden`), as v1 did. A deployment without
   * billing answers 404 to each. A person signed in to the console only: a
   * key that could buy or cancel would hand over more than itself. Reading is
   * any member's; buying, changing and cancelling is an owner's or an admin's.
   */
  listBillingPlans: {
    method: "GET",
    path: "/v2/admin/billing/plans",
    hidden: true,
    tags: ["Admin billing"],
    summary: "List the plans on offer",
    security: "session",
    response: BillingPlansResponseSchema,
    responseDescription: "The plans, as the billing service offers them.",
    errors: { ...SESSION_ONLY_ERRORS, 404: "This deployment has no billing (`not_found`).", 502: "The billing service could not be reached (`billing_unavailable`)." },
  },

  sendSupportMessage: {
    method: "POST",
    path: "/v2/admin/support",
    hidden: true,
    tags: ["Admin support"],
    summary: "Send a message to support",
    description:
      "Opens a support ticket for the person the credential belongs to: they get an email with its reference and their message, copied to the deployment's support inbox, and support answers them by replying to it. Send only what the person asked to send, and never a credential: a message or context value that looks like a key, token or password is refused. The same message sent again within ten minutes is not sent twice; the answer says so and repeats the reference. Offered only where the deployment has plans and a help desk (`supportEmail` in the console capabilities).",
    security: "management",
    request: SupportMessageRequestSchema,
    response: SupportMessageResponseSchema,
    responseDescription: "The ticket was opened; support replies to the sender's email address.",
    errors: {
      400: "The body is malformed, or carries something that looks like a credential (`invalid_request`).",
      401: "A valid management key, OAuth token or console sign-in is required.",
      403: "The account's plan does not include human support (`support_plan_required`), the person has not verified their email address (`email_unverified`), or the credential has the read grant (`grant_insufficient`).",
      404: "This deployment does not offer human support (`not_found`).",
      409: "The credential's owner has no email address to reply to (`conflict`), or the console signed in as someone else after the message was started (`sender_changed`).",
      429: "Too many messages were sent (`rate_limited`); `Retry-After` says when to try again.",
      502: "The account's plan data is malformed (`billing_unavailable`).",
      503: "The help desk could not be reached (`email_unavailable`). Try again in a few minutes.",
    },
  },

  getBillingStatus: {
    method: "GET",
    path: "/v2/admin/billing/status",
    hidden: true,
    tags: ["Admin billing"],
    summary: "Get the account's plan and this period's allowance",
    security: "session",
    response: BillingStatusResponseSchema,
    responseDescription: "The plan, its limits and features, this period's requests against the allowance, and what a person may do about the subscription.",
    errors: {
      ...SESSION_ONLY_ERRORS,
      404: "This deployment has no billing (`not_found`).",
      503: "The billing service could not be read in time (`billing_unavailable`). Retry shortly.",
    },
  },

  startCheckout: {
    method: "POST",
    path: "/v2/admin/billing/checkout",
    hidden: true,
    tags: ["Admin billing"],
    summary: "Start a checkout for a plan",
    description: "Answers the billing provider's checkout page for the person to finish there. Owners and admins only. The gateway picks the console page a completed checkout returns to.",
    security: "session",
    request: BillingCheckoutRequestSchema,
    response: BillingCheckoutResponseSchema,
    responseDescription: "The checkout page's URL.",
    errors: BILLING_ACTION_ERRORS,
  },

  changePlan: {
    method: "POST",
    path: "/v2/admin/billing/change",
    hidden: true,
    tags: ["Admin billing"],
    summary: "Change the subscription's plan",
    security: "session",
    request: BillingChangeRequestSchema,
    response: BillingChangeResponseSchema,
    responseDescription: "The change was accepted; `requiredActionUrl` is a page where the payment method has to be confirmed first.",
    errors: BILLING_ACTION_ERRORS,
  },

  resumeSubscription: {
    method: "POST",
    path: "/v2/admin/billing/resume",
    hidden: true,
    tags: ["Admin billing"],
    summary: "Resume a cancelled subscription",
    security: "session",
    request: BillingResumeRequestSchema,
    response: BillingChangeResponseSchema,
    responseDescription: "The subscription was resumed; `requiredActionUrl` is a page where the payment method has to be confirmed first.",
    errors: BILLING_ACTION_ERRORS,
  },

  cancelSubscription: {
    method: "POST",
    path: "/v2/admin/billing/cancel",
    hidden: true,
    tags: ["Admin billing"],
    summary: "Cancel the subscription at the end of its period",
    security: "session",
    request: BillingCancelRequestSchema,
    response: BillingCancelResponseSchema,
    responseDescription: "The cancellation was accepted.",
    errors: BILLING_ACTION_ERRORS,
  },
} as const satisfies Readonly<Record<string, OperationSpec>>;

export type Catalog = typeof CATALOG;
export type OperationName = keyof Catalog;
export type OperationResponse<K extends OperationName> = z.output<Catalog[K]["response"]>;

/** The `{name}` segments of a path template, as a type. */
type PathParameterNames<P extends string> =
  P extends `${string}{${infer Name}}${infer Rest}` ? Name | PathParameterNames<Rest> : never;

export type OperationParams<K extends OperationName> = Record<PathParameterNames<Catalog[K]["path"]>, string>;

/** An optional schema field of each operation, or `never` where it has none. */
type SchemaOf<Field extends string> = {
  [K in OperationName]: Catalog[K] extends { readonly [F in Field]: infer S extends z.ZodType } ? S : z.ZodNever;
};

/** A query string as a client writes it: the schema's input, so defaulted fields are optional. */
export type OperationQuery<K extends OperationName> = z.input<SchemaOf<"query">[K]>;

/** A request body as a client writes it, before the schema's defaults apply. */
export type OperationRequest<K extends OperationName> = z.input<SchemaOf<"request">[K]>;

type HasParams<K extends OperationName> = PathParameterNames<Catalog[K]["path"]> extends never ? false : true;

/** A `?a=1&b=2` suffix, or the empty string when nothing is set. */
export function searchSuffix(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

/**
 * The URL of one operation, filled in from its own template (v1's helper,
 * ported). The console builds every request path with it, so no client
 * writes a path of its own.
 */
export function operationPath<K extends OperationName>(
  name: K,
  ...rest: HasParams<K> extends true
    ? [params: OperationParams<K>, query?: OperationQuery<K>]
    : [params?: undefined, query?: OperationQuery<K>]
): string {
  const [params, query] = rest as [Record<string, string> | undefined, object | undefined];
  const filled = CATALOG[name].path.replace(/\{(\w+)\}/gu, (_match, key: string) => {
    const value = params?.[key];
    // An empty segment would send the request to another endpoint.
    if (value === undefined) throw new Error(`${String(name)} needs a "${key}" path parameter`);
    return encodeURIComponent(value);
  });
  return query === undefined
    ? filled
    : filled + searchSuffix(query as Record<string, string | number | boolean | undefined | null>);
}
