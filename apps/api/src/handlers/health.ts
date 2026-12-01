import { AppError, type ApiHandler } from "@roomfit/adapters";
import type { Deps } from "../deps.js";
import { checkDb } from "../dbCheck.js";
import { apiHandler, pathRouter } from "../http.js";

/**
 * GET /health: cheap liveness, touches nothing. GET /status: readiness (db, storage, scan worker configured and
 * reachable, AI and product page fetch configured), cached 30 s so the status page can't hammer anything; never starts paid work.
 * Outside the VPC on AWS. The db check pings the `dbProbe` Lambda (`checkDb`: one ping, up to 10 s), which
 * connects to RDS with the same code and settings as `db`; it doesn't exercise the `db` Lambda itself (its name and
 * invoke permission), which the first database call of any API request does.
 */
const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

export function makeHealth(deps: Deps): ApiHandler {
  let inflight: Promise<unknown> | null = null;
  const runChecks = async () => {
    const [db, storage, workerReachable] = await Promise.all([
      checkDb(deps.repo).then((s) => s === "up", () => false),
      withTimeout(deps.storage.ping(), 3000, false),
      withTimeout(deps.scanWorker.probe(), 4000, false),
    ]);
    const body = {
      ok: db && storage,
      checkedAt: new Date().toISOString(),
      checks: {
        database: db,
        storage,
        scanWorker: { kind: deps.scanWorker.kind, configured: deps.scanWorker.configured(), reachable: workerReachable },
        ai: { configured: deps.aiConfigured },
        pageFetch: { configured: deps.pageFetchConfigured },
      },
    };
    deps.statusCache = { at: Date.now(), body };
    return body;
  };
  const health = apiHandler(deps, "GET /health", async () => ({ body: { ok: true, time: new Date().toISOString() } }), { public: true });

  const status = apiHandler(
    deps,
    "GET /status",
    async () => {
      const cached = deps.statusCache;
      if (cached && Date.now() - cached.at < deps.statusCacheMs) return { body: cached.body };
      // Concurrent uncached requests share one check instead of each pinging dbProbe (up to 10 s).
      inflight ??= runChecks().finally(() => {
        inflight = null;
      });
      return { body: await inflight };
    },
    { public: true },
  );

  const fallback = apiHandler(deps, "health (no route)", async () => {
    throw new AppError(404, "not_found", "No such route.");
  }, { public: true });

  return pathRouter(deps, { "GET /health": health, "GET /status": status }, fallback);
}
