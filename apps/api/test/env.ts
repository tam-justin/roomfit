/** Test infrastructure settings: separate database and bucket on the docker services. */
export const TEST_DB_NAME = "roomfit_test";
export const ADMIN_DB_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://roomfit:roomfit@localhost:5433/roomfit";
export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? `postgres://roomfit:roomfit@localhost:5433/${TEST_DB_NAME}`;
export const TEST_BUCKET = process.env.TEST_S3_BUCKET ?? "roomfit-test";

export const TEST_ENV: Record<string, string> = {
  RUNTIME: "local",
  DATABASE_URL: TEST_DB_URL,
  DB_POOL_MAX: "8",
  S3_ENDPOINT: process.env.S3_ENDPOINT ?? "http://localhost:9000",
  S3_REGION: "us-east-1",
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? "roomfit",
  S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? "roomfit-secret",
  S3_BUCKET: TEST_BUCKET,
  WEB_ORIGIN: "http://localhost:5173",
  DEV_AUTH_SECRET: "test-secret-not-for-prod-0123456789abcdef",
  ADMIN_EMAILS: "admin@test.local",
  PRODUCT_HOST_ALLOWLIST: "www.ikea.com,www.amazon.com",
  // Tests never fetch shop pages (makeTestApp also stubs fetchPage; this keeps offline:check off the internet).
  PRODUCT_PAGE_FETCH: "off",
  GLOBAL_DAILY_SCAN_CAP: "1000",
};
