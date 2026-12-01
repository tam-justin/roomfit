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

test.describe("A1: dev sign-in and ?next=", () => {
  test("a page that asked for sign-in is where the user lands afterwards", async ({ page }) => {
    await page.goto("/rooms/new");
    await expect(page).toHaveURL(`/signin?next=${encodeURIComponent("/rooms/new")}`);
    await page.getByLabel("Email").fill(uniqueEmail("next"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL("/rooms/new");
    await expect(page.getByRole("heading", { name: "Scan a room" })).toBeVisible();
  });

  for (const next of ["//evil.example/x", "https://evil.example/", "/signin?next=/admin", "/\\evil.example"]) {
    test(`an unsafe next (${next}) lands on the rooms list instead`, async ({ page }) => {
      await page.goto(`/signin?next=${encodeURIComponent(next)}`);
      await page.getByLabel("Email").fill(uniqueEmail("unsafe"));
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page).toHaveURL("/");
      await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
    });
  }

  test("an email that isn't an address is refused before any request", async ({ page }) => {
    const logins: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/api/auth/dev-login")) logins.push(r.url());
    });
    await page.goto("/signin");
    for (const bad of ["", "not-an-email", "a@b", "two words@x.io"]) {
      await page.getByLabel("Email").fill(bad);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("alert")).toHaveText("Enter an email address like you@school.edu");
    }
    expect(logins).toEqual([]);
    await expect(page).toHaveURL("/signin");
  });

  test("when the API is down, sign-in says so and stays on the page", async ({ page, consoleErrors }) => {
    consoleErrors.expect(/request failed: POST .*\/api\/auth\/dev-login net::ERR_FAILED/, "the test aborts the dev-login request");
    consoleErrors.expect(/Failed to load resource: net::ERR_FAILED .*\/api\/auth\/dev-login\)$/, "Chrome logs the aborted request");
    await page.route("**/api/auth/dev-login", (r) => r.abort("failed"));
    await page.goto("/signin");
    await page.getByLabel("Email").fill(uniqueEmail("down"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("The local API isn't answering. Start it with npm run dev and try again.");
    await expect(page).toHaveURL("/signin");
  });
});

test.describe("A3: signing out", () => {
  test("clears the session, and Back doesn't show the room again", async ({ page, request }) => {
    const r = await scannedRoom(request, "signout", "E2E signout room");
    await signIn(page, r.email);
    await page.getByRole("link", { name: "E2E signout room" }).click();
    await expect(page.getByRole("application", { name: "Floor plan of E2E signout room" })).toBeVisible();
    await page.goto("/");
    await page.getByRole("button", { name: "Account" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    // The sign-in page (the signed-out guard may add next=/).
    await expect(page).toHaveURL(/\/signin(\?next=%2F)?$/);
    expect(await page.evaluate(() => localStorage.getItem("roomfit.session"))).toBeNull();

    // Back shows none of the room.
    await page.goBack();
    await expect(page.getByText("E2E signout room")).toHaveCount(0);
    await expect(page.getByRole("application")).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("roomfit.session"))).toBeNull();
    await page.goto(`/rooms/${r.roomId}`);
    await expect(page).toHaveURL(`/signin?next=${encodeURIComponent(`/rooms/${r.roomId}`)}`);
    await expect(page.getByRole("application")).toHaveCount(0);
  });

  test("signing out in one tab signs the other tab out at its next request", async ({ page, request }) => {
    const r = await scannedRoom(request, "signout2", "E2E second tab");
    await signIn(page, r.email);
    const other = await page.context().newPage();
    await other.goto(`/rooms/${r.roomId}`);
    await expect(other.getByRole("application", { name: "Floor plan of E2E second tab" })).toBeVisible();
    await page.getByRole("button", { name: "Account" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await other.reload();
    await expect(other).toHaveURL(/\/signin\?next=/);
  });
});

test("A: an API call without a token, or with a forged one, is refused with 401", async ({ request }) => {
  const none = await apiCall(request, null, "GET", "/rooms");
  expect(none.status()).toBe(401);
  expect(((await none.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
  const forged = await apiCall(request, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad", "GET", "/rooms");
  expect(forged.status()).toBe(401);
});
