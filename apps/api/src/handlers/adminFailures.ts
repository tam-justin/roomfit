import { z } from "zod";
import { AppError, FAILURE_NAMES, MAX_SWITCH_SECONDS, validScope, type ApiHandler } from "@roomfit/adapters";
import type { Deps } from "../deps.js";
import { apiHandler, badRequest, pathRouter } from "../http.js";

/**
 * GET/POST /admin/failures — failure switches for the resilience drills (admin group only).
 * POST { name, scope: "user:<id>" | "attempt:<id>" | "all", on, ttlSeconds?, target? }. Switches always expire.
 * `target` (one route or step) is accepted only for `lambda_error` when switching on.
 * Outside the VPC on AWS (storage only).
 */
const Body = z.object({
  name: z.enum(FAILURE_NAMES),
  scope: z.string().refine(validScope, 'scope must be "all", "user:<id>" or "attempt:<id>"'),
  on: z.boolean(),
  ttlSeconds: z.number().int().min(1).max(MAX_SWITCH_SECONDS).default(600),
  target: z.string().regex(/^[A-Za-z0-9 /{}_-]{1,60}$/).optional(),
});

export function makeAdminFailures(deps: Deps): ApiHandler {
  const admin = (req: { user(): { isAdmin: boolean } }) => {
    if (!req.user().isAdmin) throw new AppError(403, "forbidden", "Only admins can change failure switches.");
  };

  const list = apiHandler(deps, "GET /admin/failures", async (req) => {
    admin(req);
    return { body: { switches: await deps.failures.list() } };
  });

  const set = apiHandler(deps, "POST /admin/failures", async (req) => {
    admin(req);
    const b = req.body(Body);
    // Only the handler-crash check knows which route it is in; any other drill with a target would never fire.
    // Clearing (on: false) still takes a target so switches stored before this check can be removed.
    if (b.on && b.target && b.name !== "lambda_error") {
      throw badRequest(`"Only this route" works only with the handler crash drill (lambda_error); remove the route for ${b.name}.`);
    }
    if (b.on) await deps.failures.set({ name: b.name, scope: b.scope, target: b.target, ttlSeconds: b.ttlSeconds });
    else await deps.failures.clear(b.name, b.scope, b.target);
    deps.log.info("failure switch changed", { by: req.identity?.userId,name: b.name, scope: b.scope, on: b.on, target: b.target });
    return { body: { switches: await deps.failures.list() } };
  });

  const fallback = apiHandler(deps, "admin (no route)", async () => {
    throw new AppError(404, "not_found", "No such route.");
  }, { public: true });

  return pathRouter(deps, { "GET /admin/failures": list, "POST /admin/failures": set }, fallback);
}
