import { DescribeExecutionCommand, SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import type { Logger } from "../log.js";
import { RETRY_POLICY, type Phase, type ResumeState, type Workflow, type WorkflowSteps } from "./types.js";

/** The two Step Functions calls the workflow makes (tests replace them). */
export interface SfnApi {
  startExecution(input: { stateMachineArn: string; name: string; input: string }): Promise<{ executionArn: string }>;
  describeExecution(executionArn: string): Promise<{ status: string }>;
}

export interface StepFunctionsWorkflowOptions {
  stateMachineArn: string | undefined;
  steps: WorkflowSteps;
  log: Logger;
  api?: SfnApi;
  now?: () => number;
}

/** Every execution name for this attempt is used up: the attempt is failed instead of restarted again. */
export class RestartsExhausted extends Error {
  constructor(readonly attemptId: string) {
    super(`Attempt ${attemptId} was restarted ${MAX_RESTARTS} times; not starting another execution`);
    this.name = "RestartsExhausted";
  }
}

/** Execution names tried per attempt: the attempt ID, then `-r1` … `-r9` for restarts of finished executions. */
export const MAX_RESTARTS = 9;

export function executionName(attemptId: string, restart: number): string {
  return restart === 0 ? attemptId : `${attemptId}-r${restart}`;
}

/** `arn:aws:states:…:stateMachine:roomfit-scan` → `arn:aws:states:…:execution:roomfit-scan:<name>`. */
export function executionArnFor(stateMachineArn: string, name: string): string {
  return `${stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
}

/** Workflow input: ScanState plus where to start, a pending failure, and the poll deadline (from `createdAt`). */
export function executionInput(state: ResumeState, phase: Phase, now: number): Record<string, unknown> {
  const created = state.createdAt ? Date.parse(state.createdAt) : NaN;
  const from = Number.isFinite(created) ? created : now;
  const deadlineAt = new Date(from + RETRY_POLICY.pollDeadlineSeconds * 1000).toISOString();
  return {
    attemptId: state.attemptId,
    roomId: state.roomId,
    userId: state.userId,
    resultKey: state.resultKey,
    ...(state.createdAt ? { createdAt: state.createdAt } : {}),
    phase,
    ...(phase === "fail" && state.error ? { error: state.error } : {}),
    deadlineAt,
  };
}

/**
 * Scan workflow on AWS: one Standard execution of the `roomfit-scan` state machine per attempt (serverless.yml).
 *
 * `start` is idempotent by attempt ID. Execution names can't be reused even after an execution ends, so it tries
 * `attemptId`, then `attemptId-r1` … `-r9`: a RUNNING execution under any of them is returned as it is; a finished
 * one (failed, timed out, aborted while the attempt is still active) moves on to the next name. The names are
 * deterministic, so two reconcile runs can't start two executions for one attempt.
 *
 * `boot` is what the `reconcile` Lambda (EventBridge, every 5 min) runs: every active attempt is (re)started at the
 * phase `reconcile` decides. `wait` and `stop` are no-ops (nothing runs in this process).
 */
export function createStepFunctionsWorkflow(opts: StepFunctionsWorkflowOptions): Workflow {
  const api = opts.api ?? defaultApi();
  const now = opts.now ?? Date.now;

  const arn = () => {
    if (!opts.stateMachineArn) throw new Error("STATE_MACHINE_ARN is not set for this function");
    return opts.stateMachineArn;
  };

  async function start(state: ResumeState, phase: Phase = "start"): Promise<{ ref: string }> {
    const stateMachineArn = arn();
    const input = JSON.stringify(executionInput(state, phase, now()));
    for (let restart = 0; restart <= MAX_RESTARTS; restart++) {
      const name = executionName(state.attemptId, restart);
      try {
        const out = await api.startExecution({ stateMachineArn, name, input });
        if (restart > 0) opts.log.info("workflow restarted", { attemptId: state.attemptId, phase, restart });
        return { ref: out.executionArn };
      } catch (e) {
        if ((e as { name?: string })?.name !== "ExecutionAlreadyExists") throw e;
      }
      const executionArn = executionArnFor(stateMachineArn, name);
      const { status } = await api.describeExecution(executionArn);
      if (status === "RUNNING" || status === "PENDING_REDRIVE") return { ref: executionArn };
    }
    throw new RestartsExhausted(state.attemptId);
  }

  return {
    kind: "step-functions",
    start,
    async boot() {
      const { attempts } = await opts.steps.reconcile({});
      let started = 0;
      for (const a of attempts) {
        try {
          await start(a, a.phase);
          started++;
        } catch (e) {
          // One bad attempt must not stop the others; the next reconcile run tries again.
          opts.log.error("reconcile could not start a workflow", { attemptId: a.attemptId, phase: a.phase, error: e });
          if (e instanceof RestartsExhausted) {
            // Otherwise the attempt stays active forever and the room answers "scan running" for good.
            const error = a.error ?? { code: "workflow_exhausted", message: "The scan kept failing and was stopped", retryable: true };
            await opts.steps.scanFail({ attemptId: a.attemptId, roomId: a.roomId, userId: a.userId, resultKey: a.resultKey, createdAt: a.createdAt, error }).catch((err: unknown) =>
              opts.log.error("could not fail an exhausted attempt", { attemptId: a.attemptId, error: err }),
            );
          }
        }
      }
      return started;
    },
    async wait() {},
    stop() {},
  };
}

function defaultApi(): SfnApi {
  let client: SFNClient | null = null;
  const c = () => (client ??= new SFNClient({}));
  return {
    async startExecution(input) {
      const out = await c().send(new StartExecutionCommand(input));
      return { executionArn: out.executionArn ?? "" };
    },
    async describeExecution(executionArn) {
      const out = await c().send(new DescribeExecutionCommand({ executionArn }));
      return { status: out.status ?? "UNKNOWN" };
    },
  };
}
