import { fileURLToPath } from "node:url";
import { AiUnavailableError, createAiClient, GROQ_URL } from "@roomfit/adapters";
import { createFakeAi } from "@roomfit/adapters/testing";
import type { Room } from "@roomfit/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CHAT_BUDGET_MS, CHAT_THINKING, type runChat } from "../src/chat/engine.js";
import { importScan } from "../src/importScan.js";
import { makeTestApp, resetDb, sql, waitFor, type TestApp } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/schema/fixtures/rect-bedroom.json", import.meta.url));
type Outcome = Awaited<ReturnType<typeof runChat>>;

/** Scripted chat engine: each call returns the next outcome (or runs the next function). */
let script: ((input: Parameters<typeof runChat>[0]) => Promise<Outcome> | Outcome)[] = [];
const fakeRunChat: typeof runChat = async (input) => {
  const step = script.shift();
  if (!step) throw new Error("chat script exhausted");
  return step(input);
};
const nudge = (room: Room, dx: number): Room => ({ ...room, items: room.items.map((it, i) => (i === 0 ? { ...it, center: [it.center[0] + dx, it.center[1]] as [number, number] } : it)) });

let t: TestApp;
let u: string;
let n = 0;
const newRoom = async (email = "chat@test.local") => (await importScan(t.app.deps, { run: FIXTURE, email, name: `Chat ${++n}` })).roomId;

beforeAll(async () => {
  await resetDb();
  t = await makeTestApp({
    env: { CHAT_RATE_LIMIT: "50", PRODUCT_RATE_LIMIT: "3" },
    overrides: {
      runChat: fakeRunChat,
      extractProduct: async (url) =>
        url.includes("ok")
          ? { ok: true, name: "Desk", size: [1.2, 0.6, 0.75], sourceUnits: "cm", variant: null, via: "page" }
          : { ok: false, code: "needs_typed_size", reason: "Blocked", canPaste: true },
      // Echoes the (trimmed) text as the name so the test can see what reached it.
      extractProductText: async (text) => ({ ok: true, name: text, size: [1.2, 0.6, 0.75], sourceUnits: "in", variant: null, via: "paste" }),
    },
  });
  u = await t.login("chat@test.local");
});
afterAll(() => t.close());
afterEach(async () => {
  for (const r of (await t.call("GET", "/rooms", { token: u })).body.rooms) await t.call("DELETE", `/rooms/${r.id}`, { token: u });
});

/** POST a message (202), let its job finish, then poll the turn: the finished reply. */
const ask = async (id: string, message: string, opts: { token?: string; baseVersion?: number; app?: TestApp } = {}) => {
  const app = opts.app ?? t;
  const token = opts.token ?? u;
  const r = await app.call("POST", `/rooms/${id}/chat`, { token, body: { message, baseVersion: opts.baseVersion } });
  expect(r.status).toBe(202);
  expect(r.body).toEqual({ turnId: expect.any(Number), state: "running" });
  await app.app.deps.tasks.wait(String(r.body.turnId));
  const polled = await app.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token });
  expect(polled.status).toBe(200);
  expect(polled.body).toMatchObject({ turnId: r.body.turnId, state: "done" });
  return polled.body.reply;
};

describe("chat turns (background jobs)", () => {
  it("202 → poll: an applied change saves a chat version and the turn together", async () => {
    const id = await newRoom();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    script = [
      async ({ room, message, history, onReply }) => {
        expect(message).toBe("move the bed a bit");
        expect(history).toEqual([]); // neither this turn's message nor the running turn
        await gate;
        onReply?.({ text: "{}", provider: "gemini" });
        return { kind: "applied", reply: "Moved the bed.", command: { command: "move" }, room: nudge(room, 0.1) };
      },
    ];
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "move the bed a bit", baseVersion: 1 } });
    expect(r.status).toBe(202);
    // While the job runs: the poll says running, the history shows the user's message and "Thinking…".
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body).toEqual({ turnId: r.body.turnId, state: "running" });
    const during = (await t.call("GET", `/rooms/${id}/chat`, { token: u })).body.messages;
    expect(during.map((m: { role: string; result: string | null; text: string }) => [m.role, m.result, m.text])).toEqual([
      ["user", null, "move the bed a bit"],
      ["assistant", "running", "Thinking…"],
    ]);
    release();
    await t.app.deps.tasks.wait(String(r.body.turnId));
    const done = await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u });
    expect(done.body).toMatchObject({ state: "done", reply: { kind: "applied", reply: "Moved the bed.", version: 2, messageId: r.body.turnId } });
    expect(done.body.reply.layout.items).toHaveLength((await t.call("GET", `/rooms/${id}`, { token: u })).body.layout.items.length);
    const versions = (await t.call("GET", `/rooms/${id}/versions`, { token: u })).body.versions;
    expect(versions[0]).toMatchObject({ version: 2, source: "chat" });
    const history = (await t.call("GET", `/rooms/${id}/chat`, { token: u })).body.messages;
    expect(history.map((m: { role: string; result: string | null }) => [m.role, m.result])).toEqual([
      ["user", null],
      ["assistant", "applied"],
    ]);
    expect(history[1]).toMatchObject({ baseVersion: 1, appliedVersion: 2 });
    const row = await sql(`SELECT provider, updated_at > created_at AS bumped FROM chat_messages WHERE id = $1`, [r.body.turnId]);
    expect(row.rows[0]).toEqual({ provider: "gemini", bumped: true });
  });

  it("a stale baseVersion applies nothing: the turn says the room changed (with the current layout)", async () => {
    const id = await newRoom();
    script = [
      async ({ room }) => {
        // The user saves while the assistant is thinking.
        await t.call("PUT", `/rooms/${id}/layout`, { token: u, body: { baseVersion: 1, layout: nudge(room, -0.1) } });
        return { kind: "applied", reply: "Moved.", command: { command: "move" }, room: nudge(room, 0.2) };
      },
    ];
    const reply = await ask(id, "move it", { baseVersion: 1 });
    expect(reply).toMatchObject({ kind: "error", code: "stale_version", reply: expect.stringMatching(/room changed.*try again/i), current: { version: 2 } });
    const versions = (await t.call("GET", `/rooms/${id}/versions`, { token: u })).body.versions;
    expect(versions.map((v: { version: number; source: string }) => [v.version, v.source])).toEqual([
      [2, "user"],
      [1, "scan"],
    ]);
    // The room already moved on when the job starts: no model call at all.
    script = [];
    expect((await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "x", baseVersion: 1 } })).status).toBe(409);
    const me = (await t.call("GET", "/me", { token: u })).body.id;
    const created = await t.app.deps.repo.createChatTurn({ userId: me, roomId: id, userText: "move it", baseVersion: 1, reply: "Thinking…" });
    if (created.kind !== "created") throw new Error("no turn");
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: String(created.turnId), userId: me, roomId: id })).toEqual({ state: "stale" });
    expect((await t.call("GET", `/rooms/${id}/chat/${created.turnId}`, { token: u })).body.reply).toMatchObject({ kind: "error", code: "stale_version" });
  });

  it("preview → confirm applies it; a stale confirm is 409; a second confirm is refused", async () => {
    const id = await newRoom();
    script = [({ room }) => ({ kind: "preview", reply: "Remove the chair?", command: { command: "remove" }, room: { ...room, items: room.items.slice(1) } })];
    const p = await ask(id, "remove the chair");
    expect(p).toMatchObject({ kind: "preview", baseVersion: 1 });
    expect((await t.call("GET", `/rooms/${id}`, { token: u })).body.version).toBe(1);
    const c = await t.call("POST", `/rooms/${id}/chat/confirm`, { token: u, body: { messageId: p.messageId } });
    expect(c.status).toBe(200);
    expect(c.body.version).toBe(2);
    expect(c.body.layout.items).toHaveLength(p.proposedLayout.items.length);
    expect((await t.call("POST", `/rooms/${id}/chat/confirm`, { token: u, body: { messageId: p.messageId } })).status).toBe(409);

    script = [({ room }) => ({ kind: "preview", reply: "New layout?", command: { command: "suggest_layout" }, room: nudge(room, 0.1) })];
    const p2 = await ask(id, "suggest a layout");
    const cur = (await t.call("GET", `/rooms/${id}`, { token: u })).body;
    await t.call("PUT", `/rooms/${id}/layout`, { token: u, body: { baseVersion: cur.version, layout: nudge(cur.layout, 0.05) } });
    const stale = await t.call("POST", `/rooms/${id}/chat/confirm`, { token: u, body: { messageId: p2.messageId } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("stale_version");
    expect((await t.call("POST", `/rooms/${id}/chat/confirm`, { token: u, body: { messageId: 999999 } })).status).toBe(404);
  });

  it("refused, clarify and answer turns are stored and returned; nothing saved", async () => {
    const id = await newRoom();
    script = [
      () => ({ kind: "refused", reply: "That would block the door.", command: { command: "move" }, reasons: ["blocks the door"] }),
      () => ({ kind: "clarify", reply: "Which chair?" }),
      () => ({ kind: "answer", reply: "Yes, it fits by the window.", candidates: [{ center: [1, 1], angle: 0, size: [1.8, 0.9, 0.85] }] }),
    ];
    expect(await ask(id, "move the bed to the door")).toMatchObject({ kind: "refused", reasons: ["blocks the door"] });
    expect((await ask(id, "move the chair")).kind).toBe("clarify");
    const c = await ask(id, "will a sofa fit?");
    expect(c).toMatchObject({ kind: "answer", version: 1 });
    expect(c.candidates).toHaveLength(1);
    expect((await t.call("GET", `/rooms/${id}`, { token: u })).body.version).toBe(1);
    const results = (await t.call("GET", `/rooms/${id}/chat`, { token: u })).body.messages.filter((m: { role: string }) => m.role === "assistant").map((m: { result: string }) => m.result);
    expect(results).toEqual(["refused", "clarify", "answer"]);
  });

  it("an invalid AI-derived layout is refused, not saved", async () => {
    const id = await newRoom();
    script = [({ room }) => ({ kind: "applied", reply: "Done", command: {}, room: { ...room, walls: room.walls.slice(0, 1) } })];
    expect((await ask(id, "break it")).kind).toBe("refused");
    expect((await t.call("GET", `/rooms/${id}`, { token: u })).body.version).toBe(1);
  });

  it("AI unavailable → the turn says so (retryable); validation; only the owner can poll a turn", async () => {
    const id = await newRoom();
    script = [() => Promise.reject(new AiUnavailableError())];
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "hello" } });
    await t.app.deps.tasks.wait(String(r.body.turnId));
    const reply = (await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body.reply;
    expect(reply).toMatchObject({ kind: "error", code: "ai_unavailable", retryable: true, reply: expect.stringContaining("unavailable") });
    expect((await t.call("GET", `/rooms/${id}`, { token: u })).body.version).toBe(1);
    expect((await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "" } })).status).toBe(400);
    expect((await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "x".repeat(501) } })).status).toBe(400);
    const eve = await t.login("eve-chat@test.local");
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: eve })).status).toBe(404);
    expect((await t.call("POST", `/rooms/${id}/chat`, { token: eve, body: { message: "hi" } })).status).toBe(404);
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId - 1}`, { token: u })).status).toBe(404); // the user message
    expect((await t.call("GET", `/rooms/${id}/chat/abc`, { token: u })).status).toBe(404);
  });

  it("a duplicate delivery of a finished job does nothing (no second model call, no second version)", async () => {
    const id = await newRoom();
    let calls = 0;
    script = [
      ({ room }) => {
        calls += 1;
        return { kind: "applied", reply: "Moved.", command: { command: "move" }, room: nudge(room, 0.1) };
      },
    ];
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "move it" } });
    await t.app.deps.tasks.wait(String(r.body.turnId));
    const me = (await t.call("GET", "/me", { token: u })).body.id;
    const again = await t.app.jobs.chatTurn({ kind: "chat", jobId: String(r.body.turnId), userId: me, roomId: id });
    expect(again).toEqual({ state: "done" });
    expect(calls).toBe(1);
    expect((await t.call("GET", `/rooms/${id}/versions`, { token: u })).body.versions).toHaveLength(2);
    // Unknown or foreign job IDs are ignored too.
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: "999999999", userId: me, roomId: id })).toEqual({ state: "gone" });
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: "nope", userId: me, roomId: id })).toEqual({ state: "gone" });
  });

  it("a second delivery while the first is still running is claimed out: one model call", async () => {
    const id = await newRoom();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    script = [
      async () => {
        calls += 1;
        await gate;
        return { kind: "clarify", reply: "Which one?" };
      },
    ];
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "move it" } });
    const me = (await t.call("GET", "/me", { token: u })).body.id;
    await waitFor(async () => calls === 1);
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: String(r.body.turnId), userId: me, roomId: id })).toEqual({ state: "claimed" });
    release();
    await t.app.deps.tasks.wait(String(r.body.turnId));
    expect(calls).toBe(1);
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body.reply).toMatchObject({ kind: "clarify" });
  });

  it("the model's history leaves out failed turns, placeholders and the messages they answer", async () => {
    const id = await newRoom();
    script = [() => Promise.reject(new AiUnavailableError()), () => ({ kind: "clarify", reply: "Which chair?" })];
    await ask(id, "first try");
    await ask(id, "move the chair");
    let seen: unknown[] = [];
    script = [
      ({ history }) => {
        seen = history;
        return { kind: "clarify", reply: "ok" };
      },
    ];
    await ask(id, "the left one");
    expect(seen).toEqual([
      { role: "user", text: "move the chair" },
      { role: "assistant", text: "Which chair?" },
    ]);
  });

  it("a late duplicate delivery can't fail a turn the first delivery is still working on", async () => {
    const id = await newRoom();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    script = [
      async () => {
        calls += 1;
        await gate;
        return { kind: "clarify", reply: "Which one?" };
      },
    ];
    const r = await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "move it" } });
    const me = (await t.call("GET", "/me", { token: u })).body.id;
    await waitFor(async () => calls === 1);
    // The duplicate arrives 70 s after the turn was created, while the first delivery waits on the model.
    await sql(`UPDATE chat_messages SET created_at = created_at - interval '70 seconds', updated_at = updated_at - interval '70 seconds' WHERE id = $1`, [r.body.turnId]);
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: String(r.body.turnId), userId: me, roomId: id })).toEqual({ state: "claimed" });
    release();
    await t.app.deps.tasks.wait(String(r.body.turnId));
    expect((await t.call("GET", `/rooms/${id}/chat/${r.body.turnId}`, { token: u })).body.reply).toMatchObject({ kind: "clarify", reply: "Which one?" });
  });

  it("a job picked up too late to finish within 3 minutes fails the turn without a model call", async () => {
    const id = await newRoom();
    const me = (await t.call("GET", "/me", { token: u })).body.id;
    const created = await t.app.deps.repo.createChatTurn({ userId: me, roomId: id, userText: "move it", baseVersion: 1, reply: "Thinking…" });
    if (created.kind !== "created") throw new Error("no turn");
    await sql(`UPDATE chat_messages SET created_at = now() - interval '70 seconds', updated_at = now() - interval '70 seconds' WHERE id = $1`, [created.turnId]);
    script = [];
    expect(await t.app.jobs.chatTurn({ kind: "chat", jobId: String(created.turnId), userId: me, roomId: id })).toEqual({ state: "error" });
    expect((await t.call("GET", `/rooms/${id}/chat/${created.turnId}`, { token: u })).body.reply).toMatchObject({ kind: "error", reply: "That didn't work, try again." });
  });

  it("a turn still running after 3 minutes is failed by the poll and by the sweeper", async () => {
    const id = await newRoom();
    const hang = () => new Promise<never>(() => undefined);
    script = [hang, hang, hang]; // jobs that never finish
    const a = (await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "one" } })).body.turnId;
    const b = (await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "two" } })).body.turnId;
    await sql(`UPDATE chat_messages SET created_at = now() - interval '181 seconds' WHERE id IN ($1, $2)`, [a, b]);
    expect((await t.call("GET", `/rooms/${id}/chat/${a}`, { token: u })).body).toMatchObject({ state: "done", reply: { kind: "error", reply: "That didn't work, try again." } });
    const fresh = (await t.call("POST", `/rooms/${id}/chat`, { token: u, body: { message: "three" } })).body.turnId;
    const out = await t.app.sweep({});
    expect(out.chatTurnsFailed).toBe(1);
    expect((await t.call("GET", `/rooms/${id}/chat/${b}`, { token: u })).body.reply).toMatchObject({ kind: "error", reply: "That didn't work, try again." });
    expect((await t.call("GET", `/rooms/${id}/chat/${fresh}`, { token: u })).body.state).toBe("running");
  });
});

describe("chat with the real engine and a recorded AI reply", () => {
  it("runs the engine end to end in the job, with the longer budget and thinking above low", async () => {
    const ai = createFakeAi(['{"command":"clarify","question":"Which chair do you mean?"}']);
    const t2 = await makeTestApp({ ai });
    try {
      const tok = await t2.login("engine@test.local");
      const id = (await importScan(t2.app.deps, { run: FIXTURE, email: "engine@test.local" })).roomId;
      const r = await ask(id, "move the chair", { token: tok, app: t2 });
      expect(r.kind).toBe("clarify");
      expect(r.reply).toContain("Which chair");
      expect(ai.calls[0]).toMatchObject({ timeoutMs: CHAT_BUDGET_MS, thinking: CHAT_THINKING });
      expect(CHAT_BUDGET_MS).toBeGreaterThanOrEqual(110_000);
      expect(CHAT_THINKING).not.toBe("low");
    } finally {
      await t2.close();
    }
  });

  it("Gemini down → Groq answers the turn; neither reachable → the turn says the assistant is unavailable", async () => {
    const groqCalls: string[] = [];
    const fetchStub = (async (url: string | URL | Request) => {
      groqCalls.push(String(url));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"command":"clarify","question":"Groq here: which chair?"}' } }] }), { status: 200 });
    }) as typeof fetch;
    const t3 = await makeTestApp({ env: { VERTEX_PROJECT: "test-project", GROQ_API_KEY: "" } });
    try {
      const tok3 = await t3.login("engine@test.local");
      const me = (await t3.call("GET", "/me", { token: tok3 })).body.id;
      const id = (await importScan(t3.app.deps, { run: FIXTURE, email: "engine@test.local" })).roomId;
      await t3.failures.set({ name: "gemini", scope: `user:${me}`, ttlSeconds: 60 });
      // With a Groq key: the gemini switch skips Vertex (no network call) and Groq answers.
      t3.app.deps.ai = () => createAiClient({ vertexProject: "test-project", groqApiKey: "test-key", isFailing: () => t3.failures.isOn("gemini", { userId: me }), fetch: fetchStub });
      const viaGroq = await ask(id, "move the chair", { token: tok3, app: t3 });
      expect(viaGroq).toMatchObject({ kind: "clarify", reply: "Groq here: which chair?" });
      expect(groqCalls).toEqual([GROQ_URL]);
      const row = await sql(`SELECT provider FROM chat_messages WHERE id = $1`, [viaGroq.messageId]);
      expect(row.rows[0].provider).toBe("groq");
      // The default adapter (Vertex configured, Groq not): no model reachable.
      t3.app.deps.ai = () => createAiClient({ vertexProject: "test-project", isFailing: () => true, fetch: fetchStub });
      const down = await ask(id, "move the chair", { token: tok3, app: t3 });
      expect(down).toMatchObject({ kind: "error", code: "ai_unavailable" });
      expect(groqCalls).toHaveLength(1);
      await t3.failures.clear("gemini", `user:${me}`);
    } finally {
      await t3.close();
    }
  });

  it("the gemini switch fails a product lookup to the typed-size path", async () => {
    const t3 = await makeTestApp({ env: { VERTEX_PROJECT: "test-project", GROQ_API_KEY: "" } });
    try {
      const tok3 = await t3.login("engine@test.local");
      const me = (await t3.call("GET", "/me", { token: tok3 })).body.id;
      const id = (await importScan(t3.app.deps, { run: FIXTURE, email: "engine@test.local" })).roomId;
      await t3.failures.set({ name: "gemini", scope: `user:${me}`, ttlSeconds: 60 });
      const product = await t3.call("POST", `/rooms/${id}/product`, { token: tok3, body: { url: "https://www.ikea.com/us/en/p/desk-123" } });
      expect(product.status).toBe(202);
      await t3.app.deps.tasks.wait(product.body.lookupId);
      const polled = await t3.call("GET", `/rooms/${id}/product/${product.body.lookupId}`, { token: tok3 });
      expect(polled.body).toMatchObject({ state: "failed", result: { ok: false, code: "needs_typed_size" } });
      await t3.failures.clear("gemini", `user:${me}`);
    } finally {
      await t3.close();
    }
  });
});

describe("POST /rooms/{id}/product", () => {
  it("accepts { text } (pasted details), but not both, empty or over 5000 characters", async () => {
    // Own user: the rate-limit test below counts the shared user's calls.
    const p = await t.login("paste@test.local");
    const id = await newRoom("paste@test.local");
    // A usual layout is read by code at once: 200, no lookup.
    const pasted = await t.call("POST", `/rooms/${id}/product`, { token: p, body: { text: '  24"D x 48"W x 29"H  ' } });
    expect(pasted.status).toBe(200);
    expect(pasted.body).toEqual({ state: "done", result: expect.objectContaining({ ok: true, via: "paste", size: [1.219, 0.61, 0.737] }) });
    // Anything else goes to the background job (the fake echoes the trimmed text as the name).
    const prose = await t.call("POST", `/rooms/${id}/product`, { token: p, body: { text: "  A lovely desk, quite wide  " } });
    expect(prose.status).toBe(202);
    expect(prose.body).toMatchObject({ state: "running", step: "text" });
    await t.app.deps.tasks.wait(prose.body.lookupId);
    const done = await t.call("GET", `/rooms/${id}/product/${prose.body.lookupId}`, { token: p });
    expect(done.body).toMatchObject({ state: "done", result: { ok: true, name: "A lovely desk, quite wide", via: "paste" } });
    for (const body of [{ text: "   " }, { text: "x".repeat(5001) }, { url: "https://www.ikea.com/ok", text: "W 1 m" }]) {
      const r = await t.call("POST", `/rooms/${id}/product`, { token: p, body });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("invalid_request");
    }
  });

  it("starts a lookup (202) and the poll returns the result; unsupported stores answer at once; per-user rate limit", async () => {
    const id = await newRoom();
    const ok = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: "https://www.ikea.com/ok" } });
    expect(ok.status).toBe(202);
    expect(ok.body).toEqual({ lookupId: expect.any(String), state: "running", step: "page" });
    await t.app.deps.tasks.wait(ok.body.lookupId);
    const polled = await t.call("GET", `/rooms/${id}/product/${ok.body.lookupId}`, { token: u });
    expect(polled.body).toMatchObject({ lookupId: ok.body.lookupId, state: "done", result: { ok: true, size: [1.2, 0.6, 0.75] } });
    const unsupported = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: "https://shop.example/blocked" } });
    expect(unsupported.status).toBe(200);
    expect(unsupported.body).toEqual({ state: "failed", result: { ok: false, code: "needs_typed_size", reason: "This store isn't supported yet — type the size instead." } });
    expect((await t.call("POST", `/rooms/${id}/product`, { token: u, body: {} })).status).toBe(400);
    expect((await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: "https://www.ikea.com/blocked" } })).status).toBe(202);
    const limited = await t.call("POST", `/rooms/${id}/product`, { token: u, body: { url: "https://www.ikea.com/ok" } });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("rate_limited");
    expect(limited.headers["Retry-After"]).toMatch(/^\d+$/);
  });
});
