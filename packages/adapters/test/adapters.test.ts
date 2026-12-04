import { describe, expect, it, vi } from "vitest";
import {
  createCloudflareTurnstile,
  createDevAuth,
  createLogger,
  createModalLocalWorker,
  createRuntime,
  createStorageFailureSwitches,
  createLocalWorkflow,
  DEFAULT_DEV_AUTH_SECRET,
  devAuthSecretProblem,
  devUserId,
  envSource,
  identityFromClaims,
  loadConfig,
  loadConfigAsync,
  noPageFetch,
  type AsyncConfigSource,
  parseGroups,
  redact,
  retryDelaysSeconds,
  RETRY_POLICY,
  WorkerError,
  type ScanState,
  type Storage,
  type WorkflowSteps,
} from "../src/index.js";
import { createMemoryLogger } from "../src/log.js";

function memoryStorage(): Storage {
  const files = new Map<string, string>();
  const no = () => Promise.reject(new Error("not in memory storage"));
  return {
    bucket: "mem",
    ensureBucket: async () => {},
    presignPost: no,
    presignGet: no,
    presignPut: no,
    put: async (k, b) => void files.set(k, typeof b === "string" ? b : Buffer.from(b).toString()),
    getText: async (k) => files.get(k) ?? null,
    download: no,
    head: async (k) => (files.has(k) ? { size: files.get(k)!.length, contentType: undefined, etag: undefined, lastModified: undefined } : null),
    delete: async (k) => void files.delete(k),
    deletePrefix: async () => 0,
    ping: async () => true,
  };
}

describe("config", () => {
  it("reads env with defaults; empty strings count as unset", () => {
    const c = loadConfig({ MODAL_SCAN_URL: "", ADMIN_EMAILS: "A@x.io, b@y.io", WEB_ORIGIN: "http://a,http://b", MODAL_BIN: "~/m" });
    expect(c.modal.url).toBeUndefined();
    expect(c.adminEmails).toEqual(["a@x.io", "b@y.io"]);
    expect(c.webOrigins).toEqual(["http://a", "http://b"]);
    expect(c.modal.bin).not.toContain("~");
    expect(c.limits).toMatchObject({ userDailyScans: 3, adminDailyScans: 10, globalDailyScans: 30, maxItems: 60, fitPerWindow: 60 });
    expect(c.productHostAllowlist).toEqual(["www.ikea.com", "www.amazon.com"]);
  });

  it("loadConfigAsync awaits the source's I/O once (Secrets Manager at cold start) and builds the same Config", async () => {
    let loads = 0;
    const secrets: AsyncConfigSource = {
      async load() {
        loads++;
        await new Promise((r) => setTimeout(r, 5));
        const env = envSource({ DATABASE_URL: "postgres://from-env/db", MODAL_SCAN_KEY: "" });
        const secret: Record<string, string> = { MODAL_SCAN_KEY: "from-secret" };
        return { get: (n) => secret[n] ?? env.get(n) };
      },
    };
    const c = await loadConfigAsync(secrets);
    expect(loads).toBe(1);
    expect(c.modal.key).toBe("from-secret");
    expect(c.databaseUrl).toBe("postgres://from-env/db");
    expect(await loadConfigAsync(envSource({ API_PORT: "9999" }))).toEqual(loadConfig({ API_PORT: "9999" }));
  });

  it("RUNTIME=aws refuses Turnstile test secrets, a missing secret and a localhost hostname (outside the VPC)", () => {
    const ok = { RUNTIME: "aws", PLACEMENT: "outside", DB_FUNCTION_NAME: "roomfit-prod-db", DB_PROBE_FUNCTION_NAME: "roomfit-prod-dbProbe", TURNSTILE_SECRET: "0x4AAAAAAA-real", TURNSTILE_EXPECTED_HOSTNAME: "roomfit.app" };
    expect(loadConfig(ok).runtime).toBe("aws");
    expect(() => loadConfig({ ...ok, TURNSTILE_SECRET: "" })).toThrow(/TURNSTILE_SECRET/);
    expect(() => loadConfig({ ...ok, TURNSTILE_SECRET: "2x0000000000000000000000000000000AA" })).toThrow(/TURNSTILE_SECRET/);
    expect(() => loadConfig({ ...ok, TURNSTILE_EXPECTED_HOSTNAME: "" })).toThrow(/TURNSTILE_EXPECTED_HOSTNAME/);
    expect(() => loadConfig({ ...ok, TURNSTILE_EXPECTED_HOSTNAME: "localhost" })).toThrow(/TURNSTILE_EXPECTED_HOSTNAME/);
    // Local keeps the always-pass test secret.
    expect(loadConfig({}).turnstile.secret).toBe("1x0000000000000000000000000000000AA");
  });

  it("RUNTIME=aws needs an explicit PLACEMENT that matches the database settings", () => {
    const vpc = { RUNTIME: "aws", PLACEMENT: "vpc", DATABASE_URL: "postgres://roomfit_app@db.internal:5432/roomfit?auth=secret&secret=roomfit/db-app" };
    const outside = { RUNTIME: "aws", PLACEMENT: "outside", DB_FUNCTION_NAME: "roomfit-prod-db", DB_PROBE_FUNCTION_NAME: "roomfit-prod-dbProbe", TURNSTILE_SECRET: "0x4AAAAAAA-real", TURNSTILE_EXPECTED_HOSTNAME: "roomfit.app" };
    // Inside the VPC: no Turnstile secret needed (it never checks tokens).
    expect(loadConfig(vpc).aws.placement).toBe("vpc");
    expect(loadConfig(outside).aws).toMatchObject({ placement: "outside", dbFunctionName: "roomfit-prod-db", dbProbeFunctionName: "roomfit-prod-dbProbe" });
    expect(loadConfig(outside).databaseUrl).toBe(""); // no localhost default on AWS
    expect(() => loadConfig({ ...vpc, PLACEMENT: "" })).toThrow(/PLACEMENT must be vpc or outside/);
    expect(() => loadConfig({ ...vpc, PLACEMENT: "inside" })).toThrow(/PLACEMENT must be vpc or outside/);
    expect(() => loadConfig({ ...vpc, DATABASE_URL: "" })).toThrow(/PLACEMENT=vpc needs DATABASE_URL/);
    expect(() => loadConfig({ ...outside, DB_FUNCTION_NAME: "" })).toThrow(/needs DB_FUNCTION_NAME/);
    expect(() => loadConfig({ ...outside, DB_PROBE_FUNCTION_NAME: "" })).toThrow(/needs DB_PROBE_FUNCTION_NAME/);
    expect(() => loadConfig({ ...outside, DATABASE_URL: "postgres://x@h/db" })).toThrow(/must not have DATABASE_URL/);
  });
});

describe("auth", () => {
  const SECRET = "unit-test-secret-0123456789abcdef-xyz";

  it("refuses the documented placeholder and secrets under 32 bytes", () => {
    expect(devAuthSecretProblem(DEFAULT_DEV_AUTH_SECRET)).toMatch(/placeholder/);
    expect(devAuthSecretProblem("x".repeat(31))).toMatch(/32 bytes/);
    expect(devAuthSecretProblem("x".repeat(32))).toBeNull();
    expect(() => createDevAuth({ secret: "short", adminEmails: [] })).toThrow(/openssl rand/);
    expect(() => createDevAuth({ secret: DEFAULT_DEV_AUTH_SECRET, adminEmails: [] })).toThrow();
  });

  it("devAuth exists only for RUNTIME=local", () => {
    const local = createRuntime(loadConfig({ DEV_AUTH_SECRET: SECRET }), { storage: memoryStorage(), repo: {} as never });
    expect(local.devAuth).not.toBeNull();
    expect(() => createRuntime(loadConfig({ DEV_AUTH_SECRET: "short" }), { storage: memoryStorage(), repo: {} as never })).toThrow(/DEV_AUTH_SECRET/);
  });

  it("PRODUCT_PAGE_FETCH: unset or on → the real fetcher (IKEA only), off → the no-op one; VERTEX_PROJECT doesn't matter; other values throw", async () => {
    const rt = (env: Record<string, string>) => createRuntime(loadConfig({ DEV_AUTH_SECRET: SECRET, ...env }), { storage: memoryStorage(), repo: {} as never });
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      requested.push(String(url));
      throw new TypeError("no network in tests");
    });
    try {
      for (const env of [{}, { PRODUCT_PAGE_FETCH: "on" }, { VERTEX_PROJECT: "" }, { PRODUCT_PAGE_FETCH: "" }] as Record<string, string>[]) {
        const r = rt(env);
        expect(r.fetchPage, JSON.stringify(env)).not.toBe(noPageFetch);
        expect(r.pageFetchConfigured).toBe(true);
      }
      const real = rt({ PRODUCT_HOST_ALLOWLIST: "www.ikea.com,www.amazon.com,www.wayfair.com" }).fetchPage;
      expect(await real("https://www.amazon.com/dp/B004G7PK9O", { timeoutMs: 100 })).toBeNull();
      expect(await real("https://www.wayfair.com/x", { timeoutMs: 100 })).toBeNull();
      expect(requested).toEqual([]);
      expect(await real("https://www.ikea.com/us/en/p/x-1/", { timeoutMs: 100 })).toBeNull();
      expect(requested).toEqual(["https://www.ikea.com/us/en/p/x-1/"]);

      for (const env of [{ PRODUCT_PAGE_FETCH: "off" }, { PRODUCT_PAGE_FETCH: "off", VERTEX_PROJECT: "p" }] as Record<string, string>[]) {
        const r = rt(env);
        expect(r.fetchPage).toBe(noPageFetch);
        expect(r.pageFetchConfigured).toBe(false);
      }
      expect(rt({ VERTEX_PROJECT: "p", PRODUCT_PAGE_FETCH: "on" }).fetchPage).not.toBe(noPageFetch);
      const stub = async () => null;
      expect(createRuntime(loadConfig({ DEV_AUTH_SECRET: SECRET }), { storage: memoryStorage(), repo: {} as never, fetchPage: stub })).toMatchObject({ fetchPage: stub, pageFetchConfigured: false });
      for (const bad of ["true", "yes", "OFF", "0"]) expect(() => loadConfig({ PRODUCT_PAGE_FETCH: bad }), bad).toThrow(/PRODUCT_PAGE_FETCH/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("issues and verifies Cognito-shaped dev tokens; admin group from ADMIN_EMAILS", async () => {
    const auth = createDevAuth({ secret: SECRET, adminEmails: ["boss@x.io"] });
    const { token, identity } = await auth.issueToken("Boss@X.io");
    expect(identity).toMatchObject({ userId: devUserId("boss@x.io"), isAdmin: true });
    const claims = await auth.verifyToken(token);
    expect(identityFromClaims(claims)).toEqual({ userId: identity.userId, email: "boss@x.io", groups: ["admin"], isAdmin: true });
    expect(await auth.verifyToken(token + "x")).toBeNull();
    expect(await createDevAuth({ secret: `${SECRET}-other`, adminEmails: [] }).verifyToken(token)).toBeNull();
  });

  it("parses API Gateway's stringified groups and rejects access tokens", () => {
    expect(parseGroups("[admin users]")).toEqual(["admin", "users"]);
    expect(parseGroups("admin")).toEqual(["admin"]);
    expect(identityFromClaims({ sub: "u1", token_use: "access" })).toBeNull();
    expect(identityFromClaims({ sub: "u1", "cognito:groups": "admin" })?.isAdmin).toBe(true);
  });
});

describe("log redaction", () => {
  it("never writes tokens, signed URLs or images", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l));
    log.info("x", {
      authorization: "Bearer abc",
      url: "https://s3/x",
      nested: { link: "https://s3/x?X-Amz-Signature=abc", jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", img: "data:image/png;base64,AAA" },
      ok: "fine",
    });
    expect(lines[0]).not.toMatch(/abc|eyJhbGci|data:image|s3\/x/);
    expect(lines[0]).toContain("fine");
    expect(redact({ password: "p" })).toEqual({ password: "[redacted]" });
  });
});

describe("failure switches", () => {
  it("match by name, scope and target; expire; cache for the configured time", async () => {
    let now = 1_000_000;
    const storage = memoryStorage();
    const sw = createStorageFailureSwitches(storage, { cacheMs: 10_000, now: () => now });
    await sw.set({ name: "database", scope: "user:u1", ttlSeconds: 60 });
    await sw.set({ name: "lambda_error", scope: "attempt:a1", target: "scan-check", ttlSeconds: 60 });
    expect(await sw.isOn("database", { userId: "u1" })).toBe(true);
    expect(await sw.isOn("database", { userId: "u2" })).toBe(false);
    expect(await sw.isOn("lambda_error", { attemptId: "a1", target: "scan-check" })).toBe(true);
    expect(await sw.isOn("lambda_error", { attemptId: "a1", target: "scan-save" })).toBe(false);
    expect(await sw.isOn("lambda_error", { attemptId: "a1" })).toBe(false);
    // Another process (sharing storage) sees changes only after its 10 s cache.
    const other = createStorageFailureSwitches(storage, { cacheMs: 10_000, now: () => now });
    expect(await other.isOn("database", { userId: "u1" })).toBe(true);
    await sw.clear("database", "user:u1");
    expect(await other.isOn("database", { userId: "u1" })).toBe(true);
    now += 10_001;
    expect(await other.isOn("database", { userId: "u1" })).toBe(false);
    now += 60_000;
    expect(await sw.list()).toEqual([]);
  });
});

describe("turnstile", () => {
  const reply = (body: object) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  it("checks success, hostname and action for real secrets", async () => {
    const mk = (body: object) => createCloudflareTurnstile({ secret: "real-secret", expectedHostname: "roomfit.app", action: "upload", fetch: reply(body) });
    expect(await mk({ success: true, hostname: "roomfit.app", action: "upload" }).verify("t")).toEqual({ ok: true });
    expect((await mk({ success: true, hostname: "evil.com", action: "upload" }).verify("t")).reason).toBe("wrong_hostname");
    expect((await mk({ success: true, hostname: "roomfit.app", action: "login" }).verify("t")).reason).toBe("wrong_action");
    expect((await mk({ success: false }).verify("t")).reason).toBe("invalid_token");
    expect((await mk({ success: true }).verify("")).reason).toBe("missing_token");
    const down = createCloudflareTurnstile({ secret: "s", expectedHostname: "h", action: "a", fetch: (async () => { throw new Error("net"); }) as unknown as typeof fetch });
    expect((await down.verify("t")).reason).toBe("unavailable");
  });
  it("Cloudflare's test secret skips hostname/action (its replies say example.com)", async () => {
    const v = createCloudflareTurnstile({ secret: "1x0000000000000000000000000000000AA", expectedHostname: "localhost", action: "upload", fetch: reply({ success: true, hostname: "example.com", action: "" }) });
    expect(await v.verify("XXXX.DUMMY.TOKEN.XXXX")).toEqual({ ok: true });
  });
});

describe("modal-local worker", () => {
  it("is a clear non-retryable error when MODAL_SCAN_URL/KEY are unset", async () => {
    const w = createModalLocalWorker({ url: undefined, key: undefined, bin: "modal", volume: "v", storage: memoryStorage() });
    expect(w.configured()).toBe(false);
    const e = await w.start({ attemptId: "a1", videoKey: "k" }).catch((x) => x);
    expect(e).toBeInstanceOf(WorkerError);
    expect(e).toMatchObject({ code: "worker_not_configured", retryable: false });
    // User-facing: no env var names.
    expect(e.message).toBe("The scan service isn't connected on this computer yet.");
    expect(await w.probe()).toBe(false);
  });

  const unknownJob = (calls: string[] = [], startReply?: Response) =>
    (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      if (url.endsWith("/start") && startReply) return startReply;
      return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
    }) as unknown as typeof fetch;

  it("only a real missing video is final (video_missing); other storage errors are retryable", async () => {
    const storageThrowing = (err: unknown): Storage => ({ ...memoryStorage(), download: () => Promise.reject(err) });
    const mk = (err: unknown) => createModalLocalWorker({ url: "https://m", key: "k", bin: "modal", volume: "v", storage: storageThrowing(err), fetch: unknownJob() });
    const missing = await mk(Object.assign(new Error("gone"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } })).start({ attemptId: "a1", videoKey: "k.mov" }).catch((x) => x);
    expect(missing).toMatchObject({ code: "video_missing", retryable: false });
    const outage = await mk(Object.assign(new Error("socket hang up"), { name: "TimeoutError" })).start({ attemptId: "a1", videoKey: "k.mov" }).catch((x) => x);
    expect(outage).toMatchObject({ code: "worker_transfer_failed", retryable: true });
  });

  it("never passes Modal's raw 400 text to the user", async () => {
    const storage: Storage = { ...memoryStorage(), download: async () => {} };
    const w = createModalLocalWorker({
      url: "https://m",
      key: "k",
      bin: "true", // the volume upload is a no-op
      volume: "v",
      storage,
      fetch: unknownJob([], new Response(JSON.stringify({ error: { message: "video_path must be a file inside /inputs/a1/." } }), { status: 400 })),
    });
    const e = await w.start({ attemptId: "a1", videoKey: "k.mov" }).catch((x) => x);
    expect(e).toMatchObject({ code: "worker_bad_request", retryable: false });
    expect(e.message).not.toMatch(/video_path|inputs/);
  });

  it("cancel posts /cancel for the job; unknown jobs are fine; cancelled status reads as an error", async () => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      if (init.body) bodies.push(JSON.parse(String(init.body)));
      if (url.endsWith("/cancel")) return new Response(JSON.stringify({ job_id: "a1", state: "cancelled" }), { status: calls.length === 1 ? 200 : 404 });
      return new Response(JSON.stringify({ job_id: "a1", state: "cancelled", step: "walls", done: false, error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const w = createModalLocalWorker({ url: "https://m", key: "k", bin: "modal", volume: "v", storage: memoryStorage(), fetch: fetchFake });
    await w.cancel({ attemptId: "a1" });
    await w.cancel({ attemptId: "a1" }); // 404: nothing to cancel
    expect(calls).toEqual(["POST https://m/cancel", "POST https://m/cancel"]);
    expect(bodies[0]).toEqual({ job_id: "a1" });
    expect(await w.status({ attemptId: "a1" })).toMatchObject({ state: "error", error: { code: "cancelled" } });
  });

  it("start returns an existing job without uploading again (lost start receipt)", async () => {
    const calls: string[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer k");
      return new Response(JSON.stringify({ job_id: "a1", state: "running", step: "walls", done: false, error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const w = createModalLocalWorker({ url: "https://m.example", key: "k", bin: "/nonexistent/modal", volume: "v", storage: memoryStorage(), fetch: fetchFake });
    const s = await w.start({ attemptId: "a1", videoKey: "rooms/r/video.mov" });
    expect(s).toMatchObject({ state: "running", step: "walls" });
    expect(calls).toEqual(["GET https://m.example/status?job_id=a1"]);
  });

  it("maps worker errors and unknown jobs", async () => {
    const mk = (status: number, body: object) =>
      createModalLocalWorker({ url: "https://m", key: "k", bin: "modal", volume: "v", storage: memoryStorage(), fetch: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch });
    expect((await mk(404, {}).status({ attemptId: "x" })).state).toBe("unknown");
    expect(await mk(200, { state: "error", step: "frames", error: { code: "invalid_video", message: "too short", retryable: false } }).status({ attemptId: "x" })).toMatchObject({
      state: "error",
      error: { code: "invalid_video" },
    });
    await expect(mk(502, {}).status({ attemptId: "x" })).rejects.toMatchObject({ retryable: true });
    await expect(mk(401, {}).status({ attemptId: "x" })).rejects.toMatchObject({ code: "worker_auth", retryable: false });
  });
});

describe("local workflow runner", () => {
  const state: ScanState = { attemptId: "a1", roomId: "r1", userId: "u1", resultKey: "k" };

  it("exports the Step Functions retry data (2/8/32 s; save ≤ 5 min)", () => {
    expect(retryDelaysSeconds(RETRY_POLICY.task)).toEqual([2, 8, 32]);
    const save = retryDelaysSeconds(RETRY_POLICY.save);
    expect(save.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
    expect(Math.max(...save)).toBeLessThanOrEqual(RETRY_POLICY.save.maxDelaySeconds);
    expect(RETRY_POLICY.pollIntervalSeconds).toBe(20);
  });

  it("start → check (poll) → save, retrying transient errors with the policy waits", async () => {
    const trace: string[] = [];
    let checks = 0;
    let startFails = 2;
    const steps: WorkflowSteps = {
      scanStart: async () => {
        trace.push("start");
        if (startFails-- > 0) throw new Error("transient");
        return { next: "check" };
      },
      scanCheck: async () => {
        trace.push("check");
        return ++checks < 3 ? { next: "wait", step: "walls" } : { next: "save" };
      },
      scanSave: async () => {
        trace.push("save");
        return { next: "done" };
      },
      scanFail: async () => {
        trace.push("fail");
        return { next: "done" };
      },
      scanCancel: async () => ({ next: "done" }),
      reconcile: async () => ({ attempts: [] }),
    };
    const log = createMemoryLogger();
    const wf = createLocalWorkflow({ steps, log, timing: { msPerSecond: 1 } });
    const t0 = Date.now();
    await wf.start(state);
    await wf.start(state); // idempotent
    await wf.wait("a1");
    expect(trace).toEqual(["start", "start", "start", "check", "check", "check", "save"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 + 8 + 3 * 20 - 5);
    expect(log.lines.filter((l) => l.msg === "workflow step retry")).toHaveLength(2);
  });

  it("exhausted retries call scan-fail with the last step; a returned fail is immediate", async () => {
    const failed: unknown[] = [];
    const base: WorkflowSteps = {
      scanStart: async () => ({ next: "check" }),
      scanCheck: async () => {
        throw Object.assign(new Error("Stub worker status unavailable"), { code: "worker_unavailable" });
      },
      scanSave: async () => ({ next: "done" }),
      scanFail: async (i) => {
        failed.push(i.error);
        return { next: "done" };
      },
      scanCancel: async () => ({ next: "done" }),
      reconcile: async () => ({ attempts: [{ ...state, phase: "check" }] }),
    };
    const wf = createLocalWorkflow({ steps: base, log: createMemoryLogger(), timing: { msPerSecond: 1 } });
    expect(await wf.boot()).toBe(1);
    await wf.wait("a1");
    expect(failed).toEqual([{ code: "worker_unavailable", message: "Stub worker status unavailable", retryable: true, step: "frames" }]);

    const wf2 = createLocalWorkflow({
      steps: { ...base, scanStart: async () => ({ next: "fail", error: { code: "worker_not_configured", message: "set it up", retryable: true } }) },
      log: createMemoryLogger(),
      timing: { msPerSecond: 1 },
    });
    await wf2.start({ ...state, attemptId: "a2" });
    await wf2.wait("a2");
    expect(failed[1]).toMatchObject({ code: "worker_not_configured" });
  });

  it("stop() exits sleeping executions without failing them", async () => {
    let failed = false;
    const wf = createLocalWorkflow({
      steps: {
        scanStart: async () => ({ next: "check" }),
        scanCheck: async () => ({ next: "wait" }),
        scanSave: async () => ({ next: "done" }),
        scanFail: async () => {
          failed = true;
          return { next: "done" };
        },
        scanCancel: async () => ({ next: "done" }),
        reconcile: async () => ({ attempts: [] }),
      },
      log: createMemoryLogger(),
      timing: { msPerSecond: 1000 },
    });
    await wf.start(state);
    wf.stop();
    await wf.wait("a1");
    expect(failed).toBe(false);
  });

  it("the polling deadline counts from the attempt's createdAt (survives restarts) and cancels the job first", async () => {
    const trace: string[] = [];
    const failed: unknown[] = [];
    const steps: WorkflowSteps = {
      scanStart: async () => ({ next: "check" }),
      scanCheck: async () => {
        trace.push("check");
        return { next: "wait", step: "walls" };
      },
      scanSave: async () => ({ next: "done" }),
      scanFail: async (i) => {
        trace.push("fail");
        failed.push(i.error);
        return { next: "done" };
      },
      scanCancel: async () => {
        trace.push("cancel");
        return { next: "done" };
      },
      reconcile: async () => ({ attempts: [] }),
    };
    // Deadline 100 policy-seconds = 100 ms. Resumed by a fresh runner 1 s after the attempt was created.
    const wf = createLocalWorkflow({ steps, log: createMemoryLogger(), timing: { msPerSecond: 1, pollDeadlineSeconds: 100 } });
    await wf.start({ ...state, attemptId: "old", createdAt: new Date(Date.now() - 1000).toISOString() }, "check");
    await wf.wait("old");
    expect(trace).toEqual(["cancel", "fail"]);
    expect(failed[0]).toMatchObject({ code: "worker_timeout" });

    // A fresh attempt polls normally.
    trace.length = 0;
    const wf2 = createLocalWorkflow({ steps: { ...steps, scanCheck: async () => (trace.push("check"), { next: "save" }) }, log: createMemoryLogger(), timing: { msPerSecond: 1, pollDeadlineSeconds: 100 } });
    await wf2.start({ ...state, attemptId: "new", createdAt: new Date().toISOString() }, "check");
    await wf2.wait("new");
    expect(trace).toEqual(["check"]);
  });

  it("a pending failure resumes straight at scan-fail with its original error (job cancelled first)", async () => {
    const trace: string[] = [];
    const failed: unknown[] = [];
    const pending = { code: "invalid_video", message: "The video is too short", retryable: false, step: "frames" };
    const steps: WorkflowSteps = {
      scanStart: async () => (trace.push("start"), { next: "check" }),
      scanCheck: async () => (trace.push("check"), { next: "wait" }),
      scanSave: async () => (trace.push("save"), { next: "done" }),
      scanFail: async (i) => {
        trace.push("fail");
        failed.push(i.error);
        return { next: "done" };
      },
      scanCancel: async () => (trace.push("cancel"), { next: "done" }),
      // Old enough that a resume at check would time out.
      reconcile: async () => ({ attempts: [{ ...state, createdAt: new Date(Date.now() - 3_600_000).toISOString(), phase: "fail", error: pending }] }),
    };
    const wf = createLocalWorkflow({ steps, log: createMemoryLogger(), timing: { msPerSecond: 1, pollDeadlineSeconds: 100 } });
    expect(await wf.boot()).toBe(1);
    await wf.wait("a1");
    expect(trace).toEqual(["cancel", "fail"]);
    expect(failed).toEqual([pending]);
  });
});
