import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { sharedResolve } from "./vite.config.ts";

// React 18 is pinned repo-wide by the root package.json `overrides`, so no aliasing is needed.
export default defineConfig({
  plugins: [react()],
  resolve: sharedResolve,
  test: {
    name: "web",
    root: fileURLToPath(new URL(".", import.meta.url)),
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
    exclude: [...configDefaults.exclude, "**/dist/**", "**/*.real.test.ts"],
  },
});
