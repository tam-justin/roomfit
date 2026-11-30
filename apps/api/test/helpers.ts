import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  createS3Storage,
  createStorageFailureSwitches,
  FAILURES_KEY,
  loadConfig,
  type AiClient,
  type Config,
  type FailureSwitches,
  type Storage,
} from "@roomfit/adapters";
import { createFakeTurnstile, createMemoryAlerts, createMemoryLogger, createStubScanWorker, noPageFetch, type StubPlan } from "@roomfit/adapters/testing";
import { loadFixture, type FixtureName } from "@roomfit/schema/fixtures";
import { createApp, type App } from "../src/app.js";
import type { DepsOverrides } from "../src/deps.js";
import { createGateway } from "../src/local/gateway.js";
import { TEST_DB_URL, TEST_ENV } from "./env.js";

export const ORIGIN = "http://localhost:5173";

export function testConfig(extra: Record<string, string> = {}): Config {
  return loadConfig({ ...TEST_ENV, ...extra });
}

const TABLES = ["product_lookups", "chat_messages", "layout_versions", "scan_attempts", "scans", "upload_reservations", "rooms", "scan_quota", "global_scan_quota", "rate_counters", "users"];

/** Empties every table and the failure-switch file. Called at the start of each test file. */
export async function resetDb(): Promise<void> {
  const c = new pg.Client({ connectionString: TEST_DB_URL });
  await c.connect();
  await c.query(`TRUNCATE ${TABLES.join(", ")} CASCADE`);
  await c.end();
  await createS3Storage(testConfig().s3).delete(FAILURES_KEY).catch(() => {});
}

/** Direct SQL for test setup only (e.g. ageing a reservation). */
export async function sql(text: string, params: unknown[] = []): Promise<pg.QueryResult> {
  const c = new pg.Client({ connectionString: TEST_DB_URL });
  await c.connect();
  try {
    return await c.query(text, params);
  } finally {
    await c.end();
  }
}

export interface CallResult {
  status: number;
  body: any;
  headers: Record<string, string>;
}

export interface TestApp {
  app: App;
  storage: Storage;
  failures: FailureSwitches;
  worker: ReturnType<typeof createStubScanWorker>;
  turnstile: ReturnType<typeof createFakeTurnstile>;
  alerts: ReturnType<typeof createMemoryAlerts>;
  log: ReturnType<typeof createMemoryLogger>;
  call(method: string, path: string, opts?: { token?: string | null; body?: unknown; headers?: Record<string, string>; raw?: string }): Promise<CallResult>;
  login(email: string): Promise<string>;
  close(): Promise<void>;
}

export async function makeTestApp(
  opts: {
    env?: Record<string, string>;
    fixture?: FixtureName;
    pollsToDone?: number;
    plan?: StubPlan;
    overrides?: DepsOverrides;
    ai?: AiClient;
    worker?: ReturnType<typeof createStubScanWorker>;
  } = {},
): Promise<TestApp> {
  const config = testConfig(opts.env);
  const storage = createS3Storage(config.s3);
  const failures = createStorageFailureSwitches(storage, { cacheMs: 0 });
  const worker = opts.worker ?? createStubScanWorker({ storage, failures, result: () => loadFixture(opts.fixture ?? "rect-bedroom"), pollsToDone: opts.pollsToDone ?? 2 });
  if (opts.plan) worker.setPlan("*", opts.plan);
  const turnstile = createFakeTurnstile();
  const alerts = createMemoryAlerts();
  const log = createMemoryLogger();
  const app = createApp(
    config,
    {
      storage,
      failures,
      scanWorker: worker,
      turnstile,
      alerts,
      log,
      // Never the internet: tests that need a page pass their own fetchPage in `overrides`.
      fetchPage: noPageFetch,
      statusCacheMs: 30_000,
      ...(opts.ai ? { ai: () => opts.ai! } : {}),
      ...opts.overrides,
    },
    { timing: { msPerSecond: 1 } },
  );
  const invoke = createGateway(app);
  const t: TestApp = {
    app,
    storage,
    failures,
    worker,
    turnstile,
    alerts,
    log,
    async call(method, path, o = {}) {
      const [p, qs] = path.split("?");
      const query = qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined;
      const headers: Record<string, string> = { origin: ORIGIN, ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers };
      const out = await invoke({ method, path: p!, query, headers, body: o.raw ?? (o.body === undefined ? null : JSON.stringify(o.body)) });
      return { status: out.statusCode, body: out.body ? JSON.parse(out.body) : null, headers: out.headers };
    },
    async login(email) {
      const r = await t.call("POST", "/auth/dev-login", { body: { email } });
      if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.body)}`);
      return r.body.token as string;
    },
    close: () => app.close(),
  };
  return t;
}

export const key = () => `k_${randomUUID().replace(/-/g, "")}`;

/** POST /rooms, then put a small "video" where the browser's form would have uploaded it. */
export async function uploadedRoom(t: TestApp, token: string, opts: { name?: string; content?: string; contentType?: string } = {}) {
  const r = await t.call("POST", "/rooms", {
    token,
    body: { name: opts.name ?? "Bedroom", idempotencyKey: key(), turnstileToken: "ok", contentType: opts.contentType ?? "video/quicktime" },
  });
  if (r.status !== 201) throw new Error(`POST /rooms ${r.status} ${JSON.stringify(r.body)}`);
  const videoKey = r.body.upload.fields.key as string;
  await t.storage.put(videoKey, opts.content ?? "fake video bytes", opts.contentType ?? "video/quicktime");
  return { roomId: r.body.room.id as string, videoKey, reservationId: r.body.reservation.id as string };
}

/** POST /rooms/{id}/scan and wait for the local workflow execution to finish. */
export async function scanAndWait(t: TestApp, token: string, roomId: string, body: Record<string, unknown> = {}) {
  const r = await t.call("POST", `/rooms/${roomId}/scan`, { token, body: { idempotencyKey: key(), ...body } });
  if (r.status === 202 || r.status === 200) await t.app.deps.workflow.wait(r.body.attempt.id);
  return r;
}

export async function waitFor(fn: () => Promise<boolean>, timeoutMs = 5000, everyMs = 5): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error("waitFor timed out");
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
