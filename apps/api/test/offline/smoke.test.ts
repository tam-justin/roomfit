import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createLambdaRepository, defaultInvoke, type DbInvoke } from "@roomfit/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { importScan } from "../../src/importScan.js";
import { ROUTES } from "../../src/routes.js";
import { resetDb, testConfig } from "../helpers.js";
import { OFFLINE_LAMBDA_PORT, OFFLINE_PORT } from "../offlineSetup.js";

/**
 * `npm run offline:check`: a smoke suite over HTTP against serverless-offline (serverless.yml, stage `local`),
 * started by offlineSetup.ts on its own port against the test database and bucket, with no scan worker and no AI.
 * It checks what the deploy file decides: routes, the authorizer, handler wiring and settings, and that the
 * in-process workflow and job runner work inside serverless-offline's Lambda workers. Everything that needs a stub
 * or fake (scan results, AI replies, failure drills) is covered only by the in-process suite (`npm test`).
 */
const BASE = `http://127.0.0.1:${OFFLINE_PORT}`;
const ORIGIN = "http://localhost:5173";
const FIXTURE = fileURLToPath(new URL("../../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));

interface Res {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Headers;
}

async function api(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { origin: ORIGIN, ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await r.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: r.status, body, headers: r.headers };
}

async function login(email: string): Promise<string> {
  const r = await api("POST", "/auth/dev-login", { body: { email } });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

async function until<T>(fn: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const OWNER = "smoke-owner@test.local";
let owner: string;
let other: string;
/** A ready room (version 1 from the fixture scan), seeded through the same import path as `npm run import-scan`. */
let readyRoom: string;

beforeAll(async () => {
  await resetDb();
  const seed = createApp(testConfig());
  try {
    readyRoom = (await importScan(seed.deps, { run: FIXTURE, email: OWNER, name: "Smoke room" })).roomId;
  } finally {
    await seed.close();
  }
  owner = await login(OWNER);
  other = await login("smoke-other@test.local");
});
afterAll(async () => {
  await resetDb();
});

describe("serverless-offline smoke", () => {
  it("the outside-VPC database path: ping goes to dbProbe and other ops to db, over the real Lambda invoke API", async () => {
    // serverless-offline serves the Lambda Invoke API on its lambda port; function names are service-stage-function.
    const real = defaultInvoke(10_000, `http://127.0.0.1:${OFFLINE_LAMBDA_PORT}`);
    const called: string[] = [];
    const invoke: DbInvoke = (fn, payload, opts) => {
      called.push(fn);
      return real(fn, payload, opts);
    };
    const repo = createLambdaRepository({ functionName: "roomfit-local-db", probeFunctionName: "roomfit-local-dbProbe", invoke });
    expect(await repo.ping({ timeoutMs: 10_000 })).toBe(true);
    expect(await repo.getUser({ userId: "nobody-offline" })).toBeNull();
    expect(called).toEqual(["roomfit-local-dbProbe", "roomfit-local-db"]);
    // The probe refuses every other op (a plain error, not "database unavailable").
    const probeOnly = createLambdaRepository({ functionName: "roomfit-local-dbProbe", invoke: real });
    await expect(probeOnly.getUser({ userId: "nobody-offline" })).rejects.toThrow(/db.getUser failed/);
  });

  it("GET /health is public; GET /status sees the database and storage, and no scan worker or AI", async () => {
    expect((await api("GET", "/health")).status).toBe(200);
    const s = await api("GET", "/status");
    expect(s.status).toBe(200);
    expect(s.body.checks).toMatchObject({ database: true, storage: true, scanWorker: { configured: false }, ai: { configured: false } });
  });

  it("every ROUTES row reaches its handler (no route missing from serverless.yml)", async () => {
    const missing: string[] = [];
    for (const r of ROUTES) {
      const path = r.resource.replace("{id}", randomUUID()).replace("{version}", "1").replace("{turnId}", "1").replace("{lookupId}", randomUUID()).replace("{code}", "nope");
      const res = await api(r.method, path, { token: owner, body: r.method === "GET" || r.method === "DELETE" ? undefined : {} });
      // Every app response carries x-request-id; serverless-offline's own 404 for an unknown route doesn't.
      if (!res.headers.get("x-request-id")) missing.push(`${r.method} ${r.resource} → ${res.status}`);
    }
    expect(missing).toEqual([]);
  });

  it("the authorizer refuses a missing or forged token before the handler, and passes a valid one's claims", async () => {
    expect((await api("GET", "/me")).status).toBe(401);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const forged = `${b64({ alg: "HS256" })}.${b64({ sub: "dev-forged", email: "x@x", token_use: "id", "cognito:groups": ["admin"] })}.bad`;
    expect((await api("GET", "/me", { token: forged })).status).toBe(401);
    const me = await api("GET", "/me", { token: owner });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: OWNER, isAdmin: false });
  });

  it("CORS: handler replies and preflight carry the exact allowed origin", async () => {
    const r = await api("GET", "/rooms", { token: owner });
    expect(r.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const pre = await fetch(`${BASE}/rooms`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "POST" } });
    expect(pre.status).toBeLessThan(300);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
  });

  it("POST /rooms gives a pre-signed form the browser can upload to; the room is listed and readable by its owner only", async () => {
    const r = await api("POST", "/rooms", {
      token: owner,
      body: { name: "Upload", idempotencyKey: `k_${randomUUID().replace(/-/g, "")}`, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX", contentType: "video/quicktime" },
    });
    expect(r.status).toBe(201);
    const form = new FormData();
    for (const [k, v] of Object.entries(r.body.upload.fields as Record<string, string>)) form.append(k, v);
    form.append("file", new Blob(["fake video bytes"], { type: "video/quicktime" }), "v.mov");
    expect((await fetch(r.body.upload.url, { method: "POST", body: form })).status).toBe(204);

    const id = r.body.room.id as string;
    const list = await api("GET", "/rooms", { token: owner });
    expect(list.body.rooms.map((x: { id: string }) => x.id)).toContain(id);
    expect((await api("GET", `/rooms/${id}`, { token: owner })).status).toBe(200);
    expect((await api("GET", `/rooms/${id}`, { token: other })).status).toBe(404);

    // The scan runs in the in-process workflow inside the startScan worker; with no worker it fails cleanly.
    const scan = await api("POST", `/rooms/${id}/scan`, { token: owner, body: { idempotencyKey: `k_${randomUUID().replace(/-/g, "")}` } });
    expect(scan.status).toBe(202);
    const after = await until(
      () => api("GET", `/rooms/${id}`, { token: owner }),
      (x) => x.body.room.status === "failed",
    );
    expect(after.body.room.status).toBe("failed");
    expect(after.body.scan.attempt.error.code).toBe("worker_not_configured");
  });

  it("saves a layout version; a stale baseVersion gets 409 with the current layout; versions list both", async () => {
    const room = await api("GET", `/rooms/${readyRoom}`, { token: owner });
    expect(room.body.version).toBe(1);
    const layout = room.body.layout;
    const moved = { ...layout, items: layout.items.map((it: { center: [number, number] }, i: number) => (i === 0 ? { ...it, center: [it.center[0] + 0.1, it.center[1]] } : it)) };
    const saved = await api("PUT", `/rooms/${readyRoom}/layout`, { token: owner, body: { baseVersion: 1, layout: moved } });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(2);
    const stale = await api("PUT", `/rooms/${readyRoom}/layout`, { token: owner, body: { baseVersion: 1, layout } });
    expect(stale.status).toBe(409);
    const versions = await api("GET", `/rooms/${readyRoom}/versions`, { token: owner });
    expect(versions.body.versions.map((v: { version: number; source: string }) => [v.version, v.source])).toEqual([
      [2, "user"],
      [1, "scan"],
    ]);
  });

  it("chat returns 202 with a running turn; the in-process job finishes it (no AI here)", async () => {
    const r = await api("POST", `/rooms/${readyRoom}/chat`, { token: owner, body: { message: "move the bed to the window" } });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ turnId: expect.any(Number), state: "running" });
    const turn = await until(
      () => api("GET", `/rooms/${readyRoom}/chat/${r.body.turnId}`, { token: owner }),
      (x) => x.body?.state !== "running",
    );
    expect(turn.status).toBe(200);
    expect(turn.body.state).not.toBe("running");
  });

  it("a product link returns 202 with a running lookup; the in-process job finishes it", async () => {
    const r = await api("POST", `/rooms/${readyRoom}/product`, { token: owner, body: { url: "https://www.ikea.com/us/en/p/lack-side-table-white-30449908/" } });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ lookupId: expect.any(String), state: "running" });
    const lookup = await until(
      () => api("GET", `/rooms/${readyRoom}/product/${r.body.lookupId}`, { token: owner }),
      (x) => x.body?.state !== "running",
    );
    expect(lookup.status).toBe(200);
    expect(lookup.body.state).not.toBe("running");
  });

  it("a share link is readable without sign-in (no-store) until it is turned off", async () => {
    const on = await api("POST", `/rooms/${readyRoom}/share`, { token: owner });
    expect(on.status).toBe(200);
    const view = await api("GET", `/shared/${on.body.shareCode}`);
    expect(view.status).toBe(200);
    expect(view.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(view.body).sort()).toEqual(["name", "room"]);
    expect((await api("DELETE", `/rooms/${readyRoom}/share`, { token: owner })).status).toBeLessThan(300);
    expect((await api("GET", `/shared/${on.body.shareCode}`)).status).toBe(404);
  });
});
