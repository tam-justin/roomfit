import { fileURLToPath } from "node:url";
import { createLambdaRepository, createPgRepository, handleDbInvoke, type DbInvoke, type Repository } from "@roomfit/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importScan } from "../src/importScan.js";
import { TEST_DB_URL } from "./env.js";
import { key, makeTestApp, resetDb, scanAndWait, uploadedRoom, type TestApp } from "./helpers.js";

/**
 * The AWS database path, offline: the whole app runs on `createLambdaRepository` (outside-VPC Lambdas), whose
 * "invoke" JSON-encodes `{ op, args }`, runs `handleDbInvoke` on the real pg repository (the internal `db` Lambda),
 * and JSON-encodes the result or the error the way the Lambda Node runtime reports it. Every op crosses a JSON
 * boundary, as it does between Lambdas.
 */
const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));

let t: TestApp;
let pgRepo: Repository;
let token: string;
let down = false;
const calls: string[] = [];

const invoke: DbInvoke = async (_fn, payload) => {
  const event = JSON.parse(payload) as { op: string; args?: unknown };
  calls.push(event.op);
  if (down) return { functionError: "Unhandled", payload: JSON.stringify({ errorType: "DbUnavailableError", errorMessage: "The database is unavailable right now" }) };
  try {
    const out = await handleDbInvoke(pgRepo, event);
    return { payload: JSON.stringify(out) };
  } catch (e) {
    const err = e as Error;
    return { functionError: "Unhandled", payload: JSON.stringify({ errorType: err.name, errorMessage: err.message }) };
  }
};

beforeAll(async () => {
  await resetDb();
  pgRepo = createPgRepository({ connectionString: TEST_DB_URL, max: 4 });
  t = await makeTestApp({ overrides: { repo: createLambdaRepository({ functionName: "roomfit-test-db", invoke }) } });
  token = await t.login("lambda@test.local");
});
afterAll(async () => {
  await t.close();
  await pgRepo.close();
});

describe("database through the internal db Lambda", () => {
  it("runs upload → scan → saved room → layout save → stale 409 → delete across the JSON boundary", async () => {
    const { roomId } = await uploadedRoom(t, token, { name: "Via Lambda" });
    const scan = await scanAndWait(t, token, roomId);
    expect([200, 202]).toContain(scan.status);

    const room = await t.call("GET", `/rooms/${roomId}`, { token });
    expect(room.status).toBe(200);
    expect(["ready", "needs_review"]).toContain(room.body.room.status);
    const version = room.body.version as number;

    const saved = await t.call("PUT", `/rooms/${roomId}/layout`, { token, body: { baseVersion: version, layout: room.body.layout } });
    expect(saved.status).toBe(200);
    // The domain outcome (stale write) is a tagged result, not an exception, so it survives the boundary.
    const stale = await t.call("PUT", `/rooms/${roomId}/layout`, { token, body: { baseVersion: version, layout: room.body.layout } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("stale_version");
    expect(stale.body.current.version).toBe(version + 1);
    expect(stale.body.current.layout.walls).toHaveLength(room.body.layout.walls.length);

    const del = await t.call("DELETE", `/rooms/${roomId}`, { token });
    expect([200, 204]).toContain(del.status);
    expect(calls).toEqual(expect.arrayContaining(["checkScanQuota", "upsertUser", "createReservation", "consumeReservationAndStartAttempt", "saveScanResult", "saveLayoutVersion", "deleteRoom"]));
  });

  it("imports a scan through the Lambda repository", async () => {
    const out = await importScan(t.app.deps, { run: FIXTURE, email: "lambda@test.local", name: "Imported" });
    const list = await t.call("GET", "/rooms", { token });
    expect(list.body.rooms.map((r: { id: string }) => r.id)).toContain(out.roomId);
  });

  it("turns the db Lambda's DbUnavailableError into a retryable 503", async () => {
    down = true;
    try {
      const r = await t.call("GET", "/rooms", { token });
      expect(r.status).toBe(503);
      expect(r.body.error.retryable).toBe(true);
    } finally {
      down = false;
    }
    const again = await t.call("POST", "/rooms", { token, body: { name: "Back", idempotencyKey: key(), turnstileToken: "ok", contentType: "video/quicktime" } });
    expect(again.status).toBe(201);
  });

  it("rejects ops outside REPOSITORY_OPS", async () => {
    await expect(handleDbInvoke(pgRepo, { op: "close" })).rejects.toThrow(/Unknown repository op/);
    await expect(handleDbInvoke(pgRepo, { op: "query", args: { sql: "DROP TABLE users" } })).rejects.toThrow(/Unknown repository op/);
  });
});
