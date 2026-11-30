import pg from "pg";
import { createS3Storage, createStorageFailureSwitches, loadConfig, runMigrations } from "@roomfit/adapters";
import { createFakeAi, createFakeTurnstile, createStubScanWorker } from "@roomfit/adapters/testing";
import { loadFixture } from "@roomfit/schema/fixtures";
import { DEFAULT_MIGRATIONS_DIR } from "../handlers/migrate.js";
import { startServer } from "./server.js";

/**
 * Test entrypoint for Playwright and CI: the same server with the stub scan worker (synthetic rect-bedroom
 * result), a fake Turnstile (any token passes except "invalid") and a fake AI, plus fast workflow timings
 * (polls every 0.5 s). No env switch selects these: only this file does. Listens on API_PORT or 8788.
 * Uses its own database (roomfit_e2e, created and migrated on boot) and bucket (roomfit-e2e), never the dev data.
 */
// No .env.local here: CI/Playwright pass env explicitly; defaults point at the docker-compose services.
const env = {
  API_PORT: "8788",
  DATABASE_URL: "postgres://roomfit:roomfit@localhost:5433/roomfit_e2e",
  S3_BUCKET: "roomfit-e2e",
  S3_ENDPOINT: "http://localhost:9000",
  S3_ACCESS_KEY: "roomfit",
  S3_SECRET_KEY: "roomfit-secret",
  DEV_AUTH_SECRET: "test-server-only-secret-never-used-outside-e2e-0123",
  ...process.env,
};
const config = loadConfig(env);

// Create the database if it's missing (via the server's default `postgres` database), then migrate it.
const dbUrl = new URL(config.databaseUrl);
const dbName = decodeURIComponent(dbUrl.pathname.slice(1));
const admin = new pg.Client({ connectionString: Object.assign(new URL(dbUrl), { pathname: "/postgres" }).toString() });
await admin.connect();
const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);
if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
await admin.end();
await runMigrations({ connectionString: config.databaseUrl, dir: DEFAULT_MIGRATIONS_DIR });

const storage = createS3Storage(config.s3);
const failures = createStorageFailureSwitches(storage, { cacheMs: 1000 });

// Fake AI: chat always asks a clarifying question; product links can't be read (typed size path).
const fakeAi = () =>
  createFakeAi([
    (req) => (req.urlContext ? '{"error":"test server: product pages are not fetched"}' : '{"command":"clarify","question":"Test server: which item do you mean?"}'),
    '{"command":"clarify","question":"Test server: which item do you mean?"}',
  ]);

const s = await startServer({
  config,
  label: "Roomfit TEST API (stub worker, fake Turnstile, fake AI)",
  overrides: {
    storage,
    failures,
    turnstile: createFakeTurnstile(),
    scanWorker: createStubScanWorker({ storage, failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 3 }),
    ai: () => fakeAi(),
    fetchPage: async () => null,
  },
  timing: { msPerSecond: 25 },
  sweepEveryMs: 5000,
});

const shutdown = async () => {
  await s.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
