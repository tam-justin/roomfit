import type { StepHandler } from "../http.js";
import type { AttemptError } from "../db/types.js";

/**
 * The scan workflow: one execution per attempt (execution name = attempt ID). The step logic lives in
 * Lambda-shaped step handlers in apps/api (`scan-start`, `scan-check`, `scan-save`, `scan-fail`, `reconcile`).
 * Locally `createLocalWorkflow` runs them in-process with the policy below; on AWS a Step Functions Standard
 * state machine (in serverless.yml) invokes the same handlers as Lambdas with the same retry data.
 * State between steps holds only IDs and storage keys.
 */
export interface ScanState {
  attemptId: string;
  roomId: string;
  userId: string;
  resultKey: string;
  /** The attempt's persisted creation time (ISO); the polling deadline counts from here, across restarts. */
  createdAt?: string;
}

/** Where an execution (re)starts. `fail`: a failure was decided but not recorded yet; finish it with `error`. */
export type Phase = "start" | "check" | "save" | "fail";

/** A resumable execution: `error` is set (with phase `fail`) for a pending failure. */
export type ResumeState = ScanState & { error?: AttemptError };

export interface StartOut {
  next: "check" | "save" | "fail" | "stop";
  error?: AttemptError;
}
export interface CheckOut {
  next: "wait" | "save" | "fail" | "stop" | "start";
  step?: string;
  error?: AttemptError;
}
export interface SaveOut {
  next: "done" | "fail" | "stop";
  error?: AttemptError;
}
export interface FailIn extends ScanState {
  error: AttemptError;
}

export interface WorkflowSteps {
  scanStart: StepHandler<ScanState, StartOut>;
  scanCheck: StepHandler<ScanState, CheckOut>;
  /**
   * Asks the worker to stop the job (best effort; skipped when the worker was never called). Outside the VPC on AWS;
   * runs before every scan-fail (polling deadline passed or any other failure).
   */
  scanCancel: StepHandler<ScanState, { next: "done" }>;
  scanSave: StepHandler<ScanState, SaveOut>;
  scanFail: StepHandler<FailIn, { next: "done" }>;
  /** Every active attempt, read page by page (`pageSize`, default 100), with pending failures as phase `fail`. */
  reconcile: StepHandler<{ pageSize?: number }, { attempts: (ResumeState & { phase: Phase })[] }>;
}

export interface Workflow {
  readonly kind: string;
  /** Starts (or returns) the execution for this attempt. Idempotent by attempt ID. */
  start(state: ResumeState, phase?: Phase): Promise<{ ref: string }>;
  /** Local: resume attempts left active by a restart (calls `reconcile`). AWS: no-op (EventBridge schedule). */
  boot(): Promise<number>;
  /** Resolves when the execution for this attempt has finished (local runner; tests). */
  wait(attemptId: string): Promise<void>;
  stop(): void;
}

/**
 * Retry policy, shared with the Step Functions definition.
 * task: 3 retries after the first call, waits 2, 8, 32 s (IntervalSeconds 2, BackoffRate 4, MaxAttempts 3).
 * save: its own bounded policy, waits 2, 4, 8 … capped at 300 s, at most 7 retries (≈ 4 min in total, ≤ 5 min).
 */
export const RETRY_POLICY = {
  task: { intervalSeconds: 2, backoffRate: 4, maxAttempts: 3 },
  save: { intervalSeconds: 2, backoffRate: 2, maxAttempts: 7, maxDelaySeconds: 300 },
  fail: { intervalSeconds: 2, backoffRate: 2, maxAttempts: 7, maxDelaySeconds: 300 },
  pollIntervalSeconds: 20,
  /** Worker polling deadline (8 min typical scan, generous for cold starts and image builds). */
  pollDeadlineSeconds: 45 * 60,
} as const;

export interface RetrySpec {
  intervalSeconds: number;
  backoffRate: number;
  maxAttempts: number;
  maxDelaySeconds?: number;
}

export function retryDelaysSeconds(p: RetrySpec): number[] {
  return Array.from({ length: p.maxAttempts }, (_, i) => Math.min(p.intervalSeconds * p.backoffRate ** i, p.maxDelaySeconds ?? Infinity));
}
