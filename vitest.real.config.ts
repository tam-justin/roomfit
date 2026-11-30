import { defineConfig } from "vitest/config";

// `npm run test:real`: local-only checks against Justin's real scan runs in SCAN_RESULTS_DIR.
// Never part of `npm test` or CI. Fails loudly when the folder is missing.
export default defineConfig({
  test: {
    include: ["**/*.real.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 30_000,
  },
});
