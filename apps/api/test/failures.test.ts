import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAiClient, DbUnavailableError } from "@roomfit/adapters";
import { importScan } from "../src/importScan.js";
import { makeTestApp, resetDb, scanAndWait, sleep, uploadedRoom, waitFor, type TestApp } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));

let t: TestApp;
let admin: string;
let user: string;
let userId: string;

beforeAll(async () => {
  await resetDb();
  t = await makeTestApp();
  admin = await t.login("admin@test.local");
  user = await t.login("drill@test.local");
  userId = (await t.call("GET", "/me", { token: user })).body.id;
});
afterAll(() => t.close());

const set = (body: Record<string, unknown>) => t.call("POST", "/admin/failures", { token: admin, body });

describe("POST /admin/failures", () => {
  it("is admin-only and validates name and scope", async () => {
    expect((await t.call("POST", "/admin/failures", { token: user, body: { name: "modal", scope: "all", on: true } })).status).toBe(403);
    expect((await t.call("GET", "/admin/failures", { token: user })).status).toBe(403);
    expect((await set({ name: "printer", scope: "all", on: true })).status).toBe(400);
    expect((await set({ name: "modal", scope: "everyone", on: true })).status).toBe(400);
    expect((await set({ name: "modal", scope: "all", on: true, ttlSeconds: 99999 })).status).toBe(400);
    const on = await set({ name: "modal", scope: `user:${userId}`, on: true, ttlSeconds: 60 });
    expect(on.body.switches).toEqual([expect.objectContaining({ name: "modal", scope: `user:${userId}` })]);
    const off = await set({ name: "modal", scope: `user:${userId}`, on: false });
    expect(off.body.switches).toEqual([]);
  });

  it("a route target is refused for drills other than lambda_error; stored ones can still be listed and cleared", async () => {
    for (const name of ["modal", "gemini", "database"]) {
      const r = await set({ name, scope: `user:${userId}`, on: true, target: "PUT /rooms/{id}/layout" });
      expect(r.status, name).toBe(400);
      expect(r.body.error.message).toMatch(/handler crash/);
    }
    expect((await set({ name: "lambda_error", scope: `user:${userId}`, on: true, target: "PUT /rooms/{id}/layout", ttlSeconds: 60 })).status).toBe(200);
    // A database switch with a target saved before the check (or by hand) is listed and clears like any other.
    await t.failures.set({ name: "database", scope: `user:${userId}`, target: "GET /rooms", ttlSeconds: 60 });
    const listed = await t.call("GET", "/admin/failures", { token: admin });
    expect(listed.body.switches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "database", target: "GET /rooms" }),
        expect.objectContaining({ name: "lambda_error", target: "PUT /rooms/{id}/layout" }),
      ]),
    );
    expect((await set({ name: "database", scope: `user:${userId}`, on: false, target: "GET /rooms" })).status).toBe(200);
    const off = await set({ name: "lambda_error", scope: `user:${userId}`, on: false, target: "PUT /rooms/{id}/layout" });
    expect(off.body.switches).toEqual([]);
  });

  it("switches expire on their own", async () => {
    await set({ name: "database", scope: `user:${userId}`, on: true, ttlSeconds: 1 });
    expect((await t.call("GET", "/rooms", { token: user })).status).toBe(503);
    await sleep(1100);
    expect((await t.call("GET", "/rooms", { token: user })).status).toBe(200);
  });
});

describe("each switch gives the right status, saves nothing partial, and recovers", () => {
  it("database: reads and writes return 503 retryable; other users are unaffected; nothing saved", async () => {
    const id = (await importScan(t.app.deps, { run: FIXTURE, email: "drill@test.local" })).roomId;
    const room = (await t.call("GET", `/rooms/${id}`, { token: user })).body;
    await set({ name: "database", scope: `user:${userId}`, on: true, ttlSeconds: 60 });
    const read = await t.call("GET", `/rooms/${id}`, { token: user });
    expect(read.status).toBe(503);
    expect(read.body.error).toMatchObject({ code: "database_unavailable", retryable: true });
    expect(read.body.error.message).toMatch(/try again/i);
    const write = await t.call("PUT", `/rooms/${id}/layout`, { token: user, body: { baseVersion: 1, layout: room.layout } });
    expect(write.status).toBe(503);
    expect((await t.call("GET", "/rooms", { token: admin })).status).toBe(200);
    await set({ name: "database", scope: `user:${userId}`, on: false });
    const after = await t.call("GET", `/rooms/${id}`, { token: user });
    expect(after.body.version).toBe(1);
    expect((await t.call("PUT", `/rooms/${id}/layout`, { token: user, body: { baseVersion: 1, layout: room.layout } })).body.version).toBe(2);
  });

  it("lambda_error: a clean 500 with the request id; nothing saved", async () => {
    const id = (await t.call("GET", "/rooms", { token: user })).body.rooms[0].id;
    const before = (await t.call("GET", `/rooms/${id}`, { token: user })).body;
    await set({ name: "lambda_error", scope: `user:${userId}`, on: true, ttlSeconds: 60 });
    const r = await t.call("PUT", `/rooms/${id}/layout`, { token: user, body: { baseVersion: before.version, layout: before.layout } });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatchObject({ code: "internal", retryable: true });
    expect(r.body.requestId).toBe(r.headers["x-request-id"]);
    expect(r.body.error.message).toContain(r.body.requestId);
    await set({ name: "lambda_error", scope: `user:${userId}`, on: false });
    expect((await t.call("GET", `/rooms/${id}`, { token: user })).body.version).toBe(before.version);
  });

  it("modal: the scan fails after the retries at the first step, an alert fires; switched off, retry succeeds", async () => {
    for (const r of (await t.call("GET", "/rooms", { token: user })).body.rooms) await t.call("DELETE", `/rooms/${r.id}`, { token: user });
    const { roomId } = await uploadedRoom(t, user);
    await set({ name: "modal", scope: `user:${userId}`, on: true, ttlSeconds: 60 });
    const first = await scanAndWait(t, user, roomId);
    const failed = (await t.call("GET", `/rooms/${roomId}`, { token: user })).body;
    expect(failed.room.status).toBe("failed");
    expect(failed.scan.attempt.error).toMatchObject({ code: "worker_unavailable", step: "frames" });
    expect(failed.scan.canRetry).toBe(true);
    expect(t.alerts.sent.map((a) => a.attemptId)).toContain(first.body.attempt.id);
    expect(t.log.lines.filter((l) => l.msg === "workflow step retry" && l.attemptId === first.body.attempt.id)).toHaveLength(3);
    await set({ name: "modal", scope: `user:${userId}`, on: false });
    const retry = await scanAndWait(t, user, roomId);
    expect(retry.body.attempt.id).not.toBe(first.body.attempt.id);
    expect((await t.call("GET", `/rooms/${roomId}`, { token: user })).body.scan.attempt.state).toBe("succeeded");
  });

  it("gemini: chat says the assistant is unavailable; product links fall back to a typed size; switched off, Gemini is used again", async () => {
    const urls: string[] = [];
    const reply = '{"command":"clarify","question":"Which item do you mean?"}';
    const fetchFake = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    let t2: TestApp | null = null;
    t2 = await makeTestApp({
      overrides: {
        ai: (scope) =>
          createAiClient({ vertexProject: "p", getAccessToken: async () => "tok", fetch: fetchFake, isFailing: (p) => t2!.failures.isOn(p, { userId: scope.userId }) }),
      },
    });
    try {
      const id = (await importScan(t2.app.deps, { run: FIXTURE, email: "drill@test.local", name: "Gemini drill" })).roomId;
      await set({ name: "gemini", scope: `user:${userId}`, on: true, ttlSeconds: 60 });
      const askChat = async () => {
        const r = await t2!.call("POST", `/rooms/${id}/chat`, { token: user, body: { message: "move the bed" } });
        expect(r.status).toBe(202);
        await t2!.app.deps.tasks.wait(String(r.body.turnId));
        return (await t2!.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: user })).body.reply;
      };
      expect(await askChat()).toMatchObject({ kind: "error", code: "ai_unavailable" });
      const product = await t2.call("POST", `/rooms/${id}/product`, { token: user, body: { url: "https://www.ikea.com/us/en/p/desk-123/" } });
      expect(product.status).toBe(202);
      await t2.app.deps.tasks.wait(product.body.lookupId);
      const polled = await t2.call("GET", `/rooms/${id}/product/${product.body.lookupId}`, { token: user });
      expect(polled.body).toMatchObject({ state: "failed", result: { ok: false, code: "needs_typed_size", canPaste: true } });
      expect(urls).toHaveLength(0); // the switch skips Vertex: no model call at all

      await set({ name: "gemini", scope: `user:${userId}`, on: false });
      expect((await askChat()).kind).toBe("clarify");
      expect(urls[0]).toContain("aiplatform");
      await t2.call("DELETE", `/rooms/${id}`, { token: user });
    } finally {
      await t2.close();
    }
  });

  it("lambda_error on scan-check: retried; switched off in the retry window the run recovers by itself", async () => {
    const id = (await t.call("GET", "/rooms", { token: user })).body.rooms[0].id;
    await t.call("DELETE", `/rooms/${id}`, { token: user });
    const { roomId } = await uploadedRoom(t, user);
    await set({ name: "lambda_error", scope: `user:${userId}`, target: "scan-check", on: true, ttlSeconds: 60 });
    const r = await t.call("POST", `/rooms/${roomId}/scan`, { token: user, body: { idempotencyKey: `k_${Date.now()}_recover` } });
    expect(r.status).toBe(202); // the API itself is not targeted
    await sleep(25);
    await set({ name: "lambda_error", scope: `user:${userId}`, target: "scan-check", on: false });
    await t.app.deps.workflow.wait(r.body.attempt.id);
    expect((await t.call("GET", `/rooms/${roomId}`, { token: user })).body.scan.attempt.state).toBe("succeeded");
  });
});

describe("health and status", () => {
  it("GET /health is public and cheap; GET /status reports readiness and is cached", async () => {
    const h = await t.call("GET", "/health", {});
    expect(h.status).toBe(200);
    expect(h.body.ok).toBe(true);
    const s = await t.call("GET", "/status", {});
    expect(s.body).toMatchObject({ ok: true, checks: { database: true, storage: true, scanWorker: { kind: "stub", configured: true, reachable: true }, ai: { configured: false } } });
    const s2 = await t.call("GET", "/status", {});
    expect(s2.body.checkedAt).toBe(s.body.checkedAt);
  });

  it("GET /status reports the database down when the ping fails (unavailable, or any other error)", async () => {
    for (const ping of [async () => Promise.reject(new DbUnavailableError()), async () => Promise.reject(new Error("AccessDenied"))]) {
      const t2 = await makeTestApp({ overrides: { repo: { ...t.app.deps.repo, ping, close: async () => {} } } });
      try {
        const s = await t2.call("GET", "/status", {});
        expect(s.status).toBe(200);
        expect(s.body).toMatchObject({ ok: false, checks: { database: false, storage: true } });
      } finally {
        await t2.close();
      }
    }
  });

  it("concurrent uncached GET /status requests share one database check", async () => {
    let pings = 0;
    let answer!: (ok: boolean) => void;
    const ping = () => {
      pings++;
      return new Promise<boolean>((r) => (answer = r));
    };
    const t2 = await makeTestApp({ overrides: { repo: { ...t.app.deps.repo, ping, close: async () => {} } } });
    // Counts /status requests that got past apiHandler's failure-switch check, i.e. reached the status handler.
    let reached = 0;
    const isOn = t2.app.deps.failures.isOn.bind(t2.app.deps.failures);
    t2.app.deps.failures.isOn = async (name, scope) => {
      const on = await isOn(name, scope);
      if (scope?.target === "GET /status") reached++;
      return on;
    };
    try {
      const both = Promise.all([t2.call("GET", "/status", {}), t2.call("GET", "/status", {})]);
      // Both requests are inside the handler and the check is still pending: neither can be served from the cache.
      await waitFor(async () => reached === 2 && pings > 0);
      await sleep(20);
      answer(true);
      const [a, b] = await both;
      expect(pings).toBe(1);
      expect(a.body.checkedAt).toBe(b.body.checkedAt);
      expect(a.body.checks.database).toBe(true);
    } finally {
      await t2.close();
    }
  });
});
