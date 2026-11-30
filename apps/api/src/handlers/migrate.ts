import { fileURLToPath } from "node:url";
import { runMigrations, type Config, type StepHandler } from "@roomfit/adapters";

/**
 * Lambda-shaped `migrate` handler: applies db/migrations/*.sql in order (schema_migrations table, one transaction
 * each). Locally `npm run migrate` calls it; on AWS it is the one-off migrate Lambda inside the VPC, with the SQL
 * files bundled next to it (MIGRATIONS_DIR).
 */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));

export function makeMigrate(config: Pick<Config, "databaseUrl">): StepHandler<{ dir?: string }, { applied: string[]; skipped: string[] }> {
  return async (input = {}) =>
    runMigrations({ connectionString: config.databaseUrl, dir: input.dir ?? process.env.MIGRATIONS_DIR ?? DEFAULT_MIGRATIONS_DIR });
}
