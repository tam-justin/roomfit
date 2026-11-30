import type { ApiHandler, Config, Job, LocalWorkflowTiming, StepHandler, WorkflowSteps } from "@roomfit/adapters";
import { createDeps, type Deps, type DepsOverrides } from "./deps.js";
import { makeAdminFailures } from "./handlers/adminFailures.js";
import { expireChatTurns, makeChat, makeChatTurnJob } from "./handlers/chat.js";
import { makeCreateRoom } from "./handlers/createRoom.js";
import { makeDevLogin } from "./handlers/devLogin.js";
import { makeHealth } from "./handlers/health.js";
import { expireProductLookups, makeProduct, makeProductLookupJob } from "./handlers/product.js";
import { makeRooms } from "./handlers/rooms.js";
import { makeScanSteps, makeSweepReservations } from "./handlers/scanSteps.js";
import { makeStartScan } from "./handlers/startScan.js";
import type { HandlerName } from "./routes.js";

/** Wires deps → handlers → step handlers → workflow. Used by the local server, test server, tests and lambda.ts. */
export interface App {
  deps: Deps;
  handlers: Record<HandlerName, ApiHandler>;
  steps: WorkflowSteps;
  /** Background jobs by kind (run by the local task runner, or by `jobWorker` in lambda.ts on AWS). */
  jobs: { chatTurn: (job: Job) => Promise<{ state: string }>; productLookup: (job: Job) => Promise<{ state: string }> };
  /** Reservation sweeper plus expiry of stalled product lookups and chat turns. */
  sweep: StepHandler<Record<string, never>, { expired: number; lookupsFailed: number; lookupsDeleted: number; chatTurnsFailed: number }>;
  close(): Promise<void>;
}

export function createApp(config?: Config, overrides: DepsOverrides = {}, opts: { timing?: LocalWorkflowTiming } = {}): App {
  const { deps, runtime } = createDeps(config, overrides);
  const steps = makeScanSteps(deps);
  deps.workflow = runtime.createWorkflow(steps, opts.timing);
  const jobs = { chatTurn: makeChatTurnJob(deps), productLookup: makeProductLookupJob(deps) };
  deps.tasks = runtime.createTasks(jobs);
  const sweepReservations = makeSweepReservations(deps);
  const handlers: Record<HandlerName, ApiHandler> = {
    health: makeHealth(deps),
    devLogin: makeDevLogin(deps),
    createRoom: makeCreateRoom(deps),
    startScan: makeStartScan(deps),
    rooms: makeRooms(deps),
    chat: makeChat(deps),
    product: makeProduct(deps),
    adminFailures: makeAdminFailures(deps),
  };
  return {
    deps,
    handlers,
    steps,
    jobs,
    async sweep() {
      const out = await sweepReservations({});
      const lookups = await expireProductLookups(deps);
      if (lookups.failed) deps.log.info("failed stalled product lookups", { count: lookups.failed });
      const turns = await expireChatTurns(deps);
      if (turns.failed) deps.log.info("failed stalled chat turns", { count: turns.failed });
      return { ...out, lookupsFailed: lookups.failed, lookupsDeleted: lookups.deleted, chatTurnsFailed: turns.failed };
    },
    async close() {
      deps.workflow.stop();
      deps.tasks.stop();
      await runtime.close();
    },
  };
}
