import { fileURLToPath } from "node:url";
import { createFakeAi, createManualTasks } from "@roomfit/adapters/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { runChat } from "../src/chat/engine.js";
import type { ProductResult } from "../src/product/extract.js";
import { importScan } from "../src/importScan.js";
import { makeTestApp, resetDb, sql, waitFor, type TestApp } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));
const IKEA = "https://www.ikea.com/us/en/p/lack-side-table-white-30449908/";
const AMAZON = "https://www.amazon.com/dp/B004G7PK9O";
const LACK: ProductResult = { ok: true, name: "LACK Side table", size: [0.55, 0.55, 0.45], sourceUnits: "cm", variant: null, via: "page" };
const BLOCKED_REASON = "Amazon blocks automatic reading and a web search didn't find the size. Paste the product details or type the size.";
const BLOCKED: ProductResult = { ok: false, code: "needs_typed_size", reason: BLOCKED_REASON, canPaste: true };

/** Chat engine calls: a product link must never reach it. */
let chatCalls: string[] = [];
let extractCalls = 0;
/** While set, extraction waits for it (to deliver a duplicate job mid-lookup). */
let extractGate: Promise<void> | null = null;
const fakeRunChat: typeof runChat = async ({ message }) => {
  chatCalls.push(message);
  return { kind: "clarify", reply: "Which one?" };
};

let t: TestApp;
let tasks: ReturnType<typeof createManualTasks>;
let u: string;
let n = 0;
const newRoom = async (email = "lookup@test.local") => (await importScan(t.app.deps, { run: FIXTURE, email, name: `Lookup ${++n}` })).roomId;
const poll = (id: string, lookupId: string, token = u) => t.call("GET", `/rooms/${id}/product/${lookupId}`, { token });
const history = async (id: string) =>
  ((await t.call("GET", `/rooms/${id}/chat`, { token: u })).body.messages as { role: string; text: string; result: string | null }[]).map((m) => [m.role, m.result, m.text]);

beforeAll(async () => {
  await resetDb();
  // Jobs only run when a test says so (`tasks.run`), so lookups can be seen while running.
  tasks = createManualTasks();
  t = await makeTestApp({
    env: { PRODUCT_RATE_LIMIT: "100", CHAT_RATE_LIMIT: "100" },
    overrides: {
      runChat: fakeRunChat,
      extractProduct: async (url) => {
        extractCalls += 1;
        if (extractGate) await extractGate;
        return url.includes("amazon") ? BLOCKED : LACK;
      },
      createTasks: (handlers) => {
        tasks.setHandlers(handlers);
        return tasks;
      },
    },
  });
  u = await t.login("lookup@test.local");
});
afterAll(() => t.close());
afterEach(async () => {
  chatCalls = [];
  extractCalls = 0;
  tasks.jobs.length = 0;
  for (const r of (await t.call("GET", "/rooms", { token: u })).body.rooms) await t.call("DELETE", `/rooms/${r.id}`, { token: u });
});

describe("product lookups", () => {
  it("202 → running (with the step) → the job stores the result → done", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ lookupId: expect.any(String), state: "running", step: "page" });
    expect((await poll(id, r.body.lookupId)).body).toEqual({ lookupId: r.body.lookupId, state: "running", step: "page" });
    expect(tasks.jobs).toEqual([{ kind: "product", jobId: r.body.lookupId, userId: expect.any(String), roomId: id }]);
    await tasks.run();
    expect((await poll(id, r.body.lookupId)).body).toEqual({ lookupId: r.body.lookupId, state: "done", step: "page", result: LACK });
    // Amazon is search-first, so it starts at the search step; a failed lookup carries its reason.
    const a = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: "https://amazon.com/Sauder/dp/B004G7PK9O/ref=x" } });
    expect(a.body.step).toBe("search");
    const stored = await sql(`SELECT input FROM product_lookups WHERE id = $1`, [a.body.lookupId]);
    expect(stored.rows[0].input).toBe(AMAZON);
    await tasks.run();
    expect((await poll(id, a.body.lookupId)).body).toMatchObject({ state: "failed", result: BLOCKED });
  });

  it("only the owner can see a lookup (404 otherwise); unknown or malformed ids are 404", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    const eve = await t.login("eve@test.local");
    expect((await poll(id, r.body.lookupId, eve)).status).toBe(404);
    expect((await t.call("POST", `/rooms/${id}/product`, { token: eve, body: { url: IKEA } })).status).toBe(404);
    expect((await poll(id, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await poll(id, "not-a-uuid")).status).toBe(404);
    const other = await newRoom();
    expect((await poll(other, r.body.lookupId)).status).toBe(404);
  });

  it("a duplicate delivery of a finished lookup job does nothing", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    const job = tasks.jobs[0]!;
    await tasks.run();
    extractCalls = 0;
    expect(await tasks.deliver(job)).toEqual({ state: "done" });
    expect(extractCalls).toBe(0);
    expect((await poll(id, r.body.lookupId)).body).toMatchObject({ state: "done", result: LACK });
  });

  it("a duplicate delivery while the lookup is still running is rejected: the product is read once", async () => {
    const id = await newRoom();
    let release: () => void = () => undefined;
    extractGate = new Promise<void>((r) => (release = r));
    try {
      const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
      const job = tasks.jobs[0]!;
      extractCalls = 0;
      const first = tasks.run();
      await waitFor(async () => extractCalls === 1);
      expect(await tasks.deliver(job)).toEqual({ state: "claimed" });
      release();
      await first;
      expect(extractCalls).toBe(1);
      expect((await poll(id, r.body.lookupId)).body).toMatchObject({ state: "done", result: LACK });
    } finally {
      extractGate = null;
    }
  });

  it("a duplicate chat job while its product lookup runs is rejected too", async () => {
    const id = await newRoom();
    let release: () => void = () => undefined;
    extractGate = new Promise<void>((r) => (release = r));
    try {
      const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: IKEA } });
      const job = tasks.jobs[0]!;
      expect(job.kind).toBe("chat");
      extractCalls = 0;
      const first = tasks.run();
      await waitFor(async () => extractCalls === 1);
      expect(await tasks.deliver(job)).toEqual({ state: "claimed" });
      release();
      await first;
      expect(extractCalls).toBe(1);
      expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body).toMatchObject({ state: "done", reply: { kind: "answer" } });
    } finally {
      extractGate = null;
    }
  });

  it("a lookup picked up too late to finish within 3 minutes fails without reading the product", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    await sql(`UPDATE product_lookups SET created_at = created_at - interval '130 seconds', updated_at = updated_at - interval '130 seconds' WHERE id = $1`, [r.body.lookupId]);
    await tasks.run();
    expect(extractCalls).toBe(0);
    expect((await poll(id, r.body.lookupId)).body).toMatchObject({ state: "failed", result: { reason: "That didn't work, try again." } });
    // The same for a lookup inside a chat job.
    const c = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: IKEA } });
    await sql(`UPDATE product_lookups SET created_at = created_at - interval '130 seconds', updated_at = updated_at - interval '130 seconds' WHERE id = $1`, [c.body.lookup.lookupId]);
    await tasks.run();
    expect(extractCalls).toBe(0);
    expect((await history(id)).at(-1)).toEqual(["assistant", "clarify", "That didn't work, try again."]);
  });

  it("a lookup still running 3 minutes after creation is failed by the poll (try again, or paste/type)", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    await sql(`UPDATE product_lookups SET created_at = now() - interval '150 seconds' WHERE id = $1`, [r.body.lookupId]);
    expect((await poll(id, r.body.lookupId)).body.state).toBe("running"); // the queue wait can add time on top of the 60 s budget
    await sql(`UPDATE product_lookups SET created_at = now() - interval '181 seconds' WHERE id = $1`, [r.body.lookupId]);
    const out = await poll(id, r.body.lookupId);
    expect(out.body).toMatchObject({
      state: "failed",
      result: { ok: false, code: "needs_typed_size", reason: "That didn't work, try again.", canPaste: true },
    });
    // The job finishing late doesn't overwrite it.
    await tasks.run();
    expect((await poll(id, r.body.lookupId)).body.state).toBe("failed");
  });

  it("the sweeper fails stalled lookups (and their chat turns) and deletes expired ones", async () => {
    const id = await newRoom();
    const stalled = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: IKEA } });
    const fresh = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    const old = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: IKEA } });
    await sql(`UPDATE product_lookups SET created_at = now() - interval '4 minutes' WHERE id = $1`, [stalled.body.lookup.lookupId]);
    await sql(`UPDATE product_lookups SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1`, [old.body.lookupId]);
    const out = await t.app.sweep({});
    expect(out).toMatchObject({ lookupsFailed: 2, lookupsDeleted: 1 });
    expect((await poll(id, stalled.body.lookup.lookupId)).body).toMatchObject({ state: "failed", result: { canPaste: true } });
    expect((await poll(id, fresh.body.lookupId)).body.state).toBe("running");
    expect((await poll(id, old.body.lookupId)).status).toBe(404);
    expect((await history(id)).at(-1)).toEqual(["assistant", "clarify", "That didn't work, try again."]);
  });

  it("a runner that can't start the job fails the lookup at once", async () => {
    const t2 = await makeTestApp({
      overrides: {
        createTasks: () => ({
          kind: "broken",
          start: async () => {
            throw new Error("invoke failed");
          },
          wait: async () => {},
          stop: () => {},
        }),
      },
    });
    try {
      const tok = await t2.login("broken@test.local");
      const id = (await importScan(t2.app.deps, { run: FIXTURE, email: "broken@test.local" })).roomId;
      const r = await t2.call("POST", `/rooms/${id}/product`, { token: tok, body: { url: IKEA } });
      expect(r.status).toBe(202);
      const out = await t2.call("GET", `/rooms/${id}/product/${r.body.lookupId}`, { token: tok });
      expect(out.body).toMatchObject({ state: "failed", result: { ok: false, code: "needs_typed_size" } });
    } finally {
      await t2.close();
    }
  });

  it("the job hands the runtime's fetchPage to the extractor and logs which path answered (never the page)", async () => {
    const fetched: string[] = [];
    const t2 = await makeTestApp({
      ai: createFakeAi([]),
      overrides: {
        fetchPage: async (url) => {
          fetched.push(url);
          return url.includes("billy")
            ? { finalUrl: url, status: 200, html: `<title>BILLY white bookcase, 31 1/2x11x79 1/2&quot;  - IKEA</title><p>secret page text</p>` }
            : { finalUrl: "https://www.ikea.com/us/en/cat/products-products/", status: 200, html: "<title>Products - IKEA</title>" };
        },
      },
    });
    try {
      const tok = await t2.login("title@test.local");
      const id = (await importScan(t2.app.deps, { run: FIXTURE, email: "title@test.local" })).roomId;
      const lookup = async (url: string) => {
        const r = await t2.call("POST", `/rooms/${id}/product`, { token: tok, body: { url } });
        expect(r.status).toBe(202);
        await t2.app.deps.tasks.wait(r.body.lookupId);
        return (await t2.call("GET", `/rooms/${id}/product/${r.body.lookupId}`, { token: tok })).body;
      };
      expect(await lookup("https://www.ikea.com/us/en/p/billy-bookcase-white-20522046/")).toMatchObject({
        state: "done",
        result: { ok: true, via: "page", name: "BILLY white bookcase", size: [0.8, 0.279, 2.019], sourceUnits: "in" },
      });
      expect(await lookup("https://www.ikea.com/us/en/p/malm-6-drawer-dresser-white-50403608/")).toMatchObject({
        state: "failed",
        result: { ok: false, reason: "That link opens a list of products, not one product. Open the product you want and copy its link.", canPaste: true },
      });
      expect(fetched).toHaveLength(2);
      const finished = t2.log.lines.filter((l) => l.msg === "product lookup finished");
      expect(finished.map((l) => [l.ok, l.via, l.path, l.titleFetch])).toEqual([
        [true, "page", "title", "ok"],
        [false, null, "category", "ok"],
      ]);
      expect(JSON.stringify(t2.log.lines)).not.toContain("secret page text");
    } finally {
      await t2.close();
    }
  });
});

describe("chat: product links", () => {
  it("a message with a product link runs its lookup inside the chat job (one job), not the command model; the outcome lands in the history", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: `will this fit next to the bed? ${IKEA}` } });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ turnId: expect.any(Number), state: "running", lookup: { lookupId: expect.any(String), step: "page", url: IKEA } });
    expect(tasks.jobs).toEqual([{ kind: "chat", jobId: String(r.body.turnId), userId: expect.any(String), roomId: id }]);
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body).toEqual({ turnId: r.body.turnId, state: "running", lookupId: r.body.lookup.lookupId });
    expect(chatCalls).toEqual([]);
    expect(await history(id)).toEqual([
      ["user", null, `will this fit next to the bed? ${IKEA}`],
      ["assistant", "lookup", "Reading that product…"],
    ]);
    const job = tasks.jobs[0]!;
    await tasks.run();
    expect(extractCalls).toBe(1);
    expect((await poll(id, r.body.lookup.lookupId)).body).toMatchObject({ state: "done", result: LACK });
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body).toMatchObject({ state: "done", reply: { kind: "answer" } });
    // A second delivery of the same chat job doesn't read the product again.
    expect(await tasks.deliver(job)).toEqual({ state: "done" });
    expect(extractCalls).toBe(1);
    expect(chatCalls).toEqual([]);
    const [, result, text] = (await history(id))[1]!;
    expect(result).toBe("answer");
    // Name and size from the lookup (the user's units: ft by default), then the findSpots answer.
    expect(text).toMatch(/^LACK Side table: 1′ 10″ × 1′ 10″ × 1′ 6″ \(from the product page\)\.\n(Yes, it .* fits in \d+ spots?|No, it .* doesn't fit)/);
  });

  it("a failed lookup's turn says why", async () => {
    const id = await newRoom();
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: AMAZON } });
    expect(r.body).toMatchObject({ state: "running", lookup: { step: "search" } });
    await tasks.run();
    expect((await history(id)).at(-1)).toEqual(["assistant", "clarify", BLOCKED_REASON]);
  });

  it("short links get the copy-the-full-link reply; other messages and unsupported links go to the model as before", async () => {
    const id = await newRoom();
    const short = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "does https://amzn.to/3xYzAbc fit?" } });
    expect(short.body).toMatchObject({ kind: "clarify", reply: "Short links can't be read. Open it, then copy the full product link from the address bar." });
    expect(tasks.jobs).toEqual([]);
    for (const message of ["move the desk", "https://www.wayfair.com/sofa fits?", "http://www.ikea.com/us/en/p/x"]) {
      const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message } });
      expect(r.status).toBe(202);
      await tasks.run();
      expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body.reply).toMatchObject({ kind: "clarify", reply: "Which one?" });
    }
    expect(chatCalls).toEqual(["move the desk", "https://www.wayfair.com/sofa fits?", "http://www.ikea.com/us/en/p/x"]);
    expect((await sql(`SELECT count(*)::int AS n FROM product_lookups WHERE room_id = $1`, [id])).rows[0].n).toBe(0);
  });
});
