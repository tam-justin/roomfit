import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convertScanResult } from "@roomfit/schema";
import { loadFixture } from "@roomfit/schema/fixtures";
import { key, makeTestApp, ORIGIN, resetDb, sql, uploadedRoom, type TestApp } from "./helpers.js";

let t: TestApp;
let alice: string;
let bob: string;

beforeAll(async () => {
  await resetDb();
  t = await makeTestApp();
  alice = await t.login("alice@test.local");
  bob = await t.login("bob@test.local");
});
afterAll(() => t.close());

describe("auth, CORS and the error wrapper", () => {
  it("dev login issues a Cognito-shaped ID token; /me creates and returns the user", async () => {
    const r = await t.call("POST", "/auth/dev-login", { body: { email: "Admin@Test.local" } });
    expect(r.status).toBe(200);
    const [, payload] = (r.body.token as string).split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    expect(claims).toMatchObject({ email: "admin@test.local", token_use: "id", "cognito:groups": ["admin"] });
    expect(claims.exp - claims.iat).toBe(12 * 3600);
    const me = await t.call("GET", "/me", { token: r.body.token });
    expect(me.body).toMatchObject({ email: "admin@test.local", isAdmin: true, units: "ft" });
    expect((await t.call("POST", "/auth/dev-login", { body: { email: "nope" } })).status).toBe(400);
  });

  it("PUT /me/units stores the preference", async () => {
    expect((await t.call("PUT", "/me/units", { token: alice, body: { units: "cm" } })).body.units).toBe("cm");
    expect((await t.call("GET", "/me", { token: alice })).body.units).toBe("cm");
    expect((await t.call("PUT", "/me/units", { token: alice, body: { units: "yards" } })).status).toBe(400);
  });

  it("signed-out and bad tokens get 401 with the error shape and CORS headers", async () => {
    for (const token of [null, "garbage.token.here"]) {
      const r = await t.call("GET", "/rooms", { token });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: { code: "unauthorized", message: expect.any(String), retryable: false } });
      expect(r.headers["Access-Control-Allow-Origin"]).toBe(ORIGIN);
    }
  });

  it("preflight is unauthenticated; only the exact allowed origin gets CORS headers", async () => {
    const pre = await t.call("OPTIONS", "/rooms", {});
    expect(pre.status).toBe(204);
    expect(pre.headers["Access-Control-Allow-Origin"]).toBe(ORIGIN);
    expect(pre.headers["Access-Control-Allow-Headers"]).toContain("authorization");
    const evil = await t.call("GET", "/rooms", { token: alice, headers: { origin: "http://localhost:5173.evil.com" } });
    expect(evil.status).toBe(200);
    expect(evil.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("unknown routes 404, wrong methods 405, malformed JSON 400, oversized bodies 413", async () => {
    expect((await t.call("GET", "/nope", { token: alice })).status).toBe(404);
    expect((await t.call("PATCH", "/rooms", { token: alice })).status).toBe(405);
    const bad = await t.call("POST", "/rooms", { token: alice, raw: "{not json" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_json");
    const big = await t.call("POST", "/rooms", { token: alice, raw: JSON.stringify({ name: "x".repeat(1_100_000) }) });
    expect(big.status).toBe(413);
  });

  it("every request writes one JSON log line without tokens", async () => {
    const before = t.log.lines.length;
    await t.call("GET", "/rooms", { token: alice });
    const lines = t.log.lines.slice(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "request", route: "GET /rooms", status: 200, outcome: "ok", userId: expect.stringMatching(/^dev-/) });
    expect(typeof lines[0]!.durationMs).toBe("number");
    expect(JSON.stringify(t.log.lines)).not.toContain(alice);
  });
});

describe("POST /rooms (upload reservation)", () => {
  it("checks Turnstile and returns an uploading room with a pre-signed POST form", async () => {
    expect((await t.call("POST", "/rooms", { token: alice, body: { name: "A", idempotencyKey: key() } })).body.error.code).toBe("turnstile_required");
    const bad = await t.call("POST", "/rooms", { token: alice, body: { name: "A", idempotencyKey: key(), turnstileToken: "invalid" } });
    expect(bad.status).toBe(403);
    expect(bad.body.error.code).toBe("turnstile_failed");
    const r = await t.call("POST", "/rooms", { token: alice, body: { name: "Living room", idempotencyKey: key(), turnstileToken: "tok-1" } });
    expect(r.status).toBe(201);
    expect(r.body.room).toMatchObject({ name: "Living room", status: "uploading" });
    expect(r.body.upload.url).toContain("roomfit-test");
    expect(r.body.upload.fields.key).toBe(`rooms/${r.body.room.id}/video.mov`);
    expect(r.body.upload.maxBytes).toBe(1610612736); // = VIDEO_LIMITS.maxBytes in the web app (UploadPage.test.tsx)
    // Turnstile gets the gateway's source IP, never a client-supplied header.
    const spoofed = await t.call("POST", "/rooms", { token: alice, headers: { "cf-connecting-ip": "6.6.6.6" }, body: { name: "Spoof", idempotencyKey: key(), turnstileToken: "tok-ip" } });
    expect(spoofed.status).toBe(201);
    expect(t.turnstile.remoteIps.at(-1)).toBe("127.0.0.1");
    await t.call("DELETE", `/rooms/${spoofed.body.room.id}`, { token: alice });
    expect(Date.parse(r.body.upload.expiresAt) - Date.now()).toBeGreaterThan(1700_000);
    expect(Date.parse(r.body.upload.expiresAt) - Date.now()).toBeLessThanOrEqual(1800_000);
    const room = await t.call("GET", `/rooms/${r.body.room.id}`, { token: alice });
    expect(room.body.room.status).toBe("uploading");
    expect(room.body.upload.state).toBe("open");
    await t.call("DELETE", `/rooms/${r.body.room.id}`, { token: alice });
  });

  it("the form really uploads to storage, and storage enforces the size range", async () => {
    const r = await t.call("POST", "/rooms", { token: alice, body: { name: "Upload", idempotencyKey: key(), turnstileToken: "ok", contentType: "video/mp4" } });
    const { url, fields } = r.body.upload;
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v as string);
    form.set("file", new Blob([new Uint8Array(1234)], { type: "video/mp4" }), "clip.mp4");
    const up = await fetch(url, { method: "POST", body: form });
    expect(up.status).toBeLessThan(300);
    expect(fields.key).toBe(`rooms/${r.body.room.id}/video.mp4`);
    const head = await t.storage.head(fields.key);
    expect(head).toMatchObject({ size: 1234, contentType: "video/mp4" });
    // A form that allows at most 10 bytes refuses 20.
    const small = await t.storage.presignPost(`rooms/size-test-${key()}/video.mp4`, { contentType: "video/mp4", maxBytes: 10, expiresSeconds: 60 });
    const f2 = new FormData();
    for (const [k, v] of Object.entries(small.fields)) f2.set(k, v);
    f2.set("file", new Blob([new Uint8Array(20)], { type: "video/mp4" }), "clip.mp4");
    const tooBig = await fetch(small.url, { method: "POST", body: f2 });
    expect(tooBig.status).toBeGreaterThanOrEqual(400);
    expect(await t.storage.head(small.fields.key!)).toBeNull();
    await t.call("DELETE", `/rooms/${r.body.room.id}`, { token: alice });
  });

  it("is idempotent: same key + payload returns the same reservation; a different payload is a conflict", async () => {
    const k = key();
    const body = { name: "Twice", idempotencyKey: k, turnstileToken: "ok" };
    const [a, b] = await Promise.all([t.call("POST", "/rooms", { token: alice, body }), t.call("POST", "/rooms", { token: alice, body })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.room.id).toBe(b.body.room.id);
    expect(a.body.reservation.id).toBe(b.body.reservation.id);
    const c = await t.call("POST", "/rooms", { token: alice, body: { ...body, name: "Other" } });
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe("idempotency_conflict");
    expect((await t.call("GET", "/rooms", { token: alice })).body.rooms.filter((r: { name: string }) => r.name === "Twice")).toHaveLength(1);
    await t.call("DELETE", `/rooms/${a.body.room.id}`, { token: alice });
  });

  it("rejects videos over 1.5 GB and non-video types", async () => {
    const atLimit = await t.call("POST", "/rooms", { token: alice, body: { name: "At limit", idempotencyKey: key(), turnstileToken: "ok", sizeBytes: 1.5 * 1024 ** 3 } });
    expect(atLimit.status).toBe(201);
    await t.call("DELETE", `/rooms/${atLimit.body.room.id}`, { token: alice });
    const big = await t.call("POST", "/rooms", { token: alice, body: { name: "Big", idempotencyKey: key(), turnstileToken: "ok", sizeBytes: 1.5 * 1024 ** 3 + 1 } });
    expect(big.status).toBe(413);
    const txt = await t.call("POST", "/rooms", { token: alice, body: { name: "Txt", idempotencyKey: key(), turnstileToken: "ok", contentType: "text/plain" } });
    expect(txt.status).toBe(400);
  });

  it("refreshes an expired form only with a fresh Turnstile token", async () => {
    const k = key();
    const body = { name: "Refresh", idempotencyKey: k, turnstileToken: "ok" };
    const r = await t.call("POST", "/rooms", { token: alice, body });
    await sql(`UPDATE upload_reservations SET form_expires_at = now() - interval '1 minute' WHERE id = $1`, [r.body.reservation.id]);
    const noToken = await t.call("POST", "/rooms", { token: alice, body: { name: "Refresh", idempotencyKey: k } });
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe("turnstile_required");
    const calls = t.turnstile.calls.length;
    const fresh = await t.call("POST", "/rooms", { token: alice, body: { ...body, turnstileToken: "fresh" } });
    expect(fresh.status).toBe(200);
    expect(fresh.body.refreshed).toBe(true);
    expect(fresh.body.room.id).toBe(r.body.room.id);
    expect(fresh.body.upload).not.toBeNull();
    expect(t.turnstile.calls.slice(calls)).toEqual(["fresh"]);
    // Once the reservation itself has expired, no refresh.
    await sql(`UPDATE upload_reservations SET form_expires_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' WHERE id = $1`, [r.body.reservation.id]);
    expect((await t.call("POST", "/rooms", { token: alice, body: { ...body, turnstileToken: "again" } })).status).toBe(410);
    await t.call("DELETE", `/rooms/${r.body.room.id}`, { token: alice });
  });

  it("concurrent POST /rooms with the same key yields one room; other keys are not capped", async () => {
    const carol = await t.login("carol@test.local");
    const sameKey = key();
    const same = await Promise.all(
      Array.from({ length: 6 }, () => t.call("POST", "/rooms", { token: carol, body: { name: "Same", idempotencyKey: sameKey, turnstileToken: "ok" } })),
    );
    expect(same.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(new Set(same.map((r) => r.body.room.id)).size).toBe(1);
    expect((await t.call("GET", "/rooms", { token: carol })).body.rooms).toHaveLength(1);
    const more = await Promise.all(
      Array.from({ length: 6 }, (_, i) => t.call("POST", "/rooms", { token: carol, body: { name: `R${i}`, idempotencyKey: key(), turnstileToken: "ok" } })),
    );
    expect(more.every((r) => r.status === 201)).toBe(true);
    const list = await t.call("GET", "/rooms", { token: carol });
    expect(list.body.rooms).toHaveLength(7);
    expect(list.body.limit).toBeUndefined();
  });

  it("the sweeper deletes the uploading room of an expired reservation (frees the slot) and its storage folder", async () => {
    const { roomId, videoKey, reservationId } = await uploadedRoom(t, alice, { name: "Abandoned" });
    await t.storage.put(`rooms/${roomId}/other.txt`, "x", "text/plain");
    await sql(`UPDATE upload_reservations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [reservationId]);
    // Scan start on an expired (not yet swept) reservation is refused.
    const late = await t.call("POST", `/rooms/${roomId}/scan`, { token: alice, body: { idempotencyKey: key() } });
    expect(late.status).toBe(410);
    expect(late.body.error.code).toBe("upload_expired");
    const out = await t.app.sweep({});
    expect(out.expired).toBeGreaterThanOrEqual(1);
    expect((await t.call("GET", `/rooms/${roomId}`, { token: alice })).status).toBe(404);
    expect(await t.storage.head(videoKey)).toBeNull();
    expect(await t.storage.head(`rooms/${roomId}/other.txt`)).toBeNull();
  });
});

describe("ownership", () => {
  it("another user's room is 404 on every route; malformed ids are 404", async () => {
    const { roomId } = await uploadedRoom(t, alice, { name: "Private" });
    const conv = convertScanResult(loadFixture("rect-bedroom"));
    if (!conv.ok) throw new Error(conv.reason);
    const validLayout = conv.room;
    const routes: [string, string, unknown?][] = [
      ["GET", `/rooms/${roomId}`],
      ["DELETE", `/rooms/${roomId}`],
      ["POST", `/rooms/${roomId}/scan`, { idempotencyKey: key() }],
      ["PUT", `/rooms/${roomId}/layout`, { baseVersion: 1, layout: validLayout }],
      ["GET", `/rooms/${roomId}/versions`],
      ["POST", `/rooms/${roomId}/undo`, { baseVersion: 1 }],
      ["POST", `/rooms/${roomId}/fit`, { width: 1, depth: 1, height: 1 }],
      ["POST", `/rooms/${roomId}/share`],
      ["DELETE", `/rooms/${roomId}/share`],
      ["GET", `/rooms/${roomId}/chat`],
      ["POST", `/rooms/${roomId}/chat`, { message: "hi" }],
      ["GET", `/rooms/${roomId}/chat/1`],
      ["POST", `/rooms/${roomId}/product`, { url: "https://www.ikea.com/x" }],
    ];
    for (const [m, p, body] of routes) {
      const r = await t.call(m, p, { token: bob, body });
      expect(r.status, `${m} ${p}`).toBe(404);
    }
    expect((await t.call("GET", `/rooms/${roomId}`, { token: alice })).status).toBe(200);
    expect((await t.call("GET", `/rooms/not-a-uuid`, { token: alice })).status).toBe(404);
    expect((await t.call("GET", "/rooms", { token: bob })).body.rooms).toEqual([]);
  });
});
