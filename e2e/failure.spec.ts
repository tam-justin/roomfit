import type { Page } from "@playwright/test";
import { E2E_ADMIN } from "./env";
import { deleteAllRooms, expect, fakeTurnstile, signIn, test, uploadRoom } from "./helpers";

async function activeSwitches(page: Page) {
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Failure drills" })).toBeVisible();
  return page.getByRole("list", { name: "Active switches" });
}

test("a scan-worker outage fails the scan at its step, and Retry recovers once it's cleared", async ({ page, context, request }) => {
  await fakeTurnstile(context);
  // The admin account is fixed (it must be in the test server's ADMIN_EMAILS), so start from no rooms.
  await deleteAllRooms(request, E2E_ADMIN);
  await signIn(page, E2E_ADMIN);

  // Turn on the Modal ("Scan worker") failure for just this account.
  await activeSwitches(page);
  await page.getByRole("radio", { name: "Scan worker" }).click();
  await expect(page.getByRole("radio", { name: "Just me" })).toBeChecked();
  await page.getByRole("button", { name: "Turn on" }).click();
  const switches = page.getByRole("list", { name: "Active switches" });
  await expect(switches.getByText("Scan worker")).toBeVisible();

  try {
    const roomId = await uploadRoom(page, "E2E drill room");

    // The scan fails at the step the worker was on, with a Retry button.
    await expect(page.locator('[data-state="failed"]')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole("alert").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry scan" })).toBeVisible();

    // Clear the switch, then retry: the scan finishes and the editor opens.
    const list = await activeSwitches(page);
    await list.getByRole("button", { name: "Clear" }).click();
    await expect(page.getByText("Nothing is switched on. Everything runs normally.")).toBeVisible();

    await page.goto(`/rooms/${roomId}`);
    await page.getByRole("button", { name: "Retry scan" }).click();
    await expect(page.getByRole("application", { name: "Floor plan of E2E drill room" })).toBeVisible({ timeout: 45_000 });
  } finally {
    // Never leave the drill on for the next run, whatever failed above.
    const list = await activeSwitches(page);
    const clear = list.getByRole("button", { name: "Clear" });
    if (await clear.count()) await clear.first().click();
  }
});
