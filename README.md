# Roomfit

Film your room on a phone and Roomfit turns the video into an editable floor plan and 3D view. Rearrange furniture, check whether a new piece will fit, and ask the assistant to move things for you.

## Prerequisites

- Node 24+
- Docker (Postgres 16 and a local S3 on SeaweedFS, via `docker-compose.yml`)

## First-time setup

```sh
cp .env.example .env.local
npm install
npm run db:up      # Postgres on :5433, S3 on :9000
npm run migrate
```

## Daily development

```sh
npm run dev        # starts the containers, migrates, then runs the API (:8787) and web app
```

Open http://localhost:5173 and sign in with any email (development sign-in). `dev@roomfit.local` is an admin, so it can open `/admin` (failure drills).

### Importing real scans

Load an existing scan run (a folder from the Modal pipeline) as a room without spending Modal credit:

```sh
npm run import-scan -- <run folder>    # name under SCAN_RESULTS_DIR, or a path
                                       # options: --email dev@roomfit.local --name "My room"
```

It prints the new room's URL.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Containers + migrations, then API and web with hot reload |
| `npm test` | Every offline Vitest suite (geometry, schema, adapters, API against a test database, web). Needs `npm run db:up` |
| `npm run test:real` | Local-only checks against real scan runs in `SCAN_RESULTS_DIR`. Not in CI |
| `npm run test:e2e` | Playwright: starts the test API (stub scan worker, fake Turnstile and AI) on :8788 and the web on :5180, with their own database and bucket. Run `npx playwright install chromium` once |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript for every package, the web app and the e2e tests |
| `npm run build` | Production build of the web app |
| `npm run import-scan -- <run>` | Import a saved scan run as a room |
| `npm run migrate` | Apply `db/migrations/*.sql` to `DATABASE_URL` |
| `npm run offline` | Containers, migrations and the local bucket (as `npm run dev` does), then the API from `serverless.yml` (stage `local`) under serverless-offline on :8787, instead of `npm run dev`'s API. Checks the deploy file's routes, handlers and settings. Not for scans |
| `npm run offline:check` | Smoke tests over HTTP against serverless-offline (own port, test database, no Modal/AI). Local only |

Run one test file with `npx vitest run --project api apps/api/test/rooms.test.ts`, or one test by name with `npx vitest run -t "<name>"`.

### Checking `serverless.yml` locally

`npm run offline` first starts the containers, applies migrations and creates the local bucket (serverless-offline runs the Lambda handlers, which never create it; like `npm run dev` it needs a real `DEV_AUTH_SECRET` and `S3_ENDPOINT` in `.env.local`, and the bucket step refuses to run without an endpoint so it can never reach AWS S3), then serves every route in `serverless.yml` with the same handlers and REST v1 events as API Gateway, against the Docker Postgres and SeaweedFS. Stop `npm run dev`'s API first (same port), and run the web app alone with `npm run dev -w @roomfit/web`. Serverless v4 reads `.env.local` itself for the `local` stage. A local-only authorizer runs the dev-token check (serverless-offline can't check Cognito tokens), and `POST /auth/dev-login` exists only in this stage. Scans, chat and product jobs run in-process as with `npm run dev`; use `npm run dev` for real scans. `npm run offline` (stage `local`, also the default stage) never deploys or calls AWS; only `--stage prod` reads AWS. Offline sign-in is not a security test: serverless-offline also honours an `sls-offline-authorizer-override` header that lets any caller with a valid token claim another identity. It listens on 127.0.0.1 only.

`npm run offline:check` is a separate smoke suite (`apps/api/test/offline/`) over HTTP against serverless-offline on its own port, test database and bucket, with no scan worker and no AI: health and status, every `ROUTES` row reaching its handler, the authorizer, CORS, room upload and a scan that fails cleanly without a worker, layout save with the 409 rule, chat and product jobs (202, then finished in-process), and share links. The full check stays `npm test`: its tests use stubs and fakes (scan worker, Turnstile, AI, memory logs) that a separate server can't have, so they run in-process only.

## Credentials (fill in `.env.local` when you have them)

None of these are needed for development or tests. Without them the app still runs, but uploaded videos stop at the scan step with "the scan worker isn't set up" (use `import-scan` instead), and the chat assistant and product-link reading have no model to call.

- **Groq**: `GROQ_API_KEY`, the chat fallback model.
- **Gemini on Vertex AI (local)**: `gcloud auth application-default login`, then set `VERTEX_PROJECT`.
- **Modal scan worker**: create the Modal secrets and run `modal deploy scan/app.py` as described in [scan/README.md](scan/README.md), then set `MODAL_SCAN_URL` (the printed `api` URL) and `MODAL_SCAN_KEY` (the same value as the `roomfit-scan-key` secret). Each real scan costs about $0.20.

## Where things live

```
apps/api/          Lambda-shaped API handlers, scan workflow steps, local Express server (src/local/)
apps/web/          React + Vite app: rooms, upload, 2D plan editor, 3D view, chat, admin drills
packages/schema/   Room JSON types, zod validators, scan result → Room conversion, test fixtures
packages/geometry/ Overlap, door, window, walkway and "will it fit" checks (shared by web and API)
packages/adapters/ The only cloud seam: config, db, storage, auth, Turnstile, scan worker, workflow, AI
scan/              Modal app wrapping the scan pipeline (Python)
db/migrations/     SQL migrations
e2e/               Playwright tests
DEPLOY-NOTES.md    What changes when the AWS adapters go in
```

## Planning docs

`plans/` (scope, app and AWS deployment plans, progress notes) and `diagrams/` are local-only and not pushed to the repository.
