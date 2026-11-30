import type { Logger } from "../log.js";
import { runJob, type Job, type Tasks, type TaskHandlers } from "./types.js";

/**
 * Local task runner: each job is a promise in this process. A job lost to an API restart stays running in the
 * database until the sweeper (or the next poll of it) fails it 3 minutes after it was created.
 */
export function createLocalTasks(opts: { handlers: TaskHandlers; log: Logger }): Tasks {
  const running = new Map<string, Promise<void>>();
  let stopped = false;
  return {
    kind: "local",
    async start(job) {
      if (stopped) throw new Error("The task runner is shutting down");
      if (running.has(job.jobId)) return;
      const p = Promise.resolve()
        .then(() => runJob(opts.handlers, job))
        .then(
          () => undefined,
          (e) => opts.log.error("background job crashed", { kind: job.kind, jobId: job.jobId, roomId: job.roomId, error: e }),
        )
        .finally(() => running.delete(job.jobId));
      running.set(job.jobId, p);
    },
    async wait(jobId) {
      await running.get(jobId);
    },
    stop() {
      stopped = true;
    },
  };
}

/**
 * Test runner: records jobs without running them; `run` runs one (or every queued one) to completion.
 * Lets a test hold a job in `running` (e.g. to see the poll time it out). `deliver` runs a job again without
 * removing it, like a second SQS delivery.
 */
export function createManualTasks(handlers?: TaskHandlers): Tasks & {
  jobs: Job[];
  setHandlers(h: TaskHandlers): void;
  run(jobId?: string): Promise<void>;
  deliver(job: Job): Promise<unknown>;
} {
  let h = handlers;
  const jobs: Job[] = [];
  const need = () => {
    if (!h) throw new Error("manual tasks: no handlers");
    return h;
  };
  return {
    kind: "manual",
    jobs,
    setHandlers(next) {
      h = next;
    },
    async start(job) {
      if (!jobs.some((j) => j.kind === job.kind && j.jobId === job.jobId)) jobs.push(job);
    },
    async run(jobId) {
      const todo = jobId ? jobs.filter((j) => j.jobId === jobId) : [...jobs];
      for (const j of todo) {
        jobs.splice(jobs.indexOf(j), 1);
        await runJob(need(), j);
      }
    },
    deliver: (job) => runJob(need(), job),
    async wait() {},
    stop() {},
  };
}
