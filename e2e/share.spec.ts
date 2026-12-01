import { apiCall, apiGet, apiOk, expect, openRoom, scannedRoom, signIn, test, type Detail } from "./helpers";

const NAME = "E2E shared room";

test("H2: sharing off kills the link; on again makes a new link and the old one stays dead", async ({ page, browser, request, consoleErrors }) => {
  consoleErrors.expect(/status of 404.*\/api\/shared\//, "turned-off share links answer 404, which Chrome logs");
  const { email, roomId } = await scannedRoom(request, "h2", NAME);
  await signIn(page, email);
  await openRoom(page, roomId, NAME);

  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByRole("dialog", { name: "Share this room" });
  const toggle = dialog.getByRole("switch", { name: "Share with a link" });
  await toggle.click();
  await expect(toggle).toBeChecked();
  const first = await dialog.getByLabel("Share link").inputValue();
  const firstCode = first.split("/s/")[1]!;

  const guest = await browser.newContext();
  const guestPage = await guest.newPage();
  consoleErrors.watch(guestPage);
  await guestPage.goto(first);
  await expect(guestPage.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();

  // Off: the same link says it was turned off.
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(dialog.getByLabel("Share link")).toHaveCount(0);
  await guestPage.reload();
  await expect(guestPage.getByRole("heading", { name: "This link was turned off" })).toBeVisible();

  // On again: a different link that works, while the old one stays dead.
  await toggle.click();
  await expect(toggle).toBeChecked();
  const second = await dialog.getByLabel("Share link").inputValue();
  expect(second).toMatch(/\/s\/[^/]+$/);
  expect(second).not.toBe(first);
  await guestPage.goto(second);
  await expect(guestPage.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();
  await expect(guestPage.getByText("Shared, view only")).toBeVisible();
  await guestPage.goto(first);
  await expect(guestPage.getByRole("heading", { name: "This link was turned off" })).toBeVisible();
  expect((await apiCall(request, null, "GET", `/shared/${firstCode}`)).status()).toBe(404);
  await guest.close();
});

test.describe("H3–H5: the shared page", () => {
  let owner: Awaited<ReturnType<typeof scannedRoom>>;
  let code: string;
  test.beforeAll(async ({ request }) => {
    owner = await scannedRoom(request, "h3", NAME);
    code = (await apiOk<{ shareCode: string }>(request, owner.token, "POST", `/rooms/${owner.roomId}/share`)).shareCode;
  });

  test("H3: view only: no save, undo, tools or chat; the inspector can't edit; 3D works", async ({ page }) => {
    await page.goto(`/s/${code}`);
    const plan = page.getByRole("application", { name: `Floor plan of ${NAME}` });
    await expect(plan).toBeVisible();
    await expect(page.getByText("Shared, view only")).toBeVisible();
    for (const name of ["Save", "Undo", "Redo", "History", "Share"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Tools" })).toHaveCount(0);
    await expect(page.getByRole("note", { name: "Room sizes" }).getByRole("button")).toHaveCount(0);
    // Items can be selected to read their details, but not moved or removed; the inspector's fields are read-only.
    const desk = page.locator(`[data-testid="item"][data-item-id="${owner.detail.layout!.items.find((i) => i.name === "Desk")!.id}"]`);
    await desk.focus();
    const t = await desk.getAttribute("transform");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("r");
    await expect(desk).toHaveAttribute("transform", t!);
    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await expect(inspector.getByLabel("Name")).toBeDisabled();
    await expect(inspector.getByLabel("Width")).toBeDisabled();
    await expect(inspector.getByRole("button", { name: "Delete" })).toHaveCount(0);
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("item")).toHaveCount(owner.detail.layout!.items.length);

    await page.getByRole("radio", { name: "3D" }).click();
    await expect(page.getByTestId("room-3d").locator("canvas")).toBeVisible();
    await expect(page.getByRole("button", { name: "Doors closed" })).toBeVisible();
  });

  test("H3: the shared API gives geometry only (no notes, review, size sources or rules)", async ({ request }) => {
    const res = await apiCall(request, null, "GET", `/shared/${code}`);
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { name: string; room: { items: Record<string, unknown>[] } & Record<string, unknown> };
    expect(body.name).toBe(NAME);
    expect(Object.keys(body.room).sort()).toEqual(["dismissed", "doors", "items", "scale", "walls", "windows"]);
    for (const it of body.room.items) expect(Object.keys(it).sort()).toEqual(["angle", "center", "id", "name", "size", "type"]);
  });

  test("H4: the shared page shows the owner's latest saved layout", async ({ page, request }) => {
    await page.goto(`/s/${code}`);
    await expect(page.getByTestId("item")).toHaveCount(owner.detail.layout!.items.length);
    const latest = await apiGet<Detail>(request, owner.token, `/rooms/${owner.roomId}`);
    const layout = structuredClone(latest.layout!);
    layout.items = layout.items.filter((i) => i.name !== "Desk chair");
    await apiOk(request, owner.token, "PUT", `/rooms/${owner.roomId}/layout`, { baseVersion: latest.version, layout, units: "ft" });
    await page.reload();
    await expect(page.getByTestId("item")).toHaveCount(owner.detail.layout!.items.length - 1);
    await expect(page.getByRole("list", { name: "Furniture" })).not.toContainText("Desk chair");
  });

  for (const [what, bad] of [
    ["an unknown code", "A".repeat(24)],
    ["a malformed code", "abc"],
  ] as const) {
    test(`H5: ${what} shows the link-not-found page`, async ({ page, consoleErrors }) => {
      consoleErrors.expect(/status of 404.*\/api\/shared\//, "an unknown share code answers 404");
      await page.goto(`/s/${bad}`);
      await expect(page.getByRole("heading", { name: "This link was turned off" })).toBeVisible();
      await expect(page.getByText("The owner stopped sharing this room, or the link is wrong. Ask them for a new link.")).toBeVisible();
      await page.getByRole("link", { name: "Go to Roomfit" }).click();
      await expect(page).toHaveURL(/\/signin\?next=/);
    });
  }

  test("H: the shared page when the API is down shows Try again, which recovers", async ({ page, consoleErrors }) => {
    consoleErrors.expect(/status of 503.*\/api\/shared\//, "the test makes GET /shared/{code} answer 503");
    let fail = true;
    await page.route("**/api/shared/**", (r) =>
      fail ? r.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"code":"unavailable","message":"Roomfit is busy, try again.","retryable":true}}' }) : r.fallback(),
    );
    await page.goto(`/s/${code}`);
    await expect(page.getByRole("heading", { name: "Couldn't open this room" })).toBeVisible({ timeout: 15_000 });
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();
  });
});
