import type { Page } from "@playwright/test";
import { apiOk, expect, itemShape, openRoom, scannedRoom, signIn, test } from "./helpers";

/**
 * The 3D view (D2, D3, D4). Selection is checked through the inspector, not pixels: the camera looks at the room's
 * centre from the south, and in the rect-bedroom fixture the bed covers that centre.
 * D5 (a screenshot baseline) is left out: Chromium renders WebGL with SwiftShader differently on macOS and on the
 * Linux CI runner, so one baseline can't pass on both, and a per-platform baseline would have to be made on CI.
 */
const NAME = "E2E 3D room";
const inspector = (page: Page) => page.getByRole("complementary", { name: "Inspector" });
const canvas = (page: Page) => page.getByTestId("room-3d").locator("canvas");

async function open3d(page: Page) {
  await page.getByRole("radio", { name: "3D" }).click();
  await expect(canvas(page)).toBeVisible();
  await expect(page.getByText("Drag to orbit, scroll to zoom, click furniture to select it")).toBeVisible();
}

test.describe("D2, D3: the 3D view", () => {
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "d2", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
  });

  test("D2: clicking furniture in 3D selects it in the inspector; clicking empty space clears it", async ({ page }) => {
    await open3d(page);
    const box = (await canvas(page).boundingBox())!;
    await expect
      .poll(
        async () => {
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          return inspector(page).getByRole("heading", { name: "Bed" }).count();
        },
        { message: "the bed (at the room's centre) is selected", timeout: 15_000, intervals: [500] },
      )
      .toBe(1);
    // The top-left corner of the view is background: a click there selects nothing.
    await page.mouse.click(box.x + 8, box.y + 8);
    await expect(inspector(page).getByRole("heading", { name: "Furniture" })).toBeVisible();
  });

  test("D2: a selection and an edit made in 2D carry over to 3D", async ({ page }) => {
    const bed = room.detail.layout!.items.find((i) => i.name === "Bed")!;
    await itemShape(page, bed.id).focus();
    await open3d(page);
    await expect(inspector(page).getByRole("heading", { name: "Bed" })).toBeVisible();
    const before = await canvas(page).screenshot();
    await page.getByRole("radio", { name: "Plan" }).click();
    await itemShape(page, bed.id).focus();
    await page.keyboard.press("r");
    await page.keyboard.press("r");
    await page.keyboard.press("r");
    await open3d(page);
    await expect(inspector(page).getByRole("textbox", { name: "Rotation" })).toHaveValue("135");
    // The render changed with the edit (the bed is now turned).
    await expect.poll(async () => Buffer.compare(before, await canvas(page).screenshot()) !== 0, { timeout: 10_000 }).toBe(true);
  });

  test("D3: the doors toggle shows only in 3D, switches, and is remembered after a reload", async ({ page }) => {
    const toggle = page.getByRole("button", { name: "Doors closed" });
    await expect(toggle).toHaveCount(0);
    await open3d(page);
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await open3d(page);
    await expect(page.getByRole("button", { name: "Doors closed" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Doors closed" }).click();
    await expect(page.getByRole("button", { name: "Doors closed" })).toHaveAttribute("aria-pressed", "false");
  });
});

test("D4: without WebGL the 3D view says so in place, and the plan still works (editor and shared page)", async ({ page, request, browser }) => {
  // Remove WebGL the way a browser without it does; 2D canvases still work.
  const noWebGL = () => {
    const original = HTMLCanvasElement.prototype.getContext;
    // @ts-expect-error -- narrowed on purpose: WebGL contexts come back null.
    HTMLCanvasElement.prototype.getContext = function (type: string, ...args: unknown[]) {
      return /webgl/i.test(type) ? null : original.call(this, type as "2d", ...(args as []));
    };
  };
  const message = (p: Page) => p.locator("main").getByText("3D view needs WebGL, which this browser has turned off.");
  const r = await scannedRoom(request, "d4", NAME);
  await page.addInitScript(noWebGL);
  await signIn(page, r.email);
  await openRoom(page, r.roomId, NAME);
  await page.getByRole("radio", { name: "3D" }).click();
  await expect(message(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Unexpected Application Error!" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: NAME })).toBeVisible();
  await expect(canvas(page)).toHaveCount(0);
  await expect(page.getByTestId("room-3d")).toHaveCount(1);
  // The 3D-only hint and doors toggle aren't shown when there's no 3D view.
  await expect(page.getByText("Drag to orbit, scroll to zoom, click furniture to select it")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Doors closed" })).toHaveCount(0);
  await page.getByRole("radio", { name: "Plan" }).click();
  await expect(page.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();

  const { shareCode } = await apiOk<{ shareCode: string }>(request, r.token, "POST", `/rooms/${r.roomId}/share`);
  const guest = await browser.newContext();
  await guest.addInitScript(noWebGL);
  const g = await guest.newPage();
  await g.goto(`/s/${shareCode}`);
  await g.getByRole("radio", { name: "3D" }).click();
  await expect(message(g)).toBeVisible();
  await g.getByRole("radio", { name: "Plan" }).click();
  await expect(g.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();
  await guest.close();
});

test("D4: when the 3D scene fails after the WebGL check, it says so in place with Try again; once it works again, so do the hint and toggle", async ({ page, request, consoleErrors }) => {
  consoleErrors.expect(/WebGL|webgl|3D view failed/, "three.js can't create its context, and the view logs the error it caught");
  consoleErrors.expect(/^console\.error: The above error occurred in the <ForwardRef\(Canvas\)> component/, "React reports the error the 3D view's boundary caught");
  // The page's first WebGL context (the capability check) always works; later ones (three.js's) fail while the
  // test sets window.__failWebGL, as when a browser runs out of contexts or loses the GPU.
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    let webgl = 0;
    (window as unknown as { __failWebGL: boolean }).__failWebGL = true;
    // @ts-expect-error -- narrowed on purpose: WebGL contexts can come back null.
    HTMLCanvasElement.prototype.getContext = function (type: string, ...args: unknown[]) {
      if (/webgl/i.test(type) && webgl++ > 0 && (window as unknown as { __failWebGL: boolean }).__failWebGL) return null;
      return original.call(this, type as "2d", ...(args as []));
    };
  });
  const hint = page.getByText("Drag to orbit, scroll to zoom, click furniture to select it");
  const r = await scannedRoom(request, "d4scene", NAME);
  await signIn(page, r.email);
  await openRoom(page, r.roomId, NAME);
  await page.getByRole("radio", { name: "3D" }).click();
  const view = page.getByTestId("room-3d");
  await expect(view.getByText("Couldn't show the 3D view.")).toBeVisible();
  await expect(page.getByTestId("room-3d")).toHaveCount(1);
  await expect(hint).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Doors closed" })).toHaveCount(0);
  // Try again remounts the scene (which fails again here) and comes back to the same message.
  await view.getByRole("button", { name: "Try again" }).click();
  await expect(view.getByText("Couldn't show the 3D view.")).toBeVisible();
  await page.getByRole("radio", { name: "Plan" }).click();
  await expect(page.getByRole("application", { name: `Floor plan of ${NAME}` })).toBeVisible();
  // WebGL works again: back in 3D the scene, the hint and the doors toggle all show.
  await page.evaluate(() => void ((window as unknown as { __failWebGL: boolean }).__failWebGL = false));
  await page.getByRole("radio", { name: "3D" }).click();
  await expect(canvas(page)).toBeVisible();
  await expect(hint).toBeVisible();
  await expect(page.getByRole("button", { name: "Doors closed" })).toBeVisible();
});
