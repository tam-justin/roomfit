import type { ApiEvent, AsyncConfigSource, LambdaContext } from "@roomfit/adapters";
import { createApp, type App } from "./app.js";
import { runJob, type FailIn, type Job, type ScanState } from "@roomfit/adapters";
import { makeMigrate } from "./handlers/migrate.js";
import { unlessDbUnavailable } from "./scheduled.js";
import { defaultConfigSource, handleDbInvoke, handleDbProbeInvoke, loadConfigAsync, type DbInvokeEvent } from "@roomfit/adapters";

/**
 * Lambda entry points (one esbuild bundle per export at deploy time). Each awaits ONE init promise per cold start:
 * the config is loaded through the async source (Secrets Manager on AWS, env locally) and the app is built from it.
 * A failed init is not cached, so the next invocation retries it. Nothing here changes between local and AWS —
 * only packages/adapters does (`defaultConfigSource()` reads the `roomfit/app` secret when RUNTIME=aws).
 */
let source: AsyncConfigSource = defaultConfigSource();
let init: Promise<App> | null = null;

/** Swaps the config source before the first event (deploy-time AWS source; tests). Resets the cached init. */
export function configureSource(s: AsyncConfigSource): void {
  source = s;
  init = null;
}

export function getApp(): Promise<App> {
  if (!init) {
    const p = loadConfigAsync(source).then((config) => createApp(config));
    init = p;
    p.catch(() => {
      if (init === p) init = null;
    });
  }
  return init;
}

export const health = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.health(e, c);
export const createRoom = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.createRoom(e, c);
export const startScan = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.startScan(e, c);
export const rooms = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.rooms(e, c);
export const chat = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.chat(e, c);
export const product = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.product(e, c);
export const adminFailures = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.adminFailures(e, c);

export const scanStart = async (s: ScanState) => (await getApp()).steps.scanStart(s);
export const scanCheck = async (s: ScanState) => (await getApp()).steps.scanCheck(s);
export const scanCancel = async (s: ScanState) => (await getApp()).steps.scanCancel(s);
export const scanSave = async (s: ScanState) => (await getApp()).steps.scanSave(s);
export const scanFail = async (s: FailIn) => (await getApp()).steps.scanFail(s);
/**
 * EventBridge schedule: (re)starts the workflow for every active attempt (local: resumes them in-process).
 * Skipped with one info line when the database check fails as unavailable or gets no answer in 10 s (e.g. RDS stopped).
 */
export const reconcile = async () => {
  const app = await getApp();
  return unlessDbUnavailable(app.deps, "reconcile", async () => ({ started: await app.deps.workflow.boot() }));
};
/**
 * The internal `db` Lambda (inside the VPC): outside-VPC Lambdas invoke it with `{ op, args }` for every database
 * call (`createLambdaRepository`). Only named repository ops are accepted; never raw SQL.
 */
export const db = async (e: DbInvokeEvent) => handleDbInvoke((await getApp()).deps.repo, e);
/**
 * The internal `dbProbe` Lambda (inside the VPC): answers `ping` only, for the scheduled jobs and GET /status. Its
 * failures while RDS is stopped stay out of `db`'s error metric, which the Lambda-errors alarm watches.
 */
export const dbProbe = async (e: DbInvokeEvent) => handleDbProbeInvoke((await getApp()).deps.repo, e);
/** EventBridge schedule: the reservation sweeper. Skipped like `reconcile` when the database is unavailable. */
export const sweepReservations = async () => {
  const app = await getApp();
  return unlessDbUnavailable(app.deps, "sweepReservations", () => app.sweep({}));
};
/** The part of an SQS event the worker reads. */
export interface SqsEvent {
  Records: { messageId: string; body: string }[];
}

/**
 * Background jobs (not an API route): consumes the `roomfit-jobs` SQS queue (batch size 1). Each record's body is
 * `{ kind: "chat" | "product", jobId, userId, roomId }`, run by kind; the job reads its row first and does nothing
 * when it is no longer running (SQS can deliver twice). Outside the VPC (calls Gemini/Groq; reaches the database
 * through the internal `db` Lambda); timeout 150 s for the ~120 s chat budget. A malformed record is logged and
 * dropped; a thrown error fails the batch and SQS redelivers it (up to 3 deliveries, then `roomfit-jobs-failed`).
 * A redelivery never repeats a paid AI call: the job claims its row first, so a claimed job stops there; the
 * sweeper then fails a row that never finished.
 */
export const jobWorker = async (event: SqsEvent) => {
  const app = await getApp();
  for (const record of event.Records) {
    const job = parseJob(record.body);
    if (!job) {
      app.deps.log.error("job worker: malformed message dropped", { messageId: record.messageId });
      continue;
    }
    await runJob(app.jobs, job);
  }
};

function parseJob(body: string): Job | null {
  try {
    const j = JSON.parse(body) as Partial<Job>;
    if ((j.kind === "chat" || j.kind === "product") && typeof j.jobId === "string" && typeof j.userId === "string" && typeof j.roomId === "string") {
      return { kind: j.kind, jobId: j.jobId, userId: j.userId, roomId: j.roomId };
    }
  } catch {
    // fall through
  }
  return null;
}
export const migrate = async (input: { dir?: string } = {}) => makeMigrate(await loadConfigAsync(source))(input);
