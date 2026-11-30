import { apiGet, expect, fakeTurnstile, signIn, test, tokenOf, uniqueEmail, uploadRoom } from "./helpers";

interface Detail {
  version: number;
  layout: { items: { id: string; name: string; center: [number, number] }[] };
}

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("upload, scan, move an item, save, reload, share signed out, then turn sharing off", async ({ page, context, browser, request, consoleErrors }) => {
  await fakeTurnstile(context);
  // A fresh account each run: the 3-scans-a-day limit never carries over.
  await signIn(page, uniqueEmail("flow"));

  const roomId = await uploadRoom(page, "E2E bedroom");

  // Scan progress, then the stub worker finishes and the editor opens.
  await expect(page.getByRole("list", { name: "Scan progress" })).toBeVisible();
  const plan = page.getByRole("application", { name: "Floor plan of E2E bedroom" });
  await expect(plan).toBeVisible({ timeout: 30_000 });

  const token = await tokenOf(page);
  const before = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
  const item = before.layout.items[0]!;
  const shape = page.locator(`[data-testid="item"][data-item-id="${item.id}"]`);

  // Keyboard move: focusing an item selects it; each → nudges it 5 cm along +x.
  await shape.focus();
  await expect(shape).toHaveAttribute("data-selected", "true");
  const startTransform = await shape.getAttribute("transform");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  await expect(shape).not.toHaveAttribute("transform", startTransform!);
  const movedTransform = await shape.getAttribute("transform");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Layout saved").last()).toBeVisible();

  await page.reload();
  await expect(plan).toBeVisible();
  await expect(page.locator(`[data-testid="item"][data-item-id="${item.id}"]`)).toHaveAttribute("transform", movedTransform!);
  const after = await apiGet<Detail>(request, token, `/rooms/${roomId}`);
  const saved = after.layout.items.find((i) => i.id === item.id)!;
  expect(after.version).toBeGreaterThan(before.version);
  expect(saved.center[0]).toBeCloseTo(item.center[0] + 0.2, 3);
  expect(saved.center[1]).toBeCloseTo(item.center[1], 3);

  // Share on, copy the link.
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByRole("dialog", { name: "Share this room" });
  const toggle = dialog.getByRole("switch", { name: "Share with a link" });
  await toggle.click();
  await expect(toggle).toBeChecked();
  const link = await dialog.getByLabel("Share link").inputValue();
  expect(link).toMatch(/\/s\/[^/]+$/);
  await dialog.getByRole("button", { name: "Copy" }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);

  // Someone signed out opens the link and sees the plan, view only.
  const guest = await browser.newContext();
  const guestPage = await guest.newPage();
  consoleErrors.watch(guestPage);
  await guestPage.goto(link);
  await expect(guestPage.getByRole("heading", { name: "E2E bedroom" })).toBeVisible();
  await expect(guestPage.getByText("Shared, view only")).toBeVisible();
  await expect(guestPage.getByRole("application", { name: "Floor plan of E2E bedroom" })).toBeVisible();
  await expect(guestPage.getByTestId("item")).toHaveCount(before.layout.items.length);

  // Owner turns sharing off: the same link now says so.
  consoleErrors.expect(/status of 404.*\/api\/shared\//, "the turned-off share link answers 404, which Chrome logs");
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await guestPage.reload();
  await expect(guestPage.getByRole("heading", { name: "This link was turned off" })).toBeVisible();
  await guest.close();
});
