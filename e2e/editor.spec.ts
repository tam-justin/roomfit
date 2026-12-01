import type { APIRequestContext, Page } from "@playwright/test";
import { apiGet, apiOk, chatViaApi, expect, itemShape, openRoom, scannedRoom, signIn, test, type Detail, type Layout } from "./helpers";

const NAME = "E2E editor room";
const IN = 0.0254;

const itemNamed = (layout: Layout, name: string) => layout.items.find((i) => i.name === name)!;
const latest = (request: APIRequestContext, token: string, roomId: string) => apiGet<Detail>(request, token, `/rooms/${roomId}`);
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });

async function save(page: Page) {
  await saveButton(page).click();
  await expect(page.getByText("Layout saved").last()).toBeVisible();
}

/** Select an item from the inspector's furniture list (nothing selected yet). */
async function selectFromList(page: Page, name: string) {
  await page.getByRole("list", { name: "Furniture" }).getByRole("button", { name: new RegExp(`^${name} \\d`) }).click();
  await expect(page.getByRole("complementary", { name: "Inspector" }).getByRole("heading", { name })).toBeVisible();
}

const inspector = (page: Page) => page.getByRole("complementary", { name: "Inspector" });

test.describe("E3: the inspector edits the selected item", () => {
  test.describe.configure({ mode: "serial" });
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "e3", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
  });

  test("renaming an item", async ({ page, request }) => {
    await selectFromList(page, "Nightstand 1");
    const name = inspector(page).getByLabel("Name");
    await name.fill("Left nightstand");
    await name.press("Enter");
    await expect(inspector(page).getByRole("heading", { name: "Left nightstand" })).toBeVisible();
    await save(page);
    const after = await latest(request, room.token, room.roomId);
    expect(after.layout!.items.map((i) => i.name)).toContain("Left nightstand");
    expect(after.layout!.items.map((i) => i.name)).not.toContain("Nightstand 1");
  });

  test("changing an item's type keeps a custom name", async ({ page, request }) => {
    await selectFromList(page, "Desk chair");
    await inspector(page).getByLabel("Type").click();
    await page.getByRole("option", { name: "Other" }).click();
    await expect(inspector(page).getByLabel("Type")).toHaveText("Other");
    await save(page);
    const chair = itemNamed((await latest(request, room.token, room.roomId)).layout!, "Desk chair");
    expect(chair.type).toBe("other");
  });

  test("width, depth and height accept feet-and-inches and centimetres, and mark the size as set by you", async ({ page, request }) => {
    await selectFromList(page, "Desk");
    // The page shows feet and inches; either unit can be typed.
    const width = inspector(page).getByLabel("Width");
    await width.fill(`4' 2"`);
    await width.press("Enter");
    await expect(width).toHaveValue("4′ 2″");
    const depth = inspector(page).getByLabel("Depth");
    await depth.fill("55 cm");
    await depth.press("Enter");
    await expect(depth).toHaveValue("1′ 10″");
    const height = inspector(page).getByLabel("Height");
    await height.fill("30");
    await height.press("Enter");
    await expect(height).toHaveValue("2′ 6″");
    await expect(inspector(page).getByText("Set by you")).toBeVisible();
    await save(page);

    const desk = itemNamed((await latest(request, room.token, room.roomId)).layout!, "Desk");
    expect(desk.size[0]).toBeCloseTo(50 * IN, 4);
    expect(desk.size[1]).toBeCloseTo(0.55, 4);
    // A bare number is inches in feet-and-inches mode.
    expect(desk.size[2]).toBeCloseTo(30 * IN, 4);
    expect((desk as { size_source?: string }).size_source).toBe("user");
  });

  test("a size outside the allowed range is refused with a message and never saved", async ({ page, request }) => {
    const before = itemNamed((await latest(request, room.token, room.roomId)).layout!, "Bed");
    await selectFromList(page, "Bed");
    const width = inspector(page).getByLabel("Width");
    const shown = await width.inputValue();
    await width.fill("25 ft");
    await width.press("Enter");
    await expect(inspector(page).getByRole("alert")).toHaveText(/^Use a length between 2″ and 19′ 8″$/);
    await width.press("Escape");
    await expect(width).toHaveValue(shown);
    // Save another edit to the bed: the refused width must not be in what's stored.
    const name = inspector(page).getByLabel("Name");
    await name.fill("Big bed");
    await name.press("Enter");
    await save(page);
    const bed = itemNamed((await latest(request, room.token, room.roomId)).layout!, "Big bed");
    expect(bed.size).toEqual(before.size);
  });

  test("the rotation field and slider turn the item", async ({ page, request }) => {
    await selectFromList(page, "Nightstand 2");
    const field = inspector(page).getByRole("textbox", { name: "Rotation" });
    await field.fill("90");
    await field.press("Enter");
    const slider = inspector(page).getByRole("slider", { name: "Rotation in degrees" });
    await expect(slider).toHaveAttribute("aria-valuenow", "90");
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(slider).toHaveAttribute("aria-valuenow", "105");
    await expect(field).toHaveValue("105");
    await save(page);
    const ns = itemNamed((await latest(request, room.token, room.roomId)).layout!, "Nightstand 2");
    expect(ns.angle).toBeCloseTo((105 * Math.PI) / 180, 5);
  });
});

test("E6: undo and redo step through a move, a turn, an add, a delete and a wall edit", async ({ page, request }) => {
  const { email, roomId, detail } = await scannedRoom(request, "e6", NAME);
  await signIn(page, email);
  await openRoom(page, roomId, NAME);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const redo = page.getByRole("button", { name: "Redo", exact: true });
  const items = page.getByTestId("item");
  const n = detail.layout!.items.length;
  const shape = itemShape(page, itemNamed(detail.layout!, "Nightstand 1").id);
  const wall1 = page.getByRole("list", { name: "Walls" }).getByRole("button", { name: /^Wall 1\b/ });

  const t0 = await shape.getAttribute("transform");
  await expect(undo).toBeDisabled();
  // Move (arrow key), then turn (R).
  await shape.focus();
  await page.keyboard.press("ArrowRight");
  await expect(shape).not.toHaveAttribute("transform", t0!);
  const t1 = await shape.getAttribute("transform");
  await page.keyboard.press("r");
  await expect(shape).not.toHaveAttribute("transform", t1!);
  const t2 = await shape.getAttribute("transform");
  // Add a table from the catalog, then delete it from the inspector.
  await page.getByRole("button", { name: "Add item" }).click();
  await page.getByRole("menuitem", { name: "Table" }).click();
  await expect(items).toHaveCount(n + 1);
  await inspector(page).getByRole("button", { name: "Delete" }).click();
  await expect(items).toHaveCount(n);
  // Wall edit: type a new length for wall 1.
  await page.getByRole("button", { name: "Fix walls" }).click();
  await wall1.click();
  const length = page.getByRole("complementary", { name: "Wall details" }).getByLabel("Length");
  await length.fill("4 m");
  await length.press("Enter");
  await expect(wall1).toContainText("13′ 1″");

  // Undo walks back one edit at a time.
  await undo.click();
  await expect(wall1).toContainText("11′ 10″");
  await undo.click();
  await expect(items).toHaveCount(n + 1);
  await undo.click();
  await expect(items).toHaveCount(n);
  await undo.click();
  await expect(shape).toHaveAttribute("transform", t1!);
  await undo.click();
  await expect(shape).toHaveAttribute("transform", t0!);
  await expect(undo).toBeDisabled();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  // Redo replays them in order.
  await redo.click();
  await expect(shape).toHaveAttribute("transform", t1!);
  await redo.click();
  await expect(shape).toHaveAttribute("transform", t2!);
  await redo.click();
  await expect(items).toHaveCount(n + 1);
  await redo.click();
  await expect(items).toHaveCount(n);
  await redo.click();
  await expect(wall1).toContainText("13′ 1″");
  await expect(redo).toBeDisabled();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
});

test.describe("E8: saving over a newer version", () => {
  test.describe.configure({ mode: "serial" });
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "e8", NAME);
  });

  /** Two tabs on the same room: the first saves a move, then the second (still on the old version) saves another. */
  async function conflict(page: Page) {
    await signIn(page, room.email);
    const other = await page.context().newPage();
    const start = await apiGet<Detail>(page.request, await page.evaluate(() => JSON.parse(localStorage.getItem("roomfit.session")!).token as string), `/rooms/${room.roomId}`);
    await openRoom(page, room.roomId, NAME);
    await openRoom(other, room.roomId, NAME);
    const desk = itemNamed(start.layout!, "Desk");
    const ns = itemNamed(start.layout!, "Nightstand 2");

    await itemShape(other, desk.id).focus();
    await other.keyboard.press("ArrowLeft");
    await save(other);
    const theirs = await itemShape(other, desk.id).getAttribute("transform");

    const mineBefore = await itemShape(page, ns.id).getAttribute("transform");
    await itemShape(page, ns.id).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(itemShape(page, ns.id)).not.toHaveAttribute("transform", mineBefore!);
    const mine = await itemShape(page, ns.id).getAttribute("transform");
    await saveButton(page).click();
    const dialog = page.getByRole("dialog", { name: "This room changed elsewhere" });
    await expect(dialog).toContainText(`(version ${start.version! + 1})`);
    await other.close();
    return { dialog, start, desk, ns, theirs: theirs!, mine: mine!, mineBefore: mineBefore! };
  }

  test("the second save gets the 409, and Load the latest shows the other tab's layout", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 409.*\/api\/rooms\/[^/]+\/layout\)$/, "the stale PUT /rooms/{id}/layout answers 409, which Chrome logs");
    const c = await conflict(page);
    await c.dialog.getByRole("button", { name: "Load the latest" }).click();
    await expect(c.dialog).toHaveCount(0);
    await expect(page.getByText("Loaded the latest version")).toBeVisible();
    await expect(itemShape(page, c.desk.id)).toHaveAttribute("transform", c.theirs);
    await expect(itemShape(page, c.ns.id)).toHaveAttribute("transform", c.mineBefore);
    await expect(saveButton(page)).toBeDisabled();
    const after = await latest(request, room.token, room.roomId);
    expect(after.version).toBe(c.start.version! + 1);
  });

  test("Keep mine saves this tab's layout on top as a new version", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 409.*\/api\/rooms\/[^/]+\/layout\)$/, "the stale PUT /rooms/{id}/layout answers 409, which Chrome logs");
    const c = await conflict(page);
    await c.dialog.getByRole("button", { name: "Keep mine" }).click();
    await expect(c.dialog).toHaveCount(0);
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    const after = await latest(request, room.token, room.roomId);
    expect(after.version).toBe(c.start.version! + 2);
    expect(itemNamed(after.layout!, "Nightstand 2").center[0]).toBeCloseTo(c.ns.center[0] - 0.05, 3);
    // This tab's layout wins, as the dialog says: the other tab's move is replaced.
    expect(itemNamed(after.layout!, "Desk").center).toEqual(c.desk.center);
  });
});

test.describe("E12: fix walls", () => {
  test.describe.configure({ mode: "serial" });
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "e12", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "Fix walls" }).click();
    await expect(page.getByRole("complementary", { name: "Wall details" })).toBeVisible();
  });
  const details = (page: Page) => page.getByRole("complementary", { name: "Wall details" });
  const wallButton = (page: Page, n: number) => details(page).getByRole("list", { name: "Walls" }).getByRole("button", { name: new RegExp(`^Wall ${n}\\b`) });
  const len = (w: { a: [number, number]; b: [number, number] }) => Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);

  for (const [end, pinned, moved] of [
    ["Left end", "a", "b"],
    ["Right end", "b", "a"],
  ] as const) {
    test(`typing a wall length with the ${end.toLowerCase()} pinned moves only the other end`, async ({ page, request }) => {
      const before = (await latest(request, room.token, room.roomId)).layout!.walls[0]!;
      const target = Math.round((len(before) + 0.3) * 100) / 100;
      await wallButton(page, 1).click();
      await details(page).getByRole("radio", { name: end }).click();
      await expect(page.getByTestId("wall-anchor")).toBeVisible();
      const length = details(page).getByLabel("Length");
      await length.fill(`${Math.round(target * 100)} cm`);
      await length.press("Enter");
      await save(page);

      const wall = (await latest(request, room.token, room.roomId)).layout!.walls[0]!;
      expect(len(wall)).toBeCloseTo(target, 3);
      expect(wall[pinned]).toEqual(before[pinned]);
      expect(wall[moved]).not.toEqual(before[moved]);
      expect(wall.origin).toBe("user");
    });
  }

  test("a typed wall length is undoable", async ({ page }) => {
    const before = (await wallButton(page, 3).textContent())!;
    await wallButton(page, 3).click();
    const length = details(page).getByLabel("Length");
    await length.fill("2 m");
    await length.press("Enter");
    await expect(wallButton(page, 3)).toContainText("6′ 7″");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(wallButton(page, 3)).toHaveText(before);
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  });

  test("dragging a corner moves it, and Undo puts it back", async ({ page }) => {
    const corner = page.getByRole("button", { name: /^Corner at / }).first();
    const label = await corner.getAttribute("aria-label");
    const box = (await corner.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByRole("button", { name: label! })).toHaveCount(0);
    await expect(page.getByText("Unsaved changes")).toBeVisible();

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(page.getByRole("button", { name: label! })).toHaveCount(1);
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  });

  test("marking a wall as an opening and back to solid; each is undoable", async ({ page }) => {
    const plan = page.getByRole("application", { name: `Floor plan of ${NAME}` });
    const wallId = (await latest(page.request, room.token, room.roomId)).layout!.walls[1]!.id;
    const onPlan = plan.locator(`[data-testid="wall"][data-wall-id="${wallId}"]`);
    await wallButton(page, 2).click();
    await details(page).getByRole("radio", { name: "Opening" }).click();
    await expect(onPlan).toHaveAttribute("data-open", "true");
    await expect(wallButton(page, 2)).toContainText("Open");

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(onPlan).not.toHaveAttribute("data-open", "true");
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    await expect(onPlan).toHaveAttribute("data-open", "true");

    await details(page).getByRole("radio", { name: "Solid wall" }).click();
    await expect(onPlan).not.toHaveAttribute("data-open", "true");
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(onPlan).toHaveAttribute("data-open", "true");
  });
});

test.describe("E16: version history", () => {
  test.describe.configure({ mode: "serial" });
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  const itemsOf = (l: Layout) => l.items.map((i) => ({ id: i.id, center: i.center, angle: i.angle, size: i.size }));
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "e16", NAME);
    // v2 saved by the user (desk moved 20 cm), v3 by the assistant (desk chair turned).
    const layout = structuredClone(room.detail.layout!);
    const desk = itemNamed(layout, "Desk");
    desk.center = [desk.center[0] - 0.2, desk.center[1]];
    await apiOk(request, room.token, "PUT", `/rooms/${room.roomId}/layout`, { baseVersion: 1, layout, units: "ft" });
    const turn = await chatViaApi(request, room.token, room.roomId, "turn the desk chair 90 degrees");
    expect(turn.kind).toBe("applied");
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "History" }).click();
  });
  const versionRow = (page: Page, v: number) => page.getByRole("list", { name: "Versions" }).locator(`[data-version="${v}"]`);

  test("lists the saved versions with where each came from", async ({ page }) => {
    await expect(versionRow(page, 1)).toContainText("From the scan");
    await expect(versionRow(page, 2)).toContainText("Saved by you");
    await expect(versionRow(page, 3)).toContainText("Changed by the assistant · current");
  });

  test("Compare draws the chosen version as a dashed outline", async ({ page }) => {
    await page.getByRole("button", { name: "Compare with version 1" }).click();
    await expect(page.getByTestId("compare-overlay")).toBeVisible();
    await expect(page.getByText("Dashed: version 1")).toBeVisible();
    await expect(page.getByTestId("compare-item")).toHaveCount(room.detail.layout!.items.length);
    await page.getByRole("button", { name: "Stop comparing with version 1" }).click();
    await expect(page.getByTestId("compare-overlay")).toHaveCount(0);
  });

  test("Restore saves the old version as the newest one", async ({ page, request }) => {
    await page.getByRole("button", { name: "Restore version 1" }).click();
    await expect(page.getByText("Restored version 1")).toBeVisible();
    await expect(page.getByText("Saved as version 4.")).toBeVisible();
    const after = await latest(request, room.token, room.roomId);
    expect(after.version).toBe(4);
    expect(itemsOf(after.layout!)).toEqual(itemsOf(room.detail.layout!));
  });

  test("Undo last change goes back one version, as a new version", async ({ page, request }) => {
    const before = await latest(request, room.token, room.roomId);
    const previous = await apiGet<{ layout: Layout }>(request, room.token, `/rooms/${room.roomId}/versions/${before.version! - 1}`);
    await page.getByRole("button", { name: "Undo last change" }).click();
    await expect(page.getByText("Went back one version")).toBeVisible();
    const after = await latest(request, room.token, room.roomId);
    expect(after.version).toBe(before.version! + 1);
    expect(itemsOf(after.layout!)).toEqual(itemsOf(previous.layout));
    await page.getByRole("button", { name: "History" }).click();
    await expect(versionRow(page, after.version!)).toContainText(`Back to version ${before.version! - 1}`);
  });
});
