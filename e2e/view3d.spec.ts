import type { Page } from "@playwright/test";
import { expect, itemShape, openRoom, scannedRoom, signIn, test } from "./helpers";

/**
 * The 3D view (D2, D3). Selection is checked through the inspector, not pixels: the camera looks at the room's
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
