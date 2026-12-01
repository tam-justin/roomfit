import { readFileSync } from "node:fs";
import { expect, test as base, type APIRequestContext, type APIResponse, type BrowserContext, type Page } from "@playwright/test";
import { E2E_ADMIN, VIDEO_PATH } from "./env";

/**
 * Turnstile's script comes from Cloudflare, which the tests must not depend on. Serve a stand-in that renders
 * the widget and hands a token to the page through the widget's normal `callback` (the test server's fake
 * verifier accepts any token), so the app code runs unchanged.
 */
const fakeTurnstileScript = (token: string | null) => `
(() => {
  const widgets = new Map();
  let n = 0;
  const TOKEN = ${JSON.stringify(token)};
  const pass = (id) => setTimeout(() => {
    const w = widgets.get(id);
    if (w && TOKEN !== null) w.callback(TOKEN || "e2e-token-" + id + "-" + Date.now());
  }, 50);
  window.turnstile = {
    render(el, opts) {
      const id = "e2e-" + ++n;
      widgets.set(id, opts);
      el.textContent = TOKEN === null ? "Checking you're human…" : "Human check passed";
      pass(id);
      return id;
    },
    reset(id) { pass(id); },
    remove(id) { widgets.delete(id); },
  };
})();`;

/**
 * `token`: what the widget hands back. Omitted, a fresh token the test server's fake verifier accepts; `"invalid"`,
 * one it rejects; `null`, the check never finishes (no token at all).
 */
export async function fakeTurnstile(context: BrowserContext, opts: { token?: string | null } = {}) {
  const token = opts.token === undefined ? "" : opts.token;
  await context.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: fakeTurnstileScript(token) }),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Z1: every spec fails on uncaught page errors, console errors and failed requests.

export interface ConsoleGuard {
  /** Also watch a page from another context (e.g. a signed-out visitor's). Pages of the test's own context are watched already. */
  watch(page: Page): void;
  /**
   * This test causes console errors matching `pattern` on purpose, e.g. Chrome's "Failed to load resource" line for
   * an API reply the test provokes (a 404, 409 or 429). Anchor it to the route: the logged line ends with the URL.
   * `why` documents it. The test fails if the pattern never matches (a stale allowance).
   */
  expect(pattern: RegExp, why: string): void;
}

/**
 * Noise every test may produce. Each entry needs a reason; keep this list short.
 * - An aborted GET: a navigation or reload, or React unmounting a view, cancels in-flight reads (the 2 s chat and
 *   lookup polls, lazy room thumbnails). Not a failure of the request itself. Aborted writes (PUT/POST/DELETE) still fail.
 */
const ALWAYS_ALLOWED: RegExp[] = [/^request failed: GET \S+ net::ERR_ABORTED$/];

export const test = base.extend<{ consoleErrors: ConsoleGuard }>({
  consoleErrors: [
    async ({ page, context }, use, testInfo) => {
      const problems: string[] = [];
      const expected: { pattern: RegExp; why: string; hits: number }[] = [];
      const watched = new Set<Page>();
      const watch = (p: Page) => {
        if (watched.has(p)) return;
        watched.add(p);
        p.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
        p.on("console", (m) => {
          if (m.type() === "error") problems.push(`console.error: ${m.text()} (${m.location().url})`);
        });
        p.on("requestfailed", (r) => problems.push(`request failed: ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ""}`));
      };
      watch(page);
      // Every other tab of the test's context too (e.g. E8's second tab).
      context.on("page", watch);
      await use({ watch, expect: (pattern, why) => void expected.push({ pattern, why, hits: 0 }) });
      // A test that already failed keeps its own error; this check is for tests that otherwise pass.
      if (testInfo.status !== testInfo.expectedStatus) return;
      const unexpected = problems.filter((p) => {
        if (ALWAYS_ALLOWED.some((re) => re.test(p))) return false;
        const match = expected.find((e) => e.pattern.test(p));
        if (match) match.hits++;
        return !match;
      });
      expect(unexpected, "console errors, page errors or failed requests").toEqual([]);
      const unused = expected.filter((e) => e.hits === 0).map((e) => `${e.pattern} (${e.why})`);
      expect(unused, "expected console errors that never happened (remove stale allowances)").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

// ---------------------------------------------------------------------------------------------------------------
// Accounts and API calls (through the web server's /api proxy, like the app).

export const uniqueEmail = (tag: string) => `e2e-${tag}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@test.local`;

/** Dev sign-in through the UI. */
export async function signIn(page: Page, email: string) {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

/** The signed-in page's API token (the app keeps its session in localStorage). */
export async function tokenOf(page: Page): Promise<string> {
  const raw = await page.evaluate(() => localStorage.getItem("roomfit.session"));
  if (!raw) throw new Error("not signed in");
  return (JSON.parse(raw) as { token: string }).token;
}

/** Dev sign-in through the API. */
export async function devLogin(request: APIRequestContext, email: string): Promise<string> {
  const login = await request.post("/api/auth/dev-login", { data: { email } });
  expect(login.ok(), `dev-login → ${login.status()}`).toBe(true);
  return ((await login.json()) as { token: string }).token;
}

const auth = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, ...extra });

/** Calls the API through the web server's /api proxy, as the given token. */
export async function apiGet<T>(request: APIRequestContext, token: string, path: string): Promise<T> {
  const res = await request.get(`/api${path}`, { headers: auth(token) });
  expect(res.ok(), `GET ${path} → ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** A raw API call (any status), for tests that check refusals. */
export function apiCall(request: APIRequestContext, token: string | null, method: "GET" | "POST" | "PUT" | "DELETE", path: string, data?: unknown): Promise<APIResponse> {
  return request.fetch(`/api${path}`, { method, headers: token ? auth(token) : {}, ...(data === undefined ? {} : { data }) });
}

/** An API call that must succeed; returns its JSON body (or null for 204). */
export async function apiOk<T>(request: APIRequestContext, token: string, method: "POST" | "PUT" | "DELETE", path: string, data?: unknown): Promise<T> {
  const res = await apiCall(request, token, method, path, data);
  expect(res.ok(), `${method} ${path} → ${res.status()} ${res.ok() ? "" : await res.text()}`).toBe(true);
  return (res.status() === 204 ? null : await res.json()) as T;
}

/** Deletes every room of an account, so a fixed account (the admin) starts each run with an empty dashboard. */
export async function deleteAllRooms(request: APIRequestContext, email: string) {
  const token = await devLogin(request, email);
  const { rooms } = await apiGet<{ rooms: { id: string }[] }>(request, token, "/rooms");
  for (const r of rooms) await apiOk(request, token, "DELETE", `/rooms/${r.id}`);
}

/** Turns a failure drill on or off as the admin (the switch always expires). */
export async function setFailure(request: APIRequestContext, sw: { name: "modal" | "gemini" | "database" | "lambda_error"; scope: string; on: boolean; ttlSeconds?: number; target?: string }) {
  const token = await devLogin(request, E2E_ADMIN);
  await apiOk(request, token, "POST", "/admin/failures", { ttlSeconds: 300, ...sw });
}

// ---------------------------------------------------------------------------------------------------------------
// Rooms through the API (fast set-up for tests that are about something else).

export interface Layout {
  items: { id: string; name: string; type: string; center: [number, number]; angle: number; size: [number, number, number]; origin?: string }[];
  walls: { id: string; a: [number, number]; b: [number, number]; open?: boolean; origin?: string }[];
  [k: string]: unknown;
}
export interface Detail {
  room: { id: string; name: string; status: string; shareEnabled: boolean; shareCode: string | null };
  version: number | null;
  layout: Layout | null;
  scan: { attempt: { id: string; state: string; step: string; mode: string } | null; failure: string | null } | null;
}

const key = () => `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** Reserve a room and upload the synthetic video with the pre-signed POST, as the browser does (no scan yet). */
export async function uploadViaApi(request: APIRequestContext, token: string, name: string, contentType = "video/webm"): Promise<{ roomId: string; key: string }> {
  const video = readFileSync(VIDEO_PATH);
  const k = key();
  const created = await apiOk<{ room: { id: string }; upload: { url: string; fields: Record<string, string> } }>(request, token, "POST", "/rooms", {
    name,
    idempotencyKey: k,
    turnstileToken: "e2e-token",
    contentType,
    sizeBytes: video.length,
  });
  // S3 POST policy: the file must be the last field.
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = { ...created.upload.fields };
  multipart.file = { name: "room.video", mimeType: contentType, buffer: video };
  const up = await request.post(created.upload.url, { multipart });
  expect(up.ok(), `video upload → ${up.status()}`).toBe(true);
  return { roomId: created.room.id, key: k };
}

/**
 * Reserve, upload and start the scan. `contentType` picks the test server's stub outcome: webm → ready,
 * quicktime → needs review, x-m4v → keeps scanning, 3gpp → fails as an unusable video (see testServer.ts).
 */
export async function startRoomScan(request: APIRequestContext, token: string, name: string, contentType = "video/webm"): Promise<{ roomId: string; attemptId: string }> {
  const { roomId, key: k } = await uploadViaApi(request, token, name, contentType);
  const started = await apiOk<{ attempt: { id: string } }>(request, token, "POST", `/rooms/${roomId}/scan`, { idempotencyKey: `${k}-scan` });
  return { roomId, attemptId: started.attempt.id };
}

/** Polls the room until its status is one of `statuses`; returns the detail. */
export async function waitForStatus(request: APIRequestContext, token: string, roomId: string, statuses: string[], timeout = 30_000): Promise<Detail> {
  let detail: Detail | null = null;
  await expect
    .poll(
      async () => {
        detail = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
        return detail.room.status;
      },
      { timeout, intervals: [200] },
    )
    .toMatch(new RegExp(`^(${statuses.join("|")})$`));
  return detail!;
}

/** A fresh account with one scanned (ready) rect-bedroom room. */
export async function scannedRoom(request: APIRequestContext, tag: string, name: string): Promise<{ email: string; token: string; roomId: string; detail: Detail }> {
  const email = uniqueEmail(tag);
  const token = await devLogin(request, email);
  const { roomId } = await startRoomScan(request, token, name);
  const detail = await waitForStatus(request, token, roomId, ["ready"]);
  return { email, token, roomId, detail };
}

/** Sends a chat message through the API and waits for the background turn to finish; returns its reply. */
export async function chatViaApi(request: APIRequestContext, token: string, roomId: string, message: string): Promise<{ kind: string; reply: string; messageId: number }> {
  const started = await apiOk<{ turnId: number }>(request, token, "POST", `/rooms/${roomId}/chat`, { message });
  let reply: { kind: string; reply: string; messageId: number } | null = null;
  await expect
    .poll(
      async () => {
        const t = await apiGet<{ state: string; reply?: { kind: string; reply: string; messageId: number } }>(request, token, `/rooms/${roomId}/chat/${started.turnId}`);
        reply = t.reply ?? null;
        return t.state;
      },
      { timeout: 15_000, intervals: [200] },
    )
    .toBe("done");
  return reply!;
}

// ---------------------------------------------------------------------------------------------------------------
// UI flows.

/** Upload page → name + synthetic video + human check → upload. Returns the new room's id. */
export async function uploadRoom(page: Page, name: string): Promise<string> {
  await page.goto("/rooms/new");
  await page.getByLabel("Room name").fill(name);
  await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
  // The browser read the video's duration (36 s), so the file passed the 30–120 s check.
  await expect(page.getByText("0:36")).toBeVisible();
  await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
  const upload = page.getByRole("button", { name: "Upload and scan" });
  await expect(upload).toBeEnabled();
  await upload.click();
  await expect(page).toHaveURL(/\/rooms\/(?!new$)[^/]+$/, { timeout: 20_000 });
  return page.url().split("/").pop() as string;
}

/** Opens a room's editor and waits for the plan. */
export async function openRoom(page: Page, roomId: string, name: string) {
  await page.goto(`/rooms/${roomId}`);
  const plan = page.getByRole("application", { name: `Floor plan of ${name}` });
  await expect(plan).toBeVisible({ timeout: 20_000 });
  return plan;
}

/** The plan shape of one item. */
export const itemShape = (page: Page, id: string) => page.locator(`[data-testid="item"][data-item-id="${id}"]`);

/** Opens the assistant panel (if closed). */
export async function openAssistant(page: Page) {
  if (!(await page.getByRole("region", { name: "Assistant" }).isVisible())) await page.getByRole("button", { name: "Assistant" }).click();
  await expect(page.getByRole("region", { name: "Assistant" })).toBeVisible();
}

/** Types a chat message and sends it; resolves with the POST /chat response. */
export async function sendChat(page: Page, text: string) {
  await page.getByLabel("Message").fill(text);
  const posted = page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/rooms\/[^/]+\/chat$/.test(r.url()));
  await page.getByRole("button", { name: "Send" }).click();
  return posted;
}
