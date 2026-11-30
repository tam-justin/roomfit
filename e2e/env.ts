/** Ports and accounts shared by playwright.config.ts and the tests. */
export const API_PORT = 8788;
export const WEB_PORT = 5180;
export const WEB_URL = `http://localhost:${WEB_PORT}`;
/** In the test server's ADMIN_EMAILS (failure drills). */
export const E2E_ADMIN = "e2e-admin@test.local";
/** Synthetic 36 s video made by globalSetup (e2e/.fixtures is gitignored). */
export const VIDEO_PATH = new URL("./.fixtures/room-36s.webm", import.meta.url).pathname;
