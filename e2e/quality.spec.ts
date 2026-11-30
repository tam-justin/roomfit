import { E2E_ADMIN } from "./env";
import { expect, fakeTurnstile, openAssistant, openRoom, scannedRoom, signIn, test } from "./helpers";

/**
 * Z1: every spec uses the console guard from helpers.ts (page errors, console errors and failed requests fail the
 * test). This spec walks the pages the other specs only pass through, so they are checked too.
 */
test("Z1: the rooms list, upload page, editor (plan, 3D, assistant, fit) and status page raise no console errors", async ({ page, context, request }) => {
  await fakeTurnstile(context);
  const { email, roomId } = await scannedRoom(request, "z1", "E2E quiet room");
  await signIn(page, email);
  await expect(page.getByRole("list", { name: "Rooms" }).getByTestId("room-card")).toHaveCount(1);

  await page.goto("/rooms/new");
  await expect(page.getByTestId("turnstile")).toHaveText("Human check passed");

  await openRoom(page, roomId, "E2E quiet room");
  await page.getByRole("radio", { name: "3D" }).click();
  await expect(page.getByText("Drag to orbit, scroll to zoom, click furniture to select it")).toBeVisible();
  await expect(page.locator("canvas")).toBeVisible();
  await page.getByRole("radio", { name: "Plan" }).click();
  await openAssistant(page);
  await page.getByRole("button", { name: "Will it fit?" }).click();
  await expect(page.getByRole("complementary", { name: "Will it fit" })).toBeVisible();

  await page.goto("/status");
  await expect(page.getByRole("heading", { name: "Service status" })).toBeVisible();
});

test("Z1: the admin page raises no console errors", async ({ page }) => {
  await signIn(page, E2E_ADMIN);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Failure drills" })).toBeVisible();
  await expect(page.getByText("Nothing is switched on. Everything runs normally.").or(page.getByRole("list", { name: "Active switches" }))).toBeVisible();
});
