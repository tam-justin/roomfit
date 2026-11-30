import express from "express";
import { devAuthSecretProblem, loadConfig, type Config, type LocalWorkflowTiming } from "@roomfit/adapters";
import { createApp, type App } from "../app.js";
import type { DepsOverrides } from "../deps.js";
import { errorBody } from "../http.js";
import { createGateway } from "./gateway.js";

/**
 * Local API server (Express 5), bound to 127.0.0.1 only. Converts each request into an API Gateway REST v1 event
 * via the local gateway, and runs the local workflow runner (resuming active attempts on boot and re-running
 * `reconcile` every minute, so attempts stranded by a long database outage are resumed or failed) plus the
 * reservation sweeper.
 */
export const LISTEN_HOST = "127.0.0.1";

export async function startServer(opts: {
  config?: Config;
  overrides?: DepsOverrides;
  timing?: LocalWorkflowTiming;
  port?: number;
  sweepEveryMs?: number;
  reconcileEveryMs?: number;
  label?: string;
}): Promise<{ app: App; close(): Promise<void>; port: number }> {
  const config = opts.config ?? loadConfig();
  const app = createApp(config, opts.overrides, { timing: opts.timing });
  const { deps } = app;
  await deps.storage.ensureBucket();
  const invoke = createGateway(app);

  const server = express();
  server.disable("x-powered-by");
  server.use(express.raw({ type: () => true, limit: "2mb" }));
  server.use(async (req, res) => {
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query)) if (typeof v === "string") query[k] = v;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const body = Buffer.isBuffer(req.body) && req.body.length ? req.body.toString("utf8") : null;
    // Like API Gateway's requestContext.identity.sourceIp: the socket peer, never a client-supplied header.
    const out = await invoke({ method: req.method, path: req.path, headers, query, body, sourceIp: req.socket.remoteAddress });
    res.status(out.statusCode).set(out.headers).send(out.body);
  });
  // Body over the Express limit, malformed requests: same error shape (CORS added for allowed origins).
  server.use((err: { status?: number; type?: string }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const origin = req.headers.origin;
    if (origin && config.webOrigins.includes(origin)) res.set({ "Access-Control-Allow-Origin": origin, Vary: "Origin" });
    const status = err.status === 413 ? 413 : 400;
    res.status(status).json(errorBody(status === 413 ? "payload_too_large" : "invalid_request", status === 413 ? "The request is too large." : "The request couldn't be read."));
  });

  const requestedPort = opts.port ?? config.apiPort;
  const http = await new Promise<import("node:http").Server>((resolve, reject) => {
    const s = server.listen(requestedPort, LISTEN_HOST, () => resolve(s));
    s.once("error", reject);
  });
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : requestedPort;

  const resumed = await deps.workflow.boot().catch((e) => {
    deps.log.error("workflow boot failed (the periodic reconcile will resume active attempts)", { error: e });
    return 0;
  });
  const sweepEvery = opts.sweepEveryMs ?? 60_000;
  const sweeper = setInterval(() => void app.sweep({}).catch((e) => deps.log.warn("reservation sweep failed", { error: e })), sweepEvery);
  void app.sweep({}).catch(() => {});
  // boot() is idempotent per attempt (start() skips attempts already running in this process).
  const reconciler = setInterval(
    () => void deps.workflow.boot().catch((e) => deps.log.warn("periodic reconcile failed", { error: e })),
    opts.reconcileEveryMs ?? 60_000,
  );

  deps.log.info(`${opts.label ?? "Roomfit API"} listening`, { host: LISTEN_HOST, port, scanWorker: deps.scanWorker.kind, resumedAttempts: resumed });
  if (!deps.scanWorker.configured()) deps.log.warn("scan worker not configured: set MODAL_SCAN_URL and MODAL_SCAN_KEY in .env.local (scans will fail until then)");

  return {
    app,
    port,
    async close() {
      clearInterval(sweeper);
      clearInterval(reconciler);
      await new Promise<void>((r) => http.close(() => r()));
      await app.close();
    },
  };
}

/** Exits with a one-line fix when the local dev-login secret is the placeholder or too short. */
export function requireDevAuthSecret(config: Config): void {
  const problem = config.runtime === "local" ? devAuthSecretProblem(config.devAuthSecret) : null;
  if (!problem) return;
  console.error(
    `\n${problem}, so dev sign-in tokens could be forged.\n` +
      `Fix: put a fresh secret in .env.local, e.g.\n\n  echo "DEV_AUTH_SECRET=$(openssl rand -base64 48)" >> .env.local\n\n` +
      `(remove the old DEV_AUTH_SECRET line first), then run the command again.\n`,
  );
  process.exit(1);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const config = loadConfig();
  requireDevAuthSecret(config);
  const s = await startServer({ config });
  const shutdown = async () => {
    await s.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
