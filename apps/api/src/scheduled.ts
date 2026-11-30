import type { Logger, Repository } from "@roomfit/adapters";
import { checkDb, DB_PING_MS } from "./dbCheck.js";

/** `cause`: the ping failed as unavailable (refused, connect timeout, `dbProbe` broken) or got no answer in 10 s. */
export type Skipped = { kind: "skipped"; reason: "db_unavailable"; job: string; cause: "unavailable" | "timeout" };

/**
 * Guard for the scheduled jobs (`reconcile`, `sweepReservations`). They run every 5 minutes whether or not the RDS
 * instance is running (it is stopped after every session), so first check the database (`checkDb`: one ping, up to
 * 10 s). Only a real outage skips the run: `DbUnavailableError` (both repositories map connection failures to it) or
 * no answer. Then the job logs one info line and returns normally: no
 * throw (the run doesn't count as a Lambda error) and no ALERT line. Any other ping error (a wrong
 * DB_PROBE_FUNCTION_NAME, LabRole denied, bad credentials) is thrown, so the run fails loudly. A wrong
 * DB_FUNCTION_NAME or an unmigrated schema passes the ping (it only reaches `dbProbe` and runs `SELECT 1`) and fails
 * later, in the job itself, also loudly. Most ways `dbProbe` itself can break (crash at start, wrong security group,
 * stale database host, missing S3 gateway endpoint, throttling) also end as a quiet skip, so a skip line while RDS is
 * running is a fault to look at (DEPLOY-NOTES).
 */
export async function unlessDbUnavailable<T>(
  deps: { repo: Pick<Repository, "ping">; log: Logger },
  job: string,
  run: () => Promise<T>,
  timeoutMs = DB_PING_MS,
): Promise<T | Skipped> {
  const state = await checkDb(deps.repo, timeoutMs);
  if (state !== "up") {
    const skipped: Skipped = { kind: "skipped", reason: "db_unavailable", job, cause: state };
    deps.log.info("scheduled job skipped", skipped);
    return skipped;
  }
  return run();
}
