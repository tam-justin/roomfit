import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TEST_ENV } from "./env.js";

/**
 * Global setup for `npm run offline:check`: starts serverless-offline (serverless.yml, stage `local`) on its own
 * ports against the test database and bucket, waits for GET /health, and stops it after the run.
 *
 * Tests never call Modal or Gemini. Serverless v4 loads `.env.<stage>` by itself, so for stage `local` it
 * reads `.env.local` (real provider settings) into every variable the process doesn't already have. The provider
 * settings are therefore set to empty strings here (dotenv never overrides a set variable), and the run aborts
 * unless GET /status confirms no scan worker and no AI are configured.
 */
export const OFFLINE_PORT = 8790;
export const OFFLINE_LAMBDA_PORT = 3094;
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NO_PROVIDERS = [
  "MODAL_SCAN_URL",
  "MODAL_SCAN_KEY",
  "MODAL_BIN",
  "MODAL_VOLUME",
  "VERTEX_PROJECT",
  "VERTEX_LOCATION",
  "GEMINI_MODEL",
  "GOOGLE_SERVICE_ACCOUNT_JSON",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "SCAN_RESULTS_DIR",
  // Empty → the config's Cloudflare always-pass test secret, never a real one.
  "TURNSTILE_SECRET",
];

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function assertNoProviders(base: string): Promise<void> {
  const r = await fetch(`${base}/status`);
  const body = (await r.json()) as { checks?: { scanWorker?: { configured?: boolean }; ai?: { configured?: boolean }; pageFetch?: { configured?: boolean } } };
  const worker = body.checks?.scanWorker?.configured;
  const ai = body.checks?.ai?.configured;
  const pageFetch = body.checks?.pageFetch?.configured;
  if (worker !== false || ai !== false || pageFetch !== false) {
    throw new Error(
      `serverless offline has a scan worker, AI or product page fetch configured (scanWorker.configured=${worker}, ai.configured=${ai}, pageFetch.configured=${pageFetch}); refusing to run tests that could call paid services or the internet`,
    );
  }
}

export default async function setup() {
  const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, OFFLINE_PORT: String(OFFLINE_PORT), OFFLINE_LAMBDA_PORT: String(OFFLINE_LAMBDA_PORT) };
  for (const k of NO_PROVIDERS) env[k] = "";
  // Explicitly off: blank would mean the default (on) and the smoke test's IKEA link would reach ikea.com.
  env.PRODUCT_PAGE_FETCH = "off";
  // A server left over from an earlier run would answer /health and the tests would run against its old code.
  if (await answers(`http://127.0.0.1:${OFFLINE_PORT}/health`)) {
    throw new Error(`Something already answers on port ${OFFLINE_PORT} (an old serverless offline?). Stop it first: lsof -nP -iTCP:${OFFLINE_PORT} -sTCP:LISTEN`);
  }
  const child: ChildProcess = spawn("npx", ["serverless", "offline", "--stage", "local"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  const keep = (b: Buffer) => {
    output = (output + b.toString()).slice(-20_000);
    if (process.env.OFFLINE_LOG) process.stderr.write(b);
  };
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);

  const stop = async () => {
    if (child.exitCode !== null || child.pid === undefined) return;
    const kill = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        // already gone
      }
    };
    kill("SIGTERM");
    const end = Date.now() + 5000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    if (child.exitCode === null && child.signalCode === null) kill("SIGKILL");
    // The whole process group (sf-core, esbuild, Lambda workers) must be gone before the port is reused.
    kill("SIGKILL");
  };

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`serverless offline exited (${child.exitCode}):\n${output}`);
    try {
      const r = await fetch(`http://127.0.0.1:${OFFLINE_PORT}/health`);
      if (r.ok) {
        await assertNoProviders(`http://127.0.0.1:${OFFLINE_PORT}`).catch(async (e) => {
          await stop();
          throw e;
        });
        return stop;
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("serverless offline has")) throw e;
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await stop();
  throw new Error(`serverless offline didn't answer GET /health within 120 s:\n${output}`);
}
