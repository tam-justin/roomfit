import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import pg from "pg";
import { AiUnavailableError, createLogger, createS3Storage, createStorageFailureSwitches, loadConfig, runMigrations, type AiClient, type AiReply, type AiRequest, type Logger, type PageFetcher } from "@roomfit/adapters";
import { createFakeTurnstile, createStubScanWorker, type StubPlan } from "@roomfit/adapters/testing";
import { loadFixture } from "@roomfit/schema/fixtures";
import { DEFAULT_MIGRATIONS_DIR } from "../handlers/migrate.js";
import { startServer } from "./server.js";

/**
 * Test entrypoint for Playwright and CI: the same server with the stub scan worker (synthetic rect-bedroom
 * result), a fake Turnstile (any token passes except "invalid") and a fake AI with recorded replies, plus fast
 * workflow timings (polls every 0.5 s; see `timing` below). No env switch selects these: only this file does. Listens on API_PORT or 8788.
 * Uses its own database (roomfit_e2e, created and migrated on boot) and bucket (roomfit-e2e), never the dev data.
 */
// No .env.local here: CI/Playwright pass env explicitly; defaults point at the docker-compose services.
const env = {
  API_PORT: "8788",
  DATABASE_URL: "postgres://roomfit:roomfit@localhost:5433/roomfit_e2e",
  S3_BUCKET: "roomfit-e2e",
  S3_ENDPOINT: "http://localhost:9000",
  S3_ACCESS_KEY: "roomfit",
  S3_SECRET_KEY: "roomfit-secret",
  DEV_AUTH_SECRET: "test-server-only-secret-never-used-outside-e2e-0123",
  ...process.env,
};
const config = loadConfig(env);

// Create the database if it's missing (via the server's default `postgres` database), then migrate it.
const dbUrl = new URL(config.databaseUrl);
const dbName = decodeURIComponent(dbUrl.pathname.slice(1));
const admin = new pg.Client({ connectionString: Object.assign(new URL(dbUrl), { pathname: "/postgres" }).toString() });
await admin.connect();
const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);
if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
await admin.end();
await runMigrations({ connectionString: config.databaseUrl, dir: DEFAULT_MIGRATIONS_DIR });

const storage = createS3Storage(config.s3);
const failures = createStorageFailureSwitches(storage, { cacheMs: 1000 });

/**
 * Recorded chat replies, keyed by the user's exact message (lower case). The model only picks a command; the chat
 * engine resolves names, computes positions and checks the result, as with Gemini. Anything else gets a clarifying
 * question. The outcomes below are for the rect-bedroom fixture.
 */
const CHAT_REPLIES: Record<string, object> = {
  // Applied: a square chair turned 90° keeps its footprint.
  "turn the desk chair 90 degrees": { command: "rotate", item: "desk chair", degrees: 90 },
  // Applied: back against the window wall (a chair is too low to cover the window).
  "move the desk chair under the window": { command: "move", item: "desk chair", to: { target: "window", relation: "under" } },
  // Applied: free-standing beside the bed.
  "put the desk chair next to the bed": { command: "place_near", item: "desk chair", target: "bed", side: null },
  // Preview (removals are confirmed).
  "remove the desk chair": { command: "remove", item: "desk chair" },
  // Answer with spots from findSpots.
  "will a 50 x 40 x 50 cm stool fit?": { command: "find_spot", size: "50 x 40 x 50 cm", name: "stool" },
  // Preview: moving the desk chair opens up floor reachable from the door.
  "make more room to walk around": { command: "suggest_layout", goal: "more open floor reachable from the door" },
  // Refused: the turned bed would overlap both nightstands.
  "turn the bed 90 degrees": { command: "rotate", item: "bed", degrees: 90 },
  // Clarify: there are two nightstands.
  "turn the nightstand 90 degrees": { command: "rotate", item: "nightstand", degrees: 90 },
  // Clarify: there is no sofa.
  "turn the sofa 90 degrees": { command: "rotate", item: "sofa", degrees: 90 },
  // C10 names. Applied: the bed's back against the second wall in the outline (wall 2, the window wall).
  "put the bed against wall 2": { command: "move", item: "bed", to: { target: "wall 2", relation: "against" } },
  // An answer that uses internal IDs anyway: the reply must show the names users see instead.
  "where is the door?": { command: "answer", text: "The door d0 is on wall w3, near the corner with w0. The window win0 is on w1, and the desk i3 is against w0." },
  // Clarify when both nightstands are named "Nightstand" (a test renames them), then the user picks one of the
  // options and the model passes it back as the item (both are by wall 3, so the options are list positions).
  "turn the nightstand around": { command: "rotate", item: "nightstand", degrees: 180 },
  "nightstand (2nd in the furniture list)": { command: "rotate", item: "Nightstand (2nd in the furniture list)", degrees: 180 },
  "nightstand (3rd in the furniture list)": { command: "rotate", item: "Nightstand (3rd in the furniture list)", degrees: 180 },
  // Applied, but only after SLOW_REPLY_MS (see SLOW_CHAT): lets a test change the room while the turn is running.
  "turn the desk chair 90 degrees, slowly": { command: "rotate", item: "desk chair", degrees: 90 },
};
/** Chat messages whose recorded reply arrives late, as a slow Gemini call would. */
const SLOW_CHAT = new Set(["turn the desk chair 90 degrees, slowly"]);
const SLOW_REPLY_MS = 3000;
const CLARIFY = { command: "clarify", question: "Test server: which item do you mean?" };

/**
 * Recorded web-search hits for product lookups, by the product identifier the API takes from the link (the last
 * path segment). Every other search finds nothing.
 */
const SEARCH_HITS: Record<string, object> = {
  "e2e-found-bookcase-10000001": { name: "E2E bookcase", width: 60, depth: 30, height: 90, units: "cm", variant: null },
};

/**
 * Recorded page reads (Gemini URL Context) that succeed, by product identifier: the page "was fetched" and gives
 * this size. Every other page read is blocked (see recordedReply).
 */
const PAGE_READS: Record<string, object> = {
  "e2e-untitled-armchair-50000003": { name: "E2E armchair (page read)", width: 70, depth: 80, height: 95, units: "cm", variant: null },
};

/**
 * Canned shop pages for the code-only title read (the `fetchPage` override), by exact URL. Only these e2e URLs
 * answer; anything else is "no page", so the test server never fetches from the internet (and the real fetcher
 * stays off: PRODUCT_PAGE_FETCH=off). `finalUrl` is where the store redirected the link.
 */
const CANNED_PAGES: Record<string, { title: string; finalUrl?: string }> = {
  // IKEA's product titles carry the size: answered by code from the title, no AI.
  "https://www.ikea.com/us/en/p/e2e-titled-bookcase-50000001/": { title: 'E2E BILLY bookcase, 31 1/2x11x79 1/2&quot;  - IKEA' },
  // A stale product link that IKEA redirects to a category page.
  "https://www.ikea.com/us/en/p/e2e-moved-shelf-50000002/": { title: "Bookcases &amp; shelving units - IKEA", finalUrl: "https://www.ikea.com/us/en/cat/bookcases-shelving-units-st002/" },
  // A product page whose title has no size: the lookup goes on to the model's page read (PAGE_READS).
  "https://www.ikea.com/us/en/p/e2e-untitled-armchair-50000003/": { title: "E2E armchair - IKEA" },
};
const fetchCannedPage: PageFetcher = async (url) => {
  const page = CANNED_PAGES[url];
  return page ? { finalUrl: page.finalUrl ?? url, status: 200, html: `<!doctype html><html><head><title>${page.title}</title></head><body></body></html>` } : null;
};

/** Product identifiers in the e2e links all start with this (e.g. https://www.ikea.com/us/en/p/e2e-…/). */
const E2E_PRODUCT_ID = /\be2e-[a-z0-9-]+\b/;
/** A page read for a product id starting with this never answers: the call runs into its deadline, like a hung Gemini call. */
const SLOW_PRODUCT = "e2e-slow-";

/**
 * The kind of request is told from its flags, not its prompt text: URL Context = product page read, Google Search =
 * product web search, chat turns ask for a thinking level, and the remaining JSON request is pasted product text.
 */
function recordedReply(req: AiRequest): AiReply {
  const last = req.messages[req.messages.length - 1]?.text ?? "";
  const reply = (text: string, extra: Partial<AiReply> = {}): AiReply => ({ text, provider: "gemini", ...extra });
  // Product pages: a recorded page read answers (PAGE_READS); every other store "blocks" the page read (URL Context
  // retrieval fails), so lookups go on to a web search.
  if (req.urlContext) {
    const id = E2E_PRODUCT_ID.exec(last)?.[0];
    const read = id ? PAGE_READS[id] : undefined;
    return read ? reply(JSON.stringify(read), { urlRetrieval: ["success"] }) : reply('{"error":"test server: the store blocked the page read"}', { urlRetrieval: ["error"] });
  }
  if (req.googleSearch) {
    const id = E2E_PRODUCT_ID.exec(last)?.[0];
    // The search prompt must name the product the link points at. If a prompt rewrite drops it, say so loudly in the
    // server log (the API turns a failed search into "type the size", which would hide the cause).
    if (!id) console.error("TEST SERVER: no e2e product identifier in the web-search prompt; update recordedReply in testServer.ts");
    const hit = id ? SEARCH_HITS[id] : undefined;
    return hit ? reply(JSON.stringify(hit), { searchQueries: [`e2e search ${id}`] }) : reply('{"error":"test server: nothing found"}', { searchQueries: ["e2e search"] });
  }
  if (req.thinking) return reply(JSON.stringify(CHAT_REPLIES[last.trim().toLowerCase()] ?? CLARIFY));
  if (req.json) {
    // Pasted product text the code couldn't read: the model finds no size either.
    return reply('{"name":null,"width":null,"depth":null,"height":null,"units":"cm","variant":null}');
  }
  throw new Error("test server: unexpected AI request (no recorded reply for this kind); update recordedReply in testServer.ts");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The fake AI honours the Gemini failure drill (`POST /admin/failures`) and the request deadline (`timeoutMs`) the
 * same way the real client does: both surface as AiUnavailableError.
 */
const fakeAi = (scope: { userId: string }): AiClient => ({
  async complete(req) {
    if (await failures.isOn("gemini", { userId: scope.userId })) throw new AiUnavailableError("Gemini unavailable (switched off)");
    const last = req.messages[req.messages.length - 1]?.text ?? "";
    if (req.urlContext && last.includes(SLOW_PRODUCT)) {
      await sleep(req.timeoutMs ?? 12_000);
      throw new AiUnavailableError("Gemini unavailable (timed out)");
    }
    if (req.thinking && SLOW_CHAT.has(last.trim().toLowerCase())) await sleep(SLOW_REPLY_MS);
    return recordedReply(req);
  },
});

/**
 * The stub worker's outcome is picked by the uploaded video's type (the room's video key ends in its extension),
 * so a test can make each kind of room through the normal upload: WebM/MP4 scan to the rect bedroom (ready),
 * QuickTime to a room whose AI review was skipped (needs review), M4V never finishes (stays scanning until it
 * times out or the room is deleted) and 3GP fails as an unusable video (refunded, so it doesn't use up a scan).
 */
const PLAN_BY_EXTENSION: Record<string, StubPlan> = {
  mov: { result: loadFixture("review-skipped"), reviewSkipped: true },
  m4v: { pollsToDone: 1_000_000 },
  "3gp": { terminalError: { code: "invalid_video", message: "Stub worker: the video couldn't be used (e2e)", retryable: false }, errorAtStep: "frames" },
};
/**
 * A tag in the room's name picks the outcome too (it wins over the video type): `[e2e:slow]` takes about 6 s,
 * `[e2e:open-wall]` scans to a room whose walls don't close (needs review), `[e2e:shallow-dresser]` to one with a
 * size flagged for checking (needs review).
 */
const PLAN_BY_NAME_TAG: Record<string, StubPlan> = {
  slow: { pollsToDone: 12 },
  "open-wall": { result: loadFixture("open-wall") },
  "shallow-dresser": { result: loadFixture("shallow-dresser") },
};
const names = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
async function nameTagPlan(videoKey: string): Promise<StubPlan | undefined> {
  const roomId = /^rooms\/([^/]+)\//.exec(videoKey)?.[1];
  if (!roomId) return undefined;
  const { rows } = await names.query<{ name: string }>("SELECT name FROM rooms WHERE id = $1", [roomId]);
  const tag = /\[e2e:([a-z-]+)\]/.exec(rows[0]?.name ?? "")?.[1];
  if (tag && !PLAN_BY_NAME_TAG[tag]) throw new Error(`test server: unknown room name tag [e2e:${tag}]`);
  return tag ? PLAN_BY_NAME_TAG[tag] : undefined;
}
const scanWorker = createStubScanWorker({ storage, failures, result: () => loadFixture("rect-bedroom"), pollsToDone: 3 });
const stubStart = scanWorker.start.bind(scanWorker);
scanWorker.start = async (input) => {
  const plan = (await nameTagPlan(input.videoKey)) ?? PLAN_BY_EXTENSION[input.videoKey.split(".").pop() ?? ""];
  if (plan) scanWorker.setPlan(input.attemptId, plan);
  return stubStart(input);
};

/**
 * Signals for the tests, written to the bucket (tests read them with the storage adapter): each retry of an
 * attempt's save step (re)writes `e2e-signals/scan-save-retry/<attemptId>.json` with the retry number, so a test can
 * see that a save failed.
 */
const SAVE_RETRY_PREFIX = "e2e-signals/scan-save-retry/";
/** With E2E_API_LOG set, every log line is also appended to that file (the log-format checks read it). */
const logFile = process.env.E2E_API_LOG;
if (logFile) mkdirSync(dirname(logFile), { recursive: true });
const baseLog = createLogger((line, level) => {
  (level === "info" ? process.stdout : process.stderr).write(`${line}\n`);
  if (logFile) {
    try {
      appendFileSync(logFile, `${line}\n`);
    } catch (e) {
      process.stderr.write(`TEST SERVER: couldn't append to E2E_API_LOG: ${String(e)}\n`);
    }
  }
});
const log: Logger = {
  ...baseLog,
  warn(msg, fields) {
    baseLog.warn(msg, fields);
    if (msg === "workflow step retry" && fields?.step === "scan-save" && typeof fields.attemptId === "string") {
      const key = `${SAVE_RETRY_PREFIX}${fields.attemptId}.json`;
      void storage.put(key, JSON.stringify({ retry: fields.retry, at: new Date().toISOString() }), "application/json").catch(() => {});
    }
  },
};

const s = await startServer({
  config,
  label: "Roomfit TEST API (stub worker, fake Turnstile, fake AI)",
  overrides: {
    storage,
    failures,
    turnstile: createFakeTurnstile(),
    scanWorker,
    ai: fakeAi,
    log,
    fetchPage: fetchCannedPage,
  },
  // 250 ms per policy second with 2 s polls: a worker poll every 0.5 s, task retries after 0.5 s and 2 s, and the
  // save step's retries spread over ~31 s (2+4+…+64 s), so a slow runner can't use them up before a drill ends.
  // The 45-minute worker deadline becomes ~11 minutes.
  timing: { msPerSecond: 250, pollIntervalSeconds: 2 },
  sweepEveryMs: 5000,
});

const shutdown = async () => {
  await s.close();
  await names.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
