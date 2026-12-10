/**
 * The writes an agent hands to a person (v1's browser steps and reserved
 * creates, ported):
 *
 * - **Browser steps.** Adding a provider connection, or replacing its key,
 *   opens an operation with what can be reviewed and answers a console link.
 *   A person opens it, enters the key there and approves. The key never
 *   passes through the agent.
 * - **Reserved creates.** Creating an app or an app key takes two calls: one
 *   without `handle` reserves it and creates nothing, one with the `handle`
 *   creates it, once. A key it creates is never in the answer: a person
 *   signed in to the console reveals it once, on the page `reveal_url` names.
 * - **Operations.** Where any of these stands, for any credential of the
 *   account, and the one place a created key is handed to a person.
 */
import { z } from "zod";
import {
  APP_STATUSES,
  MakeKeyAtSchema,
  AppNameSchema,
  AppSchema,
  CreatedAppKeySchema,
  CloudflareGatewayIdsSchema,
  ProviderCreateRequestSchema,
  ProviderSchema,
  ProviderSecretSchema,
} from "./admin.ts";

/**
 * Adding a provider connection: everything `createProvider` takes but the key.
 * A Cloudflare AI Gateway setting comes without its token, a secret this
 * request never carries: the person enters it on the approval page, beside
 * the provider key, which is then optional (Cloudflare can use the keys it
 * stores). It has no `passthrough`: a built-in provider has no passthrough
 * endpoints of its own (each app lists them), and a custom provider's
 * endpoints are set in the console.
 */
export const ProviderHandoffRequestSchema = ProviderCreateRequestSchema.omit({ secret: true, cloudflareGateway: true, servingProviders: true, passthrough: true, auth: true })
  .extend({
    /** Send the connection through this Cloudflare AI Gateway. The person approving enters its token. */
    cloudflareGateway: CloudflareGatewayIdsSchema.optional(),
  })
  .strict()
  .meta({ id: "ProviderHandoffRequest" });

/** Replacing a connection's key: the revision it was read at. */
export const ProviderKeyHandoffRequestSchema = z
  .object({ revision: z.number().int().positive() })
  .strict()
  .meta({ id: "ProviderKeyHandoffRequest" });

/** A browser step an agent opened: the link a person approves it on. */
export const OpenedHandoffResponseSchema = z
  .object({
    /** The operation's id, which `getOperation` reads. */
    id: z.string(),
    kind: z.enum(["provider.add", "provider.rotate-key"]),
    /** The console page where a person enters the key and approves. Give it to the person; never open it yourself. */
    url: z.string(),
    expiresAt: z.string(),
    /** Set when an identical request was made in the last hour: inspect that operation before creating another. */
    notice: z.string().optional(),
  })
  .meta({ id: "OpenedHandoffResponse" });

/** A reservation's handle: what the second call takes. */
export const ReservationHandleSchema = z.string().min(1).max(512);

export const ReservedAppRequestSchema = z
  .object({
    name: AppNameSchema,
    config: z.unknown(),
    status: z.enum(APP_STATUSES).optional(),
    without_first_key: z.literal(true).optional().meta({
      description:
        "For an app-key app of an account with split keys on: makes the app with no key, and the answer's `make_key_at` names its Keys page in the console, where a person makes the key with their passkey. Without it, such a create is refused with `split_keys_unsupported`. Ignored while the account prepares for split keys and with them off, where the first key is made as always. Send it with both calls.",
    }),
    /** Leave it out to reserve; send the answer's `handle` to create, once. */
    handle: ReservationHandleSchema.optional(),
  })
  .strict()
  .meta({ id: "ReservedAppRequest" });

export const ReservedAppKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    handle: ReservationHandleSchema.optional(),
  })
  .strict()
  .meta({ id: "ReservedAppKeyRequest" });

/** What a reservation answers: nothing is created yet. */
export const ReservationSchema = z
  .object({
    state: z.literal("reserved"),
    /** What the second call takes. Not an operation id. */
    handle: z.string(),
    /** The operation's id, which `getOperation` reads. */
    id: z.string(),
    expiresAt: z.string(),
    notice: z.string().optional(),
  })
  .meta({ id: "Reservation" });

/** A created key, without its value. */
export const AppKeyMetadataSchema = CreatedAppKeySchema.omit({ key: true }).meta({ id: "AppKeyMetadata" });

export const ReservedAppResponseSchema = z
  .discriminatedUnion("state", [
    ReservationSchema,
    z.object({
      state: z.literal("created"),
      /** The operation's id. */
      id: z.string(),
      /** True when this answer repeats the call that created it: nothing new was created. */
      replayed: z.boolean(),
      app: AppSchema,
      /** The first key of an app-key app, without its value. Null for an App Attest app. */
      api_key: AppKeyMetadataSchema.nullable(),
      /** Where a person signed in as an owner or admin sees the key once, while it can still be revealed. */
      reveal_url: z.string().optional(),
      make_key_at: MakeKeyAtSchema.optional(),
    }),
  ])
  .meta({ id: "ReservedAppResponse" });

export const ReservedAppKeyResponseSchema = z
  .discriminatedUnion("state", [
    ReservationSchema,
    z.object({
      state: z.literal("created"),
      id: z.string(),
      replayed: z.boolean(),
      app_id: z.string(),
      api_key: AppKeyMetadataSchema,
      reveal_url: z.string().optional(),
    }),
  ])
  .meta({ id: "ReservedAppKeyResponse" });

/** What a completed operation created, never a key's value. */
export const OperationResultSchema = z
  .object({
    app: AppSchema.optional(),
    app_id: z.string().optional(),
    api_key: AppKeyMetadataSchema.nullable().optional(),
    provider: ProviderSchema.optional(),
  })
  .meta({ id: "OperationResult" });

export const OperationStatusResponseSchema = z
  .object({
    id: z.string(),
    /** The engine's kind, such as `provider.add.browser` or `app.add.reserved`. */
    kind: z.string(),
    state: z.enum(["pending", "completed", "expired"]),
    /** Set on an expired one a person declined. */
    denied: z.literal(true).optional(),
    createdAt: z.string(),
    expiresAt: z.string(),
    result: OperationResultSchema.optional(),
    /** While a key it created can still be revealed: the page where a person sees it once. */
    reveal_url: z.string().optional(),
  })
  .meta({ id: "OperationStatusResponse" });

export const RevealedOperationResponseSchema = z
  .object({
    id: z.string(),
    kind: z.string(),
    result: z.object({
      app: AppSchema.optional(),
      app_id: z.string().optional(),
      /** The key, with its value, shown this once. */
      api_key: CreatedAppKeySchema,
    }),
  })
  .meta({ id: "RevealedOperationResponse" });

// ---------------------------------------------------------------------------
// The console's approval page

/** The proof from the approval link's fragment. */
export const HandoffProofSchema = z.object({ proof: z.string().min(16).max(512) }).strict();

const EnteredSecretSchema = ProviderSecretSchema.refine((value) => /\S/u.test(value), { error: "must not be blank" });

export const HandoffSubmitRequestSchema = z
  .object({
    proof: z.string().min(16).max(512),
    /**
     * The key the person entered. Never stored as given and never answered.
     * Optional only when adding a connection through Cloudflare AI Gateway,
     * which can use the keys it stores.
     */
    secret: EnteredSecretSchema.optional(),
    /** The Cloudflare token the person entered, when the connection goes through Cloudflare AI Gateway: required there, refused elsewhere. */
    cloudflareToken: EnteredSecretSchema.optional(),
  })
  .strict();

export const HandoffDetailsResponseSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["provider.add", "provider.rotate-key"]),
    state: z.enum(["pending", "completed", "denied", "expired", "retired"]),
    expiresAt: z.string(),
    /** The account the key goes into. */
    account: z.object({ id: z.string(), name: z.string() }),
    /** What the person approves: the connection to add, or the one whose key is replaced. */
    review: z.object({
      type: z.string(),
      name: z.string(),
      slug: z.string(),
      baseUrl: z.string().nullable(),
      /** Every address the gateway sends the key to: the provider's hosts, with the custom base URL in place of its main one. */
      destinations: z.array(z.string()),
      /** For a key replacement: the last characters of the key it replaces. */
      secretHint: z.string().nullable().optional(),
      /**
       * For adding a connection through Cloudflare AI Gateway: its account and
       * gateway. The person enters a Cloudflare token for it, and the
       * provider key is optional.
       */
      cloudflareGateway: z.object({ accountId: z.string(), gatewayId: z.string() }).optional(),
    }),
    /**
     * `true` when the key will be locked with split keys: the gateway opens it
     * only together with a credential the customer holds. Absent otherwise.
     */
    splitKeys: z.literal(true).optional(),
  })
  .meta({ id: "HandoffDetailsResponse" });

export const HandoffAnswerResponseSchema = z
  .object({ state: z.enum(["completed", "denied"]) })
  .meta({ id: "HandoffAnswerResponse" });

// ---------------------------------------------------------------------------
// A new app key a person makes with their passkey

/** Making a new app key in the console: what to name it. The person may change the name there. */
export const AppKeyHandoffRequestSchema = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict()
  .meta({ id: "AppKeyHandoffRequest" });

/** A key step an agent or `agw` opened: the console page where a person makes the key. */
export const OpenedAppKeyHandoffResponseSchema = z
  .object({
    /** The operation's id, which `getOperation` reads. Once completed, its `result` names the key, never its value. */
    id: z.string(),
    kind: z.literal("app.key.add"),
    /**
     * The console page where the person makes this key, with the step in its address. Give
     * it to the person. Making the key, or declining, needs their console
     * sign-in as an owner or admin, so the link alone does nothing.
     */
    url: z.string(),
    expiresAt: z.string(),
    notice: z.string().optional(),
  })
  .meta({ id: "OpenedAppKeyHandoffResponse" });

export const AppKeyHandoffDetailsResponseSchema = z
  .object({
    id: z.string(),
    state: z.enum(["pending", "completed", "denied", "expired", "retired"]),
    expiresAt: z.string(),
    app_id: z.string(),
    /** The name asked for. */
    name: z.string(),
  })
  .meta({ id: "AppKeyHandoffDetailsResponse" });

export const AppKeyHandoffCompleteRequestSchema = z
  .object({
    proof: z.string().min(16).max(512),
    /** The key the console just made for this step, with `addSealedAppKey`. */
    key_id: z.string().min(1).max(64),
  })
  .strict();
