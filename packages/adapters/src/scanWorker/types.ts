import type { ScanStep } from "@roomfit/schema";

/**
 * The scan worker (Modal app `roomfit-scan`). The attempt ID is the Modal job_id, so every call is idempotent:
 * `start` for an existing job returns that job and never launches a second paid run.
 *
 * Errors are thrown as WorkerError: `retryable` transport/availability errors make the workflow retry
 * (2/8/32 s); non-retryable ones (`worker_not_configured`, `invalid_video`) fail the attempt at once.
 */
export interface WorkerStatus {
  state: "queued" | "running" | "done" | "error" | "unknown";
  step: ScanStep;
  done: boolean;
  error: { code: string; message: string; retryable: boolean } | null;
  reviewSkipped: boolean;
  costUsd?: number;
}

export interface ScanWorkerScope {
  attemptId: string;
  userId?: string;
}

export interface ScanWorker {
  readonly kind: string;
  /** True when the worker can be called at all (credentials present). */
  configured(): boolean;
  /** `resultKey`: where the finished results.json must end up (the AWS worker signs a PUT link for it). */
  start(input: ScanWorkerScope & { videoKey: string; resultKey?: string }): Promise<WorkerStatus>;
  /** `state: "unknown"` when the worker has no job with this ID (lost start: call `start` again). */
  status(input: ScanWorkerScope): Promise<WorkerStatus>;
  /** Puts the finished results.json at `resultKey` in storage (on AWS the worker uploads it itself). */
  collectResult(input: ScanWorkerScope & { resultKey: string }): Promise<void>;
  /** Stops a job that is no longer wanted (timed out, superseded, room deleted). Idempotent; unknown jobs are fine. */
  cancel(input: ScanWorkerScope): Promise<void>;
  /** Cheap reachability probe for GET /status. Never starts paid work. */
  probe(): Promise<boolean>;
}
