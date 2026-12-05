import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createStubScanWorker } from "@roomfit/adapters/testing";
import { convertScanResult } from "@roomfit/schema";
import { loadFixture } from "@roomfit/schema/fixtures";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importScan } from "../src/importScan.js";
import { TEST_DB_URL } from "./env.js";
import { key, makeTestApp, resetDb, scanAndWait, sleep, sql, uploadedRoom, waitFor, type TestApp } from "./helpers.js";

let t: TestApp;
let n = 0;
/** A fresh user per test keeps quotas independent. */
const newUser = (app: TestApp = t) => app.login(`scan${++n}@test.local`);
const room = (app: TestApp, token: string, id: string) => app.call("GET", `/rooms/${id}`, { token }).then((r) => r.body);
const startArgs = (userId: string, roomId: string, reservationId: string) => ({
  userId,
  roomId,
  reservationId,
  idempotencyKey: key(),
  videoKey: `rooms/${roomId}/video.mov`,
  scanId: randomUUID(),
  attemptId: randomUUID(),
  resultKey: `rooms/${roomId}/attempts/x/results.json`,
  quota: { user: 3, global: 1000 },
});

beforeAll(async () => {
  await resetDb();
  t = await makeTestApp();
});
afterAll(() => t.close());

describe("scan workflow with the stub worker", () => {
  it("success: scans the upload in place, runs the steps, saves version 1 (source scan) with a thumbnail", async () => {
    const u = await newUser();
    const { roomId, videoKey } = await uploadedRoom(t, u);
    expect(videoKey).toBe(`rooms/${roomId}/video.mov`);
    const r = await scanAndWait(t, u, roomId);
    expect(r.status).toBe(202);
    expect(r.body.attempt).toMatchObject({ state: "queued", mode: "rerun", paid: true });
    const body = await room(t, u, roomId);
    const expected = convertScanResult(loadFixture("rect-bedroom"));
    if (!expected.ok) throw new Error("fixture");
    expect(body.room.status).toBe(expected.status);
    expect(body.version).toBe(1);
    expect(body.layout.walls).toHaveLength(expected.room.walls.length);
    expect(body.layout.items).toHaveLength(expected.room.items.length);
    expect(body.scan.attempt).toMatchObject({ state: "succeeded", step: "done" });
    expect(body.room.thumbnailUrl).toContain("thumbnails/v1.svg");
    const versions = await t.call("GET", `/rooms/${roomId}/versions`, { token: u });
    expect(versions.body.versions).toEqual([expect.objectContaining({ version: 1, source: "scan" })]);
    const scan = await sql(`SELECT raw_result_key FROM scans WHERE room_id = $1`, [roomId]);
    expect(body.scan.attempt.id).toBeDefined();
    expect((await t.app.deps.repo.getAttempt({ attemptId: body.scan.attempt.id }))?.videoKey).toBe(videoKey); // the upload's own key, no copy
    expect(await t.storage.head(videoKey)).not.toBeNull(); // kept after the save
    expect(await t.storage.getText(scan.rows[0].raw_result_key)).toContain("walls");
    const thumb = await t.storage.getText(`rooms/${roomId}/thumbnails/v1.svg`);
    expect(thumb).toMatch(/^<svg/);
    const list = await t.call("GET", "/rooms", { token: u });
    expect(list.body.rooms[0].thumbnailUrl).toMatch(/X-Amz-Signature/);
  });

  it("the same idempotency key returns the same attempt; one paid job", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const k = key();
    const [a, b] = await Promise.all([
      t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: k } }),
      t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: k } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 202]);
    expect(a.body.attempt.id).toBe(b.body.attempt.id);
    await t.app.deps.workflow.wait(a.body.attempt.id);
    const c = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: k } });
    expect(c.status).toBe(200);
    expect(c.body.attempt.id).toBe(a.body.attempt.id);
    expect(t.worker.jobs.has(a.body.attempt.id)).toBe(true);
    expect((await sql(`SELECT count(*)::int AS n FROM scan_attempts a JOIN scans s ON s.id = a.scan_id WHERE s.room_id = $1`, [roomId])).rows[0].n).toBe(1);
  });

  it("concurrent starts with different keys: one attempt, the other gets 409", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const rs = await Promise.all([1, 2, 3].map(() => t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } })));
    expect(rs.filter((r) => r.status === 202)).toHaveLength(1);
    for (const r of rs.filter((r) => r.status !== 202)) expect(["scan_running", "upload_used"]).toContain(r.body.error.code);
    const winner = rs.find((r) => r.status === 202)!;
    await t.app.deps.workflow.wait(winner.body.attempt.id);
    // Only one scan for the room.
    const vids = await sql(`SELECT id FROM scans WHERE room_id = $1`, [roomId]);
    expect(vids.rowCount).toBe(1);
  });

  it("duplicate + lost start responses: retries reach the same job, one paid run", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { loseStartResponses: 2 });
    const before = t.worker.jobs.size;
    const startsBefore = t.worker.startCalls;
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    expect(t.worker.startCalls - startsBefore).toBe(3);
    expect(t.worker.jobs.size - before).toBe(1);
    expect((await room(t, u, roomId)).scan.attempt.state).toBe("succeeded");
  });

  it("worker fails, then recovers within the retries", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { failStart: 2, failStatus: 2 });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    expect((await room(t, u, roomId)).scan.attempt.state).toBe("succeeded");
    expect(t.log.lines.some((l) => l.msg === "workflow step retry" && l.step === "scan-start")).toBe(true);
  });

  it("worker keeps failing: room failed at that step, alert sent, nothing lost; retry reruns with a fresh attempt", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { alwaysFailStart: true });
    const first = await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const failed = await room(t, u, roomId);
    expect(failed.room.status).toBe("failed");
    expect(failed.scan.attempt).toMatchObject({ state: "failed", error: { code: "worker_unavailable", step: "frames" } });
    expect(failed.scan.canRetry).toBe(true);
    expect(failed.scan.failure).toMatch(/^Scan failed at reading the video/);
    expect(t.alerts.sent.some((a) => a.attemptId === first.body.attempt.id)).toBe(true);
    expect(await t.storage.getText(`rooms/${roomId}/attempts/${first.body.attempt.id}/failure.json`)).toContain("worker_unavailable");
    expect(await t.storage.head(`rooms/${roomId}/video.mov`)).not.toBeNull();

    const retry = await scanAndWait(t, u, roomId);
    expect(retry.status).toBe(202);
    expect(retry.body.attempt.id).not.toBe(first.body.attempt.id);
    expect(retry.body.attempt).toMatchObject({ mode: "rerun", paid: true });
    const ok = await room(t, u, roomId);
    expect(ok.room.status).not.toBe("failed");
    expect(ok.scan.attempt.id).toBe(retry.body.attempt.id);
    expect(ok.version).toBe(1);
  });

  it("retry after a failed save reuses the completed result (save-only, free)", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const r = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    await t.failures.set({ name: "lambda_error", scope: `attempt:${r.body.attempt.id}`, target: "scan-save", ttlSeconds: 60 });
    await t.app.deps.workflow.wait(r.body.attempt.id);
    await t.failures.clear("lambda_error", `attempt:${r.body.attempt.id}`);
    const failed = await room(t, u, roomId);
    expect(failed.scan.attempt.state).toBe("failed");
    const jobs = t.worker.jobs.size;
    const quota = (await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count;
    const retry = await scanAndWait(t, u, roomId);
    expect(retry.body.attempt).toMatchObject({ mode: "save_only", paid: false });
    expect(t.worker.jobs.size).toBe(jobs);
    expect((await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count).toBe(quota);
    const ok = await room(t, u, roomId);
    expect(ok.scan.attempt).toMatchObject({ state: "succeeded", mode: "save_only" });
    expect(ok.version).toBe(1);
  });

  it("an unusable result fails with a reason; its retry reruns the worker", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { result: loadFixture("broken-two-walls") });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const b = await room(t, u, roomId);
    expect(b.room.status).toBe("failed");
    expect(b.scan.attempt.error.code).toBe("unusable_result");
    expect(b.layout).toBeNull();
    const retry = await scanAndWait(t, u, roomId);
    expect(retry.body.attempt.mode).toBe("rerun");
  });

  it("an open-walls result is saved as needs_review", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { result: loadFixture("open-wall") });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const b = await room(t, u, roomId);
    expect(b.room.status).toBe("needs_review");
    expect(b.layout.review.length).toBeGreaterThan(0);
  });

  it("a worker job that outlives the polling deadline (from the attempt's createdAt) is cancelled and fails as worker_timeout", async () => {
    const t2 = await makeTestApp({ worker: createStubScanWorker({ storage: t.storage, failures: t.failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 100000 }) });
    const u = await newUser(t2);
    const { roomId } = await uploadedRoom(t2, u);
    t2.worker.setPlan("*", { pollsToDone: 100000 });
    const r = await t2.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    // Age the attempt past the 45-minute deadline (2.7 s at test speed), as after a long API outage.
    await sql(`UPDATE scan_attempts SET created_at = now() - interval '1 hour' WHERE id = $1`, [r.body.attempt.id]);
    t2.app.deps.workflow.stop();
    await t2.app.deps.workflow.wait(r.body.attempt.id);
    await t2.close();
    const t3 = await makeTestApp({ worker: t2.worker });
    await t3.app.deps.workflow.boot();
    await t3.app.deps.workflow.wait(r.body.attempt.id);
    const b = await room(t3, u, roomId);
    expect(b.scan.attempt).toMatchObject({ state: "failed", error: { code: "worker_timeout" } });
    expect(t2.worker.cancelled).toContain(r.body.attempt.id);
    await t3.close();
  });

  it("invalid_video is a terminal error and refunds the paid quota", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { terminalError: { code: "invalid_video", message: "The video must be 30–120 seconds", retryable: false }, errorAtStep: "frames" });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const b = await room(t, u, roomId);
    expect(b.scan.attempt.error).toMatchObject({ code: "invalid_video", step: "frames" });
    expect((await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count).toBe(0);
    // The user's mistake, not a fault: no alert for a person.
    expect(t.alerts.sent.map((a) => a.code)).not.toContain("invalid_video");
  });

  it("refuses a missing upload and a replaced upload", async () => {
    const u = await newUser();
    const r = await t.call("POST", "/rooms", { token: u, body: { name: "No upload", idempotencyKey: key(), turnstileToken: "ok" } });
    const missing = await t.call("POST", `/rooms/${r.body.room.id}/scan`, { token: u, body: { idempotencyKey: key() } });
    expect(missing.status).toBe(409);
    expect(missing.body.error).toMatchObject({ code: "upload_missing", retryable: true });

    const { roomId, videoKey } = await uploadedRoom(t, u, { content: "original video" });
    const etag = (await t.storage.head(videoKey))!.etag!;
    await t.storage.put(videoKey, "a different video!", "video/quicktime");
    const replaced = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key(), uploadEtag: etag } });
    expect(replaced.status).toBe(409);
    expect(replaced.body.error.code).toBe("upload_changed");
    expect((await sql(`SELECT count(*)::int AS n FROM scans WHERE room_id = $1`, [roomId])).rows[0].n).toBe(0);

    await t.storage.put(videoKey, "not a video", "text/plain");
    const wrongType = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    expect(wrongType.status).toBe(422);
  });

  it("delete during a scan: rows and files go, the running attempt can't publish", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { pollsToDone: 50 });
    const r = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    t.worker.setPlan("*", {});
    await waitFor(async () => (await room(t, u, roomId)).scan?.attempt?.state === "running");
    expect((await t.call("DELETE", `/rooms/${roomId}`, { token: u })).status).toBe(204);
    await t.app.deps.workflow.wait(r.body.attempt.id);
    expect((await t.call("GET", `/rooms/${roomId}`, { token: u })).status).toBe(404);
    expect(await t.storage.head(`rooms/${roomId}/attempts/${r.body.attempt.id}/results.json`)).toBeNull();
    expect((await sql(`SELECT count(*)::int AS n FROM layout_versions WHERE room_id = $1`, [roomId])).rows[0].n).toBe(0);
    expect(await t.storage.deletePrefix(`rooms/${roomId}/`)).toBe(0);
    // The paid job nobody can use any more was cancelled at the worker.
    expect(t.worker.cancelled).toContain(r.body.attempt.id);
  });

  it("crash between collecting the result and the save: resumes at check, collects again, no paid rerun", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const shared = createStubScanWorker({ storage: t.storage, failures: t.failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 2 });
    let first: TestApp | null = null;
    // The process dies right after the worker said "done" and while the result is being copied.
    const crashing = { ...shared, collectResult: async () => {
      first!.app.deps.workflow.stop();
      throw new Error("process killed");
    } };
    first = await makeTestApp({ worker: crashing as typeof shared });
    const r = await first.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    await first.app.deps.workflow.wait(r.body.attempt.id);
    // Not recorded as saving (that would resume at a save with no result and need a paid rerun).
    expect((await sql(`SELECT state FROM scan_attempts WHERE id = $1`, [r.body.attempt.id])).rows[0].state).toBe("running");
    await first.close();

    const second = await makeTestApp({ worker: shared });
    expect(await second.app.deps.workflow.boot()).toBeGreaterThanOrEqual(1);
    await second.app.deps.workflow.wait(r.body.attempt.id);
    const b = await room(second, u, roomId);
    expect(b.scan.attempt).toMatchObject({ id: r.body.attempt.id, state: "succeeded" });
    expect(shared.jobs.size).toBe(1);
    await second.close();
  });

  it("a failed start that may have reached the worker is not refunded, and its job is cancelled", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    // Every start errors after the request went out (as with a lost response): the job may be running and paid.
    t.worker.setPlan("*", { alwaysFailStart: true });
    const r = await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const id = r.body.attempt.id as string;
    expect((await room(t, u, roomId)).scan.attempt.state).toBe("failed");
    // The job id was recorded before the worker was called.
    expect((await sql(`SELECT worker_job_id FROM scan_attempts WHERE id = $1`, [id])).rows[0].worker_job_id).toBe(id);
    expect((await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count).toBe(1);
    expect(t.worker.cancelled).toContain(id);
  });

  it("a scan whose worker was never called refunds the paid quota and cancels nothing", async () => {
    const off = { ...t.worker, configured: () => false };
    const t2 = await makeTestApp({ worker: off });
    try {
      const u = await newUser(t2);
      const { roomId } = await uploadedRoom(t2, u);
      const startsBefore = t.worker.startCalls;
      const r = await scanAndWait(t2, u, roomId);
      const id = r.body.attempt.id as string;
      expect((await room(t2, u, roomId)).scan.attempt).toMatchObject({ state: "failed", error: { code: "worker_not_configured" } });
      expect(t.worker.startCalls).toBe(startsBefore);
      expect((await sql(`SELECT worker_job_id FROM scan_attempts WHERE id = $1`, [id])).rows[0].worker_job_id).toBeNull();
      expect((await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count).toBe(0);
      expect(t.worker.cancelled).not.toContain(id);
    } finally {
      await t2.close();
    }
  });

  it("a failure whose scan-fail ran out of retries is finished on resume with its original error, not worker_timeout", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const shared = createStubScanWorker({ storage: t.storage, failures: t.failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 60 });
    shared.setPlan("*", { terminalError: { code: "invalid_video", message: "The video is too short", retryable: false }, errorAtStep: "walls" });
    const first = await makeTestApp({ worker: shared });
    const r = await first.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    const id = r.body.attempt.id as string;
    await waitFor(async () => (await room(first, u, roomId)).scan?.attempt?.state === "running");
    // The database goes away for this attempt: the worker's error is seen, but scan-fail can't record it.
    await t.failures.set({ name: "database", scope: `attempt:${id}`, ttlSeconds: 60 });
    await first.app.deps.workflow.wait(id);
    await t.failures.clear("database", `attempt:${id}`);
    expect(first.log.lines.some((l) => l.msg === "workflow execution crashed" && l.attemptId === id)).toBe(true);
    expect((await sql(`SELECT state FROM scan_attempts WHERE id = $1`, [id])).rows[0].state).toBe("running");
    await first.close();
    // A long outage: by the time the runner resumes, the polling deadline has passed.
    await sql(`UPDATE scan_attempts SET created_at = now() - interval '1 hour' WHERE id = $1`, [id]);
    // Refunds hit the quota row of the UTC day the attempt was created on. Backdating by an hour can cross UTC
    // midnight, so move this user's quota row to that day, as if the scan had really been paid an hour ago.
    await sql(
      `UPDATE scan_quota SET day = (SELECT (created_at AT TIME ZONE 'utc')::date FROM scan_attempts WHERE id = $1) WHERE user_id = (SELECT user_id FROM scan_attempts WHERE id = $1)`,
      [id],
    );

    const second = await makeTestApp({ worker: shared });
    try {
      await second.app.deps.workflow.boot();
      await second.app.deps.workflow.wait(id);
      const b = await room(second, u, roomId);
      expect(b.scan.attempt).toMatchObject({ state: "failed", error: { code: "invalid_video", step: "walls" } });
      // invalid_video is refunded; a worker_timeout would not have been.
      expect((await sql(`SELECT count FROM scan_quota s JOIN users u ON u.id = s.user_id WHERE u.email = $1`, [`scan${n}@test.local`])).rows[0].count).toBe(0);
    } finally {
      await second.close();
    }
  });

  it("delete cancels the room's worker jobs right away, not only at the next poll", async () => {
    const shared = createStubScanWorker({ storage: t.storage, failures: t.failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 100000 });
    const t2 = await makeTestApp({ worker: shared });
    try {
      const u = await newUser(t2);
      const { roomId } = await uploadedRoom(t2, u);
      const r = await t2.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
      const id = r.body.attempt.id as string;
      await waitFor(async () => (await room(t2, u, roomId)).scan?.attempt?.state === "running");
      // No more polls: only the delete itself can stop the job.
      t2.app.deps.workflow.stop();
      await t2.app.deps.workflow.wait(id);
      expect(shared.cancelled).not.toContain(id);
      expect((await t2.call("DELETE", `/rooms/${roomId}`, { token: u })).status).toBe(204);
      expect(shared.cancelled).toContain(id);
    } finally {
      await t2.close();
    }
  });

  it("start vs delete: the start locks the room first, so a concurrent delete never deadlocks", async () => {
    const u = await newUser();
    const { roomId, reservationId } = await uploadedRoom(t, u);
    const userId = (await t.call("GET", "/me", { token: u })).body.id as string;
    const c = new pg.Client({ connectionString: TEST_DB_URL });
    await c.connect();
    try {
      // deleteRoom's transaction, step by step: lock the room, then delete it (cascading to the reservation).
      await c.query("BEGIN");
      await c.query(`SELECT id FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      const start = t.app.deps.repo.consumeReservationAndStartAttempt(startArgs(userId, roomId, reservationId));
      await sleep(150);
      await c.query(`DELETE FROM rooms WHERE id = $1`, [roomId]);
      await c.query("COMMIT");
      await expect(start).resolves.toEqual({ kind: "not_found" });
    } finally {
      await c.end();
    }
  });

  it("a deadlock rollback surfaces as the retryable database error (503), not a 500", async () => {
    const u = await newUser();
    const { roomId, reservationId } = await uploadedRoom(t, u);
    const userId = (await t.call("GET", "/me", { token: u })).body.id as string;
    const c = new pg.Client({ connectionString: TEST_DB_URL });
    await c.connect();
    try {
      // A transaction taking the locks in the wrong order (reservation, then room) deadlocks with the start.
      await c.query("BEGIN");
      await c.query(`SELECT id FROM upload_reservations WHERE id = $1 FOR UPDATE`, [reservationId]);
      const start = t.app.deps.repo.consumeReservationAndStartAttempt(startArgs(userId, roomId, reservationId));
      await sleep(150);
      const other = c.query(`SELECT id FROM rooms WHERE id = $1 FOR UPDATE`, [roomId]);
      await expect(start).rejects.toMatchObject({ name: "DbUnavailableError", retryable: true });
      await other;
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });

  it("users see a fixed message per error code; the worker's raw text stays internal", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { terminalError: { code: "scan_failed", message: "walls: CUDA OOM at /root/roomtest.py line 412", retryable: true }, errorAtStep: "walls" });
    const r = await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    const b = await room(t, u, roomId);
    expect(b.scan.attempt.error).toEqual({ code: "scan_failed", message: "The scan stopped before it finished.", retryable: true, step: "walls" });
    expect(b.scan.failure).toBe("Scan failed at finding the walls: The scan stopped before it finished.");
    expect(JSON.stringify(b)).not.toMatch(/CUDA|roomtest/);
    expect(t.log.lines.some((l) => l.msg === "scan attempt failed" && l.attemptId === r.body.attempt.id && String(l.detail).includes("CUDA"))).toBe(true);
  });

  it("the video is kept after a scan (the sweeper leaves it) until the room is deleted", async () => {
    const u = await newUser();
    const { roomId, videoKey, reservationId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { alwaysFailStart: true });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    // Even once the consumed reservation's time is up, the sweeper only touches unconsumed ones.
    await sql(`UPDATE upload_reservations SET expires_at = now() - interval '1 day' WHERE id = $1`, [reservationId]);
    await t.app.sweep({});
    expect(await t.storage.head(videoKey)).not.toBeNull();
    expect((await t.call("DELETE", `/rooms/${roomId}`, { token: u })).status).toBe(204);
    expect(await t.storage.head(videoKey)).toBeNull();
  });

  it("a failed folder delete keeps the room, and the next sweep deletes the folder and then the room", async () => {
    const u = await newUser();
    const { roomId, videoKey, reservationId } = await uploadedRoom(t, u);
    await sql(`UPDATE upload_reservations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [reservationId]);
    const broken = { ...t.storage, deletePrefix: async () => Promise.reject(new Error("storage down")) };
    const t2 = await makeTestApp({ overrides: { storage: broken } });
    try {
      await t2.app.sweep({});
      expect(t2.log.lines.some((l) => l.msg === "abandoned upload cleanup failed; retried next sweep" && l.roomId === roomId)).toBe(true);
    } finally {
      await t2.close();
    }
    // The room and its video are still there, the reservation is marked expired and can't be scanned.
    const kept = await t.call("GET", `/rooms/${roomId}`, { token: u });
    expect(kept.status).toBe(200);
    expect(kept.body.upload.state).toBe("expired");
    expect(await t.storage.head(videoKey)).not.toBeNull();
    const late = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    expect(late.status).toBe(410);
    // Storage is back: the next sweep deletes the folder, then the room.
    expect((await t.app.sweep({})).expired).toBeGreaterThanOrEqual(1);
    expect(await t.storage.head(videoKey)).toBeNull();
    expect((await t.call("GET", `/rooms/${roomId}`, { token: u })).status).toBe(404);
  });

  it("a reservation the sweeper marked expired mid-request is reported as expired (410), not as already used", async () => {
    const u = await newUser();
    const userId = (await t.call("GET", "/me", { token: u })).body.id as string;
    const { roomId, reservationId } = await uploadedRoom(t, u);
    await sql(`UPDATE upload_reservations SET state = 'expired' WHERE id = $1`, [reservationId]);
    expect(await t.app.deps.repo.consumeReservationAndStartAttempt(startArgs(userId, roomId, reservationId))).toEqual({ kind: "expired" });
  });

  it("the sweeper never deletes a room that was scanned after its reservation was marked expired", async () => {
    const u = await newUser();
    const { roomId, reservationId } = await uploadedRoom(t, u);
    await sql(`UPDATE upload_reservations SET state = 'expired' WHERE id = $1`, [reservationId]);
    await sql(`UPDATE rooms SET status = 'ready' WHERE id = $1`, [roomId]);
    expect(await t.app.deps.repo.deleteExpiredRooms({ roomIds: [roomId] })).toBe(0);
    expect((await t.call("GET", `/rooms/${roomId}`, { token: u })).status).toBe(200);
  });

  it("import-scan stores the raw result before the attempt exists in saving (a failed upload leaves no stranded attempt)", async () => {
    const fixture = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));
    const broken = { ...t.storage, put: async () => Promise.reject(new Error("storage down")) };
    const t4 = await makeTestApp({ overrides: { storage: broken } });
    await expect(importScan(t4.app.deps, { run: fixture, email: "import-crash@test.local" })).rejects.toThrow(/storage down/);
    await t4.close();
    const n = await sql(`SELECT count(*)::int AS n FROM rooms r JOIN users u ON u.id = r.user_id WHERE u.email = $1`, ["import-crash@test.local"]);
    expect(n.rows[0].n).toBe(0);
  });

  it("reconcile reads every active attempt page by page", async () => {
    const u = await newUser();
    const ids: string[] = [];
    t.worker.setPlan("*", { pollsToDone: 1000 });
    for (let i = 0; i < 3; i++) {
      const { roomId } = await uploadedRoom(t, u, { name: `P${i}` });
      ids.push((await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } })).body.attempt.id);
    }
    t.worker.setPlan("*", {});
    const { attempts } = await t.app.steps.reconcile({ pageSize: 1 });
    expect(attempts.map((a) => a.attemptId)).toEqual(expect.arrayContaining(ids));
    expect(new Set(attempts.map((a) => a.attemptId)).size).toBe(attempts.length);
    expect(attempts.every((a) => typeof a.createdAt === "string")).toBe(true);
    // Done with them: superseded runs stop at their next check.
    await sql(`UPDATE scan_attempts SET state = 'cancelled' WHERE id = ANY($1::uuid[])`, [ids]);
    for (const id of ids) await t.app.deps.workflow.wait(id);
  });

  it("DB outage through the save: progress is best-effort, the save retries and then succeeds", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { pollsToDone: 4 });
    const r = await t.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    t.worker.setPlan("*", {});
    const id = r.body.attempt.id;
    await waitFor(async () => (await room(t, u, roomId)).scan?.attempt?.state === "running");
    await t.failures.set({ name: "database", scope: `attempt:${id}`, ttlSeconds: 60 });
    await waitFor(async () => t.log.lines.some((l) => l.msg === "workflow step retry" && l.step === "scan-save" && l.attemptId === id), 5000);
    await sleep(20);
    await t.failures.clear("database", `attempt:${id}`);
    await t.app.deps.workflow.wait(id);
    const b = await room(t, u, roomId);
    expect(b.scan.attempt.state).toBe("succeeded");
    expect(b.version).toBe(1);
  });

  it("the runner survives a restart: active attempts resume on boot", async () => {
    const u = await newUser();
    const { roomId } = await uploadedRoom(t, u);
    const shared = createStubScanWorker({ storage: t.storage, failures: t.failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 6 });
    const first = await makeTestApp({ worker: shared });
    const r = await first.call("POST", `/rooms/${roomId}/scan`, { token: u, body: { idempotencyKey: key() } });
    await waitFor(async () => (await room(first, u, roomId)).scan?.attempt?.state === "running");
    first.app.deps.workflow.stop();
    await first.app.deps.workflow.wait(r.body.attempt.id);
    expect((await room(first, u, roomId)).scan.attempt.state).toBe("running");
    await first.close();

    const second = await makeTestApp({ worker: shared });
    expect(await second.app.deps.workflow.boot()).toBeGreaterThanOrEqual(1);
    await second.app.deps.workflow.wait(r.body.attempt.id);
    expect((await room(second, u, roomId)).scan.attempt.state).toBe("succeeded");
    expect(shared.jobs.size).toBe(1);
    await second.close();
  });
});

describe("quota", () => {
  it("3 paid scans per user per UTC day, enforced atomically under concurrency", async () => {
    const u = await newUser();
    const rooms = [];
    for (let i = 0; i < 5; i++) rooms.push((await uploadedRoom(t, u, { name: `Q${i}` })).roomId);
    const rs = await Promise.all(rooms.map((id) => t.call("POST", `/rooms/${id}/scan`, { token: u, body: { idempotencyKey: key() } })));
    expect(rs.filter((r) => r.status === 202)).toHaveLength(3);
    const denied = rs.filter((r) => r.status === 429);
    expect(denied).toHaveLength(2);
    expect(denied[0]!.body.error.code).toBe("scan_quota");
    // Refused rooms are untouched: still uploading, reservation still open.
    for (const [i, r] of rs.entries()) if (r.status === 429) expect((await room(t, u, rooms[i]!)).room.status).toBe("uploading");
    await Promise.all(rs.filter((r) => r.status === 202).map((r) => t.app.deps.workflow.wait(r.body.attempt.id)));
  });

  it("admins get a bounded allowance (ADMIN_SCAN_ALLOWANCE) and everyone shares the global cap", async () => {
    const t2 = await makeTestApp({ env: { ADMIN_SCAN_ALLOWANCE: "4", GLOBAL_DAILY_SCAN_CAP: "1000", ADMIN_EMAILS: "boss@test.local" } });
    const boss = await t2.login("boss@test.local");
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await uploadedRoom(t2, boss, { name: `A${i}` })).roomId);
    const statuses = [];
    for (const id of ids) statuses.push((await scanAndWait(t2, boss, id)).status);
    expect(statuses).toEqual([202, 202, 202, 202, 429]);
    await t2.close();

    const used = (await sql(`SELECT count FROM global_scan_quota WHERE day = (now() AT TIME ZONE 'utc')::date`)).rows[0].count as number;
    const t3 = await makeTestApp({ env: { GLOBAL_DAILY_SCAN_CAP: String(used + 1) } });
    const x = await t3.login("global1@test.local");
    const y = await t3.login("global2@test.local");
    const a = await uploadedRoom(t3, x);
    const b = await uploadedRoom(t3, y);
    expect((await scanAndWait(t3, x, a.roomId)).status).toBe(202);
    const blocked = await t3.call("POST", `/rooms/${b.roomId}/scan`, { token: y, body: { idempotencyKey: key() } });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("global_scan_quota");
    await t3.close();
  });
});

describe("quota before the upload (POST /rooms)", () => {
  const reserve = (app: TestApp, token: string, idempotencyKey = key()) =>
    app.call("POST", "/rooms", { token, body: { name: "Late", idempotencyKey, turnstileToken: "ok", contentType: "video/quicktime" } });
  const roomCount = async (app: TestApp, token: string) => (await app.call("GET", "/rooms", { token })).body.rooms.length as number;

  it("3 scans used: POST /rooms is refused with the scan route's error; replays of earlier keys still return their reservation", async () => {
    const u = await newUser();
    const pendingKey = key();
    const pending = await reserve(t, u, pendingKey);
    expect(pending.status).toBe(201);
    const scannedKey = key();
    const first = await reserve(t, u, scannedKey);
    await t.storage.put(first.body.upload.fields.key, "fake video bytes", "video/quicktime");
    expect((await scanAndWait(t, u, first.body.room.id)).status).toBe(202);
    for (let i = 0; i < 2; i++) expect((await scanAndWait(t, u, (await uploadedRoom(t, u)).roomId)).status).toBe(202);

    // The same refusal the scan route gives at the limit.
    const before = await roomCount(t, u);
    const refused = await reserve(t, u);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toEqual({ code: "scan_quota", message: "You've used today's 3 scans. Try again tomorrow (UTC).", retryable: false });
    expect(await roomCount(t, u)).toBe(before); // no room, no reservation, no upload form

    // An open reservation made before the limit replays with its upload form; a scanned one replays as consumed.
    const replay = await reserve(t, u, pendingKey);
    expect(replay.status).toBe(200);
    expect(replay.body.room.id).toBe(pending.body.room.id);
    expect(replay.body.upload).not.toBeNull();
    const done = await reserve(t, u, scannedKey);
    expect(done.status).toBe(200);
    expect(done.body.reservation.state).toBe("consumed");

    // Scan start stays authoritative: the pending room's upload is still refused there.
    await t.storage.put(pending.body.upload.fields.key, "fake video bytes", "video/quicktime");
    const late = await t.call("POST", `/rooms/${pending.body.room.id}/scan`, { token: u, body: { idempotencyKey: key() } });
    expect(late.status).toBe(429);
    expect(late.body.error).toEqual(refused.body.error);
  });

  it("a refunded scan gives the reservation back, counted the same way as at scan start", async () => {
    const u = await newUser();
    for (let i = 0; i < 2; i++) await scanAndWait(t, u, (await uploadedRoom(t, u)).roomId);
    // The third scan fails with a terminal error that refunds its quota.
    const { roomId } = await uploadedRoom(t, u);
    t.worker.setPlan("*", { terminalError: { code: "invalid_video", message: "The video must be 30–120 seconds", retryable: false }, errorAtStep: "frames" });
    await scanAndWait(t, u, roomId);
    t.worker.setPlan("*", {});
    expect((await room(t, u, roomId)).scan.attempt.error).toMatchObject({ code: "invalid_video" });
    expect((await reserve(t, u)).status).toBe(201);
    // A third paid scan uses the last one up.
    expect((await scanAndWait(t, u, (await uploadedRoom(t, u)).roomId)).status).toBe(202);
    expect((await reserve(t, u)).status).toBe(429);
  });

  it("admins get their allowance before the upload too, and the global cap refuses everyone", async () => {
    const t2 = await makeTestApp({ env: { ADMIN_SCAN_ALLOWANCE: "4", ADMIN_EMAILS: "boss2@test.local" } });
    const boss = await t2.login("boss2@test.local");
    for (let i = 0; i < 3; i++) await scanAndWait(t2, boss, (await uploadedRoom(t2, boss)).roomId);
    const fourth = await uploadedRoom(t2, boss); // over the user limit, within the admin allowance
    expect((await scanAndWait(t2, boss, fourth.roomId)).status).toBe(202);
    const refused = await reserve(t2, boss);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({ code: "scan_quota", message: "You've used today's 4 scans. Try again tomorrow (UTC)." });
    await t2.close();

    // At least one scan counted today whatever ran before, so a cap of `used` is reached (a cap of 0 would mean
    // something else).
    const used = (
      await sql(
        `INSERT INTO global_scan_quota (day, count) VALUES ((now() AT TIME ZONE 'utc')::date, 1)
         ON CONFLICT (day) DO UPDATE SET count = GREATEST(global_scan_quota.count, 1) RETURNING count`,
      )
    ).rows[0].count as number;
    expect(used).toBeGreaterThanOrEqual(1);
    const t3 = await makeTestApp({ env: { GLOBAL_DAILY_SCAN_CAP: String(used) } });
    const fresh = await t3.login("global3@test.local");
    const blocked = await reserve(t3, fresh);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toEqual({ code: "global_scan_quota", message: "Roomfit has reached today's scan limit. Try again tomorrow (UTC).", retryable: false });
    await t3.close();
  });
});
