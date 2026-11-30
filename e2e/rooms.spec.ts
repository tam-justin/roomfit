import { apiCall, apiOk, devLogin, expect, signIn, startRoomScan, test, uniqueEmail, waitForStatus } from "./helpers";

const card = (page: import("@playwright/test").Page, name: string) => page.getByTestId("room-card").filter({ has: page.getByRole("link", { name, exact: true }) });

test.describe("R2: the rooms list", () => {
  // One account per run with one room in each state; the test server's stub picks the outcome from the video type.
  const email = uniqueEmail("rooms");
  let token: string;
  test.beforeAll(async ({ request }) => {
    token = await devLogin(request, email);
    // An unusable video is refunded, so the other three still fit in the daily 3 scans.
    const failed = await startRoomScan(request, token, "E2E failed room", "video/3gpp");
    await waitForStatus(request, token, failed.roomId, ["failed"]);
    const ready = await startRoomScan(request, token, "E2E ready room", "video/webm");
    const review = await startRoomScan(request, token, "E2E review room", "video/quicktime");
    await startRoomScan(request, token, "E2E scanning room", "video/x-m4v");
    await waitForStatus(request, token, ready.roomId, ["ready"]);
    await waitForStatus(request, token, review.roomId, ["needs_review"]);
  });
  test.afterAll(async ({ request }) => {
    // The scanning room never finishes; deleting it stops its stub job.
    const { rooms } = (await (await apiCall(request, token, "GET", "/rooms")).json()) as { rooms: { id: string }[] };
    for (const r of rooms) await apiOk(request, token, "DELETE", `/rooms/${r.id}`);
  });

  test("shows every room with its name, and a status chip for each one that isn't ready", async ({ page }) => {
    await signIn(page, email);
    await expect(page.getByRole("list", { name: "Rooms" }).getByTestId("room-card")).toHaveCount(4);
    await expect(card(page, "E2E review room").getByTestId("room-status")).toHaveText("Needs review");
    await expect(card(page, "E2E failed room").getByTestId("room-status")).toHaveText("Scan failed");
    await expect(card(page, "E2E scanning room").getByTestId("room-status")).toHaveText(/^Scanning/);
    // Ready is the normal state: no chip.
    await expect(card(page, "E2E ready room").getByTestId("room-status")).toHaveCount(0);
  });

  test("scanned rooms show a thumbnail of their plan; rooms without a plan show a placeholder", async ({ page }) => {
    await signIn(page, email);
    for (const name of ["E2E ready room", "E2E review room"]) {
      const img = card(page, name).locator("img");
      await expect(img).toHaveAttribute("src", /thumbnails\/v1\.svg/);
      await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { message: `${name} thumbnail loaded` }).toBe(true);
    }
    for (const name of ["E2E failed room", "E2E scanning room"]) await expect(card(page, name).locator("img")).toHaveCount(0);
  });

  test("each card opens its room", async ({ page }) => {
    await signIn(page, email);
    await card(page, "E2E ready room").getByRole("link", { name: "E2E ready room" }).click();
    await expect(page.getByRole("application", { name: "Floor plan of E2E ready room" })).toBeVisible();
  });
});

test.describe("R3: deleting a room", () => {
  test("asks first; Keep room leaves it", async ({ page, request }) => {
    const email = uniqueEmail("keep");
    const token = await devLogin(request, email);
    const { roomId } = await startRoomScan(request, token, "E2E kept room");
    await waitForStatus(request, token, roomId, ["ready"]);
    await signIn(page, email);

    await page.getByRole("button", { name: "Delete E2E kept room" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete E2E kept room?" });
    await expect(dialog).toContainText("It can't be undone.");
    await dialog.getByRole("button", { name: "Keep room" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card(page, "E2E kept room")).toBeVisible();
    expect((await apiCall(request, token, "GET", `/rooms/${roomId}`)).status()).toBe(200);
  });

  test("Delete room removes it from the list, and its share link stops working", async ({ page, request, browser, consoleErrors }) => {
    consoleErrors.expect(/status of 404.*\/api\/shared\//, "the deleted room's share link answers 404, which Chrome logs");
    const email = uniqueEmail("delete");
    const token = await devLogin(request, email);
    const { roomId } = await startRoomScan(request, token, "E2E doomed room");
    await waitForStatus(request, token, roomId, ["ready"]);
    const share = await apiOk<{ shareCode: string }>(request, token, "POST", `/rooms/${roomId}/share`);
    expect((await apiCall(request, null, "GET", `/shared/${share.shareCode}`)).status()).toBe(200);
    await signIn(page, email);

    await page.getByRole("button", { name: "Delete E2E doomed room" }).click();
    await page.getByRole("dialog", { name: "Delete E2E doomed room?" }).getByRole("button", { name: "Delete room" }).click();
    await expect(page.getByText("Deleted E2E doomed room")).toBeVisible();
    await expect(card(page, "E2E doomed room")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Scan your first room" })).toBeVisible();

    expect((await apiCall(request, token, "GET", `/rooms/${roomId}`)).status()).toBe(404);
    expect((await apiCall(request, null, "GET", `/shared/${share.shareCode}`)).status()).toBe(404);
    const guest = await browser.newContext();
    const guestPage = await guest.newPage();
    consoleErrors.watch(guestPage);
    await guestPage.goto(`/s/${share.shareCode}`);
    await expect(guestPage.getByRole("heading", { name: "This link was turned off" })).toBeVisible();
    await guest.close();
  });
});
