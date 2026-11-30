import type { ScanStep } from "@roomfit/schema";
import { WorkerError } from "../errors.js";
import type { FailureSwitches } from "../failures.js";
import type { ScanWorkerScope, WorkerStatus } from "./types.js";

/**
 * The Modal app's HTTP API (`/start`, `/status`, `/cancel`), shared by the local worker (Volume handoff) and the AWS
 * worker (pre-signed S3 links). Bearer key auth; every call has a timeout; Modal's own error text is never passed on.
 */
export interface ModalHttpOptions {
  url: string | undefined;
  key: string | undefined;
  failures?: FailureSwitches;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const STEPS = new Set(["frames", "3d", "walls", "furniture", "review", "cleanup", "done"]);

export function toStatus(body: Record<string, unknown>): WorkerStatus {
  const cancelled = body.state === "cancelled";
  const state = body.state === "queued" || body.state === "running" || body.state === "done" || body.state === "error" ? body.state : cancelled ? "error" : "running";
  const err = (cancelled ? { code: "cancelled", message: "The scan was cancelled", retryable: true } : body.error) as WorkerStatus["error"] | null | undefined;
  return {
    state,
    step: (STEPS.has(String(body.step)) ? body.step : "frames") as ScanStep,
    done: body.done === true,
    error: err && typeof err === "object" ? { code: String(err.code ?? "scan_failed"), message: String(err.message ?? "The scan failed"), retryable: Boolean(err.retryable) } : null,
    reviewSkipped: body.review_skipped === true,
    costUsd: typeof body.cost_estimate_usd === "number" ? body.cost_estimate_usd : undefined,
  };
}

export const UNKNOWN_STATUS: WorkerStatus = { state: "unknown", step: "frames", done: false, error: null, reviewSkipped: false };

export function createModalHttp(opts: ModalHttpOptions) {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const configured = () => Boolean(opts.url && opts.key);

  const requireConfigured = () => {
    if (!opts.url || !opts.key) {
      // User-facing; the setup hint (MODAL_SCAN_URL / MODAL_SCAN_KEY) is logged by the local server at boot.
      throw new WorkerError("worker_not_configured", "The scan service isn't connected on this computer yet.", false);
    }
    return { url: opts.url, key: opts.key };
  };

  const checkSwitch = async (scope: ScanWorkerScope) => {
    if (await opts.failures?.isOn("modal", { userId: scope.userId, attemptId: scope.attemptId })) {
      throw new WorkerError("worker_unavailable", "The scan worker is unavailable (failure drill)", true);
    }
  };

  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const { url, key } = requireConfigured();
    let res: Response;
    try {
      res = await doFetch(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new WorkerError("worker_unavailable", "Couldn't reach the scan worker", true);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  };

  const status = async (scope: ScanWorkerScope): Promise<WorkerStatus> => {
    await checkSwitch(scope);
    const r = await call("GET", `/status?job_id=${encodeURIComponent(scope.attemptId)}`);
    if (r.status === 404) return UNKNOWN_STATUS;
    if (r.status === 401) throw new WorkerError("worker_auth", "The scan service rejected this computer's key", false);
    if (r.status !== 200) throw new WorkerError("worker_unavailable", `The scan worker answered ${r.status}`, true);
    return toStatus(r.json);
  };

  /** POST /start; the body is built by the caller (Volume path or pre-signed links). */
  const start = async (body: Record<string, unknown>): Promise<WorkerStatus> => {
    const r = await call("POST", "/start", body);
    // Modal's own 400 text names request fields; it is not passed on.
    if (r.status === 400) throw new WorkerError("worker_bad_request", "The scan service refused the request", false);
    if (r.status === 401) throw new WorkerError("worker_auth", "The scan service rejected this computer's key", false);
    if (r.status !== 200) throw new WorkerError("worker_unavailable", `The scan worker answered ${r.status}`, true);
    return toStatus(r.json);
  };

  const cancel = async ({ attemptId, userId }: ScanWorkerScope): Promise<void> => {
    requireConfigured();
    await checkSwitch({ attemptId, userId });
    const r = await call("POST", "/cancel", { job_id: attemptId });
    if (r.status === 200 || r.status === 404) return; // cancelled, already over, or never started
    if (r.status === 401) throw new WorkerError("worker_auth", "The scan service rejected this computer's key", false);
    throw new WorkerError("worker_unavailable", `The scan worker answered ${r.status}`, true);
  };

  const probe = async (): Promise<boolean> => {
    if (!configured()) return false;
    try {
      const r = await call("GET", `/status?job_id=healthcheck`);
      return r.status === 404 || r.status === 200;
    } catch {
      return false;
    }
  };

  return { configured, requireConfigured, checkSwitch, status, start, cancel, probe };
}
