import { SCAN_STEPS, type ScanStep } from "@roomfit/schema";
import { WorkerError } from "../errors.js";
import type { FailureSwitches } from "../failures.js";
import type { Storage } from "../storage.js";
import type { ScanWorker, WorkerStatus } from "./types.js";

/**
 * Stub scan worker for tests and the test server ONLY (not selectable by env). Returns a synthetic results.json
 * after a few status polls, with programmable failures per attempt (or "*" for all attempts).
 */
export interface StubPlan {
  /** Raw results.json to return (default: the factory's `result`). */
  result?: unknown;
  /** Status polls before the job is done. */
  pollsToDone?: number;
  /** The first N start calls throw a retryable error before reaching the worker. */
  failStart?: number;
  /** The first N start calls launch the job but the response is lost (throws). */
  loseStartResponses?: number;
  /** The first N status calls throw a retryable error. */
  failStatus?: number;
  /** Every start call throws a retryable error. */
  alwaysFailStart?: boolean;
  /** The job ends with this error (at `errorAtStep`). */
  terminalError?: { code: string; message: string; retryable: boolean };
  errorAtStep?: ScanStep;
  reviewSkipped?: boolean;
  /** Start throws this non-retryable error. */
  startError?: { code: string; message: string };
}

interface Job {
  polls: number;
  plan: StubPlan;
}

export interface StubScanWorker extends ScanWorker {
  /** Distinct jobs launched (= paid runs). */
  readonly jobs: Map<string, Job>;
  startCalls: number;
  statusCalls: number;
  /** Attempt ids passed to cancel(). A cancelled job reports `error` / `cancelled` from then on. */
  readonly cancelled: string[];
  setPlan(attemptId: string | "*", plan: StubPlan): void;
}

export function createStubScanWorker(opts: {
  storage: Storage;
  result: unknown | (() => unknown);
  failures?: FailureSwitches;
  pollsToDone?: number;
  latencyMs?: number;
}): StubScanWorker {
  const plans = new Map<string, StubPlan>();
  const counters = new Map<string, { start: number; status: number }>();
  const jobs = new Map<string, Job>();
  const sleep = () => (opts.latencyMs ? new Promise((r) => setTimeout(r, opts.latencyMs)) : Promise.resolve());
  const planFor = (id: string): StubPlan => ({ ...plans.get("*"), ...plans.get(id) });
  const count = (id: string) => {
    let c = counters.get(id);
    if (!c) counters.set(id, (c = { start: 0, status: 0 }));
    return c;
  };
  const switchOn = async (attemptId: string, userId?: string) => {
    if (await opts.failures?.isOn("modal", { attemptId, userId })) throw new WorkerError("worker_unavailable", "The scan worker is unavailable (failure drill)", true);
  };

  const statusOf = (id: string, job: Job): WorkerStatus => {
    if (worker.cancelled.includes(id)) return { state: "error", step: "frames", done: false, error: { code: "cancelled", message: "The scan was cancelled", retryable: true }, reviewSkipped: false };
    const total = job.plan.pollsToDone ?? opts.pollsToDone ?? 2;
    const errAt = job.plan.errorAtStep ? SCAN_STEPS.indexOf(job.plan.errorAtStep) : -1;
    const idx = Math.min(SCAN_STEPS.length - 1, Math.floor((job.polls / Math.max(1, total)) * (SCAN_STEPS.length - 1)));
    if (job.plan.terminalError && (errAt < 0 || idx >= errAt)) {
      return { state: "error", step: errAt >= 0 ? SCAN_STEPS[errAt]! : SCAN_STEPS[idx]!, done: false, error: job.plan.terminalError, reviewSkipped: false };
    }
    if (job.polls >= total) return { state: "done", step: "done", done: true, error: null, reviewSkipped: Boolean(job.plan.reviewSkipped), costUsd: 0.2 };
    return { state: job.polls === 0 ? "queued" : "running", step: SCAN_STEPS[idx]!, done: false, error: null, reviewSkipped: false };
  };

  const worker: StubScanWorker = {
    kind: "stub",
    jobs,
    startCalls: 0,
    statusCalls: 0,
    cancelled: [],
    setPlan: (id, plan) => void plans.set(id, plan),
    configured: () => true,

    async start({ attemptId, userId }) {
      worker.startCalls++;
      await sleep();
      await switchOn(attemptId, userId);
      const plan = planFor(attemptId);
      const c = count(attemptId);
      c.start++;
      if (plan.startError) throw new WorkerError(plan.startError.code, plan.startError.message, false);
      if (plan.alwaysFailStart || c.start <= (plan.failStart ?? 0)) throw new WorkerError("worker_unavailable", "Stub worker unavailable", true);
      let job = jobs.get(attemptId);
      if (!job) jobs.set(attemptId, (job = { polls: 0, plan }));
      if (c.start <= (plan.failStart ?? 0) + (plan.loseStartResponses ?? 0)) throw new WorkerError("worker_unavailable", "Stub worker start response lost", true);
      return statusOf(attemptId, job);
    },

    async status({ attemptId, userId }) {
      worker.statusCalls++;
      await sleep();
      await switchOn(attemptId, userId);
      const plan = planFor(attemptId);
      const c = count(attemptId);
      c.status++;
      if (c.status <= (plan.failStatus ?? 0)) throw new WorkerError("worker_unavailable", "Stub worker status unavailable", true);
      const job = jobs.get(attemptId);
      if (!job) return { state: "unknown", step: "frames", done: false, error: null, reviewSkipped: false };
      job.polls++;
      return statusOf(attemptId, job);
    },

    async collectResult({ attemptId, resultKey }) {
      const job = jobs.get(attemptId);
      const raw = job?.plan.result ?? (typeof opts.result === "function" ? (opts.result as () => unknown)() : opts.result);
      const body = { ...(raw as object), job_id: attemptId, review_skipped: Boolean(job?.plan.reviewSkipped) };
      await opts.storage.put(resultKey, JSON.stringify(body), "application/json");
    },

    async cancel({ attemptId }) {
      if (!worker.cancelled.includes(attemptId)) worker.cancelled.push(attemptId);
    },

    probe: async () => true,
  };
  return worker;
}
