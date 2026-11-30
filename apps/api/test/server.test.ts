import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createS3Storage, createStorageFailureSwitches, DEFAULT_DEV_AUTH_SECRET } from "@roomfit/adapters";
import { createFakeTurnstile, createMemoryLogger, createStubScanWorker } from "@roomfit/adapters/testing";
import { loadFixture } from "@roomfit/schema/fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LISTEN_HOST, requireDevAuthSecret, startServer } from "../src/local/server.js";
import { resetDb, testConfig, waitFor } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));

let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
  await resetDb();
  const config = testConfig();
  const storage = createS3Storage(config.s3);
  const failures = createStorageFailureSwitches(storage, { cacheMs: 0 });
  server = await startServer({
    config,
    overrides: {
      storage,
      failures,
      log: createMemoryLogger(),
      turnstile: createFakeTurnstile(),
      scanWorker: createStubScanWorker({ storage, failures, result: () => loadFixture("rect-bedroom") }),
    },
    timing: { msPerSecond: 1 },
    port: 0,
    sweepEveryMs: 60_000,
    reconcileEveryMs: 50,
  });
});
afterAll(() => server.close());

describe("local server", () => {
  it("listens on loopback only", async () => {
    expect(LISTEN_HOST).toBe("127.0.0.1");
    const r = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(r.status).toBe(200);
  });

  it("re-runs reconcile periodically: an attempt left active after boot (e.g. a long DB outage) is resumed", async () => {
    const { repo, storage } = server.app.deps;
    const userId = `dev-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    await repo.upsertUser({ userId, email: "periodic@test.local", isAdmin: false });
    const roomId = randomUUID();
    const attemptId = randomUUID();
    const resultKey = `rooms/${roomId}/attempts/${attemptId}/results.json`;
    await storage.put(resultKey, readFileSync(FIXTURE, "utf8"), "application/json");
    // Created after boot and never launched: only the periodic reconcile can pick it up.
    await repo.createImportedScan({ userId, roomId, scanId: randomUUID(), attemptId, name: "Stranded", resultKey });
    await waitFor(async () => (await repo.getAttempt({ attemptId }))?.state === "succeeded", 5000, 20);
    expect((await repo.getRoom({ userId, roomId }))?.version).toBe(1);
  });
});

describe("dev-login secret guard", () => {
  it("refuses the documented placeholder or a short secret with a one-line fix", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => requireDevAuthSecret(testConfig({ DEV_AUTH_SECRET: DEFAULT_DEV_AUTH_SECRET }))).toThrow("exit 1");
      expect(String(err.mock.calls.at(-1)?.[0])).toContain("openssl rand -base64 48");
      expect(() => requireDevAuthSecret(testConfig({ DEV_AUTH_SECRET: "too-short" }))).toThrow("exit 1");
      expect(() => requireDevAuthSecret(testConfig())).not.toThrow();
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  });
});
