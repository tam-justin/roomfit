import type { APIRequestContext, Page } from "@playwright/test";
import { freeCenter, itemProblems } from "@roomfit/geometry";
import type { Item, Room } from "@roomfit/schema";
import { apiGet, apiOk, devLogin, expect, itemShape, openAssistant, openRoom, scannedRoom, sendChat, signIn, test, type Detail, type Layout } from "./helpers";

/** The editor's P1/P2 features (keyboard, inspector actions, catalog, units, size correction, openings, checks, view toggles, limits) and its failure paths. */

const NAME = "E2E tools room";
const IN = 0.0254;

/** The API sends the whole room; the e2e `Layout` type only names the fields most tests read. */
const asRoom = (layout: Layout) => layout as unknown as Room;
const itemNamed = (layout: Layout, name: string) => layout.items.find((i) => i.name === name)!;
const latest = (request: APIRequestContext, token: string, roomId: string) => apiGet<Detail>(request, token, `/rooms/${roomId}`);
const inspector = (page: Page) => page.getByRole("complementary", { name: "Inspector" });
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const rotation = (page: Page) => inspector(page).getByRole("textbox", { name: "Rotation" });
const plan = (page: Page) => page.getByRole("application", { name: `Floor plan of ${NAME}` });
/** Select a door or window on the plan. Its hit line is a zero-width SVG stroke, so it's selected the keyboard way. */
async function selectOpening(page: Page, name: RegExp) {
  const hit = page.getByRole("button", { name });
  await hit.focus();
  await hit.press("Enter");
}

async function save(page: Page) {
  await saveButton(page).click();
  await expect(page.getByText("Layout saved").last()).toBeVisible();
}

/** A fresh account with a scanned room, signed in on the editor. */
async function editorRoom(page: Page, request: APIRequestContext, tag: string) {
  const r = await scannedRoom(request, tag, NAME);
  await signIn(page, r.email);
  await openRoom(page, r.roomId, NAME);
  return r;
}

test.describe("E2: keyboard editing (as the shortcut sheet lists it)", () => {
  test("arrows move 5 cm, Shift+arrows 25 cm", async ({ page, request }) => {
    const { token, roomId, detail } = await editorRoom(page, request, "e2arrows");
    const ns = itemNamed(detail.layout!, "Nightstand 1");
    await itemShape(page, ns.id).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    const moved = itemNamed((await latest(request, token, roomId)).layout!, "Nightstand 1");
    expect(moved.center[0]).toBeCloseTo(ns.center[0] + 0.05, 4);
    expect(moved.center[1]).toBeCloseTo(ns.center[1] - 0.25, 4);
  });

  test("Tab selects the next item; R turns 15° clockwise and Shift+R counter-clockwise", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e2turn");
    const [first, second] = detail.layout!.items;
    await itemShape(page, first!.id).focus();
    await expect(itemShape(page, first!.id)).toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Tab");
    await expect(itemShape(page, second!.id)).toHaveAttribute("data-selected", "true");
    await expect(itemShape(page, first!.id)).not.toHaveAttribute("data-selected", "true");

    const start = Number(await rotation(page).inputValue());
    await page.keyboard.press("r");
    await expect(rotation(page)).toHaveValue(String((start - 15 + 360) % 360));
    await page.keyboard.press("Shift+R");
    await page.keyboard.press("Shift+R");
    await expect(rotation(page)).toHaveValue(String((start + 15) % 360));
  });

  test("Ctrl/⌘+D duplicates, Delete removes, and Ctrl/⌘+Z / Shift+Ctrl/⌘+Z undo and redo", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e2dup");
    const n = detail.layout!.items.length;
    const items = page.getByTestId("item");
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ControlOrMeta+d");
    await expect(items).toHaveCount(n + 1);
    await expect(inspector(page).getByRole("heading", { name: "Desk 2", exact: true })).toBeVisible();
    // The copy is selected; Delete removes it.
    await plan(page).locator('[data-testid="item"][data-selected="true"]').focus();
    await page.keyboard.press("Delete");
    await expect(items).toHaveCount(n);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(items).toHaveCount(n + 1);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(items).toHaveCount(n);
  });

  test("a copy of furniture in a corner stays inside the room (Ctrl/⌘+D)", async ({ page, request }) => {
    // Nightstand 1 tucked into the corner at max x, min y: the usual +x, −y offset would put its copy through a wall.
    const r = await scannedRoom(request, "e2dupwall", NAME);
    const layout = structuredClone(r.detail.layout!);
    const xs = layout.walls.flatMap((w) => [w.a[0], w.b[0]]);
    const ys = layout.walls.flatMap((w) => [w.a[1], w.b[1]]);
    const ns = itemNamed(layout, "Nightstand 1");
    Object.assign(ns, { angle: 0, center: [Math.max(...xs) - ns.size[0] / 2 - 0.05, Math.min(...ys) + ns.size[1] / 2 + 0.05] });
    await apiOk(request, r.token, "PUT", `/rooms/${r.roomId}/layout`, { baseVersion: 1, layout, units: "ft" });
    await signIn(page, r.email);
    await openRoom(page, r.roomId, NAME);
    await itemShape(page, ns.id).focus();
    await expect(itemShape(page, ns.id)).not.toHaveAttribute("aria-label", /goes through a wall|outside the room|sticks out/);
    await page.keyboard.press("ControlOrMeta+d");
    await expect(page.getByTestId("item")).toHaveCount(layout.items.length + 1);
    const copy = plan(page).locator('[data-testid="item"][data-selected="true"]');
    await expect(copy).toHaveAttribute("aria-label", /^Nightstand 3,/);
    // The live checks run deferred and a clean copy shows nothing to wait for, so check what was saved instead:
    // inside the room and off its original (and everything else).
    await save(page);
    const saved = asRoom((await latest(request, r.token, r.roomId)).layout!);
    const placed = saved.items.find((i) => i.name === "Nightstand 3")!;
    expect(itemProblems(saved, placed).filter((p) => p.level === "bad")).toEqual([]);
  });

  test("Esc clears the selection, and the arrows then move nothing", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e2esc");
    const desk = itemShape(page, itemNamed(detail.layout!, "Desk").id);
    await desk.focus();
    await expect(desk).toHaveAttribute("data-selected", "true");
    await expect(inspector(page).getByRole("heading", { name: "Desk" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-testid="item"][data-selected="true"]')).toHaveCount(0);
    await expect(inspector(page).getByRole("heading", { name: "Furniture" })).toBeVisible();
    const t = await desk.getAttribute("transform");
    await page.keyboard.press("ArrowRight");
    await expect(desk).toHaveAttribute("transform", t!);
    await expect(saveButton(page)).toBeDisabled();
  });

  test("dragging the rotate handle snaps to 15°, and holding Shift turns to any angle", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e2handle");
    await itemShape(page, itemNamed(detail.layout!, "Bed").id).focus();
    const handle = page.getByTestId("rotate-handle");
    const drag = async (dx: number, dy: number, shift: boolean) => {
      const b = (await handle.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      if (shift) await page.keyboard.down("Shift");
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy, { steps: 6 });
      await page.mouse.up();
      if (shift) await page.keyboard.up("Shift");
    };
    await drag(70, 23, false);
    expect(Number(await rotation(page).inputValue()) % 15).toBe(0);
    await drag(-37, 51, true);
    await expect.poll(async () => Number(await rotation(page).inputValue()) % 15).not.toBe(0);
  });

  test("? opens the shortcut sheet", async ({ page, request }) => {
    await editorRoom(page, request, "e2sheet");
    await plan(page).focus();
    await page.keyboard.press("?");
    const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("region", { name: "Furniture" })).toContainText("Clear the selection");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  });
});

test.describe("E4: duplicate and delete from the inspector", () => {
  test("Duplicate adds a copy beside the original, on no other furniture, and selects it; Delete removes it; both are saved", async ({ page, request }) => {
    const { token, roomId, detail } = await editorRoom(page, request, "e4");
    const n = detail.layout!.items.length;
    await page.getByRole("list", { name: "Furniture" }).getByRole("button", { name: /^Desk \d/ }).click();
    await inspector(page).getByRole("button", { name: "Duplicate" }).click();
    await expect(page.getByTestId("item")).toHaveCount(n + 1);
    // The copy has a name of its own, so checks can tell the two apart. Where it went is checked on the saved layout
    // below (the live checks run deferred, and a clean copy shows nothing to wait for).
    await expect(inspector(page).getByRole("heading", { name: "Desk 2", exact: true })).toBeVisible();
    await save(page);
    let after = (await latest(request, token, roomId)).layout!;
    const orig = after.items.find((i) => i.name === "Desk")!;
    const copy = after.items.find((i) => i.name === "Desk 2")!;
    expect(after.items.filter((i) => /^Desk( \d+)?$/.test(i.name))).toHaveLength(2);
    // Beside the original, on no other furniture: no further than touching it on its long side, plus one 10 cm
    // search step. (This small room has no desk-sized spot clear of the door whose swing is unknown, so a "may block
    // the door" warning is the best there is.)
    expect(Math.hypot(copy.center[0] - orig.center[0], copy.center[1] - orig.center[1])).toBeLessThanOrEqual(orig.size[0] + 0.1 + 1e-6);
    expect(itemProblems(asRoom(after), copy as Item).filter((p) => p.level === "bad")).toEqual([]);

    await inspector(page).getByRole("button", { name: "Delete" }).click();
    await expect(page.getByTestId("item")).toHaveCount(n);
    await expect(inspector(page).getByRole("heading", { name: "Furniture" })).toBeVisible();
    await save(page);
    after = (await latest(request, token, roomId)).layout!;
    expect(after.items).toHaveLength(n);
  });
});

test.describe("E5: adding from the catalog", () => {
  const CATALOG: [string, string, [number, number, number]][] = [
    ["Bed", "bed", [1.4, 2.0, 0.55]],
    ["Headboard", "headboard", [1.6, 0.1, 1.1]],
    ["Sofa", "sofa", [2.0, 0.9, 0.85]],
    ["Desk", "desk", [1.2, 0.6, 0.75]],
    ["Chair", "chair", [0.5, 0.5, 0.9]],
    ["Dresser", "dresser", [0.9, 0.45, 0.8]],
    ["Nightstand", "nightstand", [0.45, 0.4, 0.55]],
    ["Bookshelf", "bookshelf", [0.8, 0.3, 1.8]],
    ["Wardrobe", "wardrobe", [1.0, 0.6, 2.0]],
    ["TV stand", "tv_stand", [1.4, 0.4, 0.5]],
    ["Table", "table", [1.2, 0.8, 0.75]],
    ["Cabinet", "cabinet", [0.8, 0.45, 0.9]],
    ["Other", "other", [0.6, 0.6, 0.6]],
  ];

  test("every type is added at the clear spot nearest the room's centre with its default size, and saved as yours", async ({ page, request }) => {
    const { token, roomId, detail } = await editorRoom(page, request, "e5");
    const n = detail.layout!.items.length;
    for (const [label] of CATALOG) {
      await page.getByRole("button", { name: "Add item" }).click();
      await page.getByRole("menuitem", { name: label, exact: true }).click();
      await expect(inspector(page).getByRole("heading", { name: label, exact: true })).toBeVisible();
    }
    await expect(page.getByTestId("item")).toHaveCount(n + CATALOG.length);
    await save(page);
    const after = (await latest(request, token, roomId)).layout!;
    const added = after.items.filter((i) => !detail.layout!.items.some((o) => o.id === i.id));
    expect(added.map((i) => [i.name, i.type, i.size])).toEqual(CATALOG);
    // Each item went to the clear spot nearest the centre given what was in the room when it was added, or to the
    // centre when nothing clear was big enough (the bed, once the room fills up).
    const placed = [...asRoom(detail.layout!).items];
    for (const it of added) {
      // The spot Add item looks for, from the centre, against the room as it was then.
      const expected = freeCenter({ ...asRoom(after), items: [...placed] }, { ...(it as Item), center: [1.8, 1.6] }) ?? [1.8, 1.6];
      expect(it.center, it.name).toEqual(expected);
      expect(it.origin).toBe("user");
      placed.push(it as Item);
    }
  });
});

test.describe("E9: leaving with unsaved changes", () => {
  test("closing or reloading the tab with unsaved edits asks first; staying keeps them", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e9unload");
    const shape = itemShape(page, itemNamed(detail.layout!, "Desk").id);
    await shape.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    const asked = new Promise<string>((resolve) =>
      page.once("dialog", (d) => {
        resolve(d.type());
        void d.dismiss();
      }),
    );
    await page.close({ runBeforeUnload: true });
    expect(await asked).toBe("beforeunload");
    expect(page.isClosed()).toBe(false);
    await expect(page.getByText("Unsaved changes")).toBeVisible();
  });

  test("with nothing unsaved, leaving doesn't ask", async ({ page, request }) => {
    await editorRoom(page, request, "e9clean");
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.type());
      void d.accept();
    });
    await page.getByRole("link", { name: "All rooms" }).click();
    await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
    expect(dialogs).toEqual([]);
  });

  /** Collects any native dialog (an in-app leave must never use one). */
  function nativeDialogs(page: Page) {
    const native: string[] = [];
    page.on("dialog", (d) => {
      native.push(d.type());
      void d.dismiss();
    });
    return native;
  }
  /** Moves the desk so the editor has an unsaved edit. */
  async function unsavedEdit(page: Page, detail: Detail) {
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
  }
  const leaveDialog = (page: Page) => page.getByRole("alertdialog", { name: "Leave without saving?" });

  test("leaving inside the app (All rooms, the browser's Back) asks in the app first; Stay keeps the edits", async ({ page, request }) => {
    const r = await scannedRoom(request, "e9stay", NAME);
    await signIn(page, r.email);
    const native = nativeDialogs(page);
    // Opened from the rooms list, so the browser's Back stays inside the app.
    await page.getByRole("link", { name: NAME }).click();
    await expect(plan(page)).toBeVisible({ timeout: 20_000 });
    await unsavedEdit(page, r.detail);
    await page.getByRole("link", { name: "All rooms" }).click();
    await expect(leaveDialog(page)).toBeVisible();
    await leaveDialog(page).getByRole("button", { name: "Stay" }).click();
    await expect(leaveDialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    // The browser's Back inside the app asks too.
    await page.evaluate(() => history.back());
    await expect(leaveDialog(page)).toBeVisible();
    await leaveDialog(page).getByRole("button", { name: "Stay" }).click();
    await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    expect(native).toEqual([]);
  });

  test("Leave without saving drops the edits; Save and leave saves them first", async ({ page, request }) => {
    const { detail, token, roomId } = await editorRoom(page, request, "e9leave");
    const desk = itemNamed(detail.layout!, "Desk");
    const native = nativeDialogs(page);
    await unsavedEdit(page, detail);
    await page.getByRole("link", { name: "All rooms" }).click();
    await leaveDialog(page).getByRole("button", { name: "Leave without saving" }).click();
    await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
    expect((await latest(request, token, roomId)).version).toBe(detail.version);

    await openRoom(page, roomId, NAME);
    await unsavedEdit(page, detail);
    await page.getByRole("link", { name: "All rooms" }).click();
    await leaveDialog(page).getByRole("button", { name: "Save and leave" }).click();
    await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
    const after = await latest(request, token, roomId);
    expect(after.version).toBe(detail.version! + 1);
    expect(itemNamed(after.layout!, "Desk").center[0]).toBeCloseTo(desk.center[0] + 0.05, 3);
    expect(native).toEqual([]);
  });

  test("after a save, an applied chat change or Load the latest, leaving doesn't ask", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 409.*\/api\/rooms\/[^/]+\/layout\)$/, "the stale PUT /rooms/{id}/layout answers 409, which Chrome logs");
    const { detail, token, roomId } = await editorRoom(page, request, "e9quiet");
    const allRooms = async () => {
      await page.getByRole("link", { name: "All rooms" }).click();
      await expect(page.getByRole("heading", { name: "Your rooms" })).toBeVisible();
      await expect(leaveDialog(page)).toHaveCount(0);
    };
    const native = nativeDialogs(page);
    // A save.
    await unsavedEdit(page, detail);
    await save(page);
    await allRooms();
    // A chat turn that applies a change (it loads the saved chat version into the editor).
    await openRoom(page, roomId, NAME);
    await openAssistant(page);
    await sendChat(page, "turn the desk chair 90 degrees");
    await expect(page.getByRole("list", { name: "Conversation" }).locator('[data-tone="applied"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(saveButton(page)).toBeDisabled();
    await allRooms();
    // The 409 "changed elsewhere" dialog's Load the latest.
    await openRoom(page, roomId, NAME);
    await unsavedEdit(page, detail);
    const current = await latest(request, token, roomId);
    await apiOk(request, token, "PUT", `/rooms/${roomId}/layout`, { baseVersion: current.version, layout: current.layout, units: "ft" });
    await saveButton(page).click();
    await page.getByRole("dialog", { name: "This room changed elsewhere" }).getByRole("button", { name: "Load the latest" }).click();
    await expect(page.getByText("Loaded the latest version")).toBeVisible();
    await allRooms();
    expect(native).toEqual([]);
  });
});

test.describe("E18: picking something else on the plan while a field has unfinished typing", () => {
  /** Clicks the middle of an SVG element on the plan (its hit stroke; a straight line's box can be 0 px tall). */
  async function clickMiddle(page: Page, selector: string) {
    const box = (await page.locator(selector).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }

  test("a size typed for one item goes to that item, never to the item clicked next", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e18item");
    const desk = itemNamed(detail.layout!, "Desk");
    const bed = itemNamed(detail.layout!, "Bed");
    await itemShape(page, desk.id).focus();
    await expect(inspector(page).getByRole("heading", { name: "Desk" })).toBeVisible();
    const width = inspector(page).getByLabel("Width");
    // The bed is 152 cm wide.
    const bedWidthBefore = "5′ 0″";
    await width.fill("150 cm");
    await clickMiddle(page, `[data-testid="item"][data-item-id="${bed.id}"]`);
    await expect(inspector(page).getByRole("heading", { name: "Bed" })).toBeVisible();
    await expect(inspector(page).getByLabel("Width")).toHaveValue(bedWidthBefore);
    // The typing went to the desk it was typed for.
    await itemShape(page, desk.id).focus();
    await expect(inspector(page).getByRole("heading", { name: "Desk" })).toBeVisible();
    await expect(inspector(page).getByLabel("Width")).toHaveValue("4′ 11″");
  });

  test("a wall length typed for one wall goes to that wall, never to the wall clicked next", async ({ page, request }) => {
    await editorRoom(page, request, "e18wall");
    await page.getByRole("button", { name: "Fix walls" }).click();
    const details = page.getByRole("complementary", { name: "Wall details" });
    const wallButton = (n: number) => details.getByRole("list", { name: "Walls" }).getByRole("button", { name: new RegExp(`^Wall ${n}\\b`) });
    const wall3Before = (await wallButton(3).textContent())!;
    const wall1Before = (await wallButton(1).textContent())!;
    await wallButton(1).click();
    await details.getByLabel("Length").fill("500 cm");
    // Wall 3 (w2) is selected on pointer-down, before the field loses focus.
    await clickMiddle(page, '[data-testid="wall"][data-wall-id="w2"] line[role="button"]');
    await expect(details.getByRole("region", { name: "Wall 3" })).toBeVisible();
    await expect(wallButton(3)).toHaveText(wall3Before);
    // The 500 cm went to wall 1, the wall it was typed for.
    await expect(wallButton(1)).not.toHaveText(wall1Before);
    await expect(wallButton(1)).toContainText("16′ 5″");
    await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
  });
});

test.describe("E10: units", () => {
  test("switching to centimetres changes the labels, is saved to the account and comes back on another device", async ({ page, request, browser }) => {
    const { email, token } = await editorRoom(page, request, "e10");
    const walls = page.getByTestId("wall-label");
    await expect(walls.first()).toContainText("′");
    const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/me/units"));
    await page.getByRole("radio", { name: "Centimetres" }).click();
    expect((await saved).postDataJSON()).toEqual({ units: "cm" });
    await expect(walls.first()).toContainText("cm");
    await expect(page.getByRole("list", { name: "Furniture" })).toContainText("152 cm × 203 cm");
    await expect.poll(async () => (await apiGet<{ units: string }>(request, token, "/me")).units).toBe("cm");

    // A different browser (no local preference) signs in and gets centimetres from the account.
    const other = await browser.newContext();
    const p2 = await other.newPage();
    await signIn(p2, email);
    await p2.getByRole("link", { name: NAME }).click();
    await expect(p2.getByTestId("wall-label").first()).toContainText("cm");
    await other.close();
  });

  test("if saving the preference fails, the switch still applies on this page", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 500.*\/api\/me\/units\)$/, "the test makes PUT /me/units answer 500");
    await editorRoom(page, request, "e10fail");
    await page.route("**/api/me/units", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"boom","retryable":true}}' }));
    // The refused save is logged by the browser; wait for it, so the test doesn't end before it happens.
    const logged = page.waitForEvent("console", (m) => /status of 500/.test(m.text()));
    await page.getByRole("radio", { name: "Centimetres" }).click();
    await expect(page.getByTestId("wall-label").first()).toContainText("cm");
    await expect(page.getByRole("radio", { name: "Centimetres" })).toHaveAttribute("data-state", "on");
    await logged;
  });
});

test.describe("E11: correct the size", () => {
  async function openDialog(page: Page) {
    await page.getByRole("note", { name: "Room sizes" }).getByRole("button", { name: "Correct the size" }).click();
    const dialog = page.getByRole("dialog", { name: "Make sizes more accurate" });
    await expect(dialog).toBeVisible();
    return dialog;
  }

  test("typing one wall's true length rescales every size, unsaved until Save, undoable; Reset restores the scan", async ({ page, request }) => {
    const { token, roomId, detail } = await editorRoom(page, request, "e11");
    // An unrelated unsaved move first: correcting the sizes must not save it on its own.
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Escape");
    const dialog = await openDialog(page);
    await dialog.getByLabel("Wall").selectOption({ label: "Wall 1" });
    await expect(dialog).toContainText("The scan says 11′ 10″ for wall 1.");
    await dialog.getByRole("radio", { name: "Inches" }).click();
    await dialog.getByLabel("True length").fill("150");
    await dialog.getByRole("button", { name: "Correct sizes" }).click();
    await expect(dialog).toHaveCount(0);
    const note = page.getByRole("note", { name: "Room sizes" });
    await expect(note).toContainText("Sizes corrected using your measurement of wall 1.");
    await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
    expect((await latest(request, token, roomId)).version).toBe(1);
    // Undo takes the correction back (the move stays unsaved); Redo applies it again.
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(note).toContainText("Sizes are measured from your video");
    await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Redo" }).click();
    await expect(note).toContainText("Sizes corrected using your measurement of wall 1.");
    await save(page);

    const f = (150 * IN) / 3.6;
    const corrected = (await latest(request, token, roomId)).layout!;
    const w0 = corrected.walls[0]!;
    expect(Math.hypot(w0.b[0] - w0.a[0], w0.b[1] - w0.a[1])).toBeCloseTo(150 * IN, 3);
    expect(itemNamed(corrected, "Desk").size[0]).toBeCloseTo(itemNamed(detail.layout!, "Desk").size[0] * f, 3);
    expect((await latest(request, token, roomId)).version).toBe(2);

    await note.getByRole("button", { name: "Reset" }).click();
    await expect(note).toContainText("Sizes are measured from your video");
    await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
    expect((await latest(request, token, roomId)).version).toBe(2);
    await saveButton(page).click();
    // The first save's toast may still be showing: wait for the version itself.
    await expect.poll(async () => (await latest(request, token, roomId)).version).toBe(3);
    const reset = (await latest(request, token, roomId)).layout!;
    expect(reset.walls[0]).toMatchObject({ a: detail.layout!.walls[0]!.a, b: detail.layout!.walls[0]!.b });
    expect(itemNamed(reset, "Desk").size[0]).toBeCloseTo(itemNamed(detail.layout!, "Desk").size[0], 4);
  });

  test("a missing wall, an empty or non-numeric length, or one over twice the scan is refused with a message", async ({ page, request }) => {
    const { token, roomId } = await editorRoom(page, request, "e11bad");
    const dialog = await openDialog(page);
    const alert = dialog.getByRole("alert");
    const submit = dialog.getByRole("button", { name: "Correct sizes" });
    await dialog.getByLabel("True length").fill("140");
    await submit.click();
    await expect(alert).toHaveText("Pick the wall you measured first.");
    await dialog.getByLabel("Wall").selectOption({ label: "Wall 1" });
    for (const bad of ["", "abc", "0", "-5"]) {
      await dialog.getByLabel("True length").fill(bad);
      await submit.click();
      await expect(alert, `length "${bad}"`).toHaveText("Type the length you measured.");
    }
    await dialog.getByRole("radio", { name: "Inches" }).click();
    await dialog.getByLabel("True length").fill("500");
    await submit.click();
    await expect(alert).toHaveText("That's over twice the scanned length. Check the number and the wall you picked.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await latest(request, token, roomId)).version).toBe(1);
  });

  test("a length far from the scan asks 'Is that the right wall?', and Cancel goes back without changing anything", async ({ page, request }) => {
    const { token, roomId } = await editorRoom(page, request, "e11warn");
    const dialog = await openDialog(page);
    await dialog.getByLabel("Wall").selectOption({ label: "Wall 1" });
    await dialog.getByRole("radio", { name: "Inches" }).click();
    await dialog.getByLabel("True length").fill("175");
    await dialog.getByRole("button", { name: "Correct sizes" }).click();
    const warning = page.getByRole("dialog", { name: "Is that the right wall?" });
    await expect(warning).toContainText("would make every size 23% bigger");
    await warning.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("dialog", { name: "Make sizes more accurate" })).toBeVisible();
    await page.keyboard.press("Escape");
    expect((await latest(request, token, roomId)).version).toBe(1);
    await expect(saveButton(page)).toBeDisabled();
  });
});

test.describe("E13: doors and windows", () => {
  const doorDetails = (page: Page) => page.getByRole("complementary", { name: "Door details" });

  test("a door can be moved along its wall, resized and its swing set; the door check reacts and undo reverts", async ({ page, request }) => {
    // A chair just inside the door: with the swing unknown, it may block the door.
    const r = await scannedRoom(request, "e13door", NAME);
    const layout = structuredClone(r.detail.layout!);
    Object.assign(itemNamed(layout, "Desk chair"), { center: [0.45, 0.6] });
    await apiOk(request, r.token, "PUT", `/rooms/${r.roomId}/layout`, { baseVersion: 1, layout, units: "ft" });
    await signIn(page, r.email);
    await openRoom(page, r.roomId, NAME);
    const chair = itemShape(page, itemNamed(layout, "Desk chair").id);
    await expect(chair).toHaveAttribute("aria-label", /may block the door from opening/);

    await selectOpening(page, /^Door, /);
    const panel = doorDetails(page);
    await expect(panel).toContainText("2′ 7″ wide · Wall 4");
    // Hinged on the left and opening out of the room, it no longer swings over the chair.
    await panel.getByRole("radio", { name: "Left" }).click();
    await expect(page.locator('[data-testid="door"]')).toHaveAttribute("data-door-hinge", "left");
    await panel.getByRole("combobox", { name: "Opens" }).click();
    await page.getByRole("option", { name: "Out of the room" }).click();
    await expect(page.locator('[data-testid="door"]')).toHaveAttribute("data-door-swing", "out");
    await expect(chair).not.toHaveAttribute("aria-label", /block the door/);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(page.locator('[data-testid="door"]')).not.toHaveAttribute("data-door-swing", "out");
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    await expect(page.locator('[data-testid="door"]')).toHaveAttribute("data-door-swing", "out");
    await expect(chair).not.toHaveAttribute("aria-label", /block the door/);

    // Slide it along its wall (staying on the same half, so the field keeps measuring from the bottom end), then widen it.
    const position = panel.getByRole("region", { name: "Position" });
    await expect(position).toContainText("From bottom end");
    const from = position.getByRole("textbox");
    await from.fill("30 cm");
    await from.press("Enter");
    const width = panel.getByRole("region", { name: "Size" }).getByLabel("Width");
    await width.fill("90 cm");
    await width.press("Enter");
    await expect(panel).toContainText("2′ 11″ wide · Wall 4");
    await save(page);
    const door = ((await latest(request, r.token, r.roomId)).layout!.doors as { width: number; swing: string; center: [number, number] }[])[0]!;
    expect(door).toMatchObject({ width: 0.9, swing: "out", hinge: "left" });
    // Moved to 30 cm from the bottom (y = 0) to its near edge while 80 cm wide; widening keeps its centre.
    expect(door.center[1]).toBeCloseTo(0.3 + 0.4, 3);
  });

  test("a position typed past the wall's middle is measured from the other end afterwards, and leaving the field doesn't move it again", async ({ page, request }) => {
    const { token, roomId } = await editorRoom(page, request, "e13far");
    await selectOpening(page, /^Door, /);
    const panel = doorDetails(page);
    const position = panel.getByRole("region", { name: "Position" });
    await expect(position).toContainText("From bottom end");
    const from = position.getByRole("textbox");
    await from.fill("240 cm");
    await from.press("Enter");
    // Now nearer the top end: the field says so and shows the gap from that end, while it still has focus.
    await expect(position).toContainText("From top end");
    await expect(from).not.toHaveValue(/^7′ 10/);
    const shown = await from.inputValue();
    // Leaving the field commits nothing more.
    await panel.getByRole("heading").click();
    await expect(from).toHaveValue(shown);
    await save(page);
    // The 80 cm door's near edge is 240 cm from the bottom (y = 0) end of its wall: centre at y = 2.8 m.
    const door = ((await latest(request, token, roomId)).layout!.doors as { center: [number, number] }[])[0]!;
    expect(door.center[1]).toBeCloseTo(2.8, 2);
  });

  test("a door width wider than its wall or zero is refused with a message", async ({ page, request }) => {
    await editorRoom(page, request, "e13bad");
    await selectOpening(page, /^Door, /);
    const width = doorDetails(page).getByRole("region", { name: "Size" }).getByLabel("Width");
    for (const bad of ["20 ft", "0", "wide"]) {
      await width.fill(bad);
      await width.press("Enter");
      await expect(doorDetails(page).getByRole("alert"), `width "${bad}"`).toBeVisible();
      await width.press("Escape");
    }
    await expect(saveButton(page)).toBeDisabled();
  });

  test("a window's sill height can be set", async ({ page, request }) => {
    const { token, roomId } = await editorRoom(page, request, "e13win");
    await selectOpening(page, /^Window, /);
    const panel = page.getByRole("complementary", { name: "Window details" });
    const sill = panel.getByLabel("Sill height");
    await sill.fill("100 cm");
    await sill.press("Enter");
    await expect(page.getByRole("button", { name: /^Window, .*3′ 3″ off the floor$/ })).toHaveCount(1);
    await save(page);
    const win = (await latest(request, token, roomId)).layout!.windows as { base_z: number }[];
    expect(win[0]!.base_z).toBeCloseTo(1, 4);
  });
});

test.describe("E14: dismissing a check", () => {
  test("a dismissed warning moves to 'Show dismissed', stays dismissed after a save and reload, and can be restored", async ({ page, request }) => {
    // Put the desk chair under the window first, made 1.8 m tall: a tall item covering a window is a warning the user
    // may dismiss (items up to WINDOW_BLOCK_HEIGHT, 1 m, never cover one).
    const r = await scannedRoom(request, "e14", NAME);
    const layout = structuredClone(r.detail.layout!);
    const chair = itemNamed(layout, "Desk chair");
    Object.assign(chair, { center: [3.3, 1.8], angle: Math.PI / 2, size: [chair.size[0], chair.size[1], 1.8] });
    await apiOk(request, r.token, "PUT", `/rooms/${r.roomId}/layout`, { baseVersion: 1, layout, units: "ft" });
    await signIn(page, r.email);
    await openRoom(page, r.roomId, NAME);

    const checks = inspector(page).getByRole("list", { name: "Room checks" });
    const dismiss = checks.getByRole("button", { name: /^Dismiss: / }).first();
    const label = (await dismiss.getAttribute("aria-label"))!;
    await dismiss.click();
    await expect(checks.getByRole("button", { name: label })).toHaveCount(0);
    await expect(inspector(page).getByRole("button", { name: "Show dismissed (1)" })).toBeVisible();
    await save(page);

    await page.reload();
    await expect(plan(page)).toBeVisible();
    await expect(checks.getByRole("button", { name: label })).toHaveCount(0);
    await inspector(page).getByRole("button", { name: "Show dismissed (1)" }).click();
    const dismissed = inspector(page).getByRole("list", { name: "Dismissed warnings" });
    await expect(dismissed.getByRole("listitem")).toHaveCount(1);
    await dismissed.getByRole("button", { name: /^Restore: / }).click();
    await expect(checks.getByRole("button", { name: label })).toBeVisible();
  });
});

test.describe("E15: view toggles and zoom", () => {
  test("wall lengths and item sizes can be shown and hidden", async ({ page, request }) => {
    await editorRoom(page, request, "e15labels");
    await expect(page.getByTestId("wall-label").first()).toBeVisible();
    await page.getByRole("button", { name: "Show wall lengths" }).click();
    await expect(page.getByTestId("wall-label")).toHaveCount(0);
    const deskLabel = page.getByTestId("item-label").filter({ hasText: "Desk" }).first();
    await expect(deskLabel).not.toContainText("×");
    await page.getByRole("button", { name: "Show item sizes" }).click();
    await expect(deskLabel).toContainText("×");
  });

  test("zoom in, zoom out and fit to screen", async ({ page, request }) => {
    const { detail } = await editorRoom(page, request, "e15zoom");
    const bed = itemShape(page, itemNamed(detail.layout!, "Bed").id);
    const fit = page.getByRole("button", { name: "Fit room to view" });
    const width = async () => (await bed.boundingBox())!.width;
    const start = await width();
    await expect(fit).toBeDisabled();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect.poll(width).toBeGreaterThan(start * 1.2);
    await expect(fit).toBeEnabled();
    await page.getByRole("button", { name: "Zoom out" }).click();
    await page.getByRole("button", { name: "Zoom out" }).click();
    await expect.poll(width).toBeLessThan(start * 0.9);
    await fit.click();
    await expect.poll(width).toBeCloseTo(start, 0);
    await expect(fit).toBeDisabled();
  });

  test("the Keyboard shortcuts button opens the sheet", async ({ page, request }) => {
    await editorRoom(page, request, "e15sheet");
    await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  });
});

test.describe("E17: the 60-item limit", () => {
  test("saving a 61st item is refused with a message, and nothing is stored", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 422.*\/api\/rooms\/[^/]+\/layout\)$/, "PUT /rooms/{id}/layout with 61 items answers 422");
    const { token, roomId, detail } = await editorRoom(page, request, "e17");
    const n = detail.layout!.items.length;
    await itemShape(page, itemNamed(detail.layout!, "Nightstand 1").id).focus();
    for (let i = n; i < 61; i++) await page.keyboard.press("ControlOrMeta+d");
    await expect(page.getByTestId("item")).toHaveCount(61);
    await saveButton(page).click();
    await expect(page.getByText("Couldn't save the layout")).toBeVisible();
    await expect(page.getByText("A room can hold up to 60 items. Remove some first.")).toBeVisible();
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    expect((await latest(request, token, roomId)).version).toBe(1);

    // Back at 60 it saves.
    await plan(page).locator('[data-testid="item"][data-selected="true"]').focus();
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("item")).toHaveCount(60);
    await save(page);
    expect((await latest(request, token, roomId)).layout!.items).toHaveLength(60);
  });
});

test.describe("editor: when saving or loading goes wrong", () => {
  test("a save that fails on the server shows a retryable error; Try again saves once it's back", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 500.*\/api\/rooms\/[^/]+\/layout\)$/, "the test makes PUT /rooms/{id}/layout answer 500");
    const { token, roomId, detail } = await editorRoom(page, request, "saveerr");
    await page.route("**/api/rooms/*/layout", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":{"code":"internal","message":"Something went wrong on our side and nothing was saved.","retryable":true}}' }));
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowLeft");
    await saveButton(page).click();
    const toast = page.getByRole("listitem").filter({ hasText: "Couldn't save the layout" });
    await expect(toast).toContainText("Something went wrong on our side and nothing was saved.");
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await page.unroute("**/api/rooms/*/layout");
    await toast.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    expect((await latest(request, token, roomId)).version).toBe(2);
  });

  test("a save cut off by the network keeps the edits and can be retried", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/request failed: PUT .*\/api\/rooms\/[^/]+\/layout net::ERR_FAILED/, "the test aborts the PUT /rooms/{id}/layout request");
    consoleErrors.expect(/Failed to load resource: net::ERR_FAILED .*\/api\/rooms\/[^/]+\/layout\)$/, "Chrome logs the aborted PUT");
    const { token, roomId, detail } = await editorRoom(page, request, "savenet");
    await page.route("**/api/rooms/*/layout", (r) => r.abort("failed"));
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowLeft");
    await saveButton(page).click();
    await expect(page.getByText("Couldn't save the layout")).toBeVisible();
    await expect(saveButton(page)).toBeEnabled();
    await page.unroute("**/api/rooms/*/layout");
    await save(page);
    expect((await latest(request, token, roomId)).version).toBe(2);
  });

  test("a room that fails to load shows Try again, which loads it once the API answers", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 503.*\/api\/rooms\/[^/]+\)$/, "the test makes GET /rooms/{id} answer 503");
    const r = await scannedRoom(request, "loaderr", NAME);
    await signIn(page, r.email);
    await page.route(`**/api/rooms/${r.roomId}`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"code":"database_unavailable","message":"We can\'t reach the database right now.","retryable":true}}' })
        : route.fallback(),
    );
    await page.goto(`/rooms/${r.roomId}`);
    await expect(page.getByRole("heading", { name: "Couldn't open this room" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("We can't reach the database right now.")).toBeVisible();
    await page.unroute(`**/api/rooms/${r.roomId}`);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(plan(page)).toBeVisible();
  });

  test("a room deleted in another tab: saving says so, and reloading shows it's gone", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 404.*\/api\/rooms\/[^/]+(\/layout)?\)$/, "the deleted room's PUT layout and GET answer 404");
    const { token, roomId, detail } = await editorRoom(page, request, "stale");
    await apiOk(request, token, "DELETE", `/rooms/${roomId}`);
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowLeft");
    await saveButton(page).click();
    await expect(page.getByText("Couldn't save the layout")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "This room doesn't exist" })).toBeVisible();
  });

  test("a session that stops being valid mid-edit sends the user to sign in and back to the room, with the unsaved edit kept", async ({ page, request, consoleErrors }) => {
    consoleErrors.expect(/status of 401.*\/api\/rooms\/[^/]+\/layout\)$/, "the corrupted token makes PUT /rooms/{id}/layout answer 401");
    const { email, roomId, detail } = await editorRoom(page, request, "token");
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("roomfit.session")!) as { token: string };
      localStorage.setItem("roomfit.session", JSON.stringify({ ...s, token: "not-a-valid-token" }));
    });
    await itemShape(page, itemNamed(detail.layout!, "Desk").id).focus();
    await page.keyboard.press("ArrowLeft");
    await saveButton(page).click();
    await expect(page).toHaveURL(`/signin?next=${encodeURIComponent(`/rooms/${roomId}`)}`);
    // The toast says the session ended (not a server error) and offers no "Try again", which can't work signed out.
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Couldn't save the layout" });
    await expect(toast).toContainText("Your session ended. Sign in again; unsaved changes to a room are kept in this tab.");
    await expect(toast).not.toContainText("server");
    await expect(toast.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`/rooms/${roomId}`);
    await expect(plan(page)).toBeVisible();
    // The move made before the session ended is back, unsaved, and saves normally.
    await expect(page.getByText("Your unsaved changes are back")).toBeVisible();
    await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
    await save(page);
    const desk = itemNamed(detail.layout!, "Desk");
    const after = itemNamed((await latest(request, (await devLogin(request, email)), roomId)).layout!, "Desk");
    expect(after.center[0]).toBeCloseTo(desk.center[0] - 0.05, 3);
  });
});
