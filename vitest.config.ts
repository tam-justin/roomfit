import { defineConfig } from "vitest/config";

// `npm test`: every offline test. Real-scan checks (*.real.test.ts) live in vitest.real.config.ts.
export default defineConfig({
  test: {
    projects: ["packages/*", "apps/*"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.real.test.ts", "**/e2e/**"],
  },
});
