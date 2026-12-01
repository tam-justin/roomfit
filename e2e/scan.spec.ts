import { createS3Storage } from "@roomfit/adapters";
import { E2E_S3, saveRetrySignalKey } from "./env";
import { apiGet, devLogin, expect, openRoom, setFailure, signIn, startRoomScan, test, uniqueEmail, waitForStatus, type Detail } from "./helpers";

/** The test server's bucket, read with the app's own storage adapter. */
const storage = createS3Storage(E2E_S3);

test("S7: a database outage while the scan saves is retried, and the result is saved once it's back", async ({ request }) => {
  const token = await devLogin(request, uniqueEmail("s7"));
  const { roomId, attemptId } = await startRoomScan(request, token, "E2E database drill");
  const scope = `attempt:${attemptId}`;
  // Wait until the worker job is running, so the drill can't hit the start step (which is a different test).
  await expect
    .poll(async () => (await apiGet<Detail>(request, token, `/rooms/${roomId}`)).scan?.attempt?.state, { intervals: [50], timeout: 10_000 })
    .toBe("running");
  await setFailure(request, { name: "database", scope, on: true });
  try {
    // The test server marks each retry of this attempt's save step: at least one save failed against the drill.
    await expect.poll(async () => (await storage.head(saveRetrySignalKey(attemptId))) !== null, { intervals: [100], timeout: 20_000 }).toBe(true);
    const during = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(during.room.status).toBe("scanning");
    expect(during.version).toBeNull();

    // Database back: the save step's retries go through without a user retry (no lost scan).
    await setFailure(request, { name: "database", scope, on: false });
    const done = await waitForStatus(request, token, roomId, ["ready", "failed"], 45_000);
    expect(done.room.status).toBe("ready");
    expect(done.version).toBe(1);
    expect(done.scan?.attempt).toMatchObject({ id: attemptId, state: "succeeded" });
    expect(done.layout?.items.length).toBeGreaterThan(0);
  } finally {
    await setFailure(request, { name: "database", scope, on: false });
  }
});

test("S3: closing the tab mid-scan doesn't stop it; coming back shows progress, then the room in the list", async ({ page, request, browser }) => {
  const email = uniqueEmail("s3");
  const token = await devLogin(request, email);
  // `[e2e:slow]`: the stub takes about 6 s.
  const { roomId } = await startRoomScan(request, token, "E2E slow scan [e2e:slow]");
  await signIn(page, email);
  await page.goto(`/rooms/${roomId}`);
  await expect(page.getByRole("list", { name: "Scan progress" })).toBeVisible();
  await expect(page.getByText("You can close this page; the scan keeps going")).toBeVisible();
  await page.close();

  const ctx = await browser.newContext();
  const back = await ctx.newPage();
  await signIn(back, email);
  const card = back.getByTestId("room-card").filter({ hasText: "E2E slow scan" });
  await expect(card.getByTestId("room-status")).toHaveText(/^Scanning/);
  // The list polls every 5 s while a room scans; the chip goes away once it's ready.
  await expect(card.getByTestId("room-status")).toHaveCount(0, { timeout: 30_000 });
  await card.getByRole("link").click();
  await expect(back.getByRole("application", { name: "Floor plan of E2E slow scan [e2e:slow]" })).toBeVisible();
  await ctx.close();
});

test("S6: with the Gemini drill on, a scan still finishes normally (its review runs on Modal)", async ({ request }) => {
  const token = await devLogin(request, uniqueEmail("s6"));
  const scope = `user:${(await apiGet<{ id: string }>(request, token, "/me")).id}`;
  await setFailure(request, { name: "gemini", scope, on: true });
  try {
    const { roomId } = await startRoomScan(request, token, "E2E gemini drill scan");
    const done = await waitForStatus(request, token, roomId, ["ready", "needs_review", "failed"]);
    expect(done.room.status).toBe("ready");
    expect(done.scan?.attempt).toMatchObject({ state: "succeeded" });
    expect((done.scan?.attempt as { reviewSkipped?: boolean }).reviewSkipped).toBe(false);
  } finally {
    await setFailure(request, { name: "gemini", scope, on: false });
  }
});

test.describe("S8: rooms that need review", () => {
  test("walls that don't close: the banner says so, the open wall is 'about', and closing the gap in Fix walls makes the room ready", async ({ page, request }) => {
    const email = uniqueEmail("s8wall");
    const token = await devLogin(request, email);
    const name = "E2E open wall [e2e:open-wall]";
    const { roomId } = await startRoomScan(request, token, name);
    await waitForStatus(request, token, roomId, ["needs_review"]);
    await signIn(page, email);
    await expect(page.getByTestId("room-card").filter({ hasText: "E2E open wall" }).getByTestId("room-status")).toHaveText("Needs review");
    await openRoom(page, roomId, name);

    const banner = page.getByRole("region", { name: "Needs review" });
    await expect(banner).toContainText("This room needs a look (1 thing to check)");
    await expect(banner).toContainText("Walls don't close — there's a gap of");
    // The banner folds away so it never blocks the plan.
    await banner.getByRole("button").click();
    await expect(banner.getByRole("listitem")).toHaveCount(0);
    await banner.getByRole("button").click();
    await expect(page.locator('[data-testid="wall"][data-approximate="true"]')).toHaveCount(1);

    await page.getByRole("button", { name: "Fix walls" }).click();
    const details = page.getByRole("complementary", { name: "Wall details" });
    await expect(details).toContainText("Until the outline is closed, the checks and “Will it fit?” are a best guess.");
    await details.getByRole("button", { name: "Close gap" }).click();
    await expect(details).toContainText("The walls make a closed outline.");
    await expect(banner).toHaveCount(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    await expect.poll(async () => (await apiGet<Detail>(request, token, `/rooms/${roomId}`)).room.status).toBe("ready");
  });

  test("a size flagged for checking: the item is marked, and 'keep this size' clears it and makes the room ready", async ({ page, request }) => {
    const email = uniqueEmail("s8size");
    const token = await devLogin(request, email);
    const name = "E2E flagged size [e2e:shallow-dresser]";
    const { roomId } = await startRoomScan(request, token, name);
    const detail = await waitForStatus(request, token, roomId, ["needs_review"]);
    const flagged = detail.layout!.items.find((i) => (i as { check?: boolean }).check)!;
    expect(flagged).toBeTruthy();
    await signIn(page, email);
    await openRoom(page, roomId, name);

    const row = page.getByRole("list", { name: "Furniture" }).getByRole("button", { name: new RegExp(`^${flagged.name} `) });
    await expect(row.getByText("Check size")).toBeVisible();
    await expect(page.locator(`[data-testid="item"][data-item-id="${flagged.id}"]`)).toHaveAttribute("aria-label", /size needs checking/);
    await row.click();
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await expect(inspector.getByText("Check this size", { exact: true })).toBeVisible();
    await inspector.getByRole("button", { name: "keep this size" }).click();
    await expect(inspector.getByText("Check this size", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
    expect(after.room.status).toBe("ready");
    expect((after.layout!.items.find((i) => i.id === flagged.id) as { check?: boolean }).check).toBe(false);
  });

  test("a skipped AI review is listed and stays until the room is checked by hand", async ({ page, request }) => {
    const email = uniqueEmail("s8skip");
    const token = await devLogin(request, email);
    const { roomId } = await startRoomScan(request, token, "E2E skipped review", "video/quicktime");
    await waitForStatus(request, token, roomId, ["needs_review"]);
    await signIn(page, email);
    await openRoom(page, roomId, "E2E skipped review");
    await expect(page.getByRole("region", { name: "Needs review" })).toContainText("Furniture wasn't double-checked by AI");
  });
});
