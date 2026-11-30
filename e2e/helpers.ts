import { expect, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { VIDEO_PATH } from "./env";

/**
 * Turnstile's script comes from Cloudflare, which the tests must not depend on. Serve a stand-in that renders
 * the widget and hands a token to the page through the widget's normal `callback` (the test server's fake
 * verifier accepts any token), so the app code runs unchanged.
 */
const FAKE_TURNSTILE = `
(() => {
  const widgets = new Map();
  let n = 0;
  const pass = (id) => setTimeout(() => { const w = widgets.get(id); if (w) w.callback("e2e-token-" + id + "-" + Date.now()); }, 50);
  window.turnstile = {
    render(el, opts) {
      const id = "e2e-" + ++n;
      widgets.set(id, opts);
      el.textContent = "Human check passed";
      pass(id);
      return id;
    },
    reset(id) { pass(id); },
    remove(id) { widgets.delete(id); },
  };
})();`;

export async function fakeTurnstile(context: BrowserContext) {
  await context.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: FAKE_TURNSTILE }),
  );
}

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

/** Calls the API through the web server's /api proxy, as the given token. */
export async function apiGet<T>(request: APIRequestContext, token: string, path: string): Promise<T> {
  const res = await request.get(`/api${path}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.ok(), `GET ${path} → ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** Deletes every room of an account, so a fixed account (the admin) starts each run with an empty dashboard. */
export async function deleteAllRooms(request: APIRequestContext, email: string) {
  const login = await request.post("/api/auth/dev-login", { data: { email } });
  expect(login.ok()).toBe(true);
  const { token } = (await login.json()) as { token: string };
  const { rooms } = await apiGet<{ rooms: { id: string }[] }>(request, token, "/rooms");
  for (const r of rooms) {
    const res = await request.delete(`/api/rooms/${r.id}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.ok(), `DELETE room → ${res.status()}`).toBe(true);
  }
}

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
