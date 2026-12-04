import { DbUnavailableError, type Repository } from "@roomfit/adapters";

/**
 * How long the database check waits for one ping. Generous on purpose: on AWS the ping goes to the `dbProbe` Lambda,
 * which is called only a few times every 5 minutes and so often starts cold (in-VPC start, the whole app, the S3
 * failure-switch read, the database password from Secrets Manager (up to 1.2 s, before the connect timer starts), TLS
 * to RDS). A stopped RDS still answers well inside it: `dbProbe`'s connect
 * timeout is 2 s.
 */
export const DB_PING_MS = 10_000;

export type DbState = "up" | "unavailable" | "timeout";

/**
 * Checks the database with one `repo.ping()` (on AWS: the `dbProbe` Lambda). "up": it answered. "unavailable": the
 * ping failed with DbUnavailableError (refused, connect timeout, `dbProbe` couldn't start or reach RDS). "timeout":
 * no answer within `timeoutMs`. Any other ping error (wrong DB_PROBE_FUNCTION_NAME, LabRole denied, bad credentials)
 * is thrown. No retry: a second invoke while the first `dbProbe` is still busy would only start another cold copy.
 */
export async function checkDb(repo: Pick<Repository, "ping">, timeoutMs = DB_PING_MS): Promise<DbState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  // Never rejects: a ping that settles after losing the race can't become an unhandled rejection.
  const ping = repo.ping({ timeoutMs }).then(
    (ok) => (ok === true ? ("up" as const) : ("unavailable" as const)),
    (e: unknown) => (e instanceof DbUnavailableError ? ("unavailable" as const) : { error: e }),
  );
  try {
    const r = await Promise.race([ping, timeout]);
    if (typeof r === "object") throw r.error;
    return r;
  } finally {
    clearTimeout(timer);
  }
}
