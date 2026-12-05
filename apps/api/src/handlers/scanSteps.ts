import {
  DbUnavailableError,
  InjectedFailureError,
  WorkerError,
  type AttemptError,
  type AttemptRow,
  type StepHandler,
  type WorkflowSteps,
} from "@roomfit/adapters";
import { convertScanResult } from "@roomfit/schema";
import type { Deps } from "../deps.js";
import { attemptFailureKey, roomPrefix } from "../keys.js";
import { storeThumbnail } from "../thumbnail.js";

/**
 * Scan failures the user caused, not the system: refunded, no alert, and on AWS the execution ends in the `Rejected`
 * Succeed state (serverless.yml) so the scan-failed alarm only counts real faults. Keep the two lists equal.
 */
export const USER_CAUSED_FAILURES: ReadonlySet<string> = new Set(["invalid_video"]);

/**
 * Scan workflow steps, Lambda-shaped. The local runner and Step Functions call these same functions.
 * Thrown errors are transient (retried 2/8/32 s; save with its own ≤ 5 min policy); terminal outcomes are
 * returned as `{ next: "fail", error }`. Inputs/outputs carry only IDs, statuses and storage keys.
 * AWS placement: scan-start and scan-check outside the VPC (call Modal), scan-save and scan-fail inside.
 */
export function makeScanSteps(deps: Deps): WorkflowSteps {
  const { repo, storage, scanWorker, failures, log } = deps;

  const injected = async (target: string, attemptId: string, userId: string) => {
    if (await failures.isOn("lambda_error", { attemptId, userId, target })) throw new InjectedFailureError("lambda_error");
  };

  const scanStart: WorkflowSteps["scanStart"] = async (s) => {
    await injected("scan-start", s.attemptId, s.userId);
    const a = await repo.getAttempt({ attemptId: s.attemptId });
    if (!a || !a.isCurrent || a.state === "succeeded" || a.state === "failed" || a.state === "cancelled") return { next: "stop" };
    if (a.mode === "save_only") {
      await repo.recordAttemptProgress({ attemptId: a.id, state: "saving" });
      return { next: "save" };
    }
    if (!a.videoKey) {
      return { next: "fail", error: { code: "video_missing", message: "This scan has no uploaded video.", retryable: true, step: a.step } };
    }
    // Never calling the worker is the one case a paid attempt is refunded without a definite rejection.
    if (!scanWorker.configured()) {
      return { next: "fail", error: { code: "worker_not_configured", message: "The scan service isn't connected on this computer yet.", retryable: true, step: a.step } };
    }
    // The job id (= attempt id, Modal's job_id) is recorded in its own write BEFORE the worker is called: from here
    // on paid work may have started, so a later failure is never refunded as "never reached the worker".
    if (!a.workerJobId && !(await repo.recordAttemptProgress({ attemptId: a.id, workerJobId: a.id }))) return { next: "stop" };
    try {
      const ws = await scanWorker.start({ attemptId: a.id, userId: s.userId, videoKey: a.videoKey, resultKey: s.resultKey });
      if (ws.state === "error" && ws.error) return { next: "fail", error: { ...ws.error, step: ws.step } };
      await repo.recordAttemptProgress({ attemptId: a.id, state: "running", step: ws.step, workerJobId: a.id });
      return { next: "check" };
    } catch (e) {
      if (e instanceof WorkerError && !e.retryable) return { next: "fail", error: { code: e.code, message: e.message, retryable: true, step: a.step } };
      throw e;
    }
  };

  /** Best-effort stop of a job nobody wants any more; never fails the step that asked for it. */
  const cancelJob = async (s: { attemptId: string; userId: string }, why: string) => {
    try {
      await scanWorker.cancel({ attemptId: s.attemptId, userId: s.userId });
      log.info("scan job cancelled", { attemptId: s.attemptId, why });
    } catch (e) {
      log.warn("scan job cancel failed", { attemptId: s.attemptId, why, error: e });
    }
  };

  const scanCheck: WorkflowSteps["scanCheck"] = async (s) => {
    await injected("scan-check", s.attemptId, s.userId);
    const ws = await scanWorker.status({ attemptId: s.attemptId, userId: s.userId });
    if (ws.state === "unknown") return { next: "start" }; // lost start: start again (idempotent by attempt id)
    // Progress is best effort: an unavailable database must not stop or fail the worker.
    // `saving` is recorded only once the result is in storage (below), so a crash in between resumes at
    // check (result collected again from the finished job), never at a save with no result.
    let active: boolean | null = null;
    try {
      active = await repo.recordAttemptProgress({
        attemptId: s.attemptId,
        state: "running",
        step: ws.step,
        costUsd: ws.costUsd,
        reviewSkipped: ws.reviewSkipped || undefined,
      });
    } catch (e) {
      if (!(e instanceof DbUnavailableError)) throw e;
    }
    if (active === false) {
      // Room deleted or attempt superseded: the job's result can never be published, so stop paying for it.
      if (!ws.done && ws.state !== "error") await cancelJob(s, "attempt no longer active");
      return { next: "stop" };
    }
    if (ws.state === "error" && ws.error) return { next: "fail", step: ws.step, error: { ...ws.error, step: ws.step } };
    if (ws.done) {
      await scanWorker.collectResult({ attemptId: s.attemptId, userId: s.userId, resultKey: s.resultKey });
      try {
        if ((await repo.recordAttemptProgress({ attemptId: s.attemptId, state: "saving", step: "done" })) === false) return { next: "stop" };
      } catch (e) {
        if (!(e instanceof DbUnavailableError)) throw e;
      }
      return { next: "save", step: "done" };
    }
    return { next: "wait", step: ws.step };
  };

  /** Before scan-fail (timeout or any failure): stop the worker job, unless the worker was never called. */
  const scanCancel: WorkflowSteps["scanCancel"] = async (s) => {
    const a = await repo.getAttempt({ attemptId: s.attemptId }).catch(() => null);
    if (a && !a.workerJobId) return { next: "done" };
    await cancelJob(s, "attempt timed out or failed");
    return { next: "done" };
  };

  const scanSave: WorkflowSteps["scanSave"] = async (s) => {
    await injected("scan-save", s.attemptId, s.userId);
    const text = await storage.getText(s.resultKey);
    if (text === null) return { next: "fail", error: { code: "result_missing", message: "The scan finished but its result is missing", retryable: true, step: "cleanup" } };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { next: "fail", error: { code: "unusable_result", message: "The scan result is not readable", retryable: true, step: "cleanup" } };
    }
    const conv = convertScanResult(raw);
    if (!conv.ok) return { next: "fail", error: { code: "unusable_result", message: `The scan result can't be used: ${conv.reason}`, retryable: true, step: "cleanup" } };
    const out = await repo.saveScanResult({
      attemptId: s.attemptId,
      layout: conv.room,
      status: conv.status,
      resultKey: s.resultKey,
      reviewSkipped: (raw as { review_skipped?: unknown })?.review_skipped === true,
    });
    if (out.kind === "stale") {
      log.info("scan result not published (attempt stale or room deleted)", { attemptId: s.attemptId, roomId: s.roomId });
      return { next: "stop" };
    }
    // Also on `already` (a retried save whose thumbnail write may have been lost); the write is idempotent.
    if (out.version >= 1) await storeThumbnail(deps, out.roomId, out.version, conv.room);
    return { next: "done" };
  };

  const scanFail: WorkflowSteps["scanFail"] = async ({ error, ...s }) => {
    const err: AttemptError = { code: error.code, message: error.message.slice(0, 300), retryable: error.retryable, step: error.step };
    // The raw text stays internal (log, failure.json, attempt row); users see a fixed message per code (views.ts).
    log.warn("scan attempt failed", { attemptId: s.attemptId, roomId: s.roomId, code: err.code, step: err.step, detail: err.message });
    await storage
      .put(attemptFailureKey(s.roomId, s.attemptId), JSON.stringify({ attemptId: s.attemptId, error: err, at: new Date().toISOString() }), "application/json")
      .catch(() => {});
    const userCaused = USER_CAUSED_FAILURES.has(err.code);
    const out = await repo.failAttempt({ attemptId: s.attemptId, error: err, refund: userCaused });
    // The user's own mistake (a video we can't use) needs no person: the user is told and gets the scan back.
    if (out.kind === "failed" && !userCaused) {
      await deps.alerts.notify({
        subject: "Roomfit scan failed",
        message: `Attempt ${s.attemptId} failed at step ${err.step ?? "?"}: ${err.code}`,
        attemptId: s.attemptId,
        roomId: s.roomId,
        code: err.code,
      });
    }
    return { next: "done" };
  };

  const reconcile: WorkflowSteps["reconcile"] = async ({ pageSize = 100 } = {}) => {
    const active: AttemptRow[] = [];
    for (let after: { createdAt: string; id: string } | undefined; ; ) {
      const page = await repo.listActiveAttempts({ limit: pageSize, after });
      active.push(...page);
      if (page.length < pageSize) break;
      const last = page[page.length - 1]!;
      after = { createdAt: last.createdAt, id: last.id };
    }
    return {
      attempts: await Promise.all(
        active.map(async (a) => {
          const base = { attemptId: a.id, roomId: a.roomId, userId: a.userId, resultKey: a.resultKey ?? "", createdAt: a.createdAt };
          // scan-fail writes failure.json first: an attempt still active with one is a failure that wasn't recorded
          // (scan-fail exhausted its retries, or the runner stopped). Finish it with its original error.
          const error = await pendingFailure(a.roomId, a.id);
          if (error) return { ...base, phase: "fail" as const, error };
          return { ...base, phase: a.mode === "save_only" || a.state === "saving" ? ("save" as const) : a.state === "queued" && !a.workerJobId ? ("start" as const) : ("check" as const) };
        }),
      ),
    };
  };

  const pendingFailure = async (roomId: string, attemptId: string): Promise<AttemptError | null> => {
    const text = await storage.getText(attemptFailureKey(roomId, attemptId)).catch(() => null);
    if (!text) return null;
    try {
      const e = (JSON.parse(text) as { error?: Partial<AttemptError> }).error;
      if (typeof e?.code !== "string" || typeof e.message !== "string") return null;
      return { code: e.code, message: e.message, retryable: e.retryable !== false, ...(typeof e.step === "string" ? { step: e.step } : {}) };
    } catch {
      return null;
    }
  };

  return { scanStart, scanCheck, scanCancel, scanSave, scanFail, reconcile };
}

/**
 * Scheduled sweeper for abandoned uploads: an unconsumed reservation past its time is marked `expired`, the room's
 * storage folder (a partial or abandoned upload) is deleted, and only then the `uploading` room. A failed storage
 * delete keeps the room, so the next sweep retries it instead of leaving an orphaned folder.
 */
export function makeSweepReservations(deps: Deps): StepHandler<Record<string, never>, { expired: number }> {
  return async () => {
    const due = await deps.repo.expireReservations({});
    const cleaned: string[] = [];
    for (const g of due) {
      try {
        await deps.storage.deletePrefix(roomPrefix(g.roomId));
        cleaned.push(g.roomId);
      } catch (e) {
        deps.log.warn("abandoned upload cleanup failed; retried next sweep", { roomId: g.roomId, error: e });
      }
    }
    const expired = await deps.repo.deleteExpiredRooms({ roomIds: cleaned });
    if (expired) deps.log.info("expired upload reservations", { count: expired });
    return { expired };
  };
}
