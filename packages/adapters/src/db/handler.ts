import { REPOSITORY_OPS, type Repository } from "./types.js";

/** The internal `db` Lambda's event: one named repository op and its JSON args. */
export interface DbInvokeEvent {
  op: string;
  args?: unknown;
}

const OPS = new Set<string>(REPOSITORY_OPS);

/**
 * Body of the internal `dbProbe` Lambda (inside the VPC, same code as `db`): answers `ping` only. The scheduled jobs
 * and GET /status check the database through it, so their pings while RDS is stopped (expected between sessions)
 * fail this function, not `db`, and a Lambda-errors alarm on `db` sees only real operation failures.
 */
export async function handleDbProbeInvoke(repo: Repository, event: DbInvokeEvent): Promise<unknown> {
  if (event?.op !== "ping") throw new Error(`The db probe only answers ping, not ${String(event?.op)}`);
  return handleDbInvoke(repo, event);
}

/**
 * Body of the internal `db` Lambda (inside the VPC): runs one named op on the pg repository. Only names in
 * `REPOSITORY_OPS` are accepted, so callers can never run raw SQL or reach `close`. A thrown DbUnavailableError
 * keeps its name, which Lambda reports as the `errorType` that `createLambdaRepository` maps back.
 */
export async function handleDbInvoke(repo: Repository, event: DbInvokeEvent): Promise<unknown> {
  const op = event?.op;
  if (typeof op !== "string" || !OPS.has(op)) throw new Error(`Unknown repository op: ${String(op)}`);
  const fn = repo[op as (typeof REPOSITORY_OPS)[number]] as (a: unknown) => Promise<unknown>;
  const out = await fn.call(repo, event.args ?? {});
  // Lambda serialises the return value as JSON; undefined would arrive as an empty payload.
  return out === undefined ? null : out;
}
