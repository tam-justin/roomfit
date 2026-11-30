import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createLambdaRepository,
  createModalAwsWorker,
  createQueueTasks,
  createRuntime,
  createS3Storage,
  createSecretsManagerSource,
  createStepFunctionsWorkflow,
  DbUnavailableError,
  defaultInvoke,
  defaultConfigSource,
  executionArnFor,
  handleDbProbeInvoke,
  loadConfig,
  loadConfigAsync,
  pgConfigFrom,
  RETRY_POLICY,
  WorkerError,
  type SfnApi,
  type Storage,
  type WorkflowSteps,
} from "../src/index.js";
import { createMemoryLogger } from "../src/log.js";

/** Settings every outside-VPC function has on AWS. */
const OUTSIDE = {
  RUNTIME: "aws",
  PLACEMENT: "outside",
  DB_FUNCTION_NAME: "roomfit-prod-db",
  DB_PROBE_FUNCTION_NAME: "roomfit-prod-dbProbe",
  TURNSTILE_SECRET: "0x4AAAAAAA-real",
  TURNSTILE_EXPECTED_HOSTNAME: "roomfit.app",
  S3_BUCKET: "roomfit-data-123",
};
const VPC = { RUNTIME: "aws", PLACEMENT: "vpc", DATABASE_URL: "postgres://roomfit_app@db.internal:5432/roomfit?auth=rds-iam", S3_BUCKET: "roomfit-data-123" };

describe("Secrets Manager config source", () => {
  it("reads roomfit/app once; secret keys win over env, env fills the rest", async () => {
    const asked: string[] = [];
    const src = createSecretsManagerSource({
      env: { ...OUTSIDE, TURNSTILE_SECRET: "", GROQ_API_KEY: "from-env", WEB_ORIGIN: "https://roomfit.app" },
      getSecretString: async (id) => {
        asked.push(id);
        return JSON.stringify({ TURNSTILE_SECRET: "0x4-secret", GROQ_API_KEY: "from-secret", MODAL_SCAN_KEY: "mk", GOOGLE_SERVICE_ACCOUNT_JSON: '{"type":"service_account"}' });
      },
    });
    const config = await loadConfigAsync(src);
    expect(asked).toEqual(["roomfit/app"]);
    expect(config.turnstile.secret).toBe("0x4-secret");
    expect(config.ai.groqApiKey).toBe("from-secret");
    expect(config.modal.key).toBe("mk");
    expect(config.ai.serviceAccountJson).toBe('{"type":"service_account"}');
    expect(config.webOrigin).toBe("https://roomfit.app");
  });

  it("takes only the provider secrets from roomfit/app, never DATABASE_URL or PLACEMENT", async () => {
    const src = createSecretsManagerSource({
      env: OUTSIDE,
      getSecretString: async () =>
        JSON.stringify({ DATABASE_URL: "postgres://x@h/db", PLACEMENT: "vpc", TURNSTILE_SECRET: "0x4-s", GOOGLE_SERVICE_ACCOUNT_JSON: { type: "service_account" } }),
    });
    const config = await loadConfigAsync(src);
    expect(config.aws.placement).toBe("outside");
    expect(config.databaseUrl).toBe("");
    expect(config.turnstile.secret).toBe("0x4-s");
    expect(config.ai.serviceAccountJson).toBe('{"type":"service_account"}');
  });

  it("skips Secrets Manager inside the VPC (no route to it)", async () => {
    const src = createSecretsManagerSource({
      env: VPC,
      getSecretString: async () => {
        throw new Error("must not be called");
      },
    });
    expect((await loadConfigAsync(src)).aws.placement).toBe("vpc");
  });

  it("refuses a secret that isn't a JSON object, without echoing it", async () => {
    const src = createSecretsManagerSource({ env: OUTSIDE, getSecretString: async () => "hunter2" });
    await expect(src.load()).rejects.toThrow(/roomfit\/app is not a JSON object/);
    await expect(src.load()).rejects.not.toThrow(/hunter2/);
  });

  it("defaultConfigSource is plain env locally", async () => {
    const c = await loadConfigAsync(defaultConfigSource({ RUNTIME: "local", GROQ_API_KEY: "g" }));
    expect(c.runtime).toBe("local");
    expect(c.ai.groqApiKey).toBe("g");
  });
});

describe("IAM database sign-in", () => {
  it("passes a plain URL through unchanged", () => {
    const url = "postgres://roomfit:roomfit@localhost:5433/roomfit";
    expect(pgConfigFrom(url)).toEqual({ connectionString: url });
  });

  it("uses a signed token as the password, with verified TLS, for auth=rds-iam", async () => {
    const signed: unknown[] = [];
    const cfg = pgConfigFrom("postgres://roomfit_app@db.abc.us-east-1.rds.amazonaws.com:5432/roomfit?auth=rds-iam", {
      region: "us-east-1",
      signer: async (o) => {
        signed.push(o);
        return `token-${signed.length}`;
      },
    });
    expect(cfg).toMatchObject({ host: "db.abc.us-east-1.rds.amazonaws.com", port: 5432, user: "roomfit_app", database: "roomfit", ssl: { rejectUnauthorized: true } });
    expect(cfg.connectionString).toBeUndefined();
    const password = cfg.password as () => Promise<string>;
    // A fresh token for every new connection.
    expect(await password()).toBe("token-1");
    expect(await password()).toBe("token-2");
    expect(signed[0]).toEqual({ hostname: "db.abc.us-east-1.rds.amazonaws.com", port: 5432, username: "roomfit_app", region: "us-east-1" });
  });

  it("refuses an IAM URL with a password or without a user", () => {
    expect(() => pgConfigFrom("postgres://u:pw@h:5432/db?auth=rds-iam")).toThrow(/must not contain a password/);
    expect(() => pgConfigFrom("postgres://h:5432/db?auth=rds-iam")).toThrow(/needs a user/);
  });
});

describe("Lambda repository errors", () => {
  it("maps an unreachable or timed-out db Lambda to DbUnavailableError, other errors to plain errors", async () => {
    const unreachable = createLambdaRepository({
      functionName: "db",
      invoke: async () => {
        throw Object.assign(new Error("Rate exceeded"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429 } });
      },
    });
    await expect(unreachable.ping()).rejects.toBeInstanceOf(DbUnavailableError);

    const timedOut = createLambdaRepository({
      functionName: "db",
      invoke: async () => ({ functionError: "Unhandled", payload: JSON.stringify({ errorType: "Sandbox.Timedout", errorMessage: "Task timed out after 28.00 seconds" }) }),
    });
    await expect(timedOut.ping()).rejects.toBeInstanceOf(DbUnavailableError);

    const bug = createLambdaRepository({
      functionName: "db",
      invoke: async () => ({ functionError: "Unhandled", payload: JSON.stringify({ errorType: "TypeError", errorMessage: "x is undefined" }) }),
    });
    const err = await bug.getUser({ userId: "u" }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(DbUnavailableError);
    expect((err as Error).message).toBe("db.getUser failed: TypeError");
  });

  it("treats a setup mistake as a plain error but a crashed db Lambda as unavailable, and logs only the error name", async () => {
    const log = createMemoryLogger();
    const missing = createLambdaRepository({
      functionName: "wrong-name",
      log,
      invoke: async () => {
        throw Object.assign(new Error("Function not found: wrong-name"), { name: "ResourceNotFoundException", $metadata: { httpStatusCode: 404 } });
      },
    });
    const err = await missing.ping().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(DbUnavailableError);
    expect((err as Error).message).toMatch(/ResourceNotFoundException/);
    expect(JSON.stringify(log.lines)).toContain("ResourceNotFoundException");

    // "AccessDeniedException" contains "eni": still a setup mistake, not an ENI problem.
    const denied = createLambdaRepository({
      functionName: "db",
      invoke: async () => {
        throw Object.assign(new Error("not authorized to perform lambda:InvokeFunction"), { name: "AccessDeniedException", $metadata: { httpStatusCode: 403 } });
      },
    });
    expect(await denied.ping().catch((e: unknown) => e)).not.toBeInstanceOf(DbUnavailableError);
    for (const name of ["TooManyRequestsException", "ResourceNotReadyException", "ENILimitReachedException"]) {
      const busy = createLambdaRepository({
        functionName: "db",
        invoke: async () => {
          throw Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 429 } });
        },
      });
      await expect(busy.ping()).rejects.toBeInstanceOf(DbUnavailableError);
    }
    const reset = createLambdaRepository({
      functionName: "db",
      invoke: async () => {
        throw new Error("read ECONNRESET");
      },
    });
    await expect(reset.ping()).rejects.toBeInstanceOf(DbUnavailableError);

    const crashed = createLambdaRepository({
      functionName: "db",
      invoke: async () => ({ functionError: "Unhandled", payload: JSON.stringify({ errorType: "Runtime.ImportModuleError", errorMessage: "Cannot find module" }) }),
    });
    await expect(crashed.ping()).rejects.toBeInstanceOf(DbUnavailableError);
  });

  it("gives up on a db Lambda that never answers (the real client, not a fake invoke)", async () => {
    let hits = 0;
    const server = createServer(() => {
      hits++; // never responds
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const repo = createLambdaRepository({ functionName: "db", invoke: defaultInvoke(300, `http://127.0.0.1:${port}`) });
      const started = Date.now();
      await expect(repo.ping()).rejects.toBeInstanceOf(DbUnavailableError);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(hits).toBe(1); // no SDK retry: a retried invoke could run a non-idempotent op twice
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("ping({ timeoutMs }) aborts the real client's request at that time, with no error line", async () => {
    let hits = 0;
    const server = createServer(() => {
      hits++; // never responds
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      const log = createMemoryLogger();
      // The client's own request timeout is 20 s: only the abort signal can end the request this early.
      const repo = createLambdaRepository({ functionName: "db", invoke: defaultInvoke(20_000, `http://127.0.0.1:${port}`), log });
      const started = Date.now();
      await expect(repo.ping({ timeoutMs: 200 })).rejects.toBeInstanceOf(DbUnavailableError);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(hits).toBe(1);
      expect(log.lines).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("sends ping to the dbProbe function and every other op to db", async () => {
    const sent: string[] = [];
    const repo = createLambdaRepository({
      functionName: "roomfit-prod-db",
      probeFunctionName: "roomfit-prod-dbProbe",
      invoke: async (fn, payload) => {
        sent.push(`${fn}:${(JSON.parse(payload) as { op: string }).op}`);
        return { payload: JSON.stringify(payload.includes('"ping"') ? true : null) };
      },
    });
    expect(await repo.ping({ timeoutMs: 3000 })).toBe(true);
    expect(await repo.getUser({ userId: "u1" })).toBeNull();
    expect(sent).toEqual(["roomfit-prod-dbProbe:ping", "roomfit-prod-db:getUser"]);
  });

  it("the dbProbe handler answers ping only", async () => {
    const repo = { ping: async () => true, getUser: async () => null } as unknown as Parameters<typeof handleDbProbeInvoke>[0];
    expect(await handleDbProbeInvoke(repo, { op: "ping", args: { timeoutMs: 3000 } })).toBe(true);
    await expect(handleDbProbeInvoke(repo, { op: "getUser", args: { userId: "u1" } })).rejects.toThrow(/only answers ping/);
  });

  it("sends { op, args } to the named function and returns the JSON result", async () => {
    const sent: { fn: string; payload: unknown }[] = [];
    const repo = createLambdaRepository({
      functionName: "roomfit-prod-db",
      invoke: async (fn, payload) => {
        sent.push({ fn, payload: JSON.parse(payload) });
        return { payload: JSON.stringify(null) };
      },
    });
    expect(await repo.getUser({ userId: "u1" })).toBeNull();
    await repo.close();
    expect(sent).toEqual([{ fn: "roomfit-prod-db", payload: { op: "getUser", args: { userId: "u1" } } }]);
  });
});

describe("Step Functions workflow", () => {
  const SM = "arn:aws:states:us-east-1:123456789012:stateMachine:roomfit-scan";
  const state = { attemptId: "a1", roomId: "r1", userId: "u1", resultKey: "rooms/r1/attempts/a1/results.json", createdAt: "2026-12-01T10:00:00.000Z" };
  const noSteps = { reconcile: async () => ({ attempts: [] }) } as unknown as WorkflowSteps;

  /** Fake SFN: names that already exist, with their status. */
  function fakeApi(existing: Record<string, string>) {
    const started: { name: string; input: Record<string, unknown> }[] = [];
    const api: SfnApi = {
      async startExecution({ name, input }) {
        if (existing[name]) throw Object.assign(new Error("exists"), { name: "ExecutionAlreadyExists" });
        started.push({ name, input: JSON.parse(input) });
        existing[name] = "RUNNING";
        return { executionArn: executionArnFor(SM, name) };
      },
      async describeExecution(arn) {
        return { status: existing[arn.split(":").pop()!] ?? "UNKNOWN" };
      },
    };
    return { api, started };
  }

  it("starts one execution named by the attempt, with the poll deadline from createdAt", async () => {
    const { api, started } = fakeApi({});
    const wf = createStepFunctionsWorkflow({ stateMachineArn: SM, steps: noSteps, log: createMemoryLogger(), api });
    const { ref } = await wf.start(state, "start");
    expect(ref).toBe("arn:aws:states:us-east-1:123456789012:execution:roomfit-scan:a1");
    expect(started).toEqual([
      {
        name: "a1",
        input: { ...state, phase: "start", deadlineAt: new Date(Date.parse(state.createdAt) + RETRY_POLICY.pollDeadlineSeconds * 1000).toISOString() },
      },
    ]);
  });

  it("returns a running execution as it is, and restarts a finished one under the next name", async () => {
    const running = fakeApi({ a1: "RUNNING" });
    const wf1 = createStepFunctionsWorkflow({ stateMachineArn: SM, steps: noSteps, log: createMemoryLogger(), api: running.api });
    expect((await wf1.start(state, "check")).ref).toMatch(/:a1$/);
    expect(running.started).toEqual([]);

    const finished = fakeApi({ a1: "FAILED", "a1-r1": "TIMED_OUT" });
    const wf2 = createStepFunctionsWorkflow({ stateMachineArn: SM, steps: noSteps, log: createMemoryLogger(), api: finished.api });
    expect((await wf2.start(state, "check")).ref).toMatch(/:a1-r2$/);
    expect(finished.started.map((s) => s.name)).toEqual(["a1-r2"]);
  });

  it("gives up after the last restart name, and passes a pending failure's error at phase fail", async () => {
    const all: Record<string, string> = { a1: "FAILED" };
    for (let i = 1; i <= 9; i++) all[`a1-r${i}`] = "FAILED";
    const wf = createStepFunctionsWorkflow({ stateMachineArn: SM, steps: noSteps, log: createMemoryLogger(), api: fakeApi(all).api });
    await expect(wf.start(state, "check")).rejects.toThrow(/restarted 9 times/);

    const { api, started } = fakeApi({});
    const error = { code: "scan_failed", message: "The scan failed", retryable: true, step: "3d" };
    await createStepFunctionsWorkflow({ stateMachineArn: SM, steps: noSteps, log: createMemoryLogger(), api }).start({ ...state, error }, "fail");
    expect(started[0]!.input).toMatchObject({ phase: "fail", error });
  });

  it("boot fails an attempt whose execution names are all used up, instead of leaving it active", async () => {
    const all: Record<string, string> = { a1: "FAILED" };
    for (let i = 1; i <= 9; i++) all[`a1-r${i}`] = "FAILED";
    const failed: unknown[] = [];
    const steps = {
      reconcile: async () => ({ attempts: [{ ...state, phase: "check" as const }] }),
      scanFail: async (input: unknown) => {
        failed.push(input);
        return { next: "done" };
      },
    } as unknown as WorkflowSteps;
    expect(await createStepFunctionsWorkflow({ stateMachineArn: SM, steps, log: createMemoryLogger(), api: fakeApi(all).api }).boot()).toBe(0);
    expect(failed).toEqual([{ ...state, error: { code: "workflow_exhausted", message: "The scan kept failing and was stopped", retryable: true } }]);
  });

  it("boot starts every reconciled attempt at its phase and keeps going past a failure", async () => {
    const { api, started } = fakeApi({});
    const steps = {
      reconcile: async () => ({
        attempts: [
          { ...state, attemptId: "bad!", phase: "check" as const },
          { ...state, attemptId: "a2", phase: "save" as const },
        ],
      }),
    } as unknown as WorkflowSteps;
    const failing: SfnApi = {
      ...api,
      startExecution: (i) => (i.name === "bad!" ? Promise.reject(new Error("InvalidName")) : api.startExecution(i)),
    };
    const log = createMemoryLogger();
    expect(await createStepFunctionsWorkflow({ stateMachineArn: SM, steps, log, api: failing }).boot()).toBe(1);
    expect(started.map((s) => [s.name, s.input.phase])).toEqual([["a2", "save"]]);
  });

  it("fails clearly when the function has no state machine ARN", async () => {
    const wf = createStepFunctionsWorkflow({ stateMachineArn: undefined, steps: noSteps, log: createMemoryLogger(), api: fakeApi({}).api });
    await expect(wf.start(state)).rejects.toThrow(/STATE_MACHINE_ARN/);
  });
});

describe("SQS jobs", () => {
  it("sends only the job IDs to the queue", async () => {
    const sent: [string, unknown][] = [];
    const tasks = createQueueTasks({ queueUrl: "https://sqs/roomfit-jobs", send: async (q, body) => void sent.push([q, JSON.parse(body)]) });
    await tasks.start({ kind: "chat", jobId: "7", userId: "u", roomId: "r", extra: "no" } as never);
    expect(sent).toEqual([["https://sqs/roomfit-jobs", { kind: "chat", jobId: "7", userId: "u", roomId: "r" }]]);
    await expect(createQueueTasks({ queueUrl: undefined, send: async () => {} }).start({ kind: "product", jobId: "1", userId: "u", roomId: "r" })).rejects.toThrow(/JOBS_QUEUE_URL/);
  });
});

describe("Modal worker on AWS", () => {
  function signingStorage(present = true) {
    const signed: string[] = [];
    const storage = {
      head: async () => (present ? { size: 10, contentType: "video/quicktime", etag: "e", lastModified: undefined } : null),
      presignGet: async (k: string) => {
        signed.push(`GET ${k}`);
        return `https://roomfit-data-123456789012.s3.us-east-1.amazonaws.com/${k}?X-Amz-Signature=get`;
      },
      presignPut: async (k: string, o: { contentType: string }) => {
        signed.push(`PUT ${k} ${o.contentType}`);
        return `https://roomfit-data-123456789012.s3.us-east-1.amazonaws.com/${k}?X-Amz-Signature=put`;
      },
    } as unknown as Storage;
    return { storage, signed };
  }

  function fakeModal(statusCode = 404) {
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      if (String(url).includes("/status")) return new Response(JSON.stringify({}), { status: statusCode });
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ state: "queued", step: "frames" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, bodies };
  }

  it("starts the job with a video GET link and attempt-scoped result PUT links", async () => {
    const { storage, signed } = signingStorage();
    const modal = fakeModal();
    const w = createModalAwsWorker({ url: "https://modal", key: "k", storage, fetch: modal.fetch });
    const out = await w.start({ attemptId: "a1", videoKey: "rooms/r1/scans/s1/video.mov", resultKey: "rooms/r1/attempts/a1/results.json" });
    expect(out.state).toBe("queued");
    expect(signed).toEqual(["GET rooms/r1/scans/s1/video.mov", "PUT rooms/r1/attempts/a1/results.json application/json", "PUT rooms/r1/attempts/a1/floorplan.png image/png"]);
    expect(modal.bodies).toEqual([
      {
        job_id: "a1",
        video_url: expect.stringContaining("video.mov?X-Amz-Signature=get"),
        result_upload: { results_json_url: expect.stringContaining("results.json?"), floorplan_png_url: expect.stringContaining("floorplan.png?") },
      },
    ]);
    // The signed links never come back to the caller (they'd end up in workflow state or logs).
    expect(JSON.stringify(out)).not.toContain("X-Amz-Signature");
    await w.collectResult({ attemptId: "a1", resultKey: "rooms/r1/attempts/a1/results.json" }); // no-op
  });

  it("returns an existing job without signing anything, and fails a missing video for good", async () => {
    const existing = signingStorage();
    const running = createModalAwsWorker({ url: "https://modal", key: "k", storage: existing.storage, fetch: fakeModal(200).fetch });
    await running.start({ attemptId: "a1", videoKey: "v.mov", resultKey: "rooms/r/attempts/a1/results.json" });
    expect(existing.signed).toEqual([]);

    const gone = createModalAwsWorker({ url: "https://modal", key: "k", storage: signingStorage(false).storage, fetch: fakeModal().fetch });
    const err = await gone.start({ attemptId: "a1", videoKey: "v.mov", resultKey: "rooms/r/attempts/a1/results.json" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerError);
    expect(err).toMatchObject({ code: "video_missing", retryable: false });
  });

  it("inside the VPC: cancel and probe never touch the network", async () => {
    const fetch = (async () => {
      throw new Error("no internet in the VPC");
    }) as unknown as typeof globalThis.fetch;
    const w = createModalAwsWorker({ url: "https://modal", key: "k", storage: signingStorage().storage, fetch, inVpc: true });
    await expect(w.cancel({ attemptId: "a1" })).resolves.toBeUndefined();
    expect(await w.probe()).toBe(false);
  });
});

describe("S3 ensureBucket", () => {
  it("refuses without an endpoint, before any request (it would otherwise reach real AWS S3)", async () => {
    const storage = createS3Storage({ endpoint: undefined, region: "us-east-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", bucket: "roomfit-data", forcePathStyle: false });
    await expect(storage.ensureBucket()).rejects.toThrow(/local-only: set S3_ENDPOINT/);
  });
});

describe("S3 deletePrefix", () => {
  /** A minimal S3 (path style): lists two keys; the multi-delete reports one key failed; single DELETE answers `single`. */
  async function fakeS3(single: number) {
    const deleted: string[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      req.resume();
      req.on("end", () => {
        const xml = (body: string, status = 200) => res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
        if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
          return xml(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><Prefix>rooms/r/</Prefix><KeyCount>2</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>rooms/r/a</Key></Contents><Contents><Key>rooms/r/b</Key></Contents></ListBucketResult>`);
        }
        if (req.method === "POST" && url.searchParams.has("delete")) {
          deleted.push("rooms/r/a");
          return xml(`<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Error><Key>rooms/r/b</Key><Code>InternalError</Code><Message>try again</Message></Error></DeleteResult>`);
        }
        if (req.method === "DELETE") {
          if (single === 204) {
            deleted.push(decodeURIComponent(url.pathname.replace(/^\/b\//, "")));
            return res.writeHead(204).end();
          }
          return xml(`<Error><Code>InternalError</Code><Message>still failing</Message></Error>`, single);
        }
        res.writeHead(400).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const storage = createS3Storage({ endpoint: `http://127.0.0.1:${port}`, region: "us-east-1", accessKeyId: "test", secretAccessKey: "test", bucket: "b", forcePathStyle: true });
    return { storage, deleted, close: () => server.close() };
  }

  it("retries keys a multi-delete reported as failed, one by one", async () => {
    const s3 = await fakeS3(204);
    try {
      expect(await s3.storage.deletePrefix("rooms/r/")).toBe(2);
      expect(s3.deleted).toEqual(["rooms/r/a", "rooms/r/b"]);
    } finally {
      s3.close();
    }
  });

  it("throws when a key still can't be deleted (so the sweeper keeps the room and retries)", async () => {
    const s3 = await fakeS3(500);
    try {
      await expect(s3.storage.deletePrefix("rooms/r/")).rejects.toThrow();
    } finally {
      s3.close();
    }
  });
});

describe("S3 presigned PUT links", () => {
  it("carry no checksum of an empty body (S3 would refuse Modal's real upload)", async () => {
    const storage = createS3Storage({ endpoint: undefined, region: "us-east-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", bucket: "roomfit-data-1", forcePathStyle: false });
    const url = await storage.presignPut("rooms/r/attempts/a/results.json", { contentType: "application/json", expiresSeconds: 60 });
    expect(url).toContain("rooms/r/attempts/a/results.json");
    expect(url).not.toMatch(/x-amz-checksum|x-amz-sdk-checksum/i);
  });
});

describe("runtime on AWS", () => {
  const steps = { reconcile: async () => ({ attempts: [] }) } as unknown as WorkflowSteps;

  it("outside the VPC: Lambda repository, Step Functions, SQS, Modal links, no dev login", async () => {
    const rt = createRuntime(loadConfig({ ...OUTSIDE, STATE_MACHINE_ARN: "arn:aws:states:us-east-1:1:stateMachine:roomfit-scan", JOBS_QUEUE_URL: "https://sqs/q" }));
    expect(rt.devAuth).toBeNull();
    expect(rt.scanWorker.kind).toBe("modal-aws");
    expect(rt.createWorkflow(steps).kind).toBe("step-functions");
    expect(rt.createTasks({ chatTurn: async () => {}, productLookup: async () => {} }).kind).toBe("queue");
    // The Lambda repository: no pg pool, so closing is instant and nothing connects.
    await rt.close();
  });

  it("outside the VPC: the runtime's repository sends ping to DB_PROBE_FUNCTION_NAME and other ops to DB_FUNCTION_NAME", async () => {
    const invoked: string[] = [];
    const server = createServer((req, res) => {
      // Lambda Invoke API: POST /2015-03-31/functions/{name}/invocations
      invoked.push(decodeURIComponent(req.url?.split("/")[3] ?? ""));
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(req.url?.includes("dbProbe") ? "true" : "null"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    // Only the local server: a fixed region and fake keys, and no shared AWS config, credentials or profile (a
    // developer's ~/.aws could otherwise change the region, the keys, or ignore the endpoint and reach real AWS).
    const env: Record<string, string | undefined> = {
      AWS_ENDPOINT_URL_LAMBDA: `http://127.0.0.1:${port}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      AWS_SESSION_TOKEN: undefined,
      AWS_PROFILE: undefined,
      AWS_DEFAULT_PROFILE: undefined,
      AWS_CONFIG_FILE: "/nonexistent/roomfit-test-aws-config",
      AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/roomfit-test-aws-credentials",
      AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: undefined,
    };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    let rt: ReturnType<typeof createRuntime> | undefined;
    try {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rt = createRuntime(loadConfig(OUTSIDE));
      expect(await rt.repo.ping()).toBe(true);
      expect(await rt.repo.getUser({ userId: "u1" })).toBeNull();
      expect(invoked).toEqual(["roomfit-prod-dbProbe", "roomfit-prod-db"]);
    } finally {
      await rt?.close();
      server.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("inside the VPC: the pg repository (IAM sign-in), never the db Lambda", async () => {
    const rt = createRuntime(loadConfig(VPC));
    expect(rt.devAuth).toBeNull();
    expect(rt.scanWorker.kind).toBe("modal-aws");
    expect(await rt.scanWorker.probe()).toBe(false);
    await rt.close();
  });
});
