/**
 * Background jobs: work that outlives the request that started it (API Gateway REST caps a request at 29 s).
 * Two kinds share one path: a chat turn (`chat`, ~120 s budget) and a product lookup (`product`, 60 s). A chat
 * message with a product link runs its lookup inside the same chat job, never as a second job.
 *
 * Job state lives only in database rows (`chat_messages`, `product_lookups`), never in the queue: the caller
 * creates the row first, then starts the job, and the job loads it by ID and stores the outcome through named
 * repository ops. So the message holds only IDs. A job may be delivered twice (SQS): it reads its row first and
 * does nothing when the row is no longer running.
 *
 * Locally `createLocalTasks` runs each job in-process (a promise); on AWS `createQueueTasks` sends one SQS message
 * to `roomfit-jobs`, consumed by the `jobWorker` Lambda (`apps/api/src/lambda.ts`).
 */
export type JobKind = "chat" | "product";

export interface Job {
  kind: JobKind;
  /** The running chat turn's ID (as a string) or the product lookup's ID. */
  jobId: string;
  userId: string;
  roomId: string;
}

export interface TaskHandlers {
  chatTurn(job: Job): Promise<unknown>;
  productLookup(job: Job): Promise<unknown>;
}

/** Runs one job with the handler for its kind (local runner, test runner, `jobWorker`). */
export function runJob(handlers: TaskHandlers, job: Job): Promise<unknown> {
  switch (job.kind) {
    case "chat":
      return handlers.chatTurn(job);
    case "product":
      return handlers.productLookup(job);
    default:
      return Promise.reject(new Error(`Unknown job kind: ${String((job as { kind?: unknown }).kind)}`));
  }
}

export interface Tasks {
  readonly kind: string;
  /** Hands the job to the background and returns (it does not wait for it). Idempotent by kind + job ID. */
  start(job: Job): Promise<void>;
  /** Local and tests: resolves once that job has finished (immediately if it isn't running here). */
  wait(jobId: string): Promise<void>;
  /** Stops accepting jobs (shutdown). Running jobs finish or are failed later by the sweeper. */
  stop(): void;
}
