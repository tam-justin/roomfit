import type { Page } from "@playwright/test";
import { E2E_ADMIN, HUGE_VIDEO_BYTES, HUGE_VIDEO_PATH, LONG_VIDEO_PATH, SHORT_VIDEO_PATH, VIDEO_PATH } from "./env";
import { apiCall, apiGet, deleteAllRooms, devLogin, expect, fakeTurnstile, signIn, startRoomScan, test, tokenOf, uniqueEmail, uploadViaApi, type Detail } from "./helpers";

/** Fill the upload form up to the video; returns the requests that would create a room. */
async function startUpload(page: Page) {
  const creates: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/rooms$/.test(r.url())) creates.push(r.url());
  });
  await page.goto("/rooms/new");
  await page.getByLabel("Room name").fill("E2E rejected room");
  await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
  return creates;
}

test.describe("U2: videos are checked in the browser before anything is uploaded", () => {
  test.beforeEach(async ({ page, context }) => {
    await fakeTurnstile(context);
    await signIn(page, uniqueEmail("u2"));
  });

  const rejected = async (page: Page, creates: string[], message: string) => {
    await expect(page.getByRole("alert")).toHaveText(message);
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeDisabled();
    // Nothing was sent: no room was reserved.
    expect(creates).toEqual([]);
    const { rooms } = await apiGet<{ rooms: unknown[] }>(page.request, await tokenOf(page), "/rooms");
    expect(rooms).toEqual([]);
  };

  test("a 10-second video is refused as too short", async ({ page }) => {
    const creates = await startUpload(page);
    await page.locator('input[type="file"]').setInputFiles(SHORT_VIDEO_PATH);
    await rejected(page, creates, "This video is 10 seconds. Film for at least 30 seconds so every wall is seen.");
  });

  test("a 130-second video is refused as too long", async ({ page }) => {
    const creates = await startUpload(page);
    await page.locator('input[type="file"]').setInputFiles(LONG_VIDEO_PATH);
    await rejected(page, creates, "This video is 130 seconds. Keep it under 2 minutes.");
  });

  test("a file that isn't a video is refused", async ({ page }) => {
    const creates = await startUpload(page);
    await page.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not a video") });
    await rejected(page, creates, "That file isn't a video. Choose the clip you filmed on your phone.");
  });

  test("a video over 1.5 GB is refused from its size alone", async ({ page }) => {
    const creates = await startUpload(page);
    await page.locator('input[type="file"]').setInputFiles(HUGE_VIDEO_PATH);
    await rejected(page, creates, "This video is 1.6 GB. Videos can be up to 1.5 GB. Record in 4K at 30 fps or lower.");
  });

  test("a 36-second video passes and shows its size and length", async ({ page }) => {
    await startUpload(page);
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByText("0:36")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeEnabled();
  });
});

test("U2: the API also refuses an upload declared over 1.5 GB", async ({ request }) => {
  const token = await devLogin(request, uniqueEmail("u2api"));
  const res = await apiCall(request, token, "POST", "/rooms", {
    name: "E2E huge room",
    idempotencyKey: `e2e-huge-${Date.now()}`,
    turnstileToken: "e2e-token",
    contentType: "video/mp4",
    sizeBytes: HUGE_VIDEO_BYTES,
  });
  expect(res.status()).toBe(413);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("video_too_large");
});

test.describe("U4: one upload makes one room and one scan", () => {
  test("double-clicking Upload and scan", async ({ page, context, request }) => {
    await fakeTurnstile(context);
    await signIn(page, uniqueEmail("u4"));
    // Every room and scan request the page sends (requests, not responses: a duplicate is caught even if it fails).
    const sent: { path: string; key: string | undefined }[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (r.method() === "POST" && /^\/api\/rooms(\/[^/]+\/scan)?$/.test(path)) sent.push({ path, key: r.headers()["idempotency-key"] });
    });
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E double click");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByText("0:36")).toBeVisible();
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await page.getByRole("button", { name: "Upload and scan" }).dblclick();
    await expect(page).toHaveURL(/\/rooms\/(?!new$)[^/]+$/, { timeout: 20_000 });

    // Whatever the page sent, each kind of request carried one idempotency key.
    for (const kind of ["/api/rooms", "scan"]) {
      const keys = new Set(sent.filter((r) => (kind === "scan" ? r.path.endsWith("/scan") : r.path === kind)).map((r) => r.key));
      expect(keys.size, `${kind} idempotency keys`).toBe(1);
    }
    const token = await tokenOf(page);
    const { rooms } = await apiGet<{ rooms: { id: string; name: string }[] }>(request, token, "/rooms");
    expect(rooms.map((r) => r.name)).toEqual(["E2E double click"]);
    const detail = await apiGet<Detail>(request, token, `/rooms/${rooms[0]!.id}`);
    expect(detail.scan?.attempt).not.toBeNull();

    // One scan of the daily 3 was used: two more start, and the next is over the limit.
    await startRoomScan(request, token, "E2E second scan");
    await startRoomScan(request, token, "E2E third scan");
    const { roomId } = await uploadViaApi(request, token, "E2E fourth scan");
    const fourth = await apiCall(request, token, "POST", `/rooms/${roomId}/scan`, { idempotencyKey: `e2e-fourth-${Date.now()}` });
    expect(fourth.status()).toBe(429);
    expect(((await fourth.json()) as { error: { code: string } }).error.code).toBe("scan_quota");
  });

  test("POST /rooms with the same idempotency key twice returns the same room", async ({ request }) => {
    const token = await devLogin(request, uniqueEmail("u4room"));
    const body = { name: "E2E same key", idempotencyKey: `e2e-same-${Date.now()}`, turnstileToken: "e2e-token", contentType: "video/webm", sizeBytes: 1000 };
    const first = await apiCall(request, token, "POST", "/rooms", body);
    const again = await apiCall(request, token, "POST", "/rooms", body);
    expect([first.status(), again.status()]).toEqual([201, 200]);
    const ids = [((await first.json()) as { room: { id: string } }).room.id, ((await again.json()) as { room: { id: string } }).room.id];
    expect(ids[1]).toBe(ids[0]);
    expect((await apiGet<{ rooms: unknown[] }>(request, token, "/rooms")).rooms).toHaveLength(1);
  });

  test("POST /rooms/{id}/scan with the same idempotency key twice returns the same attempt", async ({ request }) => {
    const token = await devLogin(request, uniqueEmail("u4scan"));
    const { roomId, key } = await uploadViaApi(request, token, "E2E same scan key");
    const first = await apiCall(request, token, "POST", `/rooms/${roomId}/scan`, { idempotencyKey: `${key}-scan` });
    const again = await apiCall(request, token, "POST", `/rooms/${roomId}/scan`, { idempotencyKey: `${key}-scan` });
    expect([first.status(), again.status()]).toEqual([202, 200]);
    const a = ((await first.json()) as { attempt: { id: string } }).attempt.id;
    expect(((await again.json()) as { attempt: { id: string } }).attempt.id).toBe(a);
  });
});

test.describe("U5: the daily scan limit", () => {
  test("a normal user's 4th scan of the day is refused with a clear message", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/status of 429.*\/api\/rooms\/[^/]+\/scan\)$/, "the 4th POST /rooms/{id}/scan answers 429 (scan quota), which Chrome logs");
    const email = uniqueEmail("u5");
    const token = await devLogin(request, email);
    for (let i = 1; i <= 3; i++) await startRoomScan(request, token, `E2E scan ${i}`);
    const me = await apiGet<{ limits: { dailyScans: number } }>(request, token, "/me");
    expect(me.limits.dailyScans).toBe(3);

    await fakeTurnstile(context);
    await signIn(page, email);
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E scan 4");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await page.getByRole("button", { name: "Upload and scan" }).click();

    const problem = page.getByRole("alert").filter({ hasText: "Today's scans are used up" });
    await expect(problem).toContainText("You've used today's 3 scans. Try again tomorrow (UTC).");
    await expect(page).toHaveURL(/\/rooms\/new$/);
    // Not offered as a retry: the limit holds until tomorrow.
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    const { rooms } = await apiGet<{ rooms: { name: string; status: string }[] }>(request, token, "/rooms");
    expect(rooms.filter((r) => r.status !== "uploading")).toHaveLength(3);
  });

  test("the admin allowance lets the admin scan more than 3 times a day", async ({ request }) => {
    await deleteAllRooms(request, E2E_ADMIN);
    const token = await devLogin(request, E2E_ADMIN);
    const me = await apiGet<{ isAdmin: boolean; limits: { dailyScans: number } }>(request, token, "/me");
    expect(me.isAdmin).toBe(true);
    expect(me.limits.dailyScans).toBeGreaterThan(3);
    try {
      for (let i = 1; i <= 4; i++) await startRoomScan(request, token, `E2E admin scan ${i}`);
    } finally {
      await deleteAllRooms(request, E2E_ADMIN);
    }
  });
});
