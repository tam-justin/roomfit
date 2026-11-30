import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Room } from "@roomfit/schema";
import { applyScaleCorrection, scanLengthOf } from "@roomfit/geometry";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { importScan } from "../src/importScan.js";
import { storeThumbnail } from "../src/thumbnail.js";
import { makeTestApp, resetDb, type TestApp } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));

let t: TestApp;
let owner: string;
let other: string;
let n = 0;

async function newRoom(email = "owner@test.local") {
  const out = await importScan(t.app.deps, { run: FIXTURE, email, name: `Room ${++n}` });
  return out.roomId;
}
const get = (id: string, token = owner) => t.call("GET", `/rooms/${id}`, { token }).then((r) => r.body);
const moved = (layout: Room, dx: number): Room => ({ ...layout, items: layout.items.map((it, i) => (i === 0 ? { ...it, center: [it.center[0] + dx, it.center[1]] as [number, number] } : it)) });

beforeAll(async () => {
  await resetDb();
  t = await makeTestApp();
  owner = await t.login("owner@test.local");
  other = await t.login("other@test.local");
});
afterAll(() => t.close());
afterEach(async () => {
  for (const r of (await t.call("GET", "/rooms", { token: owner })).body.rooms) await t.call("DELETE", `/rooms/${r.id}`, { token: owner });
});

describe("layout versions", () => {
  it("saves a new version with warnings, and updates the thumbnail", async () => {
    const id = await newRoom();
    const b = await get(id);
    const next = moved(b.layout, 0.1);
    const r = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: next } });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(2);
    expect(Array.isArray(r.body.warnings)).toBe(true);
    const after = await get(id);
    expect(after.version).toBe(2);
    expect(after.layout.items[0].center).toEqual(next.items[0]!.center);
    const versions = await t.call("GET", `/rooms/${id}/versions`, { token: owner });
    expect(versions.body.versions.map((v: { version: number; source: string }) => [v.version, v.source])).toEqual([
      [2, "user"],
      [1, "scan"],
    ]);
    const v1 = await t.call("GET", `/rooms/${id}/versions/1`, { token: owner });
    expect(v1.body.layout.items[0].center).toEqual(b.layout.items[0].center);
    expect((await t.call("GET", `/rooms/${id}/versions/99`, { token: owner })).status).toBe(404);
  });

  it("saves a size correction as a user version and rejects a bad factor", async () => {
    const id = await newRoom();
    const b = await get(id);
    // The first wall typed 3% longer than the scan says (factor 1.03).
    const wall = { type: "wall" as const, id: (b.layout as Room).walls[0]!.id };
    const typedCm = scanLengthOf(b.layout, wall)! * 103;
    const corrected = applyScaleCorrection(b.layout, { ...wall, typed_value: typedCm, typed_unit: "cm" });
    const ok = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: corrected } });
    expect(ok.status).toBe(200);
    const saved = (await get(id)).layout as Room;
    expect(saved.scale_correction).toEqual(corrected.scale_correction);

    for (const factor of [0, 2.5, 1.2]) {
      const bad = { ...corrected, scale_correction: { ...corrected.scale_correction!, factor } };
      const r = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 2, layout: bad } });
      expect(r.status, `factor ${factor}`).toBe(400);
      expect(r.body.error.code).toBe("invalid_layout");
    }
  });

  it("thumbnails are per version: a late write for an older version can't replace the current picture", async () => {
    const id = await newRoom();
    const b = await get(id);
    expect(b.room.thumbnailUrl).toContain(`rooms/${id}/thumbnails/v1.svg`);
    const next = moved(b.layout, 0.5);
    expect((await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: next } })).body.version).toBe(2);
    const current = await t.storage.getText(`rooms/${id}/thumbnails/v2.svg`);
    expect(current).toMatch(/^<svg/);
    // The v1 save's thumbnail write arrives after v2 committed (slow request): it lands on v1's own key.
    await storeThumbnail(t.app.deps, id, 1, b.layout);
    expect(await t.storage.getText(`rooms/${id}/thumbnails/v2.svg`)).toBe(current);
    expect((await get(id)).room.thumbnailUrl).toContain(`rooms/${id}/thumbnails/v2.svg`);
  });

  it("a failed thumbnail write keeps the previous, existing picture", async () => {
    const id = await newRoom();
    const b = await get(id);
    const failing = {
      ...t.storage,
      put: (...args: Parameters<typeof t.storage.put>) => (args[0].endsWith("/thumbnails/v2.svg") ? Promise.reject(new Error("storage down")) : t.storage.put(...args)),
    };
    const t2 = await makeTestApp({ overrides: { storage: failing } });
    try {
      const r = await t2.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: moved(b.layout, 0.1) } });
      expect(r.status).toBe(200);
      expect(r.body.version).toBe(2);
    } finally {
      await t2.close();
    }
    expect(await t.storage.head(`rooms/${id}/thumbnails/v2.svg`)).toBeNull();
    expect((await get(id)).room.thumbnailUrl).toContain(`rooms/${id}/thumbnails/v1.svg`);
    // The next save that writes its picture moves the room on.
    expect((await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 2, layout: moved(b.layout, 0.2) } })).status).toBe(200);
    expect((await get(id)).room.thumbnailUrl).toContain(`rooms/${id}/thumbnails/v3.svg`);
  });

  it("a retried scan save (already saved) writes its thumbnail again without moving the room back", async () => {
    const id = await newRoom();
    const userId = (await t.call("GET", "/me", { token: owner })).body.id as string;
    const detail = await t.app.deps.repo.getRoom({ userId, roomId: id });
    const attempt = detail!.scan!.attempt!;
    // The first save's thumbnail write was lost.
    await t.storage.delete(`rooms/${id}/thumbnails/v1.svg`);
    expect((await t.app.steps.scanSave({ attemptId: attempt.id, roomId: id, userId, resultKey: attempt.resultKey! })).next).toBe("done");
    expect(await t.storage.getText(`rooms/${id}/thumbnails/v1.svg`)).toMatch(/^<svg/);
    // With a user version on top, the retry rewrites v1's picture but the room keeps showing v2.
    const b = await get(id);
    expect((await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: moved(b.layout, 0.3) } })).status).toBe(200);
    await t.storage.delete(`rooms/${id}/thumbnails/v1.svg`);
    expect((await t.app.steps.scanSave({ attemptId: attempt.id, roomId: id, userId, resultKey: attempt.resultKey! })).next).toBe("done");
    expect(await t.storage.head(`rooms/${id}/thumbnails/v1.svg`)).not.toBeNull();
    expect((await get(id)).room.thumbnailUrl).toContain(`rooms/${id}/thumbnails/v2.svg`);
  });

  it("a stale write returns 409 with the current version and layout, and saves nothing", async () => {
    const id = await newRoom();
    const b = await get(id);
    const [x, y] = await Promise.all([
      t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: moved(b.layout, 0.1) } }),
      t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: moved(b.layout, -0.1) } }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.body.error.code).toBe("stale_version");
    expect(loser.body.current.version).toBe(2);
    expect(loser.body.current.layout.walls).toHaveLength(b.layout.walls.length);
    expect((await get(id)).version).toBe(2);
  });

  it("validates the payload: schema, references, 60-item cap, size limit", async () => {
    const id = await newRoom();
    const b = await get(id);
    const bad = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: { ...b.layout, walls: b.layout.walls.slice(0, 2) } } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_layout");
    const ref = await t.call("PUT", `/rooms/${id}/layout`, {
      token: owner,
      body: { baseVersion: 1, layout: { ...b.layout, doors: [{ ...b.layout.doors[0], wall_id: "nope" }] } },
    });
    expect(ref.status).toBe(400);
    expect(ref.body.errors[0].code).toBe("bad_reference");
    const item = b.layout.items[0];
    const many = Array.from({ length: 61 }, (_, i) => ({ ...item, id: `x${i}` }));
    const tooMany = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: { ...b.layout, items: many } } });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.code).toBe("too_many_items");
    const huge = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: { ...b.layout, pad: "x".repeat(600_000) } } });
    expect(huge.status).toBe(413);
    expect((await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { layout: b.layout } })).status).toBe(400);
    expect((await get(id)).version).toBe(1);
  });

  it("undo creates a new version copying the previous one; repeated undo keeps going back", async () => {
    const id = await newRoom();
    const v1 = (await get(id)).layout as Room;
    await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: moved(v1, 0.1) } });
    await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 2, layout: moved(v1, 0.2) } });
    const u1 = await t.call("POST", `/rooms/${id}/undo`, { token: owner, body: { baseVersion: 3 } });
    expect(u1.status).toBe(200);
    expect(u1.body.version).toBe(4);
    expect(u1.body.layout.items[0].center[0]).toBeCloseTo(v1.items[0]!.center[0] + 0.1);
    const u2 = await t.call("POST", `/rooms/${id}/undo`, { token: owner, body: { baseVersion: 4 } });
    expect(u2.body.version).toBe(5);
    expect(u2.body.layout).toEqual(v1);
    const none = await t.call("POST", `/rooms/${id}/undo`, { token: owner, body: { baseVersion: 5 } });
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe("nothing_to_undo");
    const stale = await t.call("POST", `/rooms/${id}/undo`, { token: owner, body: { baseVersion: 2 } });
    expect(stale.status).toBe(409);
    expect(stale.body.current.version).toBe(5);
    const versions = await t.call("GET", `/rooms/${id}/versions`, { token: owner });
    expect(versions.body.versions[0]).toMatchObject({ version: 5, source: "undo", restoredFrom: 1 });
  });
});

describe("will it fit", () => {
  it("returns spots for a small item and the failed checks for one that can't fit", async () => {
    const id = await newRoom();
    const ok = await t.call("POST", `/rooms/${id}/fit`, { token: owner, body: { width: 0.5, depth: 0.4, height: 0.5 } });
    expect(ok.status).toBe(200);
    expect(ok.body.spots.length).toBeGreaterThan(0);
    expect(ok.body.spots[0]).toMatchObject({ center: expect.any(Array), angle: expect.any(Number), size: [0.5, 0.4, 0.5] });
    const no = await t.call("POST", `/rooms/${id}/fit`, { token: owner, body: { width: 9, depth: 9, height: 1, units: "cm" } });
    expect(no.body.spots).toEqual([]);
    expect(no.body.failed.length).toBeGreaterThan(0);
    expect(no.body.failed[0].message).toEqual(expect.any(String));
    expect((await t.call("POST", `/rooms/${id}/fit`, { token: owner, body: { width: -1, depth: 1, height: 1 } })).status).toBe(400);
  });

  it("accepting a spot is a normal layout save", async () => {
    const id = await newRoom();
    const b = await get(id);
    const spot = (await t.call("POST", `/rooms/${id}/fit`, { token: owner, body: { width: 0.5, depth: 0.4, height: 0.5 } })).body.spots[0];
    const item = { ...b.layout.items[0], id: "new-desk", name: "Desk", type: "desk", center: spot.center, angle: spot.angle, size: spot.size, size_source: "user", origin: "user", back_wall_id: null };
    const r = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: { ...b.layout, items: [...b.layout.items, item] } } });
    expect(r.status).toBe(200);
    expect((await get(id)).layout.items).toHaveLength(b.layout.items.length + 1);
  });
});

describe("share links", () => {
  it("on → shared view (no sign-in, no-store, shareable fields only); off → 404; re-enable → fresh code", async () => {
    const id = await newRoom();
    const on = await t.call("POST", `/rooms/${id}/share`, { token: owner });
    expect(on.status).toBe(200);
    const code = on.body.shareCode as string;
    expect(Buffer.from(code, "base64url").length).toBeGreaterThanOrEqual(16);
    expect(on.body.shareUrl).toBe(`http://localhost:5173/s/${code}`);
    expect((await t.call("POST", `/rooms/${id}/share`, { token: owner })).body.shareCode).toBe(code);

    const view = await t.call("GET", `/shared/${code}`, {});
    expect(view.status).toBe(200);
    expect(view.headers["Cache-Control"]).toBe("no-store");
    expect(Object.keys(view.body).sort()).toEqual(["name", "room"]);
    expect(Object.keys(view.body.room).sort()).toEqual(["dismissed", "doors", "items", "scale", "walls", "windows"]);
    expect(view.body.room.dismissed).toEqual([]);
    expect(JSON.stringify(view.body)).not.toMatch(/dev-[0-9a-f]{24}|owner@test/);
    // Items carry geometry only: no size notes, review flags, provenance or rules.
    expect(view.body.room.items.length).toBeGreaterThan(0);
    for (const it of view.body.room.items) expect(Object.keys(it).sort()).toEqual(["angle", "center", "id", "name", "size", "type"]);
    expect(JSON.stringify(view.body)).not.toMatch(/size_note|check_reason|rules|size_source/);

    expect((await t.call("DELETE", `/rooms/${id}/share`, { token: owner })).body.shareEnabled).toBe(false);
    const off = await t.call("GET", `/shared/${code}`, {});
    expect(off.status).toBe(404);
    expect(off.headers["Cache-Control"]).toBe("no-store");
    const again = await t.call("POST", `/rooms/${id}/share`, { token: owner });
    expect(again.body.shareCode).not.toBe(code);
    expect((await t.call("GET", `/shared/${code}`, {})).status).toBe(404);
    expect((await t.call("GET", `/shared/${again.body.shareCode}`, {})).status).toBe(200);
    expect((await t.call("GET", `/shared/short`, {})).status).toBe(404);
    expect((await t.call("POST", `/rooms/${id}/share`, { token: other })).status).toBe(404);
  });
});

describe("dismissed warnings", () => {
  it("round-trip through a layout save and appear on the share link (key + fingerprint only)", async () => {
    const id = await newRoom();
    const b = await get(id);
    expect(b.layout.dismissed).toBeUndefined();
    const dismissed = [{ key: "overlap|i0|i1", fingerprint: "1a2b3c", at: "2026-11-26T10:00:00.000Z" }];
    const r = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 1, layout: { ...b.layout, dismissed } } });
    expect(r.status).toBe(200);
    expect((await get(id)).layout.dismissed).toEqual(dismissed);
    const code = (await t.call("POST", `/rooms/${id}/share`, { token: owner })).body.shareCode as string;
    expect((await t.call("GET", `/shared/${code}`, {})).body.room.dismissed).toEqual([{ key: "overlap|i0|i1", fingerprint: "1a2b3c" }]);

    // Bad entries are rejected like any other invalid layout.
    for (const bad of [[{ key: "", fingerprint: "x" }], [{ key: "k" }], Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, fingerprint: "x" }))]) {
      const res = await t.call("PUT", `/rooms/${id}/layout`, { token: owner, body: { baseVersion: 2, layout: { ...b.layout, dismissed: bad } } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_layout");
    }
  });
});

describe("delete", () => {
  it("removes the room, its versions and its storage objects", async () => {
    const id = await newRoom();
    expect(await t.storage.head(`rooms/${id}/thumbnails/v1.svg`)).not.toBeNull();
    expect((await t.call("DELETE", `/rooms/${id}`, { token: other })).status).toBe(404);
    expect((await t.call("DELETE", `/rooms/${id}`, { token: owner })).status).toBe(204);
    expect((await t.call("GET", `/rooms/${id}`, { token: owner })).status).toBe(404);
    expect(await t.storage.deletePrefix(`rooms/${id}/`)).toBe(0);
    expect((await t.call("DELETE", `/rooms/${id}`, { token: owner })).status).toBe(404);
  });

  it("delete racing a scan save or a scan failure never deadlocks (rooms row is locked first everywhere)", async () => {
    const { repo, storage } = t.app.deps;
    const userId = (await t.call("GET", "/me", { token: owner })).body.id as string;
    const text = readFileSync(FIXTURE, "utf8");
    for (let i = 0; i < 12; i++) {
      const roomId = randomUUID();
      const attemptId = randomUUID();
      const resultKey = `rooms/${roomId}/attempts/${attemptId}/results.json`;
      await storage.put(resultKey, text, "application/json");
      await repo.createImportedScan({ userId, roomId, scanId: randomUUID(), attemptId, name: `Race ${i}`, resultKey });
      const finish =
        i % 2 === 0
          ? t.app.steps.scanSave({ attemptId, roomId, userId, resultKey })
          : repo.failAttempt({ attemptId, error: { code: "scan_failed", message: "x", retryable: true }, refund: false });
      const [a, b] = await Promise.allSettled([finish, repo.deleteRoom({ userId, roomId })]);
      expect(a.status, JSON.stringify(a)).toBe("fulfilled");
      expect(b.status, JSON.stringify(b)).toBe("fulfilled");
      expect((await t.call("GET", `/rooms/${roomId}`, { token: owner })).status).toBe(404);
    }
  });
});

describe("POST /rooms/{id}/fit and malformed paths", () => {
  it("fit is rate limited per user (FIT_RATE_LIMIT)", async () => {
    const t2 = await makeTestApp({ env: { FIT_RATE_LIMIT: "2" } });
    try {
      const id = (await importScan(t2.app.deps, { run: FIXTURE, email: "fitter@test.local" })).roomId;
      const tok = await t2.login("fitter@test.local");
      const fit = () => t2.call("POST", `/rooms/${id}/fit`, { token: tok, body: { width: 0.5, depth: 0.4, height: 0.5 } });
      expect((await fit()).status).toBe(200);
      expect((await fit()).status).toBe(200);
      const limited = await fit();
      expect(limited.status).toBe(429);
      expect(limited.body.error).toMatchObject({ code: "rate_limited", retryable: true });
      expect(Number(limited.headers["Retry-After"])).toBeGreaterThan(0);
      await t2.call("DELETE", `/rooms/${id}`, { token: tok });
    } finally {
      await t2.close();
    }
  });

  it("a path segment with broken percent-encoding is a 400 in the error shape, not a crash", async () => {
    const event = {
      resource: "/{proxy+}",
      path: "/shared/%E0%A4%A",
      httpMethod: "GET",
      headers: { origin: "http://localhost:5173" },
      queryStringParameters: null,
      pathParameters: null,
      body: null,
      isBase64Encoded: false,
      requestContext: { requestId: "r-malformed" },
    };
    const out = await t.app.handlers.rooms(event);
    expect(out.statusCode).toBe(400);
    expect(JSON.parse(out.body).error).toMatchObject({ code: "invalid_request", retryable: false });
    expect(out.headers["Access-Control-Allow-Origin"]).toBe("http://localhost:5173");
  });
});
