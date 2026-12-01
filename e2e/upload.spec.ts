import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { E2E_ADMIN, E2E_S3, HUGE_VIDEO_BYTES, HUGE_VIDEO_PATH, LONG_VIDEO_PATH, SHORT_VIDEO_PATH, VIDEO_PATH } from "./env";
import { apiCall, apiGet, deleteAllRooms, devLogin, expect, fakeTurnstile, signIn, startRoomScan, test, tokenOf, uniqueEmail, uploadViaApi, waitForStatus, type Detail } from "./helpers";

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

    // One scan of the daily 3 was used: two more start, and the next is over the limit (refused at the reservation,
    // before any upload).
    await startRoomScan(request, token, "E2E second scan");
    await startRoomScan(request, token, "E2E third scan");
    const fourth = await apiCall(request, token, "POST", "/rooms", {
      name: "E2E fourth scan",
      idempotencyKey: `e2e-fourth-${Date.now()}`,
      turnstileToken: "e2e-token",
      contentType: "video/webm",
      sizeBytes: 1_000_000,
    });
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
  /** A fresh account with `scansUsed` of today's 3 scans used, on a filled-in upload page; records every request to storage. */
  async function readyToUpload(page: Page, context: BrowserContext, request: APIRequestContext, tag: string, scansUsed: number) {
    const email = uniqueEmail(tag);
    const token = await devLogin(request, email);
    for (let i = 1; i <= scansUsed; i++) await startRoomScan(request, token, `E2E scan ${i}`);
    const me = await apiGet<{ limits: { dailyScans: number } }>(request, token, "/me");
    expect(me.limits.dailyScans).toBe(3);
    const storageRequests: string[] = [];
    page.on("request", (r) => {
      if (r.url().startsWith(E2E_S3.endpoint)) storageRequests.push(`${r.method()} ${r.url()}`);
    });
    await fakeTurnstile(context);
    await signIn(page, email);
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E scan 4");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    return { token, storageRequests };
  }

  async function refusedForToday(page: Page) {
    const problem = page.getByRole("alert").filter({ hasText: "Today's scans are used up" });
    await expect(problem).toContainText("You've used today's 3 scans. Try again tomorrow (UTC).");
    await expect(page).toHaveURL(/\/rooms\/new$/);
    // Not offered as a retry: the limit holds until tomorrow.
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  }

  test("with today's 3 scans used, Upload and scan is refused before the upload: no bytes go to storage, no room is made", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/status of 429.*\/api\/rooms\)$/, "POST /rooms answers 429 (scan quota) before the upload, which Chrome logs");
    const { token, storageRequests } = await readyToUpload(page, context, request, "u5pre", 3);
    const reserve = page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/rooms$/.test(r.url()));
    await page.getByRole("button", { name: "Upload and scan" }).click();
    const res = await reserve;
    expect(res.status()).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("scan_quota");
    await refusedForToday(page);
    expect(storageRequests).toEqual([]);
    const { rooms } = await apiGet<{ rooms: { status: string }[] }>(request, token, "/rooms");
    expect(rooms).toHaveLength(3);
    expect(rooms.filter((r) => r.status === "uploading")).toEqual([]);
  });

  test("the limit reached between the check and the scan start (429 at scan): the message shows and the reserved room is deleted", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/status of 429.*\/api\/rooms\/[^/]+\/scan\)$/, "the stubbed POST /rooms/{id}/scan answers 429, which Chrome logs");
    // Two scans used, so the precheck passes; another tab uses the third while this one uploads (the stub).
    const { token, storageRequests } = await readyToUpload(page, context, request, "u5race", 2);
    await page.route("**/api/rooms/*/scan", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: { code: "scan_quota", message: "You've used today's 3 scans. Try again tomorrow (UTC).", retryable: false } }) })
        : route.fallback(),
    );
    const deleted = page.waitForResponse((r) => r.request().method() === "DELETE" && /\/api\/rooms\/[^/]+$/.test(r.url()));
    await page.getByRole("button", { name: "Upload and scan" }).click();
    await refusedForToday(page);
    // The video did go up (the precheck passed), then the reservation room was removed.
    expect(storageRequests.some((r) => r.startsWith("POST "))).toBe(true);
    expect((await deleted).status()).toBe(204);
    const { rooms } = await apiGet<{ rooms: { name: string; status: string }[] }>(request, token, "/rooms");
    expect(rooms.map((r) => r.name)).not.toContain("E2E scan 4");
    await page.goto("/");
    await expect(page.getByTestId("room-card")).toHaveCount(2);
    await expect(page.getByText("Waiting for video")).toHaveCount(0);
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

test.describe("U3: the human check", () => {
  async function fillForm(page: Page) {
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E human check");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByText("0:36")).toBeVisible();
  }

  test("the upload button stays disabled until the check passes", async ({ page, context }) => {
    await fakeTurnstile(context, { token: null });
    await signIn(page, uniqueEmail("u3wait"));
    await fillForm(page);
    await expect(page.getByTestId("turnstile")).toHaveText("Checking you're human…");
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeDisabled();
  });

  test("a check the server rejects shows an error, makes no room, and asks for the check again", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/status of 403.*\/api\/rooms\)$/, "POST /rooms with a rejected Turnstile token answers 403");
    await fakeTurnstile(context, { token: "invalid" });
    const email = uniqueEmail("u3bad");
    await signIn(page, email);
    await fillForm(page);
    await page.getByRole("button", { name: "Upload and scan" }).click();
    const problem = page.getByRole("alert").filter({ hasText: "The “I'm human” check didn't pass" });
    await expect(problem).toContainText("Run the check again, then upload.");
    await expect(page).toHaveURL(/\/rooms\/new$/);
    const token = await devLogin(request, email);
    expect((await apiGet<{ rooms: unknown[] }>(request, token, "/rooms")).rooms).toEqual([]);
  });

  test("when the check can't load, the page says how to fix it and upload stays disabled", async ({ page, context, consoleErrors }) => {
    consoleErrors.expect(/request failed: GET https:\/\/challenges\.cloudflare\.com\/.* net::ERR_BLOCKED_BY_CLIENT/, "the test blocks the Turnstile script, like a content blocker");
    consoleErrors.expect(/Failed to load resource: net::ERR_BLOCKED_BY_CLIENT.*challenges\.cloudflare\.com/, "Chrome logs the blocked Turnstile script");
    await context.route("https://challenges.cloudflare.com/**", (r) => r.abort("blockedbyclient"));
    await signIn(page, uniqueEmail("u3block"));
    await fillForm(page);
    await expect(page.getByText("The human check couldn't load. Turn off content blockers for this page and reload.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeDisabled();
  });

  test("the API refuses a room without a check token", async ({ request }) => {
    const token = await devLogin(request, uniqueEmail("u3api"));
    const res = await apiCall(request, token, "POST", "/rooms", { name: "E2E no check", idempotencyKey: `e2e-nocheck-${Date.now()}`, contentType: "video/webm", sizeBytes: 100 });
    expect(res.status()).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("turnstile_required");
  });

  test("a room name is required and capped at 80 characters", async ({ page, context, request }) => {
    await fakeTurnstile(context);
    await signIn(page, uniqueEmail("u3name"));
    await page.goto("/rooms/new");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await page.getByLabel("Room name").fill("   ");
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeDisabled();
    await page.getByLabel("Room name").fill("x".repeat(100));
    await expect(page.getByLabel("Room name")).toHaveValue("x".repeat(80));
    const token = await devLogin(request, uniqueEmail("u3nameapi"));
    const res = await apiCall(request, token, "POST", "/rooms", { name: "x".repeat(81), idempotencyKey: `e2e-long-${Date.now()}`, turnstileToken: "e2e", contentType: "video/webm" });
    expect(res.status()).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("Room names can be up to 80 characters");
  });
});

test.describe("U6: an interrupted upload", () => {
  test("shows a retry path; Try again reuses the same room and the scan starts", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/request failed: POST http:\/\/localhost:9000\/.* net::ERR_FAILED/, "the test cuts off the video POST to storage");
    consoleErrors.expect(/Failed to load resource: net::ERR_FAILED \(http:\/\/localhost:9000\//, "Chrome logs the cut-off upload");
    await fakeTurnstile(context);
    const email = uniqueEmail("u6");
    await signIn(page, email);
    await page.route("http://localhost:9000/**", (r) => (r.request().method() === "POST" ? r.abort("failed") : r.fallback()));
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E interrupted");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await page.getByRole("button", { name: "Upload and scan" }).click();

    const problem = page.getByRole("alert").filter({ hasText: "Couldn't start the scan" });
    await expect(problem).toContainText("The video upload stopped. Check your connection and try again.");
    const token = await devLogin(request, email);
    const before = (await apiGet<{ rooms: { id: string; status: string }[] }>(request, token, "/rooms")).rooms;
    expect(before.map((r) => r.status)).toEqual(["uploading"]);

    await page.unroute("http://localhost:9000/**");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page).toHaveURL(`/rooms/${before[0]!.id}`, { timeout: 20_000 });
    const after = (await apiGet<{ rooms: { id: string }[] }>(request, token, "/rooms")).rooms;
    expect(after.map((r) => r.id)).toEqual([before[0]!.id]);
    await waitForStatus(request, token, before[0]!.id, ["ready"]);
  });

  test("when creating the room fails on the server, the page says so and nothing is left behind", async ({ page, context, request, consoleErrors }) => {
    consoleErrors.expect(/status of 500.*\/api\/rooms\)$/, "the test makes POST /rooms answer 500");
    await fakeTurnstile(context);
    const email = uniqueEmail("u6srv");
    await signIn(page, email);
    await page.route("**/api/rooms", (r) =>
      r.request().method() === "POST" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"Something went wrong on our side.","retryable":true}}' }) : r.fallback(),
    );
    await page.goto("/rooms/new");
    await page.getByLabel("Room name").fill("E2E server error");
    await page.locator('input[type="file"]').setInputFiles(VIDEO_PATH);
    await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");
    await page.getByRole("button", { name: "Upload and scan" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Couldn't start the scan" })).toContainText("Something went wrong on our side.");
    // The human check runs again (its token was used) and the button comes back.
    await expect(page.getByRole("button", { name: "Upload and scan" })).toBeEnabled();
    const token = await devLogin(request, email);
    expect((await apiGet<{ rooms: unknown[] }>(request, token, "/rooms")).rooms).toEqual([]);
  });
});
