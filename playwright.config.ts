import { defineConfig, devices } from "@playwright/test";
import { API_PORT, E2E_ADMIN, E2E_S3, WEB_PORT, WEB_URL } from "./e2e/env";

/**
 * End-to-end tests (`npm run test:e2e`). Starts the test API (stub scan worker, fake Turnstile, fake AI) on 8788
 * against its own database and bucket (roomfit_e2e / roomfit-e2e), and the Vite dev server on 5180 proxying /api
 * to it. Needs the docker Postgres + S3 (`npm run db:up`). Locally, servers already running on those ports are reused.
 */
export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/globalSetup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: WEB_URL,
    viewport: { width: 1400, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: "npm run test-server -w @roomfit/api",
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      stdout: "ignore",
      stderr: "pipe",
      // Explicit so a DATABASE_URL/S3_BUCKET in the outer env (CI) can't point e2e at the dev data.
      env: {
        API_PORT: String(API_PORT),
        DATABASE_URL: "postgres://roomfit:roomfit@localhost:5433/roomfit_e2e",
        S3_BUCKET: E2E_S3.bucket,
        S3_ENDPOINT: E2E_S3.endpoint,
        S3_REGION: E2E_S3.region,
        S3_ACCESS_KEY: E2E_S3.accessKeyId,
        S3_SECRET_KEY: E2E_S3.secretAccessKey,
        WEB_ORIGIN: WEB_URL,
        ADMIN_EMAILS: E2E_ADMIN,
        ADMIN_SCAN_ALLOWANCE: "100000",
        GLOBAL_DAILY_SCAN_CAP: "100000",
        PRODUCT_PAGE_FETCH: "off",
      },
    },
    {
      // --bypass-lock: Vite 8 allows one dev server per project; this lets e2e run while `npm run dev` is up.
      command: `npx vite --port ${WEB_PORT} --strictPort --bypass-lock`,
      cwd: "apps/web",
      url: WEB_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      stdout: "ignore",
      stderr: "ignore",
      env: { API_PROXY_TARGET: `http://localhost:${API_PORT}` },
    },
  ],
});
