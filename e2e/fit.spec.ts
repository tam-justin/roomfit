import type { Page } from "@playwright/test";
import { expect, openRoom, scannedRoom, signIn, test } from "./helpers";

/**
 * F4: product sizes for "Will it fit?". The test server's fake AI makes every store page "block" reading (as
 * Amazon's do), so each lookup goes on to a web search; only the recorded product (testServer.ts, SEARCH_HITS) is
 * found there. Lookups run as background jobs that the panel polls every 2 s.
 */
const NAME = "E2E fit room";
const FOUND = "https://www.ikea.com/us/en/p/e2e-found-bookcase-10000001/";
const UNKNOWN = "https://www.ikea.com/us/en/p/e2e-unknown-stool-20000002/";
const NOT_FOUND_REASON = "IKEA blocks automatic reading and a web search didn't find the size. Paste the product details or type the size.";

test.describe("F4: product link → web search → paste details → typed size", () => {
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "f4", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "Will it fit?" }).click();
    await expect(page.getByRole("complementary", { name: "Will it fit" })).toBeVisible();
  });

  const panel = (page: Page) => page.getByRole("complementary", { name: "Will it fit" });
  const sizeForm = (page: Page) => panel(page).getByRole("form", { name: "Size to fit" });

  /** Paste a link and read it; resolves with the lookup's final poll reply. */
  async function readLink(page: Page, url: string) {
    const final = page.waitForResponse(async (r) => {
      if (r.request().method() !== "GET" || !/\/api\/rooms\/[^/]+\/product\/[^/]+$/.test(r.url())) return false;
      return ((await r.json()) as { state: string }).state !== "running";
    });
    await panel(page).getByLabel("Paste a product link").fill(url);
    await panel(page).getByRole("button", { name: "Read size" }).click();
    return (await (await final).json()) as { state: string; step: string; result: { ok: boolean; via?: string } };
  }

  async function findSpots(page: Page) {
    await sizeForm(page).getByRole("button", { name: "Find spots" }).click();
    await expect(panel(page).getByRole("region", { name: "Fit results" }).getByRole("heading", { name: /^\d+ spots? fits?, best first$/ })).toBeVisible();
    await expect(panel(page).getByTestId("fit-spot").first()).toBeVisible();
  }

  test("a store that blocks reading: the size is found by web search, flagged for checking, and gives spots", async ({ page }) => {
    const lookup = await readLink(page, FOUND);
    expect(lookup).toMatchObject({ state: "done", step: "search", result: { ok: true, via: "search" } });

    const found = panel(page).getByRole("status", { name: "Product size" });
    await expect(found).toContainText("E2E bookcase");
    await expect(found).toContainText("Found by web search — check the sizes before using them.");
    await found.getByRole("button", { name: "Use these sizes" }).click();
    await expect(sizeForm(page).getByLabel("Name")).toHaveValue("E2E bookcase");
    await expect(sizeForm(page).getByLabel("Width")).not.toHaveValue("");
    await findSpots(page);
  });

  test("when the web search finds nothing, it says so and opens the paste box; pasted details give the size", async ({ page }) => {
    const lookup = await readLink(page, UNKNOWN);
    expect(lookup).toMatchObject({ state: "failed", step: "search", result: { ok: false } });
    await expect(panel(page).getByText(NOT_FOUND_REASON)).toBeVisible();

    const paste = panel(page).getByLabel("Paste the product details");
    await expect(paste).toBeFocused();
    await paste.fill(`E2E stool\n12"D x 16"W x 18"H`);
    await panel(page).getByRole("button", { name: "Read details" }).click();
    const found = panel(page).getByRole("status", { name: "Product size" });
    await expect(found).toContainText("E2E stool");
    await expect(found).toContainText("From the text you pasted");
    await found.getByRole("button", { name: "Use these sizes" }).click();
    await expect(sizeForm(page).getByLabel("Width")).toHaveValue("1′ 4″");
    await expect(sizeForm(page).getByLabel("Depth")).toHaveValue("1′ 0″");
    await expect(sizeForm(page).getByLabel("Height")).toHaveValue("1′ 6″");
    await findSpots(page);
  });

  test("when the web search finds nothing, a typed size still finds spots", async ({ page }) => {
    await readLink(page, UNKNOWN);
    await expect(panel(page).getByText(NOT_FOUND_REASON)).toBeVisible();
    await sizeForm(page).getByLabel("Name").fill("Stool");
    await sizeForm(page).getByLabel("Width").fill("40 cm");
    await sizeForm(page).getByLabel("Depth").fill("30 cm");
    await sizeForm(page).getByLabel("Height").fill("45 cm");
    await findSpots(page);
  });
});
