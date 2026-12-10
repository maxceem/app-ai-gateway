# App AI Gateway

This is a minimal AI gateway (proxy) for applications. Its main purpose is to quickly and securely give applications access to AI providers, with one monthly request allowance per organization, and provide observability of AI usage inside all the applications from one place.

The primary target is iOS applications, with secure measures for calling AI APIs directly from an iOS app: App Attest, user auth verification, and paid entitlement verification. Support for server applications via API keys is complementary — it makes it possible to observe multiple applications from one place. Android applications are not supported yet, but are planned for the future.

## Main principles

- The main consumers of this gateway are individuals or teams who develop many small to medium load applications and want a fast, easy way to give their apps access to AI providers. Ease of use therefore takes priority over scalability.
- The main aim is to keep this project simple and easy to use without compromising security and performance. Security, performance, and ease of use are the top 3 priorities. The Security section below names our security priorities: where to focus, alongside normal security best practices.
- The project is distributed as an open-source, self-hosted project. It should be very easy to deploy for anyone who wants to self-host it.
- The project is also deployed as a hosted cloud version, so anyone who doesn't want to self-host can start using it right away. The cloud deployment process doesn't have to be as easy as the self-hosted one, but it must prioritize reliability and security for cloud customers.

## Where the code lives

- `v2/` holds the current gateway. `v2/README.md` says what is where, and
  lists its commands:
  - the gateway Worker, `v2/src/`;
  - the relay Worker for live sessions, `v2/relay/`;
  - the vault Worker, which seals provider keys and sends the calls that
    carry them, `v2/vault/`;
  - the console, `v2/console/`, and `agw` 2, `v2/cli/`;
  - the smoke checks, `v2/smoke/`.
- The Swift package is `app-ai-gateway-swift/`. Its 2.0 calls v2.
- v1 lives at the repository root. It keeps serving installed apps until its
  shutdown. It takes only security fixes, serious bug fixes
  and price updates. Build everything new in `v2/`.
- The guides in `docs/` describe v2 only, plus one "Moving from v1" page.
- The rules below name v2's files. v1's are mostly at the same paths without
  `v2/`.

## Serving requests

An app's users must never get a failed request because of a problem in the
gateway's own counting, pricing or billing. It is better to count a request
wrong than to fail it.

- **Check who is calling, always.** Serve a request only after the caller is
  verified: application key, App Attest, user auth, paid entitlement. If a
  check can't finish, refuse the request. The rules below never change this.
- **Refuse only for a deliberate reason.** These are the only good reasons:
  - the caller is not verified;
  - the app doesn't allow this provider, model or mode;
  - the customer's own limit for their app's users is reached;
  - the plan allowance is known to be used up.

  If the provider returns an error, pass it to the app as it is.
- **If counting or pricing breaks, serve the request anyway.** This covers
  usage recording, pricing, the allowance counter, billing lookups and
  analytics: if one fails, is slow or has no answer, serve the request and
  count it less precisely. This applies to the hosted version's billing too.
  Always log it as a `warn` or `error` so the monitor can alert on it. When
  the customer should know, also mark it on the usage event. Never miscount
  silently.
- **Don't make a request wait for counting.** Give counting a time limit, or
  do it after the response is sent.
- **Be strict when saving settings, and forgiving when serving requests.** When
  the customer saves an app or provider, check everything they name
  explicitly. Refuse to save a model or mode that has no price. If the plan
  can't be read, answer `503` instead of guessing. A mistake caught on save
  costs nothing. The same mistake caught on a live request fails real users.
- **Never start refusing something that used to work.** Refuse a request only
  if it could never have worked before. For example, a model without a price
  was never served, so refusing it breaks nothing. Anything that was served
  must keep being served:
  - never remove a price from the price list; mark it `unlisted_since`
    instead;
  - apply a new or stricter check when settings are saved, not to requests
    that already work.
- **When the exact price is unknown, estimate it. Never bill it as free.**
  Sometimes a request asks for something without an exact price, such as a
  service mode. Serve it, and bill it at the closest known price, never less
  than the model's standard price. Mark the event `cost_source: "estimated"`
  so the customer can see it.

## Code

- Read `ARCHITECTURE.md` before you add a table, Durable Object, Worker or
  binding, change where data is kept, change sign-in code or its imports,
  change request limits or the plan allowance, change a compatibility date,
  or change how the docs deploy.
- Every typed API operation is declared once in `v2/src/contracts/catalog.ts`;
  the OpenAPI document, clients and server mounts derive from it. The proxy
  and Custom Endpoint routes are outside the catalog: they follow the provider
  descriptions in `v2/src/providers/`. Never edit `v2/openapi/openapi.json`
  manually; run `pnpm run openapi:generate` in `v2/` instead.
- Keep provider proxy bodies permissive: they preserve provider-native formats.
- In the console, show every new key or secret with `revealSecret()` from
  `v2/console/src/components/secret-reveal-dialog.tsx`. Never mount a reveal
  dialog inside the part that made the key: when the page reloads, that part
  can go away, and the only copy of the key goes with it.

## Compatibility with older clients

An installed `agw` outlives many gateway releases, so a newer gateway must
never break an older CLI's work. The v2 release breaks older CLIs on purpose:
agw 2 manages v2 gateways only, and agw 1.x v1 gateways only. From v2 on,
every agw 2.x must keep working against every later v2 gateway. The full
policy is `v2/cli/COMPATIBILITY.md`; check a change against it before you
change anything `agw` reads.

- Additions to API responses, the app configuration and the MCP tool list are
  additive and optional. Never make an existing field required, change what
  one means, or remove one that older clients read.
- Write a new configuration field only when it differs from its default, so
  older clients meet it only once the feature is used. Put a new writable app
  setting inside `config`: the CLI writes back only `name`, `config` and
  `status`.
- Add an enum value only where clients tolerate unknown values: a string they
  display or store. A value that drives a client's control flow, such as an
  operation's `state` or a protocol version, needs a new field instead.
- New commands arrive as MCP tools: `agw` builds most of its commands from
  the gateway's tool list (`/v2/cli/tools`), so a gateway release adds a
  command without an `agw` release. Keep the paths `agw` calls itself, which
  the policy lists.
- The CLI keeps and resends fields it does not know (`v2/cli/src/tolerant.ts`).
  It edits only what a flag names. Add every new optional config field to
  `everyOption` in `v2/smoke/cli.smoke.ts`, which published CLIs read and
  write back.

## Documentation changes

- Handwritten guides live in `docs/content/docs/`. Everything generated from
  them — `docs/content/docs/api/` and the machine files under `docs/public/` —
  is gitignored; never edit it. Keep `automation/agent-manual.mdx` free of MDX
  components: it is served verbatim as `/agents.md`.
- Belonging to several organizations is not offered to users. The code
  supports it, but it is never advertised:
  - Never mention it in guides, READMEs, `--help`, MCP or API descriptions,
    or console text that a person in one organization sees. Never say that
    one can create, join or switch organizations.
  - Show it only to a person who already belongs to several, and only where
    they must choose one, such as the console's switcher or a sign-in
    approval page. There, call it an "organization".
  - Elsewhere, speak to the reader as "you", "your account" or "all your
    apps".
  - In code and the API, `account` (`accountId`, `account_id`) names an
    organization, and so does `org` in billing code. Never rename an API
    field for this.
- Do not document billing or plans in a guide.
- Write static text as if split keys are on: guides, READMEs, `--help`, and
  MCP tool and API descriptions. They are the default, and turning them off is
  not recommended. Mention turning them off only in the split keys guide's
  "Turn split keys off" section. Output a command or tool gives at run time
  follows the account's real mode instead.

## Security

Our security priorities, in order:

1. **Keep customers' provider keys safe.** A provider key entered where we
   ask for it is never readable by anyone else and is sent only where the
   customer chose.
2. **Serve an app only to its authorized callers.** A call is served only
   when it passes the app's own checks (App Attest, app key, user sign-in,
   paid entitlement) and stays within its limits. This protects the
   customer's provider usage.

Budgets and allowances are best effort: a small overrun is fine.

Rules that follow from these:

- Never print or commit provider keys, `BETTER_AUTH_SECRET`, vault keys
  (`SECRET_VAULT_LOCAL_KEK_*`, `SECRET_VAULT_KMS_TOKEN`), management keys,
  gateway application keys, or development credentials.
- Provider keys are per-account rows in D1, sealed by the vault Worker
  (`v2/vault/`; v1 uses `src/vault/`). They are write-only: no
  response body may ever contain a submitted secret, only its `secretHint`.
- Use Wrangler secret commands, stdin, hidden prompts, or ignored local files for
  secret values. Do not place secret values in command arguments.
- Everything the optional `MANAGEMENT_ANALYTICS` dataset is written is declared
  in `v2/src/analytics/management.ts`, built field by field there: constants
  and bounded tokens, never an error message, a request value or a credential.
  Never write it from the application request path.
- Everything the optional `ANALYTICS` binding is sent is declared in
  `v2/src/analytics/hook.ts`, built field by field there. Never pass it
  anything else, and never call it from the application request path.

## Verification

- `pnpm run check` — types across every project, v1 and v2, plus
  generated-OpenAPI drift. Run it after every edit.
- `pnpm run test` — the Worker, console and CLI test suites of v1 and v2, the
  script tests, and v1's offline smoke tests. Run it when a change touches
  behaviour, and while working on one prefer the files that cover it:
  `pnpm --filter @app-ai-gateway/gateway-v2 exec vitest run test/<name>.test.ts`
  for the gateway Worker, or
  `pnpm --filter @app-ai-gateway/console-v2 exec vitest run src/<path>.test.tsx`
  for the console. `v2/README.md` lists the rest, such as `pnpm run v2:check`
  and `pnpm run v2:cli:test`. Do not use `vitest --changed`: nearly every test
  imports the shared routes, so it selects most of the suite anyway.
- `pnpm run verify` — both of the above, once, before a commit or hand-off.
  The checks run alongside the suites, not after them.
- On your machine, `check`, `test` and `verify` skip a step when no file it
  reads changed since it last passed there. Each step reads v1's files, v2's
  files, or all of them (`scripts/check.mjs`), so a change to v2 alone skips
  v1's suites. Ignored files, such as `.dev.vars`, do not count.
  `CHECK_CACHE=0` runs every step. CI never skips one.
- The type checks use `tsrs` on your machine, a fast port of the TypeScript
  compiler, and `tsgo` in CI (`scripts/typecheck.mjs`).
  `TYPECHECK_COMPILER=tsgo` uses `tsgo` on your machine too.
- `test` and `verify` stop a Worker test suite (`test:worker`, `v2:test`) that
  prints nothing for 5 minutes, and fail it as a silence timeout, naming the
  last test file it printed. `CHECK_SILENCE_MINUTES` changes the limit; `0`
  turns it off.
- `verify` does not cover Worker configuration (the deploy dry runs under
  "Deploying" in `v2/README.md`) or `docs/` (`pnpm run docs:build`).
- `v2/smoke/` holds checks that run against a live deployment, not the code;
  see "Commands" in `v2/README.md`. `verify` typechecks them, and runs the v2
  mock's offline tests (`v2/test/smoke-mock.test.ts`). Each check is a
  contract with existing clients, and older releases' checks keep running
  against newer deployments: add a check for new behaviour, and change an
  existing assertion only when that contract changes on purpose, saying so in
  the pull request.
- v1's smoke checks are in `smoke/`; see `smoke/README.md`. Never print what
  `smoke/.state/` holds: it contains application keys.
- In tests, use `seedHuman` from `v2/test/helpers.ts` rather than signing up,
  which costs about two and a half seconds.
- Vitest runs can record their results in a ledger (`scripts/test-ledger/`),
  which finds flaky, slow and never-failing tests over time. It writes nothing
  unless `TEST_LEDGER_DIR` is set or `~/.local/state/test-ledger/` exists. A
  test that stays on purpose although it never fails belongs in
  `scripts/test-ledger/keep.json`, with its reason.
- Do not verify a change by driving the app in a browser unless explicitly asked.

## Tests

### Which tests to write

Write a test for a bug that could really happen. Each test costs time on
every run, so do not add one that cannot fail for a real reason.

- Always test these:
  - checking who calls: application keys, App Attest, user auth, paid
    entitlements, management keys and sign-in, roles, and keeping each
    account's data apart;
  - secrets: the vault, split keys, and that no response, log or analytics
    field holds a provider key, an application key or a token;
  - the rules under "Serving requests": what is refused and why, serving
    when counting or pricing fails, estimated costs, the plan allowance and
    app limits;
  - compatibility with older clients: fields older clients read, and what
    the CLI writes back;
  - migrations, and D1 writes that guard a state change or a charge;
  - each provider's request building, usage reading and error passing;
  - deploy, migration and recovery scripts, and the guards for builds and
    tooling.
- Do not write these:
  - a check of a shape that Zod or TypeScript already guarantees;
  - a test of a pass-through or a trivial wrapper;
  - a test that only checks which mocks were called;
  - a check of exact text or styling, unless the text is a contract, such as
    an error `code`, or a message that tells the user what to do;
  - the same thing in, then out, with nothing decided in between;
  - an odd input that no client or user would send;
  - a copy of a test that already exists.
- In an `.each` table or a loop over cases, keep one row for each branch or
  failure class. A second row that takes the same path adds time and no
  safety.
- When only one field of a result matters, check that field, not the whole
  object.
- A slow test is a cost. Do not start a process, hash a password, or sign up
  when the test does not need it.
- Every fix comes with a test that fails without the fix.

### The v2 Worker suite

- The files of one Vitest worker share one Workers runtime
  (`isolate: false` in `v2/vitest.config.ts`), so the gateway's modules load
  once per worker, not once per file. `v2/test/apply-migrations.ts` gives each
  file empty storage, fresh Durable Objects and empty caches, and puts back
  fake timers, stubbed globals and spies when the file ends.
- Inside one file, tests share storage. So a test writes rows with its own
  ids, and does not expect a table to hold only its rows.
- A file that calls `vi.mock` gets a runtime of its own (`v2-isolated`). Mock
  a module only when nothing else works: a spy, a stub or a fake passed in
  keeps the file shared.
- Forget any state a helper keeps between tests in `apply-migrations.ts`, as
  `forgetTestAccount()` does.
