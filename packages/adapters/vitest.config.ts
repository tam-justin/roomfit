import { configDefaults, defineConfig } from "vitest/config";

// Real-scan checks (*.real.test.ts) run only via the root vitest.real.config.ts.
export default defineConfig({
  test: { name: "adapters", exclude: [...configDefaults.exclude, "**/dist/**", "**/*.real.test.ts"] },
});
