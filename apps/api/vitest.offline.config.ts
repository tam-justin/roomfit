import { defineConfig } from "vitest/config";

// `npm run offline:check`: the smoke suite in test/offline/ over HTTP against serverless-offline (serverless.yml,
// stage `local`). Local only, not part of `npm test` or CI. The in-process suite (`npm test`) stays the full check:
// its tests use stubs and fakes (scan worker, Turnstile, AI, memory logs) that a separate server can't have.
export default defineConfig({
  test: {
    name: "api-offline",
    root: "apps/api",
    include: ["test/offline/**/*.test.ts"],
    globalSetup: ["./test/globalSetup.ts", "./test/offlineSetup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
