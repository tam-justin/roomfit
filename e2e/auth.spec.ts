import { apiCall, devLogin, expect, scannedRoom, signIn, test, uniqueEmail } from "./helpers";

test.describe("A2: signed-out visitors are sent to sign in", () => {
  // Any id: the redirect happens before the room is fetched.
  const paths = ["/", "/rooms/00000000-0000-4000-8000-000000000000", "/rooms/new", "/admin"];
  for (const path of paths) {
    test(`${path} redirects to /signin and remembers where to come back to`, async ({ page }) => {
      await page.goto(path);
      await expect(page).toHaveURL(`/signin?next=${encodeURIComponent(path)}`);
      await expect(page.getByLabel("Email")).toBeVisible();
    });
  }
});

test.describe("A4: the admin page is for admins only", () => {
  test("a signed-in non-admin opening /admin is told it's for admins only", async ({ page }) => {
    await signIn(page, uniqueEmail("notadmin"));
    await page.goto("/admin");
    await expect(page.getByRole("heading", { name: "Admins only" })).toBeVisible();
    await expect(page.getByText("Failure drills are for the Roomfit admin account.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn on" })).toHaveCount(0);
  });

  test("POST /admin/failures from a non-admin is refused with 403 and changes nothing", async ({ request }) => {
    const token = await devLogin(request, uniqueEmail("notadmin"));
    const res = await apiCall(request, token, "POST", "/admin/failures", { name: "gemini", scope: "all", on: true, ttlSeconds: 60 });
    expect(res.status()).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "forbidden", message: "Only admins can change failure switches.", retryable: false } });
    // GET is refused too, so a non-admin can't even see the switches.
    expect((await apiCall(request, token, "GET", "/admin/failures")).status()).toBe(403);
  });
});

test.describe("A5: another user's room looks like it doesn't exist", () => {
  let owner: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    owner = await scannedRoom(request, "owner", "E2E private room");
  });

  test("the API answers 404 with no room data, for reads and writes", async ({ request }) => {
    const other = await devLogin(request, uniqueEmail("intruder"));
    const get = await apiCall(request, other, "GET", `/rooms/${owner.roomId}`);
    expect(get.status()).toBe(404);
    const body = (await get.json()) as { error: { code: string; message: string } };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.code).toBe("not_found");
    expect(JSON.stringify(body)).not.toContain("E2E private room");

    for (const [method, path, data] of [
      ["GET", `/rooms/${owner.roomId}/versions`, undefined],
      ["PUT", `/rooms/${owner.roomId}/layout`, { baseVersion: 1, layout: owner.detail.layout }],
      ["POST", `/rooms/${owner.roomId}/share`, undefined],
      ["DELETE", `/rooms/${owner.roomId}`, undefined],
    ] as const) {
      expect((await apiCall(request, other, method, path, data)).status(), `${method} ${path}`).toBe(404);
    }
    // The owner's room is untouched.
    const mine = await apiCall(request, owner.token, "GET", `/rooms/${owner.roomId}`);
    expect(mine.status()).toBe(200);
    expect(((await mine.json()) as { version: number; room: { shareEnabled: boolean } }).version).toBe(1);
  });

  test("the room page says the room doesn't exist and shows none of it", async ({ page, consoleErrors }) => {
    consoleErrors.expect(/status of 404.*\/api\/rooms\/[^/]+\)$/, "GET /rooms/{id} for another user's room answers 404, which Chrome logs");
    await signIn(page, uniqueEmail("intruder"));
    await page.goto(`/rooms/${owner.roomId}`);
    await expect(page.getByRole("heading", { name: "This room doesn't exist" })).toBeVisible();
    await expect(page.getByText("E2E private room")).toHaveCount(0);
    await expect(page.getByRole("application")).toHaveCount(0);
  });
});
