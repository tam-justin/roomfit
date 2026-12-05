# Deploy notes: what changes at AWS deploy time

Rule: deploying changes **only `packages/adapters`** (plus `serverless.yml`, which defines the Lambdas, API Gateway and Step Functions,
and the one-time setup steps in the local-only runbook `plans/6-deploy-runbook.md`). Agreed exceptions (Nov 29): the Lambda entry file `apps/api/src/lambda.ts`
(the `db` export, `defaultConfigSource()`, `reconcile` calling `workflow.boot()`) and one line in
`apps/api/src/handlers/scanSteps.ts` (passing `resultKey` to `scanWorker.start`). Handlers in `apps/api` are already Lambda-shaped (`(event, ctx) => { statusCode, headers, body }`) and
read identity only from `requestContext.authorizer.claims`. The single switch point is `createRuntime()` in
`packages/adapters/src/runtime.ts`; its `RUNTIME=aws` branch is written (Nov 29) and picks adapters by `PLACEMENT`.

**`PLACEMENT` (`vpc` | `outside`).** Every function on AWS says where it runs: `serverless.yml` sets `PLACEMENT: outside`
for all functions and `PLACEMENT: vpc` (with `DATABASE_URL`) on `rooms`, `db`, `scanSave` and
`scanFail` (through `custom.dbEnv`) and on `dbProbe` and `migrate` (set directly). `vpc`: pg repository against RDS, env-only config, no-op Modal cancel. `outside`: the Lambda
repository (`DB_FUNCTION_NAME`, plus `DB_PROBE_FUNCTION_NAME` for pings) and the `roomfit/app` secret. A cold start with `RUNTIME=aws` fails when they don't
match (`vpc` without `DATABASE_URL`, `outside` with one or without `DB_FUNCTION_NAME` / `DB_PROBE_FUNCTION_NAME`, or no `PLACEMENT`), so the
`db` Lambda can never invoke itself.

Lambda entry points are the exports of `apps/api/src/lambda.ts` (each is a function in `serverless.yml`, e.g. `handler: apps/api/src/lambda.rooms`; Serverless v4's built-in esbuild bundles each one). Every function uses LabRole through `provider.iam.role`, and the Step Functions plugin's state machine sets `role:` to LabRole too; see "Serverless Framework setup" in `plans/3-aws-deployment-plan.md`. Every export awaits one
cached init promise per cold start (`getApp()`): config through the async source, then `createApp(config)`. A failed
init is not cached, so the next invocation retries it. The route table and which handler sits inside/outside the VPC
are in `apps/api/src/routes.ts` (`ROUTES`, `HANDLER_PLACEMENT`).

## Adapter by adapter

| Adapter | Local (now) | AWS (deploy) |
| --- | --- | --- |
| `config` | `loadConfig()` from env (`.env.local`); `lambda.ts` uses `loadConfigAsync(defaultConfigSource())`, which is plain env locally | `defaultConfigSource()` returns `createSecretsManagerSource()` (`awsConfigSource.ts`) when `RUNTIME=aws`: `load()` calls `GetSecretValue` for `roomfit/app` once per cold start (a JSON object keyed by env-var names: `TURNSTILE_SECRET`, `MODAL_SCAN_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`); secret keys win over Lambda env vars. `PLACEMENT=vpc` functions skip it (they need no provider secret); they read only their database password, through the Secrets Manager interface endpoint (`db` row). Same `Config` shape, plus `aws.{placement, dbFunctionName, dbProbeFunctionName, stateMachineArn, jobsQueueUrl}`. `RUNTIME=aws` throws at config load on a `PLACEMENT` mismatch (above) and, outside the VPC, when `TURNSTILE_SECRET` is missing or a Cloudflare test secret, or `TURNSTILE_EXPECTED_HOSTNAME` is missing/localhost. |
| `db` (`Repository`) | `createPgRepository` — `pg` Pool (1 connection per process), one transaction per named op | Inside-VPC Lambdas (`rooms`, `scan-save`, `scan-fail`, `migrate`, internal `db` and `dbProbe`): the same `createPgRepository` against RDS: TLS required and verified, password sign-in as `roomfit_app` (`roomfit_migrator` for `migrate`), the password read at cold start from Secrets Manager (`roomfit/db-app`, `roomfit/db-migrator`) through the Secrets Manager interface endpoint in the private subnets. No database password in environment variables or in `DATABASE_URL`. IAM database sign-in was the plan, but the Learner Lab blocks it (LabRole has no `rds-db:connect`, checked Dec 4, 2026); the `auth=rds-iam` mode stays in code, unused. Outside-VPC Lambdas: a new `createLambdaRepository()` that invokes the internal `db` Lambda with `{ op, args }` for every name in `REPOSITORY_OPS` except `ping`, which goes to `dbProbe`, and rethrows `DbUnavailableError` by name. All op args/results are JSON already; domain outcomes are tagged results, not exceptions. The `db` Lambda is `(event) => repo[event.op](event.args)`. Written (Nov 29, sign-in changed Dec 4): `DATABASE_URL` is `postgres://roomfit_app@<host>:5432/roomfit?auth=secret&secret=roomfit/db-app` (non-secret; the migrator's names `roomfit_migrator` and `roomfit/db-migrator`); `pgConfigFrom` (`db/connection.ts`) turns it into a pg config whose password function calls `GetSecretValue` (`@aws-sdk/client-secrets-manager`) and returns the secret JSON's `password` key, fetched once per cold start and cached per secret and user (a failed fetch isn't cached; a `username` key that doesn't match the URL's user is refused; errors never contain the password). The repository and `runMigrations` read the password (`prepareDbPassword`) before pg opens a socket, so a failed fetch never leaves a half-open connection to RDS and doesn't count against pg's connect timer. A fetch is one SDK attempt of at most 0.3 s to connect and 1 s in all (a hard limit through `throwOnRequestTimeout`), with a 1.2 s guard around it; the `db` Lambda's 18 s timeout covers it, its 1.5 s `DB_CONNECT_TIMEOUT_MS` and the 15 s statement on a cold start (17.7 s), leaving ~2 s of the callers' 20 s invoke wait for init. A timeout, throttling (including any 429), network error (a Node socket or DNS error code such as `ECONNABORTED` or `EAI_FAIL`, or `ERR_SOCKET_CONNECTION_TIMEOUT`, that never got an HTTP status; not other `ERR_*` or certificate errors, which are setup faults and thrown as they are) or 5xx becomes `DbSecretUnavailableError`, which the repository reports as `DbUnavailableError` (503, retryable) and which writes an `ALERT` line (`code: db_secret_unavailable`, at most one a minute per secret) because it usually means the Secrets Manager endpoint is missing or misconfigured; access denied or a missing or malformed secret is thrown as is. When the database refuses a password from Secrets Manager (`28P01`, e.g. after it was changed), the repository marks that secret's cached password stale (`markDbPasswordStale`; the next operation reads it again, while a connection that already has its password keeps using the last good one for its handshake, so no read starts with a socket open). There is no retry inside the operation: if the refused password came from the cache, the operation fails as `DbUnavailableError` (503, retryable) and the caller's retry reads the new one; a password read for this very operation and refused is a credentials fault, and the `28P01` is thrown as is (500). A stale secret costs one read and one login per operation. `runMigrations` marks it stale the same way, and has a 5 s connect timeout. Plain URLs (local) are left alone. An `auth=` value other than `secret` or `rds-iam`, `secret=` without `auth=secret`, or a URL with either that doesn't parse (e.g. a host stored with its port) is refused at startup, so a typo can't fall back to a plain URL without TLS. Both sign-in modes require and verify TLS (`ssl.rejectUnauthorized`), with the runtime's CA bundle (`NODE_EXTRA_CA_CERTS=/var/runtime/ca-cert.pem`). `?auth=rds-iam` still gives a fresh `rds-signer` token per connection. `createLambdaRepository` (`db/lambda.ts`) also maps an unreachable or timed-out db Lambda to `DbUnavailableError`; `handleDbInvoke` (`db/handler.ts`, the `db` export in `lambda.ts`) refuses ops outside `REPOSITORY_OPS`. |
| `storage` | SeaweedFS at `S3_ENDPOINT`, `forcePathStyle`. The browser uploads the video straight to its final key `rooms/{roomId}/video.<ext>` (the POST form is signed for that key in `createRoom`), `startScan` checks it in place (HEAD: ETag, size, type) and the scan reads that key; there is no staging copy. Videos are kept until the room is deleted (`deletePrefix(rooms/{roomId}/)`). The upload form is valid for 30 minutes from `POST /rooms` (`uploadFormSeconds`; the reservation itself lasts 1 h longer). The reservation sweeper handles an expired, unconsumed reservation (abandoned upload) in order: mark it `expired` (`expireReservations`), delete the room folder, then delete the room (`deleteExpiredRooms`, only `uploading` rooms with an `expired` reservation); a failed folder delete keeps the room, and the next sweep retries it. A late POST of a still-valid form after the user deletes an `uploading` room can still leave an orphaned video (the form can't be revoked); the 30-minute form keeps that window short. Migration `007` renames `upload_reservations.staging_key` to `video_key` and drops `pinned_key` and `staging_cleaned_at`; migration `008` adds a unique index on a room's consumed reservation and drops `scans.pinned_video_key` (a scan's video is its room's consumed reservation's `video_key`, joined in the attempt query; imported scans have none, so a rerun of one answers `video_missing`). `Storage.copy` is removed | Same `createS3Storage` with no endpoint (bucket `roomfit-data`, LabRole credentials). One lifecycle rule: abort incomplete multipart uploads after 1 day; no expiry rules. Upload limit is 1.5 GiB (1610612736 bytes) in both the API's POST policy and the Modal worker (`scan/jobstate.py`; redeploy Modal after changing it). Two minutes of phone video in any standard HEVC/H.264 mode up to 4K 60 fps stays under it (≈ 0.9 GB); 4K 120 fps, ProRes and Log don't, and the upload page asks for 4K at 30 fps or lower, since higher settings don't improve the scan. When the limit changes, deploy the API first, then the Modal worker: a worker with a lower limit than the API would start (refunded) scans that then fail as `invalid_video`. Forms signed before the change keep their old range for up to 30 minutes; `startScan` refuses an oversized upload with 422 before any quota is used. Bucket CORS allows POST from the site origin and exposes `ETag`. `ensureBucket()` is local-only (bucket is created by the `serverless.yml` stack). Thumbnails are per version (`rooms/{id}/thumbnails/v{n}.svg`); the room points at one (`setThumbnail`, forward only) only after its file is written. |
| `auth` | Express gateway runs the dev-JWT verifier as the "authorizer"; `POST /auth/dev-login` issues HS256 tokens shaped like Cognito ID tokens. `devAuth` is built only for `RUNTIME=local` and refuses a secret that is the documented placeholder or under 32 bytes (`npm run dev`/`migrate` print the `openssl rand -base64 48` fix) | API Gateway's Cognito authorizer fills `requestContext.authorizer.claims`. **The web must send the Cognito ID token** (not the access token): `identityFromClaims` rejects `token_use` other than `id`, and the authorizer must validate ID tokens (no OAuth scopes on the methods). `identityFromEvent` already parses `cognito:groups` in API Gateway's string form. `devAuth` = null, `/auth/dev-login` is `localOnly` and not deployed. |
| `turnstile` | `createCloudflareTurnstile` with Cloudflare's always-pass test secret (hostname/action checks skipped only for test secrets) | Same code with the real secret from Secrets Manager; `TURNSTILE_EXPECTED_HOSTNAME` = the site hostname, action `upload`. Remote IP is `requestContext.identity.sourceIp` (API Gateway's view of the caller), never a client header such as `CF-Connecting-IP`. |
| `scanWorker` | **`modal-local` — a local-only workaround**, see below | `modal-aws` (`scanWorker/modalAws.ts`): pre-signed links, see below. Both share the HTTP client in `scanWorker/modalHttp.ts` |
| `workflow` | `createLocalWorkflow` — in-process loop calling the step handlers; resumes active attempts on boot via `reconcile`, and the local server re-runs it every 60 s (attempts stranded by a long DB outage are resumed or failed). The polling deadline counts from the attempt's persisted `createdAt` (in `ScanState`) | `createStepFunctionsWorkflow` (`workflow/stepFunctions.ts`): a Standard state machine, one execution per attempt. `start()` = `StartExecution` named by the attempt ID; execution names can't be reused, so on `ExecutionAlreadyExists` it calls `DescribeExecution` and returns a RUNNING execution as it is, or tries the next name (`<attemptId>-r1` … `-r9`) when that one finished while the attempt is still active. The input carries `deadlineAt` (`createdAt` + 45 min), so a restarted execution keeps the original polling deadline. `boot()` = reconcile and (re)start every active attempt at its phase; the `reconcile` Lambda (EventBridge, every 5 min) calls it. Use `RETRY_POLICY` from `workflow/types.ts` verbatim: tasks `IntervalSeconds 2, BackoffRate 4, MaxAttempts 3` (2/8/32 s); SaveResult `2, 2, 7, MaxDelaySeconds 300`; Wait 20 s between checks; polling deadline 45 min from the attempt's `createdAt` (`PastDeadline`: `$$.State.EnteredTime` vs `$.deadlineAt`), plus a top-level `TimeoutSeconds: 7200` backstop. Caught errors keep `database_unavailable` (error name `DbUnavailableError`) apart from `step_failed`, and carry the last scan step the worker reported. States: StartScan → Wait → CheckScan (Choice on `next`) → SaveResult → Succeed; poll deadline passed → **ScanCancel** (`scanCancel`, outside the VPC: calls Modal `POST /cancel`) → ScanFail (`worker_timeout`); any `next: "fail"` or exhausted retry → ScanCancel (skipped when no `worker_job_id` was recorded) → ScanFail → Fail. `reconcile` returns phase `fail` (with the original error from the attempt's `failure.json`) for an attempt whose ScanFail never recorded the failure: start such an execution at ScanFail. `scanCheck` itself cancels the Modal job when the attempt was superseded or its room deleted. `DELETE /rooms/{id}` also calls `scanWorker.cancel` (best effort); in the inside-VPC `rooms` Lambda that call cannot reach Modal, so give it a worker whose `cancel` is a no-op there and rely on `scanCheck`. |
| `tasks` | `createLocalTasks` — each background job is a promise in the API process. A job lost to an API restart stays `running` until the sweeper (every minute locally) or the next poll of it fails it ("That didn't work, try again.") 3 min after its row was created | `createQueueTasks` (`packages/adapters/src/tasks/aws.ts`): each start sends one SQS message `{ kind: "chat" | "product", jobId, userId, roomId }` to `JOBS_QUEUE_URL` (`roomfit-jobs`). `wait`/`stop` are no-ops. The `jobWorker` Lambda consumes the queue. Locally the same `tasks` interface keeps running jobs in-process. See "Background jobs queue" in `plans/3-aws-deployment-plan.md` and "Background jobs" below. |
| `failures` | `config/failures.json` in the local bucket, 10 s cache | Same file in `roomfit-data` (inside-VPC Lambdas reach it via the S3 gateway endpoint). |
| `alerts` | `createLogAlerts`: one `ALERT` JSON line on stderr | Same `createLogAlerts`: the `ALERT` line lands in CloudWatch Logs, where a metric filter feeds a CloudWatch alarm. No SNS topic or email (dropped Nov 29). |
| `log` | JSON lines on stdout/stderr | Same lines into CloudWatch Logs (the Logs Insights queries read `route`, `durationMs`, `roomId`, `outcome`). |
| `fetchPage` | `createPageFetcher` (`page.ts`): plain HTTPS GET of an IKEA page only (`PAGE_FETCH_HOSTS`, whatever `PRODUCT_HOST_ALLOWLIST` says) with a browser User-Agent, redirects only to the same host, body cut at 3 MB, one timeout. Switch `PRODUCT_PAGE_FETCH` (`on` by default, `off`; anything else fails config load): `off` gives `noPageFetch`. `TEST_ENV`, `offline:check` (checked through `GET /status` `checks.pageFetch.configured`) and the e2e test server set it `off`; `makeTestApp` and the e2e test server also pass a stub | Same code in the outside-VPC `jobWorker` Lambda (it has internet). `serverless.yml` param `productPageFetch` (`local`: `${env:PRODUCT_PAGE_FETCH, 'on'}`, `prod`: `'on'`) → `PRODUCT_PAGE_FETCH` in the provider environment |
| `ai` | Vertex with gcloud ADC | Vertex with the service-account key from Secrets Manager (`serviceAccountJson`). |

## scanWorker/modal-local is a local-only workaround

`createModalLocalWorker` (`packages/adapters/src/scanWorker/modalLocal.ts`) exists only because Modal can't reach the
laptop's SeaweedFS. It shells out to the `modal` CLI (`MODAL_BIN`) to `volume put` the room's video into the Modal
Volume at `/inputs/{attemptId}/video.<ext>`, starts the job with `video_path`, and on completion
`volume get`s `/jobs/{id}/out/results.json` back into storage at the attempt-scoped key. `cancel()` posts
`/cancel` (redeploy `scan/app.py` for that endpoint; an older deploy answers 404, which counts as nothing to cancel).

**Replace it on AWS with pre-signed S3 `video_url` + `result_upload` links (the Modal app already supports them):**
in `start()`, sign a GET for the room's video (create it inside scan-start, right before calling Modal, because
LabRole's temporary credentials expire) and PUT links for `rooms/{roomId}/attempts/{attemptId}/results.json`
(`Content-Type: application/json`) and `floorplan.png` (`image/png`), give the result links enough lifetime for a cold
worker, and POST `{ job_id, video_url, result_upload: { results_json_url, floorplan_png_url } }` to `/start`.
`status()` and `cancel()` are unchanged. `collectResult()` becomes a no-op (Modal PUTs the result itself; scan-save
reads the key). No `modal` CLI, no Volume uploads, no Lambda temp files. Signed URLs never go into state outputs or logs.
The Modal app accepts links only for hosts in its `ALLOWED_MEDIA_HOSTS` (set it on the `roomfit-scan-key` Modal
secret to the bucket's virtual-hosted name, e.g. `roomfit-data-<account id>.s3.us-east-1.amazonaws.com`; see `scan/README.md`);
it never follows redirects and drops the signed links from its `status.json` when the job ends.

## Other deploy-time items

- `migrate` Lambda: include `db/migrations/*.sql` with `package.patterns` in `serverless.yml`, set `MIGRATIONS_DIR`, and check the zip from `serverless package` contains them.
- `sweepReservations` and `reconcile`: EventBridge schedules (every 5 min) if the lab allows; otherwise call them from
  an admin request. `sweepReservations` also expires product lookups (stalled → failed, > 1 day → deleted).
  Both start with a database check (`unlessDbUnavailable` in `apps/api/src/scheduled.ts`, `checkDb` in
  `apps/api/src/dbCheck.ts`): one `repo.ping()`, waiting up to 10 s, no retry. The wait is generous because on AWS
  the ping goes to `dbProbe`, which is called only a few times every 5 minutes and so often starts cold. When the
  database is really unreachable (the ping throws `DbUnavailableError`, or no answer in 10 s; e.g. the RDS
  instance is stopped between sessions), the job logs one info line
  `{ msg: "scheduled job skipped", kind: "skipped", reason: "db_unavailable", job, cause }` (`cause`: `unavailable`
  = the ping failed as unavailable, `timeout` = no answer in 10 s) and returns normally. It doesn't throw and writes
  no `ALERT` line, so the run doesn't count as a Lambda error and no alarm goes into ALARM. Any other ping error
  (wrong `DB_PROBE_FUNCTION_NAME`, LabRole denied, bad credentials) is thrown, so the run fails loudly. A wrong
  `DB_FUNCTION_NAME` or an unmigrated schema passes the ping (it only reaches `dbProbe` and runs `SELECT 1`) and
  fails later in the job itself, also loudly.
  **The `cause` label is a hint, not a diagnosis.** With RDS stopped it is usually `unavailable` (`dbProbe`'s 2 s
  connect timeout answers well inside the 10 s wait, warm or cold). `timeout` means `dbProbe` didn't answer at all
  in 10 s, e.g. it hangs on the S3 failure-switch read (missing S3 gateway endpoint) or an unusually slow cold start.
  **Most ways `dbProbe` itself can break also end as a quiet skip, with no alarm:** a crash at start (`Runtime.*`),
  its own timeout, throttling, and network faults (wrong security group, stale `/roomfit/db-host`) all become
  `DbUnavailableError` or `timeout`. Only bad credentials, a missing function or denied access throw. So a
  `scheduled job skipped` line while RDS is running is a fault: check for it after starting RDS (a Logs Insights query
  on the scheduled functions' logs), and optionally add a metric filter on those lines to watch during sessions.
  On AWS every outside-VPC ping goes to a separate internal **`dbProbe`** Lambda (`DB_PROBE_FUNCTION_NAME`, same
  code and settings as `db`, `handleDbProbeInvoke` answers `ping` only), never to `db`. Its failed invocations while
  RDS is stopped count against `dbProbe`, so the Lambda-errors alarm must exclude `dbProbe` (see the runbook's Monitoring step).
  `dbProbe` is inside the VPC with `DB_CONNECT_TIMEOUT_MS=2000`, timeout 12 s (above the callers' 10 s wait). Each
  ping has its own budget (`ping({ timeoutMs })`):
  `createLambdaRepository` aborts that invoke (no request left in flight into the next invocation, no "db Lambda
  invoke failed" error line). A config with `PLACEMENT=outside` and no `DB_PROBE_FUNCTION_NAME` refuses to start.
  `GET /status` uses the same `checkDb` (so it can take up to 10 s when `dbProbe` doesn't answer; concurrent uncached
  requests share one check). It checks the database through `dbProbe`, not the `db` Lambda itself: a
  wrong `DB_FUNCTION_NAME`, a missing invoke permission on `db` or `db` failing to start shows up on the first API
  database call (and the `db` errors alarm), not on `/status`.
  `reconcile` and `sweepReservations` also set `DB_CONNECT_TIMEOUT_MS=3000` (`Config.dbConnectTimeoutMs`, default
  5000, passed to `createPgRepository`; below the 10 s check); for them it only applies where they connect to Postgres directly (locally
  and under serverless-offline). `npm run offline:check` calls `db` and `dbProbe` over serverless-offline's Lambda
  invoke port the way outside-VPC functions do on AWS.
- CORS: API Gateway OPTIONS mock integrations and the 401/403 gateway responses need the same headers as
  `corsHeaders()` in `apps/api/src/http.ts` (exact origin allowlist `WEB_ORIGIN`).
- Connection budget: no reserved concurrency (the lab doesn't allow it); `DB_POOL_MAX=1`, and the account limit is 1,000 (checked Nov 29), so connections are kept low by API Gateway throttling, `jobWorker`'s `maximumConcurrency` 5 and the active scan limit, not by the account limit.
- Throttling: set API Gateway stage/method throttling (e.g. 20 req/s rate, 40 burst for the stage; lower on
  `POST /rooms/{id}/fit`, `/chat`, `/product`). The per-user app limits stay in the database (`rate_counters`:
  `chat`, `product`, `fit` buckets; `FIT_RATE_LIMIT` default 60 per 10 min) and need migration `003`.
- Lambda timeouts: chat turns now run in the background (see "Background jobs" below), so the chat budget is no longer bound by API Gateway's 29 s. Raise `CHAT_BUDGET_MS` to about 120 s and Gemini thinking above `low` again (the 25 s / `low` setting was a workaround after a placement took over 110 s). `jobWorker` timeout 150 s. The `chat` and `product` routes only queue a job and return at once.
- **Background jobs (one SQS queue for chat turns and product lookups).** `POST /rooms/{id}/chat` saves the user message plus a pending assistant turn (with the layout version the user saw), sends `{ kind: "chat", jobId: <turn id>, userId, roomId }`, and returns `202 { turnId, state: "running" }`; the web polls like it does for a pending product-link turn. New export **`jobWorker`** in `apps/api/src/lambda.ts` (SQS event, batch size 1): for each record, run `jobs.chatTurn` or `jobs.productLookup` by `kind`. **Outside the VPC**, timeout 150 s, LabRole, trigger `maximumConcurrency: 5`. Queue visibility timeout 900 s, retention 1 h, redrive to `roomfit-jobs-failed` with `maxReceiveCount: 3` (changed from 1 on Nov 29: a job handed back before it ran, e.g. when Lambda concurrency is short, gets another delivery; the row claim means a redelivery never repeats a paid AI call). The worker reads the job first and returns without work if it is no longer pending, then claims the row atomically (`updated_at = created_at` → now; `touchChatTurn` with `claim`, `claimProductLookup`), so a duplicate delivery (SQS can deliver twice) is rejected before any AI call, even while the first copy is still running. A chat link inside a chat message runs its lookup in the same job. A chat change saves against the recorded version; a stale version gets a "the room changed, try again" reply. The sweeper fails chat turns and lookups still pending 3 min after creation. Job state lives only in the database rows (`chat_messages` for chat turns, `product_lookups` for lookups), never in the queue: the row is created before the message is sent. Migration `005` adds `running` to the allowed `chat_messages.result` values (the pending state of a chat turn) and an `updated_at` column the worker bumps as it progresses.
- **Product lookups (background, 60 s budget).** Live (Nov 26, 2026) Gemini URL Context reads took 10–25 s per IKEA
  page and Google Search grounded lookups 12–19 s, sometimes over 60 s, so `PRODUCT_LOOKUP_BUDGET_MS` is 60 s and
  lookups run outside the request:
  - `POST /rooms/{id}/product` creates a `product_lookups` row (migration `004`) and returns `202 { lookupId, state:
    "running", step }`; answers code can give at once (unsupported store, short link, pasted text in a usual layout)
    are `200 { state, result }`. The web polls `GET /rooms/{id}/product/{lookupId}` every 2 s. A chat message with a
    product link does the same and stores a pending assistant turn (`result = 'lookup'`) that the job rewrites.
  - Lookups run in the **`jobWorker`** Lambda (kind `product`, see "Background jobs" above), which reaches the database
    through the internal `db` Lambda with the named ops `getProductLookup`, `claimProductLookup`, `recordProductLookupStep`,
    `finishProductLookup`, `getRoomForChat`, and for chat turns `getChatTurn`, `touchChatTurn`, `finishChatTurn`
    (which saves an applied layout in the same transaction) and `expireChatTurns` for the sweeper. The old separate `productLookup` export and its async invoke are replaced by the queue.
  - The `sweepReservations` schedule also fails lookups still `running` 3 min after creation (budget plus queue wait) and
    deletes lookups older than a day (`expires_at`); a poll of a stalled lookup fails it too.
  - Per store: hosts in `SEARCH_FIRST_HOSTS` (`www.amazon.com`, whose pages always fail retrieval in 3–5 s) skip
    the page read and search the web for the ASIN with the whole budget. IKEA (`TITLE_FIRST_HOSTS`) first fetches the
    page itself (`fetchPage`, at most 8 s of the budget) and reads the size from its `<title>` with code
    (`BILLY white bookcase, 31 1/2x11x79 1/2"  - IKEA`; split at the last ", " so decimal commas stay in the number);
    a link that lands on a `/cat/` or `/series/` page, or a `/p/` link redirected off `/p/` (IKEA does that for stale,
    wrong and series links), gets "That link opens a list of products, not one product…". A failed, blocked or
    timed-out fetch, any other page, or a title without a usable size goes on to the Gemini page read with what's
    left, then the search only if retrieval failed and at least 15 s remain. The "product lookup finished" log line
    has `path` (`title`, `category`, `page` or `search`) and `titleFetch` (`ok`, `status`, `failed`, `nosize`,
    `skipped`).
- Product stores: `PRODUCT_HOST_ALLOWLIST` defaults to `www.ikea.com,www.amazon.com` (`amazon.com` and
  `smile.amazon.com` links are normalised to `www.amazon.com`). Amazon blocks URL Context, so its sizes come from a
  web search for the ASIN (shown to the user as "found by web search") or from pasted product details.
- Error text: users see fixed messages per error code (`apps/api/src/views.ts`); the raw worker/internal text stays in
  the attempt row, `failure.json` and the logs.

## Web build (deploy-time config of `apps/web`)

The web app is a static Vite build; these variables are baked in at build time (`VITE_*`). They are the web's
deploy-time configuration, not app-code changes:

| Variable | Value at deploy |
| --- | --- |
| `VITE_API_URL` | The API's custom domain, `https://roomfit-api.tamjustin.me` (through Cloudflare). The `execute-api` stage URL is switched off (`disableDefaultEndpoint` in `serverless.yml`), so create the custom domain and its mapping before the first checks against the API. The site's own origin goes in the API's `WEB_ORIGIN` (CORS allowlist). |
| `VITE_AUTH` | `cognito` (local dev uses the dev-login form). |
| `VITE_COGNITO_DOMAIN` | The Cognito hosted UI domain (`https://{prefix}.auth.us-east-1.amazoncognito.com`). |
| `VITE_COGNITO_CLIENT_ID` | The user pool app client ID (public client, no secret, authorization-code flow with PKCE). |
| `VITE_COGNITO_REDIRECT_URI` | The site's sign-in callback URL, registered on the app client (also the sign-out URL). |
| `VITE_TURNSTILE_SITE_KEY` | The real Turnstile site key for the site hostname (pairs with `TURNSTILE_SECRET`). |

Deploy order: when a change touches the shared room format (`packages/schema`, e.g. a new `size_source` value such as
`product`), run `serverless deploy` before `npm run deploy:web`. The API validates every saved layout against its own
copy of the schema, so a new site talking to the old API gets a 400 on saving any layout that uses the new value.

Cognito ID-token rule: the web sends `Authorization: Bearer <id_token>` (never the access token) to every
authenticated route; API Gateway's Cognito authorizer validates it and passes its claims, and the API rejects any
token whose `token_use` is not `id`.
