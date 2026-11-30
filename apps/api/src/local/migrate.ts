import { loadConfig } from "@roomfit/adapters";
import { makeMigrate } from "../handlers/migrate.js";
import { requireDevAuthSecret } from "./server.js";

/** `npm run migrate`: thin wrapper around the Lambda-shaped migrate handler. Runs first in `npm run dev`. */
const config = loadConfig();
requireDevAuthSecret(config);
try {
  const out = await makeMigrate(config)({});
  console.log(JSON.stringify({ msg: "migrations done", applied: out.applied, alreadyApplied: out.skipped.length }));
} catch (e) {
  console.error(`Migration failed: ${(e as Error).message}`);
  process.exit(1);
}
