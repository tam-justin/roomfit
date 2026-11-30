import { parseArgs } from "node:util";
import { loadConfig } from "@roomfit/adapters";
import { createApp } from "../app.js";
import { importScan } from "../importScan.js";
import { requireDevAuthSecret } from "./server.js";

/**
 * npm run import-scan -- <run folder name or path> [--email dev@roomfit.local] [--name "My room"]
 * Relative names resolve against SCAN_RESULTS_DIR. Prints the room URL.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { email: { type: "string", default: "dev@roomfit.local" }, name: { type: "string" } },
});
const run = positionals[0];
if (!run) {
  console.error('Usage: npm run import-scan -- <run folder name or path> [--email dev@roomfit.local] [--name "My room"]');
  process.exit(2);
}

const config = loadConfig();
requireDevAuthSecret(config);
const app = createApp(config);
try {
  await app.deps.storage.ensureBucket();
  const out = await importScan(app.deps, { run, email: values.email!, name: values.name });
  console.log(`Imported ${run} for ${values.email}: ${out.walls} walls, ${out.items} items (${out.flagged} flagged), status ${out.status}, version ${out.version}`);
  console.log(`${config.webOrigin}/rooms/${out.roomId}`);
} catch (e) {
  console.error(`Import failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await app.close();
}
