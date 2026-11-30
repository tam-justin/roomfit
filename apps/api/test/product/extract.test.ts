import { AiUnavailableError, createFakeAi, type AiReply } from "@roomfit/adapters/ai";
import { describe, expect, it } from "vitest";
import type { PageFetcher } from "@roomfit/adapters";
import { noPageFetch } from "@roomfit/adapters/testing";
import { decodeEntities, extractProduct, extractProductText, findProductLink, NOT_ONE_PRODUCT_REASON, productIdentifier, readPastedByCode, readTitleSize, TITLE_FETCH_MS } from "../../src/product/extract.js";

const IKEA = "https://www.ikea.com/us/en/p/malm-desk-white-80214159/";
const AMAZON = "https://www.amazon.com/dp/B004G7PK9O";
const BUDGET = 60_000;
const deps = (script: Parameters<typeof createFakeAi>[0], extra: { now?: () => number; fetchPage?: PageFetcher } = {}) => {
  const ai = createFakeAi(script);
  const steps: string[] = [];
  const paths: string[] = [];
  const titleFetches: string[] = [];
  return {
    ai,
    steps,
    paths,
    titleFetches,
    deps: {
      ai,
      fetchPage: noPageFetch,
      allowlist: ["www.ikea.com", "www.amazon.com"],
      timeoutMs: BUDGET,
      onStep: (s: string) => void steps.push(s),
      onPath: (p: string) => void paths.push(p),
      onTitleFetch: (o: string) => void titleFetches.push(o),
      // A frozen clock unless a test drives one: real milliseconds (e.g. in the title fetch before a page read)
      // would otherwise come off the budget and make exact-budget assertions flaky on slow CI runners.
      now: () => 0,
      ...extra,
    },
  };
};

// Replies shaped like the live Vertex ones (Nov 26, 2026).
const blocked: AiReply = { text: "Amazon blocks automated access to its pages.", provider: "gemini", urlRetrieval: ["error"] };
const fetchedText = (text: string): AiReply => ({ text, provider: "gemini", urlRetrieval: ["success"] });
const pageRead = (json: object): AiReply => fetchedText(JSON.stringify(json));
const searchFound = (json: object, queries = ["Amazon B004G7PK9O product dimensions"]): AiReply => ({
  text: "```json\n" + JSON.stringify(json) + "\n```",
  provider: "gemini",
  searchQueries: queries,
});
const SAUDER = { name: "Sauder Beginnings 3-Shelf Bookcase", width: 35.28, depth: 13.23, height: 43.78, units: "inches", variant: null };
const BLOCKED_REASON = "Amazon blocks automatic reading and a web search didn't find the size. Paste the product details or type the size.";

describe("productIdentifier", () => {
  const id = (u: string) => productIdentifier(new URL(u));
  it("takes the Amazon ASIN from every product URL shape", () => {
    for (const u of [
      "https://www.amazon.com/dp/B004G7PK9O",
      "https://www.amazon.com/dp/B004G7PK9O/",
      "https://www.amazon.com/dp/b004g7pk9o?th=1",
      "https://www.amazon.com/gp/product/B004G7PK9O",
      "https://www.amazon.com/gp/product/B004G7PK9O/ref=ppx_yo_dt_b_asin_title",
      "https://www.amazon.com/Sauder-Beginnings-3-Shelf-Bookcase-Highland/dp/B004G7PK9O/ref=sr_1_3?keywords=bookcase",
    ]) {
      expect(id(u), u).toEqual({ label: "ASIN", value: "B004G7PK9O" });
    }
    expect(id("https://www.amazon.com/s?k=bookcase")).toBeNull();
    expect(id("https://www.amazon.com/dp/B004G7PK9")).toBeNull();
    expect(id("https://www.amazon.com/dp/B004G7PK9OX")).toBeNull();
  });

  it("uses the last path segment for other stores", () => {
    expect(id("https://www.ikea.com/us/en/p/lack-side-table-white-30449908/")).toEqual({ label: "product page", value: "lack-side-table-white-30449908" });
    expect(id("https://www.ikea.com/")).toBeNull();
    expect(id("https://www.ikea.com/us/en/p/12345/")).toBeNull();
  });
});

describe("extractProduct", () => {
  it("rejects hosts that aren't allowlisted (exact hostname, https only) without calling the AI", async () => {
    const { ai, deps: d } = deps([]);
    for (const url of [
      "https://www.amazon.co.uk/dp/B004G7PK9O",
      "https://ikea.com/us/en/p/x",
      "https://www.ikea.com.evil.example/p/x",
      "http://www.ikea.com/us/en/p/x",
      "https://user:pw@www.ikea.com/p/x",
      "not a url",
    ]) {
      const out = await extractProduct(url, d);
      expect(out).toMatchObject({ ok: false, code: "needs_typed_size" });
      expect(out).not.toHaveProperty("canPaste");
    }
    expect(await extractProduct("https://www.wayfair.com/x", d)).toEqual({
      ok: false,
      code: "needs_typed_size",
      reason: "This store isn't supported yet — type the size instead.",
    });
    expect(ai.calls).toHaveLength(0);
  });

  it("short links ask for the full product link without calling the AI", async () => {
    const { ai, deps: d } = deps([]);
    for (const url of ["https://amzn.to/3xYzAbc", "https://a.co/d/abc123"]) {
      expect(await extractProduct(url, d)).toEqual({
        ok: false,
        code: "needs_typed_size",
        reason: "Short links can't be read. Open it, then copy the full product link from the address bar.",
      });
    }
    expect(ai.calls).toHaveLength(0);
  });

  it("IKEA page read: URL context with the whole 60 s budget, cm converted, via page", async () => {
    const { ai, steps, deps: d } = deps([pageRead({ name: "MALM Desk", width: 140, depth: 65, height: 73, units: "cm", variant: "white" })]);
    expect(await extractProduct(IKEA, d)).toEqual({ ok: true, name: "MALM Desk", size: [1.4, 0.65, 0.73], sourceUnits: "cm", variant: "white", via: "page" });
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]).toMatchObject({ urlContext: true, timeoutMs: BUDGET });
    expect(ai.calls[0]!.googleSearch).toBeUndefined();
    expect(ai.calls[0]!.messages[0]!.text).toContain(IKEA);
    expect(steps).toEqual([]);
  });

  it("a page with no fallback identifier also gets the whole budget", async () => {
    const { ai, deps: d } = deps([pageRead({ name: "Desk", width: 140, depth: 65, height: 73, units: "cm" })]);
    expect(await extractProduct("https://www.ikea.com/", d)).toMatchObject({ ok: true, via: "page" });
    expect(ai.calls[0]!.timeoutMs).toBe(BUDGET);
  });

  it("converts inches (fenced JSON, numbers as strings, null variant)", async () => {
    const { deps: d } = deps([fetchedText('```json\n{"name":"MALM Desk","width":"55 1/8","depth":25.625,"height":"28.75","units":"inches","variant":null}\n```')]);
    // "55 1/8" isn't a number: the reply is rejected rather than guessed.
    expect(await extractProduct(IKEA, d)).toMatchObject({ ok: false, code: "needs_typed_size" });

    const ok = deps([fetchedText('```json\n{"name":"MALM Desk","width":"55.125","depth":25.625,"height":"28.75","units":"in","variant":null}\n```')]);
    expect(await extractProduct(IKEA, ok.deps)).toEqual({ ok: true, name: "MALM Desk", size: [1.4, 0.651, 0.73], sourceUnits: "in", variant: null, via: "page" });
  });

  it("a page that was read but has no usable size → the plain message, no search", async () => {
    const absurd = deps([pageRead({ name: "Desk", width: 1400, depth: 65, height: 73, units: "cm", variant: null })]);
    expect(await extractProduct(IKEA, absurd.deps)).toEqual({
      ok: false,
      code: "needs_typed_size",
      reason: "The size we found (1400 × 65 × 73 cm) doesn't look right — type it instead.",
    });
    const tiny = deps([pageRead({ name: "Desk", width: 140, depth: 65, height: 73, units: "mm" })]);
    expect(await extractProduct(IKEA, tiny.deps)).toMatchObject({ ok: false, reason: expect.stringContaining("doesn't look right") });
    const none = deps([pageRead({ error: "page has no dimensions" })]);
    expect(await extractProduct(IKEA, none.deps)).toEqual({ ok: false, code: "needs_typed_size", reason: "We couldn't find the size on that page — type it instead." });
    expect(none.ai.calls).toHaveLength(1);
    const prose = deps(["I couldn't open the page."]);
    expect(await extractProduct(IKEA, prose.deps)).toMatchObject({ ok: false, code: "needs_typed_size" });
    const units = deps([pageRead({ name: "Desk", width: 140, depth: 65, height: 73, units: "cubits" })]);
    expect(await extractProduct(IKEA, units.deps)).toMatchObject({ ok: false, reason: expect.stringContaining("units") });
  });

  it("Amazon is search-first: no page read, a web search for the ASIN with the whole budget → via search", async () => {
    const { ai, deps: d } = deps([searchFound(SAUDER)]);
    expect(await extractProduct("https://amazon.com/Sauder-Beginnings-Bookcase/dp/B004G7PK9O/ref=sr_1_3?tag=x", d)).toEqual({
      ok: true,
      name: "Sauder Beginnings 3-Shelf Bookcase",
      size: [0.896, 0.336, 1.112],
      sourceUnits: "in",
      variant: null,
      via: "search",
    });
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]).toMatchObject({ googleSearch: true, timeoutMs: BUDGET });
    expect(ai.calls[0]!.urlContext).toBeUndefined();
    expect(ai.calls[0]!.messages[0]!.text).toContain('ASIN "B004G7PK9O"');
    expect(ai.calls[0]!.system).toMatch(/null/);
    expect(ai.calls[0]!.system).toMatch(/Never guess/);
  });

  it("a search reply without search queries is rejected (it answered from memory)", async () => {
    const { deps: d } = deps([{ text: JSON.stringify(SAUDER), provider: "gemini" }]);
    expect(await extractProduct(AMAZON, d)).toEqual({ ok: false, code: "needs_typed_size", reason: BLOCKED_REASON, canPaste: true });
    const empty = deps([searchFound(SAUDER, [])]);
    expect(await extractProduct(AMAZON, empty.deps)).toMatchObject({ canPaste: true });
  });

  it("a searched size out of range, in unknown units, not JSON or all null is rejected", async () => {
    for (const reply of [
      searchFound({ ...SAUDER, width: 352.8 }),
      searchFound({ ...SAUDER, height: 1.5, units: "cm" }),
      searchFound({ ...SAUDER, units: "cubits" }),
      searchFound({ name: null, width: null, depth: null, height: null, units: null }),
      { ...searchFound(SAUDER), text: "I found several bookcases." },
    ]) {
      const { deps: d } = deps([reply]);
      expect(await extractProduct(AMAZON, d)).toEqual({ ok: false, code: "needs_typed_size", reason: BLOCKED_REASON, canPaste: true });
    }
  });

  it("an Amazon search that fails or times out → canPaste; an Amazon link with no ASIN asks to paste without calling the AI", async () => {
    const { deps: d } = deps([new AiUnavailableError()]);
    expect(await extractProduct(AMAZON, d)).toEqual({ ok: false, code: "needs_typed_size", reason: BLOCKED_REASON, canPaste: true });
    const noAsin = deps([]);
    expect(await extractProduct("https://www.amazon.com/s?k=desk", noAsin.deps)).toEqual({
      ok: false,
      code: "needs_typed_size",
      reason: "Amazon blocks automatic reading. Paste the product details or type the size.",
      canPaste: true,
    });
    expect(noAsin.ai.calls).toHaveLength(0);
  });

  it("IKEA: a page that can't be retrieved falls back to the search with the rest of the budget (≥ 15 s left)", async () => {
    let t = 0;
    const { ai, steps, deps: d } = deps(
      [
        () => {
          t += 22_000;
          return { ...blocked, text: "The page could not be retrieved." };
        },
        searchFound({ name: "LACK Side table", width: 55, depth: 55, height: 45, units: "cm", variant: "white" }, ["IKEA lack side table dimensions"]),
      ],
      { now: () => t },
    );
    expect(await extractProduct("https://www.ikea.com/us/en/p/lack-side-table-white-30449908/", d)).toMatchObject({ ok: true, size: [0.55, 0.55, 0.45], via: "search" });
    expect(ai.calls[0]).toMatchObject({ urlContext: true, timeoutMs: BUDGET });
    expect(ai.calls[1]).toMatchObject({ googleSearch: true, timeoutMs: 38_000 });
    expect(ai.calls[1]!.messages[0]!.text).toContain('"lack-side-table-white-30449908"');
    expect(steps).toEqual(["search"]);
  });

  it("IKEA: no search with less than 15 s left, or no identifier; the message says what happened", async () => {
    let t = 0;
    const late = deps(
      [
        () => {
          t = 46_000;
          throw new Error("timed out");
        },
      ],
      { now: () => t },
    );
    expect(await extractProduct(IKEA, late.deps)).toEqual({
      ok: false,
      code: "needs_typed_size",
      reason: "We couldn't read that page right now. Paste the product details or type the size.",
      canPaste: true,
    });
    expect(late.ai.calls).toHaveLength(1);
    expect(late.steps).toEqual([]);

    const noId = deps([blocked]);
    expect(await extractProduct("https://www.ikea.com/", noId.deps)).toMatchObject({ reason: expect.stringMatching(/^IKEA blocks automatic reading\./) });
    expect(noId.ai.calls).toHaveLength(1);

    for (const err of [new AiUnavailableError(), new Error("timed out")]) {
      const down = deps([err, err]);
      expect(await extractProduct(IKEA, down.deps)).toEqual({
        ok: false,
        code: "needs_typed_size",
        reason: "We couldn't read that page right now and a web search didn't find the size. Paste the product details or type the size.",
        canPaste: true,
      });
    }
  });

  it("dimensions in a blocked page's reply are never trusted", async () => {
    const lying: AiReply = { ...pageRead(SAUDER), urlRetrieval: ["error"] };
    const { ai, deps: d } = deps([lying, searchFound({ name: null, width: null, depth: null, height: null, units: null })]);
    expect(await extractProduct(IKEA, d)).toMatchObject({ ok: false, code: "needs_typed_size", canPaste: true });
    expect(ai.calls).toHaveLength(2);
  });

  it("a page reply with no sign the page was fetched is never trusted", async () => {
    const fromMemory: AiReply = { text: JSON.stringify(SAUDER), provider: "gemini" };
    const { ai, deps: d } = deps([fromMemory, searchFound({ name: null, width: null, depth: null, height: null, units: null })]);
    expect(await extractProduct(IKEA, d)).toMatchObject({ ok: false, code: "needs_typed_size", canPaste: true });
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[1]!.urlContext).toBeUndefined();

    const onlySearch = deps([fromMemory, searchFound(SAUDER, ["IKEA malm-desk-white-80214159 dimensions"])]);
    expect(await extractProduct(IKEA, onlySearch.deps)).toMatchObject({ ok: true, via: "search" });
  });

  it("the total never exceeds the budget", async () => {
    let t = 0;
    const timeout = (req: { timeoutMs?: number }) => {
      t += req.timeoutMs!;
      throw new Error("timed out");
    };
    const amazon = deps([timeout], { now: () => t });
    await extractProduct(AMAZON, amazon.deps);
    expect(amazon.ai.calls.reduce((s, c) => s + c.timeoutMs!, 0)).toBe(BUDGET);

    t = 0;
    const ikea = deps(
      [
        (req) => {
          t += req.timeoutMs! - 20_000;
          throw new Error("failed");
        },
        timeout,
      ],
      { now: () => t },
    );
    await extractProduct(IKEA, ikea.deps);
    expect(ikea.ai.calls.map((c) => c.timeoutMs)).toEqual([BUDGET, 20_000]);
  });
});

// Small hand-written page snippets shaped like IKEA's (Nov 30, 2026), not saved pages.
const BILLY = "https://www.ikea.com/us/en/p/billy-bookcase-white-20522046/";
const html = (title: string, og?: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${og ? `<meta property="og:title" content="${og}">` : ""}</head><body>…</body></html>`;
const page = (body: string, finalUrl = BILLY, status = 200): PageFetcher => async () => ({ finalUrl, status, html: body });

describe("readTitleSize", () => {
  it("reads IKEA's inch title (entities decoded, fractions, two spaces before - IKEA)", () => {
    expect(readTitleSize(html("BILLY white bookcase, 31 1/2x11x79 1/2&quot;  - IKEA", "BILLY bookcase, white, 311/2x11x791/2&quot;"))).toEqual({
      name: "BILLY white bookcase",
      size: [0.8, 0.279, 2.019],
      sourceUnits: "in",
    });
  });

  it("reads a metric title", () => {
    expect(readTitleSize(html("BILLY Bookcase, white, 80x28x202 cm - IKEA"))).toEqual({ name: "BILLY Bookcase, white", size: [0.8, 0.28, 2.02], sourceUnits: "cm" });
  });

  it("decodes named and numeric entities", () => {
    expect(decodeEntities("A &amp; B &#34;x&#x22; &lt;&gt; &apos;&nbsp;&bogus;")).toBe("A & B \"x\" <> ' &bogus;");
    expect(readTitleSize(html("HEMNES Bed &amp; frame, 63&#x22;x83&#34;x26&#8243; - IKEA"))).toEqual({ name: "HEMNES Bed & frame", size: [1.6, 2.108, 0.66], sourceUnits: "in" });
  });

  it("uses og:title only when there's no <title>", () => {
    expect(readTitleSize(`<head><meta property="og:title" content="LACK Table, 22x22x18 &quot;"></head>`)).toMatchObject({ name: "LACK Table", sourceUnits: "in" });
  });

  it("keeps decimal commas in the number (never cuts 39,75 into 75)", () => {
    expect(readTitleSize(html("BILLY Bokhylla, vit, 39,75x28x202 cm - IKEA"))).toEqual({ name: "BILLY Bokhylla, vit", size: [0.398, 0.28, 2.02], sourceUnits: "cm" });
    expect(readTitleSize(html("BILLY Bokhylla vit, 79,5x28,5x202 cm - IKEA"))).toEqual({ name: "BILLY Bokhylla vit", size: [0.795, 0.285, 2.02], sourceUnits: "cm" });
    // No ", " at all: the whole title is parsed, still with the decimal comma.
    expect(readTitleSize(html("BILLY 39,75x28x202 cm - IKEA"))).toMatchObject({ size: [0.398, 0.28, 2.02] });
  });

  it("null for an implausible size, a title without three sides, or no title", () => {
    expect(readTitleSize(html("Huge thing, 900x28x202 cm - IKEA"))).toBeNull();
    expect(readTitleSize(html("Tiny thing, 1x2x3 mm - IKEA"))).toBeNull();
    expect(readTitleSize(html("LACK Side table, white, 21 5/8x21 5/8&quot;  - IKEA"))).toBeNull();
    expect(readTitleSize(html("KIVIK Sofa, Tibbleby beige/gray - IKEA"))).toBeNull();
    expect(readTitleSize("<html><body>no head</body></html>")).toBeNull();
  });
});

describe("extractProduct: IKEA title first", () => {
  it("a title with a size answers by code: no AI call, via page, path title, fetch capped at 8 s", async () => {
    const calls: { url: string; timeoutMs: number }[] = [];
    const fetchPage: PageFetcher = async (url, o) => (calls.push({ url, ...o }), { finalUrl: url, status: 200, html: html("BILLY white bookcase, 31 1/2x11x79 1/2&quot;  - IKEA") });
    const { ai, paths, titleFetches, deps: d } = deps([], { fetchPage });
    expect(await extractProduct(BILLY, d)).toEqual({ ok: true, via: "page", name: "BILLY white bookcase", size: [0.8, 0.279, 2.019], sourceUnits: "in", variant: null });
    expect(calls).toEqual([{ url: BILLY, timeoutMs: TITLE_FETCH_MS }]);
    expect(ai.calls).toHaveLength(0);
    expect(paths).toEqual(["title"]);
    expect(titleFetches).toEqual(["ok"]);
  });

  it("a link that lands on a category or series page, or a product link redirected off /p/, asks for the product's own link, without the AI", async () => {
    expect(NOT_ONE_PRODUCT_REASON).toBe("That link opens a list of products, not one product. Open the product you want and copy its link.");
    const cases: [string, string][] = [
      ["https://www.ikea.com/us/en/p/billy-bookcase-white-00263850/", "https://www.ikea.com/us/en/cat/billy-bookcases-58288/"],
      ["https://www.ikea.com/us/en/p/malm-6-drawer-dresser-white-50403608/", "https://www.ikea.com/us/en/cat/products-products/"],
      ["https://www.ikea.com/us/en/p/billy-bookcase-white-00263850/", "https://www.ikea.com/us/en/"],
      ["https://www.ikea.com/us/en/series/billy/", "https://www.ikea.com/us/en/series/billy/"],
      ["https://www.ikea.com/us/en/cat/bookcases-10382/", "https://www.ikea.com/us/en/cat/bookcases-10382/"],
    ];
    for (const [link, final] of cases) {
      const { ai, paths, deps: d } = deps([], { fetchPage: page(html("BILLY Bookcases &amp; Bookshelves - IKEA"), final) });
      expect(await extractProduct(link, d), `${link} → ${final}`).toEqual({
        ok: false,
        code: "needs_typed_size",
        reason: NOT_ONE_PRODUCT_REASON,
        canPaste: true,
      });
      expect(ai.calls).toHaveLength(0);
      expect(paths).toEqual(["category"]);
    }
  });

  it("any other non-product page (home page, locale chooser, bot check) goes on to the Gemini page read", async () => {
    const MALM = { name: "MALM Desk", width: 140, depth: 65, height: 73, units: "cm" };
    for (const [link, final] of [
      ["https://www.ikea.com/", "https://www.ikea.com/"],
      ["https://www.ikea.com/", "https://www.ikea.com/us/en/"],
      ["https://www.ikea.com/us/en/rooms/bedroom/", "https://www.ikea.com/us/en/rooms/bedroom/"],
    ]) {
      const { ai, paths, deps: d } = deps([pageRead(MALM)], { fetchPage: page(html("IKEA - Choose your country"), final) });
      expect(await extractProduct(link!, d), `${link} → ${final}`).toMatchObject({ ok: true, via: "page", name: "MALM Desk" });
      expect(ai.calls).toHaveLength(1);
      expect(paths).toEqual(["page"]);
    }
  });

  it("no size in the title, an implausible size, a failed or non-200 fetch → the Gemini page read as today", async () => {
    const MALM = { name: "MALM Desk", width: 140, depth: 65, height: 73, units: "cm", variant: "white" };
    const cases: [PageFetcher, string][] = [
      [page(html("MALM Desk, white, 55 1/8x25 5/8&quot; - IKEA")), "nosize"],
      [page(html("MALM Desk, white, 5500x65x73 cm - IKEA")), "nosize"],
      [page("<html></html>"), "nosize"],
      [page(html("BILLY white bookcase, 31 1/2x11x79 1/2&quot;  - IKEA"), BILLY, 403), "status"],
      [noPageFetch, "failed"],
      [
        (async () => {
          throw new Error("boom");
        }) as PageFetcher,
        "failed",
      ],
    ];
    for (const [fetchPage, outcome] of cases) {
      const { ai, paths, titleFetches, deps: d } = deps([pageRead(MALM)], { fetchPage });
      expect(await extractProduct(IKEA, d)).toEqual({ ok: true, name: "MALM Desk", size: [1.4, 0.65, 0.73], sourceUnits: "cm", variant: "white", via: "page" });
      expect(ai.calls).toHaveLength(1);
      expect(ai.calls[0]).toMatchObject({ urlContext: true });
      expect(paths).toEqual(["page"]);
      expect(titleFetches).toEqual([outcome]);
    }
  });

  it("the fetch counts against the budget: the page read and the search get what's left", async () => {
    let t = 0;
    const slow: PageFetcher = async (_u, o) => {
      t += o.timeoutMs; // timed out
      return null;
    };
    const { ai, paths, steps, deps: d } = deps(
      [
        (req) => {
          t += 30_000;
          expect(req.timeoutMs).toBe(BUDGET - TITLE_FETCH_MS);
          return { ...blocked, text: "The page could not be retrieved." };
        },
        searchFound({ name: "MALM Desk", width: 140, depth: 65, height: 73, units: "cm" }, ["IKEA malm desk dimensions"]),
      ],
      { now: () => t, fetchPage: slow },
    );
    expect(await extractProduct(IKEA, d)).toMatchObject({ ok: true, via: "search" });
    expect(ai.calls.map((c) => c.timeoutMs)).toEqual([BUDGET - TITLE_FETCH_MS, BUDGET - TITLE_FETCH_MS - 30_000]);
    expect(paths).toEqual(["page", "search"]);
    expect(steps).toEqual(["search"]);
  });

  it("only IKEA links are fetched (Amazon stays search-first)", async () => {
    let fetched = 0;
    const { deps: d, paths, titleFetches } = deps([searchFound(SAUDER)], { fetchPage: async () => (fetched++, null) });
    await extractProduct(AMAZON, d);
    expect(fetched).toBe(0);
    expect(paths).toEqual(["search"]);
    expect(titleFetches).toEqual(["skipped"]);
  });
});

describe("findProductLink", () => {
  const allow = ["www.ikea.com", "www.amazon.com"];
  it("finds an allowlisted https link in a sentence (trailing punctuation dropped)", () => {
    expect(findProductLink("will this fit next to the bed? https://www.ikea.com/us/en/p/lack-side-table-white-30449908/.", allow)).toEqual({
      kind: "url",
      url: "https://www.ikea.com/us/en/p/lack-side-table-white-30449908/",
    });
    expect(findProductLink("(https://amazon.com/dp/B004G7PK9O)", allow)).toEqual({ kind: "url", url: "https://amazon.com/dp/B004G7PK9O" });
  });

  it("short links get the copy-the-full-link reply; other links and plain text are not product links", () => {
    expect(findProductLink("https://amzn.to/3xYzAbc fits?", allow)).toMatchObject({ kind: "short", reply: expect.stringContaining("copy the full product link") });
    for (const m of ["move the desk", "http://www.ikea.com/us/en/p/x", "https://www.wayfair.com/x", "https://www.ikea.com.evil.example/p/x", "www.ikea.com/us/en/p/x"]) {
      expect(findProductLink(m, allow), m).toBeNull();
    }
  });
});

describe("readPastedByCode", () => {
  it("reads usual layouts by code; null when only a model could", () => {
    expect(readPastedByCode('24"D x 48"W x 29"H')).toMatchObject({ ok: true, via: "paste", size: [1.219, 0.61, 0.737] });
    expect(readPastedByCode("A lovely desk, about this wide")).toBeNull();
    expect(readPastedByCode("  ")).toMatchObject({ ok: false });
  });
});

describe("extractProductText", () => {
  const paste = (text: string, script: Parameters<typeof createFakeAi>[0] = []) => {
    const ai = createFakeAi(script);
    return { ai, out: extractProductText(text, { ai, timeoutMs: 24_000 }) };
  };

  it("code parses the usual layouts without calling the AI", async () => {
    const cases: [string, [number, number, number], string][] = [
      ['FLEXISPOT Standing Desk\nProduct Dimensions: 24"D x 48"W x 29"H', [1.219, 0.61, 0.737], "in"],
      ["Sauder Beginnings Bookcase\n35.28 x 13.23 x 43.78 inches", [0.896, 0.336, 1.112], "in"],
      ["W 120 cm x D 41 cm x H 78 cm", [1.2, 0.41, 0.78], "cm"],
      ["Width: 55 cm\nDepth: 55 cm\nHeight: 45 cm", [0.55, 0.55, 0.45], "cm"],
    ];
    for (const [text, size, units] of cases) {
      const { ai, out } = paste(text);
      expect(await out, text).toMatchObject({ ok: true, size, sourceUnits: units, via: "paste" });
      expect(ai.calls).toHaveLength(0);
    }
    expect(await paste('FLEXISPOT Standing Desk\n24"D x 48"W x 29"H').out).toMatchObject({ name: "FLEXISPOT Standing Desk" });
    expect(await paste("W 120 cm x D 41 cm x H 78 cm").out).toMatchObject({ name: "Pasted item" });
  });

  it("code-parsed sizes out of range are rejected", async () => {
    expect(await paste("W 1200 cm x D 41 cm x H 78 cm").out).toEqual({
      ok: false,
      code: "needs_typed_size",
      reason: "The size we found (1200 × 41 × 78 cm) doesn't look right — type it instead.",
    });
  });

  it("falls back to the model (JSON, no tools) when code can't parse, with the same checks", async () => {
    const { ai, out } = paste("Furinno bookcase, it's about thirteen and a half inches wide…", [
      JSON.stringify({ name: "Furinno 3-Tier Bookcase", width: 13.4, depth: 11.5, height: 22.8, units: "in", variant: null }),
    ]);
    expect(await out).toEqual({ ok: true, name: "Furinno 3-Tier Bookcase", size: [0.34, 0.292, 0.579], sourceUnits: "in", variant: null, via: "paste" });
    expect(ai.calls[0]).toMatchObject({ json: true });
    expect(ai.calls[0]!.urlContext).toBeUndefined();
    expect(ai.calls[0]!.googleSearch).toBeUndefined();
    expect(ai.calls[0]!.messages[0]!.text).toContain("thirteen and a half");

    const nulls = paste("A nice desk", [JSON.stringify({ name: "Desk", width: null, depth: null, height: null, units: null })]);
    expect(await nulls.out).toEqual({ ok: false, code: "needs_typed_size", reason: "We couldn't find a size in that text — type it instead." });
    const big = paste("A nice desk", [JSON.stringify({ name: "Desk", width: 900, depth: 60, height: 75, units: "cm" })]);
    expect(await big.out).toMatchObject({ ok: false, reason: expect.stringContaining("doesn't look right") });
  });

  it("Gemini down → type it", async () => {
    const down = paste("A nice desk", [new AiUnavailableError()]);
    expect(await down.out).toEqual({ ok: false, code: "needs_typed_size", reason: "We couldn't read that text right now — type the size instead." });
  });

  it("empty text asks for details without calling the AI", async () => {
    const { ai, out } = paste("   ");
    expect(await out).toMatchObject({ ok: false, code: "needs_typed_size" });
    expect(ai.calls).toHaveLength(0);
  });
});
