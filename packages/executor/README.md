# @puffle/executor

Executor v2 embedded in puffle. There is no Executor server per workspace: each
request opens an executor bound to one org's tenant database and credential key,
uses it, and closes it. Database pools are reused for the same verified org,
database binding and TLS configuration, with a 30-second idle lifetime and at
most 32 idle pools. Member execution state, credential keys and durable admission
leases remain request-owned. Schema setup and SDK migrations run once per pool;
a failed initialization can retry, and every request still checks admission.

```ts
import { openTenantExecutor } from "@puffle/executor";

const { executor, close } = await openTenantExecutor({
  orgId,          // from verified route auth, never from a model argument
  databaseUrl,    // that org's tenant database
  credentialKey,  // that org's key, opened from the control plane
  runtime,        // where connector code runs
});
```

## where things live

| what | where |
| --- | --- |
| Executor's own tables (`executor_*`) | the org's tenant database, applied on first open |
| deployed connector source and builds | `puffle_executor_blobs`, same database |
| draft connector history | `puffle_executor_source_*`, same database |
| account credentials | encrypted with the org's key before they are stored |
| connector code while it runs | the connector runtime: the Cloudflare runner in production, local workerd in development |

## the vendored sdk

The SDK is vendored at `vendor/executor` (a pinned git subtree of
`UsefulSoftwareCo/executor`), which is a Bun workspace. Install it once, which
also links `node_modules` here to it:

```sh
npm run vendor:install --prefix packages/executor   # needs bun
```

`src/` then runs directly under Node 24 with the same single copy of Effect the
SDK uses. `npm run build` bundles the production entry into `dist/`. The local
workerd runtime (`src/local-runtime.ts`) is development only and is never
bundled, because it resolves framework source from its own location at runtime.

## the connector runner

Production runs connector code on the runner Worker, through
`cloudflareRunnerRuntime({ url, token })`. The runner is Executor's own workerd
entry Worker (compile and invoke over Cap'n Web, each connector in a Dynamic
Worker), plus a `PublicFetch` entrypoint that every connector's outbound fetch
goes through. It is deployed with no Durable Objects and no Workflows, so it holds
no customer data: builds stay in the tenant database and credentials arrive with
each call. Per-app databases and workflows fail closed.

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... PUFFLE_EXECUTOR_RUNNER_TOKEN=... \
  npm run runner:deploy --prefix packages/executor
```

The API token needs Workers Scripts: Edit on the account (Workers Paid, for
Dynamic Workers). The runner token is the bearer puffle sends: at least 32
characters, kept in Infisical with the runner URL. It authorizes compute only and
carries no tenant identity.

The inline transport sends the connector build and opens a WebSocket on every
call. After deploying the compatible runner, set
`PUFFLE_EXECUTOR_RUNNER_LAZY_BUILDS=1` to use on-demand build loading: the runner
requests immutable code only when its Dynamic Worker cold-starts. Warm calls
still resolve credentials and authorization afresh. Calls retain their own
socket, cancellation and deadline.

## tests

```sh
EXECUTOR_TEST_POSTGRES_URL=postgres://user@127.0.0.1:5432 npm test --prefix packages/executor
```

The URL is a server where the tests may create and drop `executor_test_*`
databases. Without it the tests are skipped, and skipped is not passed. Every
scenario runs on local workerd, and again on the deployed runner when
`EXECUTOR_TEST_RUNNER_URL` and `EXECUTOR_TEST_RUNNER_TOKEN` are set.

## upstream workarounds

- `oauth-protocol.ts` recognises `token_type: "user"` in token responses
  (`recognizedTokenTypes`), because Slack's user-token exchange answers that
  for an `xoxp-` token sent as a bearer credential and the OAuth library
  otherwise rejects the whole exchange. Remove this if upstream adds it.

- `oauth-protocol.ts` rewrites Slack's HTTP 200 `{ ok: false, error }` token
  answer into the RFC 6749 error it stands for (`slackErrorResponse`) and keeps
  Slack's documented code as `providerDetail` in the OAuth diagnostic. Without
  it every rejected Slack exchange is reported as a missing `access_token` and
  the real reason, such as `bad_client_secret`, is lost.

- `apps.create`, `apps.deploy` and `webhooks.reconcile` are pinned to one argument
  before the Promise facade sees them (see `withUnaryFacadeOperations` in
  `src/tenant.ts`). Remove this when upstream fixes the facade.
