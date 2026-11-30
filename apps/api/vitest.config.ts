import { configDefaults, defineConfig } from "vitest/config";

// API tests run against the docker Postgres (database `roomfit_test`) and SeaweedFS (bucket `roomfit-test`).
// globalSetup creates both, runs the migrations; each DB test file truncates the tables first, so files run serially.
// Real-scan checks (*.real.test.ts) run only via the root vitest.real.config.ts; the serverless-offline smoke
// suite (test/offline/) only via vitest.offline.config.ts (`npm run offline:check`).
export default defineConfig({
  test: {
    name: "api",
    exclude: [...configDefaults.exclude, "**/dist/**", "**/*.real.test.ts", "test/offline/**"],
    globalSetup: ["./test/globalSetup.ts"],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
