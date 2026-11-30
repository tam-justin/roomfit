import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { pgConfigFrom } from "./connection.js";

/**
 * Applies `*.sql` files in filename order, each in its own transaction, recorded in `schema_migrations`.
 * Locally run by `npm run migrate`; on AWS by the one-off `migrate` Lambda inside the VPC (files bundled with it).
 */
export async function runMigrations(opts: { connectionString: string; dir: string }): Promise<{ applied: string[]; skipped: string[] }> {
  const client = new pg.Client(pgConfigFrom(opts.connectionString));
  await client.connect();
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
