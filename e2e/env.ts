/** Ports and accounts shared by playwright.config.ts and the tests. */
export const API_PORT = 8788;
export const WEB_PORT = 5180;
export const WEB_URL = `http://localhost:${WEB_PORT}`;
/** In the test server's ADMIN_EMAILS (failure drills). */
export const E2E_ADMIN = "e2e-admin@test.local";

const fixture = (name: string) => new URL(`./.fixtures/${name}`, import.meta.url).pathname;
/** Synthetic videos made by globalSetup (e2e/.fixtures is gitignored): 36 s passes the 30–120 s check. */
export const VIDEO_PATH = fixture("room-36s.webm");
/** Too short (10 s) and too long (130 s) for the upload page's duration check. */
export const SHORT_VIDEO_PATH = fixture("room-10s.webm");
export const LONG_VIDEO_PATH = fixture("room-130s.webm");
/** A sparse 1.6 GB `.mp4` (no real video in it): over the 1.5 GB limit, rejected from its size alone. */
export const HUGE_VIDEO_PATH = fixture("huge-1600mb.mp4");
export const HUGE_VIDEO_BYTES = 1600 * 1024 * 1024;

/**
 * The test server's bucket on the docker-compose SeaweedFS. playwright.config.ts passes these to the test server, and
 * scan.spec.ts reads the test server's signals from it with the storage adapter (the shape of `Config["s3"]`).
 */
export const E2E_S3 = {
  endpoint: "http://localhost:9000",
  region: "us-east-1",
  accessKeyId: "roomfit",
  secretAccessKey: "roomfit-secret",
  bucket: "roomfit-e2e",
  forcePathStyle: true,
};
/** Where the test server writes a marker each time an attempt's save step is retried (testServer.ts). */
export const saveRetrySignalKey = (attemptId: string) => `e2e-signals/scan-save-retry/${attemptId}.json`;
/** The test server appends its JSON log lines here (E2E_API_LOG); globalSetup empties it at the start of a run. */
export const API_LOG_PATH = fixture("api.log");
