import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLambdaRepository, createMemoryLogger, DbUnavailableError, envSource, type DbInvoke } from "@roomfit/adapters";
import type { App } from "../src/app.js";
import { configureSource, getApp, reconcile, sweepReservations } from "../src/lambda.js";
import { unlessDbUnavailable } from "../src/scheduled.js";
import { TEST_ENV } from "./env.js";

/** Nothing listens on port 1: the connection is refused, as when the RDS instance is stopped. */
const DB_DOWN_ENV = { ...TEST_ENV, DATABASE_URL: "postgres://roomfit:roomfit@127.0.0.1:1/roomfit", DB_CONNECT_TIMEOUT_MS: "3000" };

/** Captures the JSON lines the Lambda entry points write (the default logger writes to stdout/stderr). */
function captureOutput() {
  const lines: Record<string, unknown>[] = [];
  const grab = (chunk: unknown) => {
    for (const l of String(chunk).split("\n")) {
      try {
        if (l.trim()) lines.push(JSON.parse(l) as Record<string, unknown>);
      } catch {
        // not a log line
      }
    }
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(grab as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(grab as typeof process.stderr.write);
  return lines;
}

/** The Lambda entry points' app, when a test built one (closed after the test). */
let lambdaApp: App | null = null;
async function lambdaAppWith(env: Record<string, string>) {
  configureSource(envSource(env));
  lambdaApp = await getApp();
  return lambdaApp;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (lambdaApp) {
    await lambdaApp.close();
    lambdaApp = null;
    configureSource(envSource(TEST_ENV));
  }
});

describe("scheduled jobs when the database is unavailable", () => {
  it("reconcile: a failed ping skips the workflow restart and returns without an error", async () => {
    const app = await lambdaAppWith(DB_DOWN_ENV);
    expect(app.deps.config.dbConnectTimeoutMs).toBe(3000);
    const boot = vi.spyOn(app.deps.workflow, "boot");
    const lines = captureOutput();
    const started = Date.now();
    await expect(reconcile()).resolves.toEqual({ kind: "skipped", reason: "db_unavailable", job: "reconcile", cause: "unavailable" });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(boot).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.objectContaining({ level: "info", kind: "skipped", reason: "db_unavailable", job: "reconcile" })]);
    expect(lines.some((l) => l.msg === "ALERT" || l.kind === "alert")).toBe(false);
  });

  it("sweepReservations: a failed ping skips the sweep and returns without an error", async () => {
    const app = await lambdaAppWith(DB_DOWN_ENV);
    const sweep = vi.spyOn(app, "sweep");
    const lines = captureOutput();
    await expect(sweepReservations()).resolves.toEqual({ kind: "skipped", reason: "db_unavailable", job: "sweepReservations", cause: "unavailable" });
    expect(sweep).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.objectContaining({ level: "info", kind: "skipped", reason: "db_unavailable", job: "sweepReservations" })]);
  });

  it("a ping error that isn't an outage (a real wrong password) fails the job loudly", async () => {
    const app = await lambdaAppWith({ ...TEST_ENV, DATABASE_URL: TEST_ENV.DATABASE_URL!.replace("roomfit:roomfit@", "roomfit:wrong-password@") });
    const boot = vi.spyOn(app.deps.workflow, "boot");
    await expect(reconcile()).rejects.toThrow(/password authentication failed/);
    expect(boot).not.toHaveBeenCalled();
  });

  it("the job's connect timeout reaches the pool: a server that accepts but never answers is cut off at DB_CONNECT_TIMEOUT_MS", async () => {
    // Accepts the TCP connection and never sends Postgres's reply: only the pool's connect timeout ends the wait.
    const sockets = new Set<Socket>();
    const silent: Server = createServer((s) => sockets.add(s));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    const { port } = silent.address() as { port: number };
    try {
      await lambdaAppWith({ ...TEST_ENV, DATABASE_URL: `postgres://roomfit:roomfit@127.0.0.1:${port}/roomfit`, DB_CONNECT_TIMEOUT_MS: "1000" });
      captureOutput();
      const started = Date.now();
      // ~1 s (pg's connect timeout, "unavailable"): without the setting the pool would wait its default 5 s.
      await expect(sweepReservations()).resolves.toMatchObject({ kind: "skipped", cause: "unavailable" });
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(900);
      expect(took).toBeLessThan(2500);
    } finally {
      for (const s of sockets) s.destroy();
      silent.close();
    }
  });
});

describe("unlessDbUnavailable", () => {
  it("pings once: an unavailable database skips after one ping", async () => {
    const log = createMemoryLogger();
    let calls = 0;
    const repo = { ping: async () => (calls++, Promise.reject(new DbUnavailableError())) };
    await expect(unlessDbUnavailable({ repo, log }, "reconcile", async () => "ran", 50)).resolves.toMatchObject({ cause: "unavailable" });
    expect(calls).toBe(1);
  });

  it("skips when the ping doesn't answer within the limit (a hung connection), without retrying", async () => {
    const log = createMemoryLogger();
    const run = vi.fn(async () => "ran");
    let calls = 0;
    const repo = { ping: () => (calls++, new Promise<boolean>(() => {})) };
    const started = Date.now();
    await expect(unlessDbUnavailable({ repo, log }, "reconcile", run, 50)).resolves.toMatchObject({ kind: "skipped", job: "reconcile", cause: "timeout" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(run).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    expect(log.lines).toEqual([expect.objectContaining({ level: "info", kind: "skipped", reason: "db_unavailable", cause: "timeout" })]);
  });

  it("skips on DbUnavailableError, rethrows any other ping error, and a late rejection after the timeout is harmless", async () => {
    const log = createMemoryLogger();
    const run = vi.fn(async () => "ran");
    await expect(unlessDbUnavailable({ repo: { ping: async () => Promise.reject(new DbUnavailableError()) }, log }, "j", run)).resolves.toMatchObject({ kind: "skipped", cause: "unavailable" });
    await expect(unlessDbUnavailable({ repo: { ping: async () => Promise.reject(new Error("AccessDenied")) }, log }, "j", run)).rejects.toThrow("AccessDenied");
    // Loses the race, then rejects with a non-outage error: the run is skipped and nothing goes unhandled.
    const late = { ping: () => new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error("late")), 30)) };
    await expect(unlessDbUnavailable({ repo: late, log }, "j", run, 5)).resolves.toMatchObject({ kind: "skipped" });
    await new Promise((r) => setTimeout(r, 50));
    expect(run).not.toHaveBeenCalled();
  });

  it("runs the job when the ping answers, and lets the job's own errors through", async () => {
    const log = createMemoryLogger();
    const repo = { ping: async () => true };
    await expect(unlessDbUnavailable({ repo, log }, "sweepReservations", async () => ({ expired: 2 }))).resolves.toEqual({ expired: 2 });
    await expect(unlessDbUnavailable({ repo, log }, "sweepReservations", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(log.lines).toEqual([]);
  });
});

describe("unlessDbUnavailable with the db Lambda repository (AWS, outside the VPC)", () => {
  it("the db Lambda reporting DbUnavailableError (RDS stopped) skips with one info line and no error line", async () => {
    const log = createMemoryLogger();
    const invoke: DbInvoke = async () => ({ functionError: "Unhandled", payload: JSON.stringify({ errorType: "DbUnavailableError", errorMessage: "db down" }) });
    const repo = createLambdaRepository({ functionName: "roomfit-db", invoke, log });
    await expect(unlessDbUnavailable({ repo, log }, "reconcile", async () => "ran")).resolves.toMatchObject({ kind: "skipped" });
    expect(log.lines).toEqual([expect.objectContaining({ level: "info", kind: "skipped" })]);
  });

  it("a slow db Lambda: the ping's invoke is aborted at the limit (not left running), with no error line", async () => {
    const log = createMemoryLogger();
    let signal: AbortSignal | undefined;
    let invokes = 0;
    const invoke: DbInvoke = (_fn, _payload, opts) => {
      invokes++;
      signal = opts?.abortSignal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    };
    const repo = createLambdaRepository({ functionName: "roomfit-db", invoke, log });
    await expect(unlessDbUnavailable({ repo, log }, "sweepReservations", async () => "ran", 50)).resolves.toMatchObject({ kind: "skipped", cause: "timeout" });
    await new Promise((r) => setTimeout(r, 20));
    expect(invokes).toBe(1);
    expect(signal?.aborted).toBe(true);
    expect(log.lines).toEqual([expect.objectContaining({ level: "info", kind: "skipped" })]);
  });

  it("a setup mistake (db function not found) is thrown, not skipped", async () => {
    const log = createMemoryLogger();
    const invoke: DbInvoke = async () => Promise.reject(Object.assign(new Error("Function not found"), { name: "ResourceNotFoundException" }));
    const repo = createLambdaRepository({ functionName: "wrong-name", invoke, log });
    await expect(unlessDbUnavailable({ repo, log }, "reconcile", async () => "ran")).rejects.toThrow(/could not invoke the db Lambda/);
  });
});
