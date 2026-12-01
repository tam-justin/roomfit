import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { request as playwrightRequest, type APIRequestContext } from "@playwright/test";
import { E2E_S3, VIDEO_PATH } from "./env";
import { expect, test } from "./helpers";

/**
 * S4: the API restarts mid-scan and the local workflow resumes the active attempt on boot. This runs a second test
 * server of its own (port 8789, database roomfit_e2e_restart, bucket roomfit-e2e-restart), so stopping it never
 * touches the shared one the other specs use.
 */
const PORT = 8789;
const BASE = `http://localhost:${PORT}`;
const ROOT = new URL("..", import.meta.url).pathname;

function startServer(): ChildProcess {
  const child = spawn(`${ROOT}node_modules/.bin/tsx`, ["src/local/testServer.ts"], {
    cwd: `${ROOT}apps/api`,
    env: {
      ...process.env,
      API_PORT: String(PORT),
      DATABASE_URL: "postgres://roomfit:roomfit@localhost:5433/roomfit_e2e_restart",
      S3_BUCKET: "roomfit-e2e-restart",
      S3_ENDPOINT: E2E_S3.endpoint,
      S3_REGION: E2E_S3.region,
      S3_ACCESS_KEY: E2E_S3.accessKeyId,
      S3_SECRET_KEY: E2E_S3.secretAccessKey,
      WEB_ORIGIN: "http://localhost:5181",
      // Same caps as the shared test server (playwright.config.ts): this database outlives runs, so the default
      // global cap of 30 scans a day would start refusing this test after 30 local runs in one UTC day.
      GLOBAL_DAILY_SCAN_CAP: "100000",
      PRODUCT_PAGE_FETCH: "off",
      E2E_API_LOG: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  return child;
}

async function waitHealthy(api: APIRequestContext) {
  await expect
    .poll(
      async () => {
        try {
          return (await api.get("/health")).status();
        } catch {
          return 0;
        }
      },
      { timeout: 60_000, intervals: [250] },
    )
    .toBe(200);
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await exited;
}

test("S4: the API restarts mid-scan and the scan resumes and finishes", async () => {
  test.setTimeout(150_000);
  const api = await playwrightRequest.newContext({ baseURL: BASE });
  let server = startServer();
  try {
    await waitHealthy(api);
    const login = await api.post("/auth/dev-login", { data: { email: `e2e-restart-${Date.now()}@test.local` } });
    const { token } = (await login.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}` };
    const video = readFileSync(VIDEO_PATH);
    const key = `e2erestart${Date.now()}`;
    const created = (await (
      await api.post("/rooms", { headers, data: { name: "E2E restart [e2e:slow]", idempotencyKey: key, turnstileToken: "e2e", contentType: "video/webm", sizeBytes: video.length } })
    ).json()) as { room: { id: string }; upload: { url: string; fields: Record<string, string> } };
    const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = { ...created.upload.fields };
    multipart.file = { name: "room.webm", mimeType: "video/webm", buffer: video };
    expect((await api.post(created.upload.url, { multipart })).ok()).toBe(true);
    const scan = await api.post(`/rooms/${created.room.id}/scan`, { headers, data: { idempotencyKey: `${key}-scan` } });
    expect(scan.status()).toBe(202);
    const room = async () => (await (await api.get(`/rooms/${created.room.id}`, { headers })).json()) as { room: { status: string }; version: number | null; scan: { attempt: { id: string; state: string } } };
    await expect.poll(async () => (await room()).scan.attempt.state, { intervals: [100], timeout: 20_000 }).toBe("running");
    const attemptId = (await room()).scan.attempt.id;

    // Stop the API mid-scan (the stub needs ~6 s), then start it again.
    await stop(server);
    expect((await room().catch(() => null)) === null).toBe(true);
    server = startServer();
    await waitHealthy(api);
    const resumed = await room();
    expect(resumed.room.status).toBe("scanning");

    await expect.poll(async () => (await room()).room.status, { intervals: [250], timeout: 60_000 }).toBe("ready");
    const done = await room();
    expect(done.version).toBe(1);
    expect(done.scan.attempt).toMatchObject({ id: attemptId, state: "succeeded" });
  } finally {
    await stop(server);
    await api.dispose();
  }
});
