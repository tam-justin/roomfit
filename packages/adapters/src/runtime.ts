import { createAiClient, type AiClient } from "./ai/index.js";
import { createLogAlerts, type Alerts } from "./alerts.js";
import { createDevAuth, type DevAuth } from "./auth.js";
import type { Config } from "./config.js";
import { createLambdaRepository, createPgRepository, type Repository } from "./db/index.js";
import { createStorageFailureSwitches, type FailureSwitches } from "./failures.js";
import { createLogger, type Logger } from "./log.js";
import { createModalAwsWorker, createModalLocalWorker, type ScanWorker } from "./scanWorker/index.js";
import { createPageFetcher, noPageFetch, PAGE_FETCH_HOSTS, type PageFetcher } from "./page.js";
import { createS3Storage, type Storage } from "./storage.js";
import { createCloudflareTurnstile, type TurnstileVerifier } from "./turnstile.js";
import { createLocalTasks, createQueueTasks, type TaskHandlers, type Tasks } from "./tasks/index.js";
import { createLocalWorkflow, createStepFunctionsWorkflow, type LocalWorkflowTiming, type Workflow, type WorkflowSteps } from "./workflow/index.js";

/**
 * Picks every adapter for the configured runtime. This is the ONLY place that knows local vs AWS.
 * AWS (`RUNTIME=aws`, see DEPLOY-NOTES.md): `PLACEMENT=vpc` functions use pg against RDS (password from Secrets Manager),
 * `PLACEMENT=outside` functions reach the database through the internal `db` Lambda; workflow -> Step Functions,
 * tasks -> the `roomfit-jobs` SQS queue, scanWorker -> Modal with pre-signed S3 links, auth -> Cognito authorizer
 * claims (no dev login), alerts -> ALERT log lines in CloudWatch Logs (no SNS).
 */
export interface Runtime {
  config: Config;
  log: Logger;
  alerts: Alerts;
  storage: Storage;
  failures: FailureSwitches;
  repo: Repository;
  /** Dev-login token issuer/verifier (local only; null on AWS where Cognito issues tokens). */
  devAuth: DevAuth | null;
  turnstile: TurnstileVerifier;
  scanWorker: ScanWorker;
  /**
   * Plain HTTPS GET of an IKEA page (product lookups read the size from its title with code first). Only IKEA is
   * fetchable, whatever PRODUCT_HOST_ALLOWLIST says. `PRODUCT_PAGE_FETCH=off` (tests, `offline:check`) gives a
   * fetcher that never fetches.
   */
  fetchPage: PageFetcher;
  /** True when the real page fetcher is in use (not switched off, not a test override). */
  pageFetchConfigured: boolean;
  /** AI client whose `gemini` failure switch is scoped to this user. */
  ai(scope: { userId: string }): AiClient;
  /** True when at least one AI provider has credentials configured. */
  aiConfigured: boolean;
  createWorkflow(steps: WorkflowSteps, timing?: LocalWorkflowTiming): Workflow;
  /** Background jobs (chat turns, product lookups); the handlers live in apps/api. */
  createTasks(handlers: TaskHandlers): Tasks;
  close(): Promise<void>;
}

export type RuntimeOverrides = Partial<Omit<Runtime, "config" | "close" | "createWorkflow" | "createTasks" | "ai" | "pageFetchConfigured">> & {
  ai?: (scope: { userId: string }) => AiClient;
  /** Tests: a manual or inline task runner instead of the in-process one. */
  createTasks?: (handlers: TaskHandlers) => Tasks;
};

export function createRuntime(config: Config, overrides: RuntimeOverrides = {}): Runtime {
  const aws = config.runtime === "aws";
  const inVpc = aws && config.aws.placement === "vpc";
  const log = overrides.log ?? createLogger();
  const storage = overrides.storage ?? createS3Storage(config.s3);
  const failures = overrides.failures ?? createStorageFailureSwitches(storage);
  const repo =
    overrides.repo ??
    (aws && !inVpc
      ? createLambdaRepository({ functionName: config.aws.dbFunctionName ?? "", probeFunctionName: config.aws.dbProbeFunctionName, log })
      : createPgRepository({ connectionString: config.databaseUrl, max: config.dbPoolMax, failures, connectionTimeoutMillis: config.dbConnectTimeoutMs }));
  const aiCache = new Map<string, AiClient>();
  const ai =
    overrides.ai ??
    ((scope: { userId: string }) => {
      let c = aiCache.get(scope.userId);
      if (!c) {
        c = createAiClient({ ...config.ai, isFailing: (p) => failures.isOn(p, { userId: scope.userId }) });
        if (aiCache.size > 500) aiCache.clear();
        aiCache.set(scope.userId, c);
      }
      return c;
    });
  return {
    config,
    log,
    alerts: overrides.alerts ?? createLogAlerts(log),
    storage,
    failures,
    repo,
    // Dev login exists only locally; createDevAuth refuses a short secret.
    devAuth: overrides.devAuth ?? (config.runtime === "local" ? createDevAuth({ secret: config.devAuthSecret, adminEmails: config.adminEmails }) : null),
    turnstile: overrides.turnstile ?? createCloudflareTurnstile(config.turnstile),
    scanWorker:
      overrides.scanWorker ??
      (aws
        ? createModalAwsWorker({ url: config.modal.url, key: config.modal.key, storage, failures, inVpc })
        : createModalLocalWorker({ ...config.modal, storage, failures })),
    fetchPage: overrides.fetchPage ?? (config.productPageFetch ? createPageFetcher({ allowedHosts: [...PAGE_FETCH_HOSTS] }) : noPageFetch),
    pageFetchConfigured: !overrides.fetchPage && config.productPageFetch,
    ai,
    aiConfigured: Boolean(config.ai.vertexProject),
    createWorkflow: (steps, timing) =>
      aws ? createStepFunctionsWorkflow({ stateMachineArn: config.aws.stateMachineArn, steps, log }) : createLocalWorkflow({ steps, log, timing }),
    createTasks: overrides.createTasks ?? ((handlers) => (aws ? createQueueTasks({ queueUrl: config.aws.jobsQueueUrl }) : createLocalTasks({ handlers, log }))),
    close: () => repo.close(),
  };
}
