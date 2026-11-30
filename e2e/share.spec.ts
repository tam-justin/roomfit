import { apiCall, expect, openRoom, scannedRoom, signIn, test } from "./helpers";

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
