# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Roomfit is a solo CS486 final project (deadline Dec 7, 2026; feature freeze Dec 4): a phone video of a closed room becomes an editable floor plan and 3D view, with furniture rearranging, "will it fit" checks, and a chat assistant. The app runs locally; the AWS adapters are added at deploy time (see `DEPLOY-NOTES.md`).

## Commands

```sh
npm run db:up && npm run migrate   # Postgres :5433 + SeaweedFS S3 :9000 (docker compose), then migrations
npm run dev                        # API :8787 + web :5173 (dev sign-in: any email; dev@roomfit.local is admin)
npm test                           # all offline Vitest projects (needs db:up; API tests use roomfit_test + bucket roomfit-test)
npm run test:e2e                   # Playwright (see below)
npm run test:real                  # *.real.test.ts against real runs in SCAN_RESULTS_DIR (local only, never CI)
npm run lint && npm run typecheck && npm run build
npm run import-scan -- <run folder> [--email …] [--name …]
npm run offline                    # containers + migrations + bucket, then the API from serverless.yml (stage local) under serverless-offline on :8787; not with npm run dev
npm run offline:check              # smoke tests (apps/api/test/offline/) over HTTP against serverless-offline (:8790, test DB, no providers)
```

- One file: `npx vitest run --project api apps/api/test/rooms.test.ts` (projects: `api`, `web`, `adapters`, `geometry`, `schema`).
- One test by name: `npx vitest run -t "<name>"`.
- E2E: `playwright.config.ts` starts `npm run test-server -w @roomfit/api` (:8788, own DB `roomfit_e2e` created and migrated on boot, bucket `roomfit-e2e`) and Vite on :5180 with `API_PROXY_TARGET` pointing at it. Locally it reuses servers already on those ports. `e2e/globalSetup.ts` makes a 36 s synthetic WebM in `e2e/.fixtures/` with ffmpeg (system or Playwright's). The tests stub Cloudflare's Turnstile script with `context.route`.
- `serverless.yml` (root) defines every Lambda, route, the jobs queue and the scan state machine; per-stage `params` (`local` uses only `${env:…}`, `prod` uses `${ssm:…}`). Serverless v4 auto-loads `.env.<stage>`, so stage `local` reads `.env.local`; set a variable to an empty string to keep it out. Local-only entry points (`devLogin`, `offlineAuthorizer`) live in `apps/api/src/local/offline.ts`.
- CI (`.github/workflows/test.yml`) runs lint, typecheck, `npm test`, build and e2e against Postgres + SeaweedFS containers on Node 24. It only tests, never deploys, and has no Modal/Gemini/AWS secrets.

## Architecture

- **Monorepo:** `apps/web` (React 18 + Vite, SVG 2D plan, three.js 3D, shadcn/ui on Tailwind), `apps/api` (handlers + local server), `packages/schema` (Room JSON, zod validators, results.json → Room conversion, fixtures), `packages/geometry` (overlap/door/window/walkway/fit checks shared by web and API), `packages/adapters` (every cloud seam), `scan/` (Python Modal app, see `scan/README.md`), `db/migrations/` (SQL).
- **Adapters are the only cloud seam.** `createRuntime()` in `packages/adapters/src/runtime.ts` is the one place that knows local vs AWS; `RUNTIME=aws` throws until the deploy adds that branch. Deploying must not change app code outside `packages/adapters` (plus `serverless.yml`). Agreed exceptions: the Lambda entry file `apps/api/src/lambda.ts`, passing `resultKey` to `scanWorker.start` in `handlers/scanSteps.ts`, and `USER_CAUSED_FAILURES` in `handlers/scanSteps.ts` (no alert for them; keep it equal to the `WhoseFailure` choice in `serverless.yml`). On AWS each function's `PLACEMENT` env (`vpc` | `outside`) picks its adapters. Handlers get everything through `deps`.
- **Database access goes through named repository ops** (`REPOSITORY_OPS` in `packages/adapters/src/db/types.ts`), one transaction each, JSON in/out, domain outcomes as tagged results. Never write raw SQL in handlers: on AWS, Lambdas outside the VPC call the same ops through the internal `db` Lambda.
- **Handlers are Lambda-shaped** (`(event, ctx) => { statusCode, headers, body }`, API Gateway REST v1 events), one per group in `apps/api/src/routes.ts` (`ROUTES`, `HANDLER_PLACEMENT` = inside/outside the VPC). Identity comes only from `requestContext.authorizer.claims`. Locally, `apps/api/src/local/server.ts` (Express 5) turns each request into a REST v1 event via `local/gateway.ts`, which also runs the dev-JWT "authorizer". `apps/api/src/lambda.ts` exports the Lambda entry points.
- **Scan flow:** the browser uploads straight to S3 with a pre-signed POST → `POST /rooms/{id}/scan` → workflow. The workflow steps (`handlers/scanSteps.ts`: start, check, save, fail) are Lambda-shaped step handlers; locally `createLocalWorkflow` runs them in-process (resuming active attempts on boot), on AWS Step Functions will. Thrown errors are retried; terminal outcomes return `{ next: "fail" }`. Progress steps: `frames, 3d, walls, furniture, review, cleanup, done`. Logical `scans` have one or more `scan_attempts`; attempt IDs name workflow executions, Modal jobs and result paths.
- **Product lookups** (size from a shop link or pasted details) are background jobs with a 60 s budget: `POST /rooms/{id}/product` (or a chat message containing a product link) creates a `product_lookups` row and starts a background job through the `tasks` adapter (in-process locally; on AWS one SQS queue, `roomfit-jobs`, consumed by the `jobWorker` Lambda). Chat turns use the same queue: `POST /rooms/{id}/chat` saves a pending assistant turn and returns 202, the worker fills it in, the web polls. Jobs must do nothing when their row is no longer pending (SQS can deliver twice); the web polls `GET /rooms/{id}/product/{lookupId}`. Per-store strategy and code checks are in `apps/api/src/product/extract.ts`.
- **Scan worker:** locally `modal-local` (calls the deployed Modal app via `MODAL_SCAN_URL`/`MODAL_SCAN_KEY` and moves files with the `modal` CLI). The **stub worker exists only in `apps/api/src/local/testServer.ts`** (and tests), with the fake Turnstile and fake AI; no env switch turns it on in the dev server.
- **Storage:** SeaweedFS is the local S3 (same API as AWS; `ensureBucket()` is local-only). Failure-drill switches live in the bucket (`/admin` page, `POST /admin/failures`).
- **Real scan data** enters only through `npm run import-scan` and `npm run test:real`; it never goes in the repo, fixtures or CI.
- **Data:** a room = read-only scan result + `layout_versions` (source `scan`/`user`/`chat`). Writes need `baseVersion`; stale writes return `409` with the current layout.

## Conventions and invariants

- Geometry is in metres in the scan's room coordinates (Z up, angles in radians, CCW from +x); the UI shows ft/in or cm.
- Item `size = [width, depth, height]`; local +y is the item's front, **local −y its back**. The 3D view maps plan `(x, y)` with height `h` to three.js `(x, h, −y)`.
- Don't change the scan's measuring rules in `scan/pipeline/`; only wrap the pipeline as a job. Rule changes are made and tape-checked in `~/dev/CS486/roomfit-modal-test` first, then copied over (as with the Nov 28, 2026 floor-level fix).
- Every AI output is checked by code before saving. Sizes come only from the scan or the user, never from Gemini. Chat maps to fixed commands (`move, rotate, place_near, remove, find_spot, suggest_layout`, and `plan`: a list of 1–8 move/rotate/place_near/remove steps, always a preview); fit answers come from `findSpots`.
- Errors return `{ error: { code, message, retryable } }`. Each handler logs one JSON line (request ID, user ID, room ID, route, duration, outcome); never log signed URLs, images or tokens.
- Limits: paid scans per UTC day are 3 per user (fixed in `config.ts`), `ADMIN_SCAN_ALLOWANCE` for admins (default and prod 10) and `GLOBAL_DAILY_SCAN_CAP` site-wide (default and prod 30); `POST /rooms` checks them before the upload and `POST /rooms/{id}/scan` reserves one atomically (`429 scan_quota` / `global_scan_quota`), and only a scan that never reached the worker or was rejected as `invalid_video` is refunded. 60 active items, videos 30–120 s and ≤ 1.5 GB. `POST /rooms` and `POST /rooms/{id}/scan` are idempotent by key.
- Tests never call Modal, Gemini or AWS (stub worker + recorded AI replies).

## AWS constraints (Learner Lab)

us-east-1, every function uses the existing `LabRole` (can't create IAM roles), ~$25 credit. Never create NAT gateways, RDS Proxy, Multi-AZ RDS or load balancers; the only VPC endpoints are the S3 gateway endpoint and the Secrets Manager interface endpoint. Inside-VPC Lambdas sign in to RDS with passwords from Secrets Manager (`roomfit/db-app`, `roomfit/db-migrator`, named by `?auth=secret&secret=…` in `DATABASE_URL`, read at cold start through that endpoint; never in environment variables). IAM database authentication is blocked in the lab (LabRole has no `rds-db:connect`); the `auth=rds-iam` mode stays in code, unused. Lambdas inside the VPC only touch the database; anything calling the internet (Modal, Gemini, Turnstile, Step Functions) runs outside and reaches the DB by invoking the internal `db` Lambda with named operations, never raw SQL. No Amplify/Vercel/Netlify/Firebase: the Lambdas, API Gateway and Step Functions are defined in `serverless.yml` (Serverless Framework v4, built-in esbuild, `serverless-step-functions`, `serverless-offline` only as a config check) and deployed by hand with `serverless deploy`; one-time parts (VPC, RDS, Cognito, site bucket, Cloudflare) follow the runbook `plans/6-deploy-runbook.md` (local only). The user runs the deploy themselves. `provider.iam.role` and the state machine's `role:` are LabRole; never use Serverless features that create IAM roles or helper Lambdas. CI only tests and never deploys. Tag everything `project=roomfit`, and stop the RDS instance after every session.

## Plans and related code

- `plans/` (local only): `1-main-plan.md` (scope, dates), `2-app-implementation-plan.md` (how the app is built), `3-aws-deployment-plan.md` (Lambdas, Step Functions, monitoring), `4-progress-nov26.md` (scan accuracy), `5-local-testing-serverless-offline.md` (running the API from `serverless.yml` with serverless-offline), `6-deploy-runbook.md` (the AWS/Cloudflare setup steps in order, every SSM parameter and secret, first-deploy checks, shutdown). When plans conflict, the deployment and app plans win for build details; the main plan wins for scope and dates. `diagrams/` (local only) holds the SVG generators.
- The original scan scripts live in `~/dev/CS486/roomfit-modal-test` (`HOW_TO_RUN.md`); `scan/pipeline/` holds copies. Real runs for `import-scan`/`test:real` come from its `results/` (`SCAN_RESULTS_DIR`).
- The clickable mockup `plans/roomfit-mockup.html` (local only, gitignored) is the reference behaviour the geometry checks were ported from; `packages/geometry/test/mockup-original.ts` keeps its original functions for golden tests.
