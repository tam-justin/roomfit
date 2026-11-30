import pg from "pg";
import { createS3Storage, loadConfig, runMigrations } from "@roomfit/adapters";
import { DEFAULT_MIGRATIONS_DIR } from "../src/handlers/migrate.js";
import { ADMIN_DB_URL, TEST_DB_NAME, TEST_DB_URL, TEST_ENV } from "./env.js";

/** Creates the test database (if missing) and bucket, and applies the migrations once per run. */
export default async function setup() {
  const admin = new pg.Client({ connectionString: ADMIN_DB_URL });
  try {
    await admin.connect();
  } catch (e) {
    throw new Error(`API tests need the docker Postgres on localhost:5433 (npm run db:up): ${(e as Error).message}`);
  }
  const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [TEST_DB_NAME]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${TEST_DB_NAME}`);
  await admin.end();
  await runMigrations({ connectionString: TEST_DB_URL, dir: DEFAULT_MIGRATIONS_DIR });
  await createS3Storage(loadConfig(TEST_ENV).s3).ensureBucket();
}
