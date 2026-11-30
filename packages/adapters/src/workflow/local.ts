import type { AttemptError } from "../db/types.js";
import type { Logger } from "../log.js";
import { RETRY_POLICY, retryDelaysSeconds, type Phase, type ResumeState, type RetrySpec, type Workflow, type WorkflowSteps } from "./types.js";

/**
 * Local workflow runner: an in-process polling loop that calls the same step handlers Step Functions will.
 * Survives an API restart because `boot()` asks the `reconcile` step for every active attempt and resumes it.
 */
export interface LocalWorkflowTiming {
  /** Milliseconds per policy second (1000 in the app; 1 in tests so 2/8/32 s become 2/8/32 ms). */
  msPerSecond?: number;
  pollIntervalSeconds?: number;
  pollDeadlineSeconds?: number;
}

/** The runner is shutting down: leave the attempt active so the next boot resumes it. */
class Stopped extends Error {}

class StepFailed extends Error {
  constructor(readonly cause: unknown) {
    super("step retries exhausted");
  }
}

function errorOf(e: unknown, step: string): AttemptError {
  const err = e as { code?: string; message?: string; name?: string };
  const code = err?.code && /^[a-z_]+$/.test(err.code) ? err.code : err?.name === "DbUnavailableError" ? "database_unavailable" : "step_failed";
  const message =
    code === "database_unavailable"
      ? "We couldn't save the scan because the database was unavailable"
      : typeof err?.message === "string" && err.message.length < 300
        ? err.message
        : "The scan failed";
  return { code, message, retryable: true, step };
}

export function createLocalWorkflow(opts: { steps: WorkflowSteps; log: Logger; timing?: LocalWorkflowTiming }): Workflow {
  const ms = opts.timing?.msPerSecond ?? 1000;
  const pollMs = (opts.timing?.pollIntervalSeconds ?? RETRY_POLICY.pollIntervalSeconds) * ms;
  const deadlineMs = (opts.timing?.pollDeadlineSeconds ?? RETRY_POLICY.pollDeadlineSeconds) * ms;
  const running = new Map<string, Promise<void>>();
  let stopped = false;
  const timers = new Map<NodeJS.Timeout, () => void>();

  const sleep = (t: number) =>
    new Promise<void>((resolve) => {
      const h = setTimeout(() => {
        timers.delete(h);
        resolve();
      }, t);
      timers.set(h, resolve);
    });

  async function withRetry<T>(name: string, spec: RetrySpec, attemptId: string, fn: () => Promise<T>): Promise<T> {
    const delays = retryDelaysSeconds(spec);
    for (let i = 0; ; i++) {
      if (stopped) throw new Stopped();
      try {
        return await fn();
      } catch (e) {
        if (stopped) throw new Stopped();
        if (i >= delays.length) throw new StepFailed(e);
        opts.log.warn("workflow step retry", { attemptId, step: name, retry: i + 1, error: e });
        await sleep(delays[i]! * ms);
      }
    }
  }

  async function execute(state: ResumeState, phase: Phase) {
    const { steps } = opts;
    const id = state.attemptId;
    let lastStep = phase === "save" ? "cleanup" : "frames";
    /** Stop the paid worker job first (best effort, skipped when the worker was never called), then fail the attempt. */
    const cancel = () =>
      withRetry("scan-cancel", RETRY_POLICY.task, id, () => steps.scanCancel(state)).catch((e) => {
        if (e instanceof Stopped) throw e;
        opts.log.warn("scan cancel failed", { attemptId: id, error: e instanceof StepFailed ? e.cause : e });
      });
    const fail = async (error: AttemptError) => {
      await cancel();
      await withRetry("scan-fail", RETRY_POLICY.fail, id, () => steps.scanFail({ ...state, error }));
    };
    try {
      // A failure decided before a crash or restart: finish it with its original error, not a new one.
      if (phase === "fail") return await fail(state.error ?? errorOf(null, lastStep));
      let next: string = phase;
      // The deadline counts from the attempt's creation (persisted), not from this process picking it up.
      const created = state.createdAt ? Date.parse(state.createdAt) : NaN;
      const started = Number.isFinite(created) ? created : Date.now();
      while (!stopped) {
        if (next === "start") {
          const out = await withRetry("scan-start", RETRY_POLICY.task, id, () => steps.scanStart(state)).catch((e) => {
            if (e instanceof StepFailed) return { next: "fail" as const, error: errorOf(e.cause, lastStep) };
            throw e;
          });
          if (out.next === "fail") return await fail(out.error ?? errorOf(null, lastStep));
          if (out.next === "stop") return;
          next = out.next;
        } else if (next === "check") {
          if (Date.now() - started > deadlineMs) {
            return await fail({ code: "worker_timeout", message: "The scan took too long and was stopped", retryable: true, step: lastStep });
          }
          await sleep(pollMs);
          if (stopped) return;
          const out = await withRetry("scan-check", RETRY_POLICY.task, id, () => steps.scanCheck(state)).catch((e) => {
            if (e instanceof StepFailed) return { next: "fail" as const, error: errorOf(e.cause, lastStep), step: undefined };
            throw e;
          });
          if (out.step) lastStep = out.step;
          if (out.next === "fail") return await fail(out.error ?? errorOf(null, lastStep));
          if (out.next === "stop") return;
          next = out.next === "wait" ? "check" : out.next;
        } else if (next === "save") {
          const out = await withRetry("scan-save", RETRY_POLICY.save, id, () => steps.scanSave(state)).catch((e) => {
            if (e instanceof StepFailed) return { next: "fail" as const, error: errorOf(e.cause, "cleanup") };
            throw e;
          });
          if (out.next === "fail") return await fail(out.error ?? errorOf(null, "cleanup"));
          return;
        } else {
          return;
        }
      }
    } catch (e) {
      if (e instanceof Stopped) return;
      opts.log.error("workflow execution crashed", { attemptId: id, error: e instanceof StepFailed ? e.cause : e });
    }
  }

  return {
    kind: "local",
    async start(state, phase = "start") {
      if (!running.has(state.attemptId)) {
        const p = execute(state, phase).finally(() => running.delete(state.attemptId));
        running.set(state.attemptId, p);
      }
      return { ref: `local:${state.attemptId}` };
    },
    async boot() {
      const { attempts } = await opts.steps.reconcile({});
      for (const a of attempts) await this.start(a, a.phase);
      if (attempts.length) opts.log.info("workflow resumed active attempts", { count: attempts.length });
      return attempts.length;
    },
    async wait(attemptId) {
      await running.get(attemptId);
    },
    stop() {
      stopped = true;
      // Wake every sleeping execution so it sees `stopped` and exits; its attempt stays active for the next boot.
      for (const [t, wake] of timers) {
        clearTimeout(t);
        wake();
      }
      timers.clear();
    },
  };
}
