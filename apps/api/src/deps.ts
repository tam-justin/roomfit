import { createRuntime, loadConfig, type Config, type Runtime, type RuntimeOverrides, type Tasks, type Workflow } from "@roomfit/adapters";
import { runChat } from "./chat/engine.js";
import { extractProduct, extractProductText } from "./product/extract.js";

/**
 * Everything a handler may use. Built from the adapters' runtime (local now, AWS at deploy) plus the app's own
 * chat engine and product extractor. Tests and the test server pass overrides (stub worker, fake Turnstile, fake AI).
 */
export interface Deps extends Omit<Runtime, "createWorkflow" | "createTasks" | "close"> {
  workflow: Workflow;
  /** Background jobs (chat turns, product lookups). */
  tasks: Tasks;
  runChat: typeof runChat;
  extractProduct: typeof extractProduct;
  extractProductText: typeof extractProductText;
  /** Cached readiness for GET /status. */
  statusCache: { at: number; body: unknown } | null;
  statusCacheMs: number;
}

export interface DepsOverrides extends RuntimeOverrides {
  runChat?: typeof runChat;
  extractProduct?: typeof extractProduct;
  extractProductText?: typeof extractProductText;
  statusCacheMs?: number;
}

/** Deps without a workflow or task runner yet: they need the step/job handlers, which need deps. */
export function createDeps(config: Config = loadConfig(), overrides: DepsOverrides = {}): { deps: Deps; runtime: Runtime } {
  const runtime = createRuntime(config, overrides);
  const { createWorkflow: _cw, createTasks: _ct, close: _c, ...rest } = runtime;
  const deps: Deps = {
    ...rest,
    workflow: null as unknown as Workflow,
    tasks: null as unknown as Tasks,
    runChat: overrides.runChat ?? runChat,
    extractProduct: overrides.extractProduct ?? extractProduct,
    extractProductText: overrides.extractProductText ?? extractProductText,
    statusCache: null,
    statusCacheMs: overrides.statusCacheMs ?? 30_000,
  };
  return { deps, runtime };
}
