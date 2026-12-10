# App AI Gateway v2

The v2 gateway Worker, built step by step on the `v2` branch. It runs beside v1
until v1 shuts down, under `/v2/*`. At release it moves to the repository root
and replaces v1's gateway code.

The plan, the order of work and every decision behind this code are outside the
repository, in the maintainer's v2 architecture plan. This folder holds only
what is built so far.

## What is here

| Path | What it is |
| --- | --- |
| `src/index.ts` | The Worker: the health check, app sign-in and `/me`, and provider requests (`/v2/apps/{app}/proxy/{provider}/...`). A browser loading a console page with no file of its own, such as `/login`, gets the console's document (`src/console-pages.ts`). Everything else is a JSON 404. The management code is loaded on first use (`src/management/`). An hourly cron settles expired App Attest challenges and cleans up sign-in approvals. Every refusal is logged once as `gateway_error`. |
| `src/management/` | Loaded on first use, so it is never on a provider request's cold start: the management API, people's sign-in (`/v2/auth/*`), the OAuth server for the CLI and MCP clients (`/oauth/*` and `/.well-known/oauth-authorization-server`), and the console's own API (`/v2/console/*`). |
| `src/auth/` | Sign-in settings from the environment (`settings.ts`), and the one place the sign-in library (`@maxceem/cf-auth`) is loaded (`identity.ts`). |
| `src/contracts/` | Every API operation, declared once (`catalog.ts`, which joins the app's own operations in `client-catalog.ts` and the management ones); the shapes of sign-in and access (`access.ts`); the app sign-in bodies (`auth.ts`), the management API's shapes (`admin.ts`) and the app settings, `authentication`, `routing` and `limits` (`app-config.ts`); and the billing service's shapes and plan limits (`billing.ts`). The OpenAPI document is generated from them. Provider requests are not in the catalog: they follow the provider descriptions. |
| `console/` | The console, a React app ported from v1's (`console/` at the repository root). It is built into `console/dist/` and served as this Worker's static files, at the root of the console's host as v1's was (`/login`, `/access`, `/oauth/consent`, `/device`). |
| `src/db/schema.ts` | The D1 schema. `migrations/` is generated from it; `0002_ledger.sql` also holds the hand-written rollup trigger. |
| `src/money.ts` | Money as whole nano-dollars (D20): the branded type and its helpers. Rounding happens once, when a charge is priced. |
| `src/pricing/` | The price file (`models.json`, one file for every model), its integer rates, customer rates, and pricing token usage. |
| `src/ledger/` | The ledger's fixed value lists, and writing charges: one D1 batch, `ON CONFLICT(id) DO NOTHING`, then the app's failed-write store, then the logs. |
| `src/ledger/corrections.ts` | Settling a charge or a job from the provider's final figure (units at the stored rates, or dollars as reported), and pricing an `unresolved` charge. One correction per owner. |
| `src/ledger/sessions.ts` | The session row, checkpoints (one D1 batch that writes the slice and answers continue or stop), `close`, and settlement with its barrier. |
| `src/ledger/sweep.ts` | The minute sweep of open work: earliest due first, small batches, a time limit per item, retries, and giving up after a set number of tries. |
| `src/proxy/` | The call path: matching, the app's routing policy, the OpenAI chat request policy, sending upstream, watching the answer, reading usage and writing one charge per attempt. |
| `src/admin/` | The management API: who is calling (a management key, an OAuth token or a console session), access (accounts, management keys, CLI and MCP sign-ins), apps, app keys, end users and provider connections. |
| `src/mcp/` | The MCP endpoint (`/mcp`, loaded on first use): the bearer gate, the tools (each runs one management API operation as the caller), the guide, and the tool list the CLI builds its commands from (`/v2/cli/tools`). No tool takes or returns a secret. |
| `src/providers/` | The provider description format, path handling and the matcher, the first provider descriptions, and provider connections as the request path reads them. |
| `src/vault/` | Sealing provider keys, from v1: `local` or `kms` mode. |
| `src/client-auth/` | Who is calling: app keys, issuer tokens, gateway tokens, App Attest keys, assertions and per-request proofs, AppTransaction, the replay check, blocked users and auth events. `authenticateRequest` is the request path's entry point. |
| `src/diagnostics/` | Rejection events: sampled records of provider requests refused before the provider. |
| `src/routes/` | The sign-in routes (`/v2/apps/{app}/auth/*`) and `/v2/apps/{app}/me`. |
| `src/do/` | Durable Objects: the three limiters (the end user's, with the App Attest replay counter and the user's limits; the app's; the account's plan allowance), the sign-in flood limiter, and the per-app store for ledger writes that failed. |
| `src/limits/` | Admission: the three limiters one after another, the replay check's own deadline and the one deadline the other checks share, and budget totals from the rollups. |
| `src/billing/` | The hosted billing service (the optional `BILLING` binding): reading an account's plan, plan periods from 00:00 UTC on the renewal day, and spending the plan allowance without ever failing a request. |
| `src/helpdesk/`, `src/admin/support.ts` | Human support: the help desk contract (the optional `HELPDESK` binding) and the support message. Offered only with billing, a help desk and `SUPPORT_EMAIL`, for a plan that includes `humanSupport`. |
| `src/analytics/` | The optional `ANALYTICS` sign-up hook (`hook.ts`) and `MANAGEMENT_ANALYTICS` dataset (`management.ts`). Each file declares everything sent to or written to its binding. Unbound, nothing is read or sent. Never used on an app's own requests. |
| `src/http/` | Reading request bodies with the 20 MiB limit, and the 10-second deadline on sign-in calls. |
| `src/core/`, `src/apps/` | Errors, logs, isolate caches with stale fallback, the origin guard, and loading an app. |
| `src/v1-apps/` | Apps built for v1: with `V1_APPS_BASE_PATH` set, v1's app routes are handed to v2's own handlers (see "Apps built for v1"). Kept apart so it can be deleted once no app calls v1's paths; its `index.ts` says what to delete. |
| `test/` | Tests that run in the Workers runtime, and compile-time checks (`operation-types.ts`). |
| `smoke/` | Checks against a live deployment; `smoke/mock/`, a mock OpenAI-compatible provider to call them against; `smoke/billing-mock/`, a mock of the hosted billing service for the test deployment; `smoke/mail-mock/`, which stands in for the email sender and sends nothing; and `smoke/helpdesk-mock/`, which stands in for the help desk and emails only through the mail mock. |

## Commands

Run from the repository root:

- `pnpm run v2:check`: types, generated Worker types and the generated OpenAPI document.
- `pnpm run v2:test`: the tests.
- `pnpm run v2:console:check`, `pnpm run v2:console:test`: the console's types and tests.
- `pnpm run v2:console:build`: build the console. The deploy (see "Deploying") builds it itself.

Inside `v2/`:

- `pnpm run db:generate`: write a migration after changing `src/db/schema.ts`.
- `pnpm run openapi:generate`: rewrite `openapi/openapi.json` after changing the catalog. Never edit it by hand.
- `pnpm run types`: rewrite `worker-configuration.d.ts` after changing `wrangler.jsonc`.
- `V2_BASE_URL=<origin> pnpm run smoke`: the smoke checks. The first-call checks also need
  `V2_MANAGEMENT_KEY` and `V2_MOCK_URL` (the deployed mock), and the sign-in and MCP checks
  `V2_CONSOLE_URL` (the deployment's `CONSOLE_ORIGIN`), from the environment only. The console
  checks need `V2_CONSOLE_URL` alone. The Cloudflare AI Gateway check also needs
  `V2_MOCK_CLOUDFLARE=1`, set only for a deployment built with the mock as Cloudflare's stand-in.
  The billing checks need `V2_BILLING_MOCK=1`, set only for a deployment bound to `smoke/billing-mock/`.
  The relay checks need `V2_RELAY_URL`, the `RELAY_URL` the deploy gave the gateway.
  The v1 app checks (`smoke/v1-apps.smoke.ts`) need `V2_V1_APPS_BASE_PATH`, the deployment's
  `V1_APPS_BASE_PATH`.
  The ElevenLabs agent call checks also need `V2_MOCK_REACHABLE=1`, set only when the gateway can reach
  the mock outside an app request. With the mock on `workers.dev`, that takes the vault flag in
  "Test deployment settings"; without it, Cloudflare refuses those calls (error 1042).
  Every request the checks send names itself with the `user-agent` `agw-smoke/<version>`
  (`smoke/user-agent.ts`, which `pnpm run smoke` loads first).
- `node --experimental-strip-types --import ./smoke/user-agent.ts --test smoke/email.smoke.ts`: the email check, run on its own. It
  needs `V2_BASE_URL`, `V2_CONSOLE_URL` and `V2_MAIL_URL` (the deployed `smoke/mail-mock/`). Its
  support check also needs `V2_HELPDESK_MOCK=1`, set only for a deployment whose `HELPDESK` binding
  is `smoke/helpdesk-mock/`, and runs only when the deployment's support inbox is an `example.test`
  address. Otherwise it skips and sends nothing to any help desk.
- `node --experimental-strip-types scripts/management-key.ts --account <id> [--create-account <name>] [--remote -c wrangler.<profile>.jsonc]`:
  create a management key. It is printed once; store it, never commit it.
- `pnpm run secrets:setup-local`: fill `.dev.vars` (ignored by git) with a fresh value for each
  secret `.dev.vars.example` lists that has none yet. Values already there are kept; only names are
  printed. Back up `SECRET_VAULT_LOCAL_KEK_V1`.
- `pnpm run secrets:upload -- -c <wrangler config> [--env <name>]`: upload the values set in
  `.dev.vars` to the Worker that config (and `--env`, which the config must define) names, with
  `wrangler secret bulk`: values on stdin, Wrangler's logs always sanitized. Empty values are left
  out. It stops when `CLOUDFLARE_ENV` is set without `--env`. It overwrites the Worker's values,
  the vault key included: uploading a newly generated local `SECRET_VAULT_LOCAL_KEK_V1` to a
  deployment that already stores provider keys makes those keys unreadable.
- `pnpm run recover-access -- --email <email> (--local | --remote -c <wrangler config>) [--env <name>]
  [--password-stdin] [--promote-owner --account <id>] [--dry-run] [--yes]`: let a person back in
  with a new password, and make them an owner of an account they belong to.
  - It uses the `DB` database the config (and `--env`, which the config must define) resolve to,
    and names it in the preview. It stops when `CLOUDFLARE_ENV` is set without `--env`.
  - It reads the database first and shows what it will change; `--dry-run` stops there. It asks
    before changing anything (`--yes` answers for a run without a terminal). A change someone else
    makes in the seconds between the preview and the yes is accepted.
  - Every change goes in one file that Wrangler runs as one all-or-nothing batch, as in v1
    (`wrangler d1 execute --file`; remotely that is D1's import, which pauses the database briefly).
    The file is private and deleted whatever happens, an interrupt included. If a remote run does
    not finish cleanly, the change may or may not have gone through: sign in to check.
  - The password comes from a hidden prompt (typed twice) or a pipe, never an argument, and is
    never printed: 8 to 128 characters. Wrangler's logs are sanitized, and its error text is shown
    only for the read, which holds only the email.
  - A new password also signs the person out of all browser sessions and CLI/MCP connections (v1
    left them); making someone an owner does not.

## Secrets

- `JWT_SECRET` signs gateway tokens: at least 32 bytes.
- `SECRET_VAULT_LOCAL_KEK_V1` seals provider keys in `local` vault mode: 32 bytes, base64. Back it up:
  without it, stored provider keys cannot be opened. It is the vault Worker's secret
  (`vault/.dev.vars.example`), never the gateway Worker's.
- `BETTER_AUTH_SECRET` signs console sessions and seals OAuth codes: at least 32 bytes. Every
  deployment needs it: without it, the whole management API answers 503, management keys included.
  Changing it signs everyone out.

## Test deployment settings

- `define: { "__TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN__": "\"<mock URL>\"" }` in the test deployment's own
  Wrangler config: where connections set to go through Cloudflare AI Gateway send their requests,
  instead of `https://gateway.ai.cloudflare.com/`, so no request reaches Cloudflare. It is compiled
  in at build time; no Worker variable can set it. Never add it to any other config.
- `"main": "test-entry.js"` and `"TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN": "<mock URL>"` in the `vars` of the
  test deployment's own vault config (`vault/wrangler.<profile>.jsonc`): the same stand-in for the vault,
  which sends those calls. The vault has no build, so it is a variable, and only the test entry point
  (`vault/test-entry.js`, which wraps `vault/src/index.js`) reads it: a vault deployed from
  `src/index.js` sends only to Cloudflare, even if it kept the variable from an earlier deploy. With it,
  the vault sends Cloudflare-routed calls only to the stand-in, never to Cloudflare. The deploy refuses
  the test entry point and the variable unless the gateway config sets the define above (to the same
  address), and a prebuilt deploy always refuses both.
- `"global_fetch_strictly_public"` in the `compatibility_flags` of the test deployment's own vault config,
  when the mock is on `workers.dev`: the vault's calls then go out as from the internet. Without it,
  the vault's calls to the mock for the relay's `open` and for the sweep get Cloudflare's error 1042,
  which Cloudflare gives a Worker calling another Worker of the same account this way.

## Sign-in settings

All optional, as Worker variables (see `src/auth/settings.ts`):

- `CONSOLE_ORIGIN`: where the console is served. It is also the OAuth issuer. Without
  it, the CLI and MCP clients cannot sign in. A deployment that sends email needs it too: the
  verification links open there. Without it, health reports `email: "misconfigured"` and sign-up
  with a password answers `email_unavailable`.
- `ALLOWED_REGISTRATION_EMAILS`: on a self-hosted deployment, who may sign up (`*` for anyone).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `OAUTH_RELAY_URL`: Google sign-in.
- `OAUTH_CLIENTS`, `OAUTH_CIMD`, `MCP_ALLOWED_ORIGINS`, `DEPLOYMENT_ID`, `TERMS_OF_SERVICE_URL`,
  `PRIVACY_POLICY_URL`.
- Set secrets with `wrangler secret put <NAME>`, never in a file that is committed. `.dev.vars.example`
  lists every secret.

## Split keys for new accounts

- Every account the gateway creates has split keys on by default: sign-up writes its row in
  `account_split_keys_default` (`src/auth/identity.ts`, `src/vault/split-keys.ts`). The gateway makes
  it no secret key, an iOS app's token exchange needs its publishable key, and the console sets split
  keys up with a passkey at the first key. Accounts without a row, made before split keys or moved
  from v1, keep them off and are offered the move. Nothing is configured.

## Hosted billing settings

Only a deployment that binds the billing service (`BILLING`) has billing; everywhere else the
billing operations answer 404 and nothing is counted against a plan.

- `BILLING_SERVICE_ID`: optional, this gateway's service id in the billing service. When it isn't
  set, the id is `app-ai-gateway`.
- `BILLING_PAYMENT_HOSTS`: optional, a comma-separated list of hosts (each also covering its
  subdomains) where a checkout or payment page the billing service answers may be. The gateway
  passes such a page on only when it is HTTPS on an allowed host, and answers
  `billing_unavailable` otherwise.
  - These hosts are always allowed: `customer-portal.paddle.com` and
    `sandbox-customer-portal.paddle.com`. The setting adds to them.
  - With Paddle, a checkout opens on the billing service's own checkout page, not on a Paddle
    host. List that page's host here, or every checkout answers `billing_unavailable`.
  - With Paddle, a change or resume that answers a payment page has not happened yet: it waits
    for that payment. If the page is not on an allowed host, the gateway logs
    `billing_payment_page_refused` and answers `billing_unavailable`, so the person is never told
    the change is done.
- Where a completed checkout sends the person back is always the console's own page, built from
  `CONSOLE_ORIGIN` (or the gateway's own origin without one). The billing provider has no page
  for an abandoned checkout; the billing service keeps the console's billing page with it.
  A checkout page on a custom domain needs that domain in `BILLING_PAYMENT_HOSTS`.
- `PADDLE_CLIENT_TOKEN`: optional, Paddle's client-side token, a public value. The console's
  `/pay` page opens Paddle Checkout with it. A token that starts with `test_` opens the sandbox.
  To use Paddle:
  - set the billing service's `paddleCheckoutUrl` to `https://<console host>/pay`;
  - in each Paddle environment you use (sandbox, then live), set the default payment link to
    the same address (Checkout > Checkout configuration). Paddle refuses to create transactions
    without one, and its emails send people there to update a payment method;
  - list the console host in `BILLING_PAYMENT_HOSTS`;
  - before going live, get the console's domain approved in Paddle (Website approval). Live
    refuses a default payment link on a domain it hasn't approved. Then set a live token.

## Apps built for v1

`V1_APPS_BASE_PATH`, an optional Worker variable, lets this Worker answer the
app routes of apps built for v1 (`/v1/apps/{app}/…`), below the path it names:
`/v1-check` to try a test build, `/` for the switch. Unset, it is off. See
"Apps built for v1" in `docs/content/docs/self-hosting/configuration.mdx`. The
code is `src/v1-apps/`.

## Nightly maintenance

The hourly cron (`src/maintenance/nightly.ts`) also runs two daily jobs, each in its own hour:

- At 03:17 UTC it deletes stored conversations past each app's retention. It goes round every
  app once, with at most 500 R2 calls and the D1 queries `MAINTENANCE_QUERY_BUDGET` leaves after
  the hourly clean-up: 42 by default, one per page of conversations it deletes. That keeps up with
  about 40 apps that each have one page expire a night. Where it runs out before every
  app had its turn, it logs `conversation_retention_incomplete` as a warning and goes on the next night where it stopped.
- At 04:17 UTC it runs the nightly maintenance. This deletes auth and rejection events after 90
  days, and detailed usage after 90 days: charges, settled sessions and budget totals. A call's,
  job's or session's corrections are deleted before its other charges, so a user's usage never
  shows a correction without its charge. Day totals stay 400 days, then move into month totals.
  It also logs `ledger_sessions_stuck_open` when a session past 90 days is still open with nothing
  left to settle it: it is kept, with its charges, until someone looks.

The ledger takes no charge dated more than 30 days back, such as a job's settlement that arrives
after that, or an old charge replayed. That is 60 days before retention may delete anything, so a
late result can never be counted twice. The app is still served as usual. Nothing is booked, and
`ledger_booking_too_late` is logged as a warning. A session whose provider total comes too late
keeps its slices' estimate and is marked `estimate_kept`. The longest wait a booking has on purpose
is about 8 days, a job's saved result retried by the sweep, so in practice nothing is refused.

Each kind of old row is a pass, and the passes take turns: each round, every pass with rows left
deletes one chunk of at most 5,000 rows. So a large backlog of one kind never keeps the others
waiting. The run stops when every pass is done, or when one of two allowances runs out:

- **D1 statements:** at most 50, the Workers Free plan's limit per run.
- **Rows written:** at most 20,000. D1 counts each deleted row and each of its index entries. The
  Free plan allows 100,000 row writes a day for the whole account, and the apps need the rest.
  This allowance covers the retention passes only. The hourly clean-up of expired App Attest
  challenges is not counted in it: each hour it settles about one hour of challenges.

At the defaults, a night deletes about 2,000 charges when charges are the only backlog, because
each charge is counted as 10 row writes with its index entries. A deployment that serves more than about
2,000 requests a day falls behind and logs `maintenance_backlog_left` every night. It should raise
`MAINTENANCE_ROW_BUDGET`. On the Free plan, the apps' own writes leave little room to do that, so
past about 2,000 requests a day the Paid plan is the better fit.

A backlog left over is cleared over the next nights, and the run logs `maintenance_backlog_left` as
a warning. On the Workers Paid plan, two optional Worker variables clear it faster:

- `MAINTENANCE_QUERY_BUDGET` (for example `1000`). A value above 1,000, D1's limit on that plan, is
  lowered to 1,000. It also raises conversation retention's D1 queries.
- `MAINTENANCE_ROW_BUDGET` (for example `1000000`). A value above 5,000,000 is lowered to 5,000,000.

## Deploying

A self-hosted v2 is installed and updated with `agw`, from the release built into it; see
`cli/README.md`. This section is the deploy from a checkout, which the test deployment and the
hosted one use.

v2 is three Workers, each with its own `wrangler.jsonc`:

- the gateway (this folder);
- the vault (`vault/`), the only Worker that opens provider keys outside a live session;
- the relay (`relay/`), for live sessions. It holds no secrets.

Each `wrangler.jsonc` holds what every deployment shares. A deployment's own Worker names,
database id, domains and placement go in a gitignored `wrangler.<profile>.jsonc` next to each,
a full copy of that Worker's `wrangler.jsonc`. The gateway's profile names the vault in its
`VAULT` binding. The relay's profile names the gateway in its `MAIN` binding (the
`RelayContract` entrypoint) and the vault in its `VAULT` binding (the `RelayKeys` entrypoint,
which only the relay may use).

Live sessions start with a ticket the gateway signs (plan step 9a). The gateway's secret
`RELAY_TICKET_PRIVATE_KEY` holds the signing key; `setup-local-secrets.ts` makes one and prints
its public half. Put that public half in both the relay's and the vault's profile `vars` as
`RELAY_TICKET_PUBLIC_KEY`: each checks tickets on its own. It is not a secret. The relay gets no
secrets at all: `secrets:upload` refuses the relay's config.

Deploy all three with one command:

```sh
pnpm --filter @app-ai-gateway/gateway-v2 run deploy -- --profile <name>
```

It deploys in the order the bindings need:

1. the vault;
2. the D1 migrations, then the gateway, after building the console;
3. the relay.

It also gives the gateway `RELAY_URL`, the address apps reach the relay at. That is the
gateway config's own `RELAY_URL` if set, else the relay's custom domain, else its workers.dev
address. On a first install the gateway is deployed a second time, once the relay's address is
known. The address the gateway has now is read before anything is deployed; if it can't be read
for a gateway that exists, nothing is deployed.

Before deploying anything, it refuses configs that don't fit together:

- a binding that names the wrong Worker;
- a relay without `code_update_strategy` `{ "mode": "deferred", "max_delay": 2400 }`;
- a vault in `kms` mode with a local setting;
- a vault setting on the gateway or the relay;
- a vault or a relay without `no_bundle`;
- a gateway bound to the vault's `RelayKeys` entrypoint, or a relay not bound to `RelayKeys` and
  `RelayContract`;
- a relay and a vault without the same `RELAY_TICKET_PUBLIC_KEY`;
- two Workers with the same name;
- a relay with no custom domain and no workers.dev address, unless the gateway config sets
  `RELAY_URL`.

Every Wrangler call it makes passes `--env ""`, so a `CLOUDFLARE_ENV` in the shell or a `.env`
file never picks another environment: the profiles are files, not Wrangler environments.

Without that relay setting, a deploy cuts open sessions after 300 s. With it, open sessions keep
the old code for up to 40 minutes. So deploy the relay only with this command, never from the
dashboard or with `wrangler deploy` alone. Deploy the gateway with this command too: a plain
`wrangler deploy` drops its `RELAY_URL`.

`--dry-run` checks the configs and runs `wrangler deploy --dry-run` for each Worker, and changes
nothing. Run it with `--profile <name>`: every deployment needs its own ticket key, so the tracked
`wrangler.jsonc` files alone don't pass. The release's deploy uses `--prebuilt <dir>`, with the gateway bundle and console that
`build:prebuilt` made in a job without deploy secrets, and refuses a config with a build command
or `base_dir`. The vault and the relay have no build: they are uploaded straight from the
checkout, which in the release's deploy job is the tag, so they match it by construction. A
relative path is from the folder the command runs in, which is `v2/` through `pnpm run`.

Secrets are not part of the deploy; `secrets:upload` puts them on each Worker. The relay holds
none. Wrangler keeps a Worker's secrets across deploys, so before deploying anything the deploy
reads the names (never the values) of each Worker's secrets. It stops when:

- the gateway or the relay holds a `SECRET_VAULT_*` secret, as a v1 gateway or a v2 gateway from
  before the vault Worker would. v2 never takes over a v1 gateway: it is installed as new Workers
  beside it (plan section 9.1). For an older v2 gateway, put the secrets on the vault with
  `secrets:upload`, then delete them from the gateway with `wrangler secret delete <name>`;
- a vault in `kms` mode holds a `SECRET_VAULT_LOCAL_*` secret.

A Worker that doesn't exist yet holds none. If the names can't be read, nothing is deployed.

The vault:

- Its own profile is a gitignored `vault/wrangler.<profile>.jsonc`, a copy of
  `vault/wrangler.jsonc` with the deployment's Worker name. It is uploaded as it is, with no
  build. The gateway's profile names that Worker in its `VAULT` service binding.
- Its secrets go only to it. The gateway Worker holds no `SECRET_VAULT_*` setting. Run the one
  upload that matches the vault's mode:
  - **`local` mode:** `pnpm run secrets:upload -- -c vault/wrangler.<profile>.jsonc`. It reads
    `vault/.dev.vars`, where `secrets:setup-local` puts the local key.
  - **`kms` mode:** don't run the `local` upload; it would put the local key on the vault. The
    vault must hold no `SECRET_VAULT_LOCAL_*` setting, or health reports
    `vault: "misconfigured"`:
    - its profile's `vars` hold only `SECRET_VAULT_MODE: "kms"`, without
      `SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION`;
    - its secrets are `SECRET_VAULT_KMS_URL` and `SECRET_VAULT_KMS_TOKEN`, in a `.dev.vars` of a
      folder of its own that holds only those two, for example `vault/kms-<profile>/.dev.vars`
      (gitignored, readable only by you). Upload with
      `pnpm run secrets:upload -- -c vault/wrangler.<profile>.jsonc --dir vault/kms-<profile>`.
    - If the local key was uploaded by mistake, delete each `SECRET_VAULT_LOCAL_KEK_*` secret
      from the vault Worker:
      `pnpm exec wrangler secret delete <secret-name> -c vault/wrangler.<profile>.jsonc`.

One exception: migration `0005_cf_auth_1_0.sql` drops `mgmt_organization.expires_at`, which
Workers built before it still read on every management-key request. Deploy the new Worker first,
then apply `0005`. The new Worker works with the column still there.
Migration `0011_email_pending_verification.sql` follows the usual order: apply it, then deploy.
The old `account_activation` table stays for now: this Worker no longer writes it, while older
ones still do. A later release drops it, once every deployment runs a Worker that does not.

Email verification can be turned on at any time. Only an account a password sign-up makes while it
is on waits for its owner's address, and only until that address is verified: by the emailed link,
or by signing in with a Google account linked to the same address. Linking Google alone does not
verify it; the owner signs in with it once. Apps may then wait up to 10 seconds more on servers
that cached the refusal. Every account made before, or by `management-key.ts --create-account`,
keeps serving its apps.

v2 serves its hosts whole, as v1 did. The console's pages, MCP (`/mcp`) and the OAuth server
(`/oauth/*` and `/.well-known/oauth-*`) are at the root, where v1 had them, and the API is under
`/v2`. So v2 does not share a host with v1: at the switch, every path of a host moves to v2 at once.
