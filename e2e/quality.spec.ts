import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { API_LOG_PATH, E2E_ADMIN } from "./env";
import { apiCall, apiOk, devLogin, expect, fakeTurnstile, itemShape, openAssistant, openRoom, scannedRoom, signIn, startRoomScan, test, uniqueEmail, waitForStatus } from "./helpers";

/**
 * Z1: every spec uses the console guard from helpers.ts (page errors, console errors and failed requests fail the
 * test). This spec walks the pages the other specs only pass through, so they are checked too.
 */
test("Z1: the rooms list, upload page, editor (plan, 3D, assistant, fit) and status page raise no console errors", async ({ page, context, request }) => {
  await fakeTurnstile(context);
  const { email, roomId } = await scannedRoom(request, "z1", "E2E quiet room");
  await signIn(page, email);
  await expect(page.getByRole("list", { name: "Rooms" }).getByTestId("room-card")).toHaveCount(1);

  await page.goto("/rooms/new");
  await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");

  await openRoom(page, roomId, "E2E quiet room");
  await page.getByRole("radio", { name: "3D" }).click();
  await expect(page.getByText("Drag to orbit, scroll to zoom, click furniture to select it")).toBeVisible();
  await expect(page.locator("canvas")).toBeVisible();
  await page.getByRole("radio", { name: "Plan" }).click();
  await openAssistant(page);
  await page.getByRole("button", { name: "Will it fit?" }).click();
  await expect(page.getByRole("complementary", { name: "Will it fit" })).toBeVisible();

  await page.goto("/status");
  await expect(page.getByRole("heading", { name: "Service status" })).toBeVisible();
});

test("Z1: the admin page raises no console errors", async ({ page }) => {
  await signIn(page, E2E_ADMIN);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Failure drills" })).toBeVisible();
  await expect(page.getByText("Nothing is switched on. Everything runs normally.").or(page.getByRole("list", { name: "Active switches" }))).toBeVisible();
});

test.describe("Z2: phone width (390×844)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const noSideScroll = (page: import("@playwright/test").Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

  test("the rooms list, upload page, editor and shared page fit the width; the editor is view-only", async ({ page, context, request, browser }) => {
    await fakeTurnstile(context);
    const { email, token, roomId } = await scannedRoom(request, "z2", "E2E phone room");
    // A room still scanning (the stub never finishes M4V scans): its badge names the step, the longest status text.
    await startRoomScan(request, token, "E2E phone scanning room with a long name", "video/x-m4v");
    await signIn(page, email);
    await expect(page.getByTestId("room-card")).toHaveCount(2);
    const scanning = page.getByTestId("room-card").filter({ hasText: "E2E phone scanning room" });
    const badge = scanning.getByTestId("room-status");
    await expect(badge).toHaveText(/^Scanning · /);
    expect(await noSideScroll(page), "rooms list").toBe(true);
    // The badge stays inside its card (truncated if it must), and the delete button stays reachable.
    const card = (await scanning.boundingBox())!;
    const b = (await badge.boundingBox())!;
    expect(b.x + b.width, "badge inside the card").toBeLessThanOrEqual(card.x + card.width);
    await expect(scanning.getByRole("button", { name: /^Delete / })).toBeInViewport();

    await page.goto("/rooms/new");
    await expect(page.getByLabel("Room name")).toBeVisible();
    expect(await noSideScroll(page), "upload page").toBe(true);

    await openRoom(page, roomId, "E2E phone room");
    expect(await noSideScroll(page), "editor").toBe(true);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Tools" })).toHaveCount(0);
    // The phone view switch (the top-bar one is hidden) still reaches 3D.
    await page.getByRole("radio", { name: "3D" }).click();
    await expect(page.getByTestId("room-3d").locator("canvas")).toBeVisible();

    const { shareCode } = await apiOk<{ shareCode: string }>(request, token, "POST", `/rooms/${roomId}/share`);
    const guest = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const g = await guest.newPage();
    await g.goto(`/s/${shareCode}`);
    await expect(g.getByRole("application", { name: "Floor plan of E2E phone room" })).toBeVisible();
    expect(await noSideScroll(g), "shared page").toBe(true);
    await guest.close();
  });
});

test.describe("Z3: light and dark theme", () => {
  const html = (page: import("@playwright/test").Page) => page.locator("html");
  async function setTheme(page: import("@playwright/test").Page, which: "Light" | "Dark" | "Match system") {
    await page.getByRole("button", { name: /^Theme: / }).click();
    await page.getByRole("menuitemradio", { name: which }).click();
  }

  test("the theme menu switches every page between light and dark, and the choice is remembered", async ({ page, context, request }) => {
    await fakeTurnstile(context);
    const { email, roomId } = await scannedRoom(request, "z3", "E2E theme room");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/signin");
    await setTheme(page, "Dark");
    await expect(html(page)).toHaveClass(/\bdark\b/);
    await signIn(page, email);
    await expect(html(page)).toHaveClass(/\bdark\b/);
    for (const path of ["/", "/rooms/new", "/status", "/no-such-page", `/rooms/${roomId}`]) {
      await page.goto(path);
      await expect(html(page), path).toHaveClass(/\bdark\b/);
      await setTheme(page, "Light");
      await expect(html(page), path).not.toHaveClass(/\bdark\b/);
      await setTheme(page, "Dark");
      await expect(html(page), path).toHaveClass(/\bdark\b/);
    }
    await setTheme(page, "Match system");
    await expect(html(page)).not.toHaveClass(/\bdark\b/);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html(page)).toHaveClass(/\bdark\b/);
  });
});

test.describe("Z4: accessibility (axe): no serious or critical violations", () => {
  async function scan(page: import("@playwright/test").Page, what: string) {
    const { violations } = await new AxeBuilder({ page }).analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.impact} ${v.id}: ${v.help} (${v.nodes.length}× e.g. ${v.nodes[0]?.target.join(" ")})`);
    expect(bad, what).toEqual([]);
  }

  test("sign-in, rooms list, upload page and status page", async ({ page, context, request }) => {
    await fakeTurnstile(context);
    await page.goto("/signin");
    await scan(page, "sign-in");
    const { email } = await scannedRoom(request, "z4a", "E2E a11y room");
    await signIn(page, email);
    await expect(page.getByTestId("room-card")).toHaveCount(1);
    await scan(page, "rooms list");
    await page.goto("/rooms/new");
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await scan(page, "upload page");
    await page.goto("/status");
    await expect(page.getByRole("list", { name: "Checks" })).toBeVisible();
    await scan(page, "status page");
  });

  test("editor (plan, assistant, Will it fit, 3D) and the shared page (plan, 3D)", async ({ page, request, browser }) => {
    const name = "E2E a11y editor room";
    const { email, token, roomId } = await scannedRoom(request, "z4b", name);
    await signIn(page, email);
    await openRoom(page, roomId, name);
    await scan(page, "editor");
    await openAssistant(page);
    await scan(page, "editor with the assistant");
    await page.getByRole("button", { name: "Will it fit?" }).click();
    await expect(page.getByRole("complementary", { name: "Will it fit" })).toBeVisible();
    await scan(page, "editor with Will it fit");
    await page.getByRole("radio", { name: "3D" }).click();
    await expect(page.getByTestId("room-3d").locator("canvas")).toBeVisible();
    await scan(page, "editor in 3D");

    const { shareCode } = await apiOk<{ shareCode: string }>(request, token, "POST", `/rooms/${roomId}/share`);
    const guest = await browser.newContext();
    const g = await guest.newPage();
    await g.goto(`/s/${shareCode}`);
    await expect(g.getByRole("application", { name: `Floor plan of ${name}` })).toBeVisible();
    await scan(g, "shared page");
    await g.getByRole("radio", { name: "3D" }).click();
    await expect(g.getByTestId("room-3d").locator("canvas")).toBeVisible();
    await scan(g, "shared page in 3D");
    await guest.close();
  });
});

test("Z5: keyboard only: sign in, open a room, move an item, save, and share", async ({ page, request }) => {
  const { email, roomId, detail } = await scannedRoom(request, "z5", "E2E keyboard room");
  const tabTo = async (target: import("@playwright/test").Locator, key: "Tab" | "Shift+Tab" = "Tab", max = 150) => {
    for (let i = 0; i < max; i++) {
      if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) return;
      await page.keyboard.press(key);
    }
    throw new Error(`couldn't reach ${String(target)} with ${key}`);
  };
  await page.goto("/signin");
  await tabTo(page.getByLabel("Email"));
  await page.keyboard.type(email);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/");
  await tabTo(page.getByRole("link", { name: "E2E keyboard room" }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/rooms/${roomId}`);
  const desk = itemShape(page, detail.layout!.items.find((i) => i.name === "Desk")!.id);
  await tabTo(desk);
  await expect(desk).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Layout saved").last()).toBeVisible();
  // The header comes before the plan: go back up to it.
  await tabTo(page.getByRole("button", { name: "Share" }), "Shift+Tab");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Share this room" });
  await tabTo(dialog.getByRole("switch", { name: "Share with a link" }));
  await page.keyboard.press("Space");
  await expect(dialog.getByLabel("Share link")).toHaveValue(/\/s\/[^/]+$/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test.describe("Z6: the status page and the 404 page", () => {
  test("/status lists each part with its state", async ({ page }) => {
    await page.goto("/status");
    const checks = page.getByRole("list", { name: "Checks" });
    await expect(checks.getByRole("listitem").filter({ hasText: "Saving rooms" })).toContainText("Working");
    await expect(checks.getByRole("listitem").filter({ hasText: "Video storage" })).toContainText("Working");
    await expect(checks.getByRole("listitem").filter({ hasText: "Room scanning" })).toContainText("Ready");
    await expect(checks.getByRole("listitem").filter({ hasText: "Assistant and product links" })).toBeVisible();
    await expect(page.getByText(/^Last checked /)).toBeVisible();
  });

  test("/status when the API is down says so, and Check now recovers", async ({ page, consoleErrors }) => {
    consoleErrors.expect(/status of 502.*\/api\/status\)$/, "the test makes GET /status answer 502");
    let down = true;
    await page.route("**/api/status", (r) => (down ? r.fulfill({ status: 502, body: "" }) : r.fallback()));
    await page.goto("/status");
    await expect(page.getByRole("list", { name: "Checks" }).getByRole("listitem").filter({ hasText: "Roomfit API" })).toContainText("Roomfit's server isn't answering. Try again in a moment.");
    down = false;
    await page.getByRole("button", { name: "Check now" }).click();
    await expect(page.getByRole("list", { name: "Checks" }).getByRole("listitem").filter({ hasText: "Saving rooms" })).toContainText("Working");
  });

  test("an unknown address shows Page not found with a way back", async ({ page }) => {
    await signIn(page, uniqueEmail("z6"));
    await page.goto("/no/such/page");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await page.getByRole("link", { name: "Your rooms", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
  });
});

test("Z7: the API logs one JSON line per request, with no signed URLs, tokens or images", async ({ request }) => {
  const token = await devLogin(request, uniqueEmail("z7"));
  // Requests that carry secrets: a pre-signed upload form, signed thumbnail links, the bearer token, an error.
  const { roomId } = await startRoomScan(request, token, "E2E log room");
  await waitForStatus(request, token, roomId, ["ready"]);
  const ids: string[] = [];
  for (const [method, path] of [
    ["GET", "/rooms"],
    ["GET", `/rooms/${roomId}`],
    ["GET", `/rooms/${roomId}/versions`],
    ["GET", "/rooms/00000000-0000-4000-8000-000000000000"],
    ["POST", "/admin/failures"],
  ] as const) {
    const res = await apiCall(request, token, method, path, method === "POST" ? { name: "gemini", scope: "all", on: true } : undefined);
    ids.push(res.headers()["x-request-id"]!);
  }
  const text = readFileSync(API_LOG_PATH, "utf8");
  const lines = text.split("\n").filter(Boolean);
  const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  for (const id of ids) {
    const mine = parsed.filter((l) => l.kind === "request" && l.requestId === id);
    expect(mine, `request ${id}`).toHaveLength(1);
    expect(Object.keys(mine[0]!)).toEqual(expect.arrayContaining(["requestId", "userId", "roomId", "route", "durationMs", "outcome", "status"]));
  }
  expect(parsed.filter((l) => l.requestId === ids[3]).map((l) => [l.status, l.outcome])).toEqual([[404, "client_error"]]);
  expect(parsed.filter((l) => l.requestId === ids[4]).map((l) => [l.status, l.outcome])).toEqual([[403, "client_error"]]);
  expect(text).not.toContain(token);
  for (const secret of [/X-Amz-Signature/i, /X-Amz-Credential/i, /Bearer\s/, /\beyJ[A-Za-z0-9_-]{10,}\./, /data:image\//, /"Policy"\s*:/]) expect(text, String(secret)).not.toMatch(secret);
});
