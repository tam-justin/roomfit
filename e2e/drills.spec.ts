import type { APIRequestContext } from "@playwright/test";
import { E2E_ADMIN } from "./env";
import {
  apiCall,
  apiGet,
  apiOk,
  devLogin,
  expect,
  itemShape,
  openAssistant,
  openRoom,
  scannedRoom,
  sendChat,
  setFailure,
  signIn,
  startRoomScan,
  test,
  uniqueEmail,
  waitForStatus,
  type Detail,
} from "./helpers";

/**
 * Failure drills (X1–X4). Every switch here is scoped to one test account or one scan attempt, never "Everyone",
 * so other tests are unaffected; each test clears its switch in `finally`.
 */

const userScope = async (request: APIRequestContext, token: string) => `user:${(await apiGet<{ id: string }>(request, token, "/me")).id}`;

test.describe("X1: the admin page", () => {
  test("turning a drill on lists it with its expiry; Clear turns it off", async ({ page, request }) => {
    const adminToken = await devLogin(request, E2E_ADMIN);
    const scope = await userScope(request, adminToken);
    await signIn(page, E2E_ADMIN);
    await page.goto("/admin");
    try {
      await page.getByRole("radio", { name: "Gemini" }).click();
      await expect(page.getByText("Chat says the assistant is unavailable")).toBeVisible();
      await page.getByRole("radio", { name: "Just me" }).click();
      await page.getByRole("radio", { name: "5 min" }).click();
      const before = Date.now();
      await page.getByRole("button", { name: "Turn on" }).click();
      await expect(page.getByText("Gemini drill is on")).toBeVisible();
      const row = page.getByRole("list", { name: "Active switches" }).getByRole("listitem").filter({ hasText: "Gemini" });
      await expect(row).toContainText("Just me · until");
      const { switches } = await apiGet<{ switches: { name: string; scope: string; expiresAt: string }[] }>(request, adminToken, "/admin/failures");
      const sw = switches.find((s) => s.name === "gemini" && s.scope === scope)!;
      expect(Date.parse(sw.expiresAt) - before).toBeGreaterThan(4.5 * 60_000);
      expect(Date.parse(sw.expiresAt) - before).toBeLessThan(5.5 * 60_000);

      await row.getByRole("button", { name: "Clear" }).click();
      await expect(page.getByText("Gemini drill cleared")).toBeVisible();
      await expect(row).toHaveCount(0);
    } finally {
      await setFailure(request, { name: "gemini", scope, on: false });
    }
  });

  test("a switch turns itself off when its time is up", async ({ page, request }) => {
    const adminToken = await devLogin(request, E2E_ADMIN);
    const scope = await userScope(request, adminToken);
    await setFailure(request, { name: "gemini", scope, on: true, ttlSeconds: 2 });
    await signIn(page, E2E_ADMIN);
    await page.goto("/admin");
    const row = page.getByRole("list", { name: "Active switches" }).getByRole("listitem").filter({ hasText: "Gemini" });
    // Listed while it's live (unless it already ran out on a slow machine), then gone after a refresh.
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return row.count();
        },
        { timeout: 10_000, intervals: [500] },
      )
      .toBe(0);
    const { switches } = await apiGet<{ switches: { name: string; scope: string }[] }>(request, adminToken, "/admin/failures");
    expect(switches.filter((s) => s.scope === scope && s.name === "gemini")).toEqual([]);
  });

  test("bad input is refused: no attempt ID for 'One scan', an invalid route or scope, a route for a drill other than handler crash", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 400.*\/api\/admin\/failures\)$/, "POST /admin/failures with an invalid route answers 400");
    await signIn(page, E2E_ADMIN);
    await page.goto("/admin");
    await page.getByRole("radio", { name: "One scan" }).click();
    await expect(page.getByRole("button", { name: "Turn on" })).toBeDisabled();
    await page.getByRole("radio", { name: "Just me" }).click();
    // The route field is only for the handler crash drill: the other checks don't know their route.
    await page.getByRole("radio", { name: "Gemini" }).click();
    await expect(page.getByLabel("Only this route (optional)")).toHaveCount(0);
    await page.getByRole("radio", { name: "Handler crash" }).click();
    await page.getByLabel("Only this route (optional)").fill("GET /rooms; DROP TABLE");
    await page.getByRole("button", { name: "Turn on" }).click();
    await expect(page.getByText("Couldn't change the switch")).toBeVisible();

    const token = await devLogin(request, E2E_ADMIN);
    for (const body of [
      { name: "gemini", scope: "somebody", on: true },
      { name: "power_cut", scope: "all", on: true },
      { name: "gemini", scope: "all", on: true, ttlSeconds: 99_999 },
      { name: "database", scope: "user:nobody-e2e", on: true, target: "GET /rooms" },
    ]) {
      expect((await apiCall(request, token, "POST", "/admin/failures", body)).status(), JSON.stringify(body)).toBe(400);
    }
  });
});

test.describe("X2: scopes", () => {
  test("a drill for one user doesn't affect another signed-in user", async ({ browser, request }) => {
    const a = await scannedRoom(request, "x2a", "E2E scoped A");
    const b = await scannedRoom(request, "x2b", "E2E scoped B");
    const scope = await userScope(request, a.token);
    await setFailure(request, { name: "gemini", scope, on: true });
    try {
      for (const [who, expected] of [
        [a, "The assistant is unavailable right now."],
        [b, "Turned the desk chair 90° counter-clockwise."],
      ] as const) {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await signIn(page, who.email);
        await openRoom(page, who.roomId, who === a ? "E2E scoped A" : "E2E scoped B");
        await openAssistant(page);
        await sendChat(page, "turn the desk chair 90 degrees");
        await expect(page.getByRole("list", { name: "Conversation" }).locator('[data-role="assistant"]').filter({ hasText: expected })).toBeVisible();
        await ctx.close();
      }
    } finally {
      await setFailure(request, { name: "gemini", scope, on: false });
    }
  });

  test("a 'one scan' drill fails only that scan attempt", async ({ request }) => {
    const token = await devLogin(request, uniqueEmail("x2scan"));
    // Both scans keep running (the stub never finishes an M4V), so only the drill can end one.
    const hit = await startRoomScan(request, token, "E2E drilled scan", "video/x-m4v");
    const spared = await startRoomScan(request, token, "E2E spared scan", "video/x-m4v");
    const scope = `attempt:${hit.attemptId}`;
    await setFailure(request, { name: "modal", scope, on: true });
    try {
      const failed = await waitForStatus(request, token, hit.roomId, ["failed"]);
      expect(failed.scan?.failure).toMatch(/^Scan failed at .+: The scan service couldn't be reached\.$/);
      expect((await apiGet<Detail>(request, token, `/rooms/${spared.roomId}`)).room.status).toBe("scanning");
    } finally {
      await setFailure(request, { name: "modal", scope, on: false });
      for (const r of [hit, spared]) await apiOk(request, token, "DELETE", `/rooms/${r.roomId}`);
    }
  });
});

test.describe("X3: handler crash drill", () => {
  test("one route returns the 500 error shape with a request ID; other routes keep working; the UI recovers on Try again", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 500.*\/api\/rooms\/[^/]+\)$/, "the drill makes GET /rooms/{id} answer 500");
    const r = await scannedRoom(request, "x3", "E2E crash room");
    const scope = await userScope(request, r.token);
    await setFailure(request, { name: "lambda_error", scope, on: true, target: "GET /rooms/{id}" });
    try {
      const res = await apiCall(request, r.token, "GET", `/rooms/${r.roomId}`);
      expect(res.status()).toBe(500);
      const body = (await res.json()) as { error: { code: string; message: string; retryable: boolean; requestId?: string } };
      expect(body.error).toMatchObject({ code: "internal", retryable: true });
      expect(body.error.message).toBe(`Something went wrong on our side and nothing was saved. Please try again (request ID ${res.headers()["x-request-id"]}).`);
      expect((await apiCall(request, r.token, "GET", "/rooms")).status()).toBe(200);

      await signIn(page, r.email);
      await page.goto(`/rooms/${r.roomId}`);
      await expect(page.getByRole("heading", { name: "Couldn't open this room" })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/Something went wrong on our side and nothing was saved\./)).toBeVisible();
      await setFailure(request, { name: "lambda_error", scope, on: false, target: "GET /rooms/{id}" });
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByRole("application", { name: "Floor plan of E2E crash room" })).toBeVisible();
    } finally {
      await setFailure(request, { name: "lambda_error", scope, on: false });
    }
  });
});

test.describe("X4: database drill", () => {
  test("load and save say the database can't be reached, nothing is lost, and both recover", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 503.*\/api\/rooms\/[^/]+(\/layout)?\)$/, "the database drill makes the room's GET and PUT answer 503");
    const r = await scannedRoom(request, "x4", "E2E db room");
    const scope = await userScope(request, r.token);
    const message = "We can't reach the database right now. Nothing was lost; please try again in a moment.";
    await signIn(page, r.email);
    await openRoom(page, r.roomId, "E2E db room");
    try {
      // Save while the database is "down": the edit stays, Try again saves it once it's back.
      await itemShape(page, r.detail.layout!.items[0]!.id).focus();
      await page.keyboard.press("ArrowLeft");
      await setFailure(request, { name: "database", scope, on: true });
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const toast = page.getByRole("listitem").filter({ hasText: "Couldn't save the layout" });
      await expect(toast).toContainText(message);
      await expect(page.getByText("Unsaved changes")).toBeVisible();
      // Use the toast's Try again straight away: the toast closes on its own after a few seconds, and on a slow
      // runner the load check below can outlast it.
      await setFailure(request, { name: "database", scope, on: false });
      await toast.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByText("Layout saved").last()).toBeVisible();
      expect((await apiGet<Detail>(request, r.token, `/rooms/${r.roomId}`)).version).toBe(2);

      // Loading while it's down.
      await setFailure(request, { name: "database", scope, on: true });
      const other = await page.context().newPage();
      await other.goto(`/rooms/${r.roomId}`);
      await expect(other.getByRole("heading", { name: "Couldn't open this room" })).toBeVisible({ timeout: 15_000 });
      await expect(other.getByText(message)).toBeVisible();
      await setFailure(request, { name: "database", scope, on: false });
      await other.getByRole("button", { name: "Try again" }).click();
      await expect(other.getByRole("application", { name: "Floor plan of E2E db room" })).toBeVisible();
    } finally {
      await setFailure(request, { name: "database", scope, on: false });
    }
  });
});
