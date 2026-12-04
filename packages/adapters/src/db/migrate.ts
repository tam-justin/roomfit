import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { INVALID_PASSWORD_CODE, markDbPasswordStale, pgConfigFrom, prepareDbPassword } from "./connection.js";

/**
 * Applies `*.sql` files in filename order, each in its own transaction, recorded in `schema_migrations`.
 * Locally run by `npm run migrate`; on AWS by the one-off `migrate` Lambda inside the VPC (files bundled with it).
 */
export async function runMigrations(opts: { connectionString: string; dir: string; connectTimeoutMs?: number }): Promise<{ applied: string[]; skipped: string[] }> {
  // A stopped or unreachable database fails fast instead of waiting for the OS TCP timeout (or the Lambda's 300 s).
  const config = { ...pgConfigFrom(opts.connectionString), connectionTimeoutMillis: opts.connectTimeoutMs ?? 5000 };
  // Read a Secrets Manager password before opening the socket, so a failed fetch leaves no half-open connection.
  await prepareDbPassword(config);
  const client = new pg.Client(config);
  await client.connect().catch((e: unknown) => {
    // A changed migrator password: read the secret again on the next run instead of reusing the cached one.
    if ((e as { code?: string })?.code === INVALID_PASSWORD_CODE) markDbPasswordStale(config);
    throw e;
  });
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    // One migrator at a time.
    await client.query(`SELECT pg_advisory_lock(486486)`);
    const files = (await readdir(opts.dir)).filter((f) => f.endsWith(".sql")).sort();
    const done = new Set((await client.query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name as string));
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const f of files) {
      if (done.has(f)) {
        skipped.push(f);
        continue;
      }
      const sql = await readFile(join(opts.dir, f), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query(`INSERT INTO schema_migrations (name) VALUES ($1)`, [f]);
        await client.query("COMMIT");
        applied.push(f);
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
    await client.query(`SELECT pg_advisory_unlock(486486)`);
    return { applied, skipped };
  } finally {
    await client.end();
  }
}
