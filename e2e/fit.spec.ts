import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { API_LOG_PATH } from "./env";
import { apiGet, expect, openRoom, scannedRoom, setFailure, signIn, test, type Detail } from "./helpers";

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

  test("a new link clears the previous product's name, sizes and spots; a lookup with no size leaves them empty", async ({ page }) => {
    await readLink(page, FOUND);
    await panel(page).getByRole("status", { name: "Product size" }).getByRole("button", { name: "Use these sizes" }).click();
    await expect(sizeForm(page).getByLabel("Name")).toHaveValue("E2E bookcase");
    await findSpots(page);

    const final = readLink(page, UNKNOWN);
    // As soon as the new lookup starts, the earlier item's spots and form are gone.
    await expect(panel(page).getByLabel("Fit results")).toHaveCount(0);
    await expect(sizeForm(page).getByLabel("Name")).toHaveValue("");
    await final;
    await expect(panel(page).getByText(NOT_FOUND_REASON)).toBeVisible();
    await expect(panel(page).getByLabel("Fit results")).toHaveCount(0);
    await expect(panel(page).getByTestId("fit-spot")).toHaveCount(0);
    for (const field of ["Name", "Width", "Depth", "Height"]) await expect(sizeForm(page).getByLabel(field)).toHaveValue("");
    await expect(page.getByTestId("candidate")).toHaveCount(0);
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

test.describe("F5: IKEA links read by code from the page title first (the test server's canned pages)", () => {
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "f5", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "Will it fit?" }).click();
  });
  const panel = (page: Page) => page.getByRole("complementary", { name: "Will it fit" });
  const sizeForm = (page: Page) => panel(page).getByRole("form", { name: "Size to fit" });

  /** Paste a link and read it; resolves with the lookup's final reply (from the POST when it answered at once, else the last poll) and its id. */
  async function readLink(page: Page, url: string) {
    const done = async (r: import("@playwright/test").Response) => {
      const isLookup = (r.request().method() === "GET" && /\/api\/rooms\/[^/]+\/product\/[^/]+$/.test(r.url())) || (r.request().method() === "POST" && /\/api\/rooms\/[^/]+\/product$/.test(r.url()));
      return isLookup && ((await r.json()) as { state: string }).state !== "running";
    };
    const final = page.waitForResponse(done);
    await panel(page).getByLabel("Paste a product link").fill(url);
    await panel(page).getByRole("button", { name: "Read size" }).click();
    return (await (await final).json()) as { lookupId: string; state: string; step: string; result: { ok: boolean; via?: string; name?: string; size?: number[]; reason?: string; canPaste?: boolean } };
  }
  /** The API's "product lookup finished" log line for this lookup: which step answered it. */
  async function loggedPath(lookupId: string): Promise<string | undefined> {
    let path: string | undefined;
    await expect
      .poll(() => {
        const line = readFileSync(API_LOG_PATH, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { msg?: string; lookupId?: string; path?: string })
          .find((l) => l.msg === "product lookup finished" && l.lookupId === lookupId);
        path = line?.path;
        return path;
      })
      .not.toBeUndefined();
    return path;
  }

  test("an IKEA page whose title has the size answers from the page in a moment, with no AI", async ({ page }) => {
    const started = Date.now();
    const lookup = await readLink(page, "https://www.ikea.com/us/en/p/e2e-titled-bookcase-50000001/");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(lookup).toMatchObject({ state: "done", result: { ok: true, via: "page", name: "E2E BILLY bookcase" } });
    // 31 1/2 x 11 x 79 1/2 in.
    expect(lookup.result.size![0]).toBeCloseTo(31.5 * 0.0254, 3);
    expect(lookup.result.size![1]).toBeCloseTo(11 * 0.0254, 3);
    expect(lookup.result.size![2]).toBeCloseTo(79.5 * 0.0254, 3);
    expect(await loggedPath(lookup.lookupId)).toBe("title");
    const found = panel(page).getByRole("status", { name: "Product size" });
    await expect(found).toContainText("E2E BILLY bookcase");
    await expect(found).toContainText("From the product page");
    await found.getByRole("button", { name: "Use these sizes" }).click();
    await expect(sizeForm(page).getByLabel("Name")).toHaveValue("E2E BILLY bookcase");
    await expect(sizeForm(page).getByLabel("Width")).not.toHaveValue("");
  });

  test("a link IKEA redirects to a category page says it's a list of products and offers the paste box", async ({ page }) => {
    const lookup = await readLink(page, "https://www.ikea.com/us/en/p/e2e-moved-shelf-50000002/");
    expect(lookup).toMatchObject({ result: { ok: false, canPaste: true } });
    expect(await loggedPath(lookup.lookupId)).toBe("category");
    await expect(panel(page).getByText("That link opens a list of products, not one product. Open the product you want and copy its link.")).toBeVisible();
    await expect(panel(page).getByLabel("Paste the product details")).toBeVisible();
    await expect(panel(page).getByRole("status", { name: "Product size" })).toHaveCount(0);
  });

  test("a page whose title has no size goes on to the model's page read (the recorded Gemini reply)", async ({ page }) => {
    const lookup = await readLink(page, "https://www.ikea.com/us/en/p/e2e-untitled-armchair-50000003/");
    expect(lookup).toMatchObject({ state: "done", result: { ok: true, via: "page", name: "E2E armchair (page read)", size: [0.7, 0.8, 0.95] } });
    expect(await loggedPath(lookup.lookupId)).toBe("page");
    const found = panel(page).getByRole("status", { name: "Product size" });
    await expect(found).toContainText("E2E armchair (page read)");
    await expect(found).toContainText("From the product page");
  });
});

test.describe("F1, F2: typed sizes", () => {
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "f1", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "Will it fit?" }).click();
  });
  const panel = (page: Page) => page.getByRole("complementary", { name: "Will it fit" });
  const form = (page: Page) => panel(page).getByRole("form", { name: "Size to fit" });
  async function typeSize(page: Page, name: string, w: string, d: string, h: string) {
    await form(page).getByLabel("Name").fill(name);
    await form(page).getByLabel("Width").fill(w);
    await form(page).getByLabel("Depth").fill(d);
    await form(page).getByLabel("Height").fill(h);
    await form(page).getByRole("button", { name: "Find spots" }).click();
  }

  test("F1: a size in feet-and-inches and centimetres gives ranked spots; Place here adds it as set by you and saves", async ({ page, request }) => {
    await typeSize(page, "Bookshelf", `2' 7"`, "30 cm", "180 cm");
    const results = panel(page).getByRole("region", { name: "Fit results" });
    await expect(results.getByRole("heading", { name: /^\d+ spots? fits?, best first$/ })).toBeVisible();
    await expect(results).toContainText(`Bookshelf, 2′ 7″ × 1′ 0″ × 5′ 11″`);
    const spots = panel(page).getByTestId("fit-spot");
    expect(await spots.count()).toBeGreaterThan(0);
    await expect(page.getByTestId("candidate")).toHaveCount(await spots.count());
    await spots.first().getByRole("button", { name: /^Place here: spot 1, / }).click();
    await expect(page.getByText("Layout saved").last()).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Inspector" }).getByRole("heading", { name: "Bookshelf" })).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Inspector" }).getByText("Set by you")).toBeVisible();
    const after = await apiGet<Detail>(request, room.token, `/rooms/${room.roomId}`);
    const shelf = after.layout!.items.find((i) => i.name === "Bookshelf")!;
    expect(shelf.size[0]).toBeCloseTo(31 * 0.0254, 4);
    expect(shelf.size.slice(1)).toEqual([0.3, 1.8]);
    expect((shelf as { size_source?: string }).size_source).toBe("user");
  });

  test("F2: something bigger than the room gets a clear 'doesn't fit' with the reason", async ({ page }) => {
    await typeSize(page, "Sectional", "5 m", "4 m", "90 cm");
    const results = panel(page).getByRole("status", { name: "Fit results" });
    await expect(results).toContainText("Sectional (16′ 5″ × 13′ 1″ × 2′ 11″) doesn’t fit");
    await expect(results.getByRole("list", { name: "Why it doesn't fit" })).toContainText("No spot inside the walls is big enough");
    await expect(results.getByRole("button", { name: "Try it in an empty room" })).toHaveCount(0);
    await expect(page.getByTestId("candidate")).toHaveCount(0);
  });

  test("F2: when only the furniture is in the way, it says so and can try the empty room", async ({ page }) => {
    await typeSize(page, "Table", "100 cm", "50 cm", "75 cm");
    const results = panel(page).getByRole("status", { name: "Fit results" });
    await expect(results).toContainText("doesn’t fit");
    await results.getByRole("button", { name: "Try it in an empty room" }).click();
    await expect(panel(page).getByText("Ignoring the furniture already in the room.")).toBeVisible();
    await expect(panel(page).getByTestId("fit-spot").first()).toBeVisible();
    await panel(page).getByRole("button", { name: "Use the real room" }).click();
    await expect(results).toContainText("doesn’t fit");
  });

  test("F1: empty, non-numeric, zero, negative and too-large sizes are refused per field", async ({ page }) => {
    const err = (label: string) => form(page).getByLabel(label).locator("xpath=following-sibling::p[@role='alert']");
    await form(page).getByRole("button", { name: "Find spots" }).click();
    for (const f of ["Width", "Depth", "Height"]) await expect(err(f)).toHaveText("Required");
    for (const bad of ["abc", "0", "-5"]) {
      await typeSize(page, "x", bad, bad, bad);
      await expect(err("Width"), `"${bad}"`).toHaveText("Type a length, e.g. 6′ 2″ or 74 in");
    }
    await typeSize(page, "x", "50 ft", "1 cm", "5 m");
    await expect(err("Width")).toHaveText("Between 2″ and 32′ 10″");
    await expect(err("Depth")).toHaveText("Between 2″ and 32′ 10″");
    await expect(err("Height")).toHaveText("Between 2″ and 13′ 1″");
    await expect(panel(page).getByRole("region", { name: "Fit results" })).toHaveCount(0);
  });
});

test.describe("F6–F8: product links that can't be read", () => {
  let room: Awaited<ReturnType<typeof scannedRoom>>;
  test.beforeAll(async ({ request }) => {
    room = await scannedRoom(request, "f6", NAME);
  });
  test.beforeEach(async ({ page }) => {
    await signIn(page, room.email);
    await openRoom(page, room.roomId, NAME);
    await page.getByRole("button", { name: "Will it fit?" }).click();
  });
  const panel = (page: Page) => page.getByRole("complementary", { name: "Will it fit" });

  for (const [url, reason] of [
    ["https://www.wayfair.com/furniture/pdp/e2e-desk-123.html", "This store isn't supported yet — type the size instead."],
    ["http://www.ikea.com/us/en/p/e2e-found-bookcase-10000001/", "This store isn't supported yet — type the size instead."],
    ["https://amzn.to/3abcdef", "Short links can't be read. Open it, then copy the full product link from the address bar."],
  ] as const) {
    test(`F6: ${url} is refused at once with a friendly reason`, async ({ page }) => {
      const lookups: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "GET" && /\/product\/[^/]+$/.test(r.url())) lookups.push(r.url());
      });
      await panel(page).getByLabel("Paste a product link").fill(url);
      const posted = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/product"));
      await panel(page).getByRole("button", { name: "Read size" }).click();
      const body = (await (await posted).json()) as { state: string; result: { ok: boolean; reason: string } };
      expect(body).toMatchObject({ state: "failed", result: { ok: false, reason } });
      await expect(panel(page).getByRole("status").filter({ hasText: reason })).toBeVisible();
      expect(lookups).toEqual([]);
    });
  }

  test("F6: text that isn't a link is stopped by the form, with nothing sent", async ({ page }) => {
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/product")) posts.push(r.url());
    });
    const field = panel(page).getByLabel("Paste a product link");
    await field.fill("a nice oak desk");
    await panel(page).getByRole("button", { name: "Read size" }).click();
    expect(await field.evaluate((el: HTMLInputElement) => el.validity.valid)).toBe(false);
    expect(posts).toEqual([]);
  });

  test("F7: a lookup that runs past its 60 s budget ends on the paste-or-type path", async ({ page }) => {
    test.setTimeout(120_000);
    await panel(page).getByLabel("Paste a product link").fill("https://www.ikea.com/us/en/p/e2e-slow-desk-40000004/");
    await panel(page).getByRole("button", { name: "Read size" }).click();
    await expect(panel(page).getByRole("status", { name: "Reading the product" })).toHaveText("Reading the product page…");
    await expect(panel(page).getByText("We couldn't read that page right now. Paste the product details or type the size.")).toBeVisible({ timeout: 75_000 });
    await expect(panel(page).getByLabel("Paste the product details")).toBeVisible();
    await expect(panel(page).getByRole("status", { name: "Reading the product" })).toHaveCount(0);
  });

  test("F7: Stop ends a running lookup and the link can be read again", async ({ page }) => {
    await panel(page).getByLabel("Paste a product link").fill("https://www.ikea.com/us/en/p/e2e-slow-chair-40000005/");
    await panel(page).getByRole("button", { name: "Read size" }).click();
    await expect(panel(page).getByRole("status", { name: "Reading the product" })).toBeVisible();
    await panel(page).getByRole("button", { name: "Stop" }).click();
    await expect(panel(page).getByRole("status", { name: "Reading the product" })).toHaveCount(0);
    await expect(panel(page).getByRole("button", { name: "Read size" })).toBeEnabled();
  });

  test("F8: with the Gemini drill on, a product link falls back to a typed size within seconds", async ({ page, request }) => {
    const me = await apiGet<{ id: string }>(request, room.token, "/me");
    const scope = `user:${me.id}`;
    await setFailure(request, { name: "gemini", scope, on: true });
    try {
      const started = Date.now();
      await panel(page).getByLabel("Paste a product link").fill(FOUND);
      await panel(page).getByRole("button", { name: "Read size" }).click();
      await expect(panel(page).getByText("We couldn't read that page right now and a web search didn't find the size. Paste the product details or type the size.")).toBeVisible();
      expect(Date.now() - started).toBeLessThan(10_000);
      await expect(panel(page).getByRole("status", { name: "Product size" })).toHaveCount(0);
    } finally {
      await setFailure(request, { name: "gemini", scope, on: false });
    }
  });
});
