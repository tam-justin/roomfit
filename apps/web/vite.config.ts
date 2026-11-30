import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// React 18 is pinned repo-wide by the root `overrides`; dedupe guards against stray copies.
export const sharedResolve = {
  dedupe: ["react", "react-dom", "three"],
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: sharedResolve,
  // One .env.local at the repo root serves the API and the web app (only VITE_* reaches the browser).
  envDir: fileURLToPath(new URL("../..", import.meta.url)),
  server: {
    proxy: {
      "/api": {
        // Playwright points this at the test API server (port 8788).
        target: process.env.API_PROXY_TARGET ?? "http://localhost:8787",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  build: {
    chunkSizeWarningLimit: 1200,
  },
});
