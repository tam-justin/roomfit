import { AiUnavailableError, createAiClient, createFakeAi, type FakeStep } from "@roomfit/adapters/ai";
import { findSpots, footprint, isHeadboardOf, normalizeAngle, roomProblems, splitWall, walkway, withDismissals, type Units } from "@roomfit/geometry";
import { convertScanResult, Room, type Item } from "@roomfit/schema";
import { loadFixture, type FixtureName } from "@roomfit/schema/fixtures";
import { describe, expect, it } from "vitest";
import { parseCommand } from "../../src/chat/commands.js";
import { describeRoom, itemLabel, nameIds, systemPrompt } from "../../src/chat/describe.js";
import { wallName } from "../../src/chat/names.js";
import { CHAT_BUDGET_MS, CHAT_THINKING, runChat, type ChatOutcome } from "../../src/chat/engine.js";
import { extractSize, resolveRef } from "../../src/chat/resolve.js";
import { finish, placeItem } from "../../src/chat/checks.js";
import { roomContext } from "@roomfit/geometry";

function fixtureRoom(name: FixtureName = "rect-bedroom"): Room {
  const r = convertScanResult(loadFixture(name));
  if (!r.ok) throw new Error(r.reason);
  return r.room;
}

/** The synthetic bedroom with the desk chair tucked in front of the desk (no pre-existing overlap). */
function bedroom(): Room {
  const room = fixtureRoom();
  const chair = room.items.find((i) => i.id === "i4")!;
  chair.center = [2.2, 0.88];
  chair.angle = 0;
  expect(Object.values(roomProblems(room)).flat().filter((p) => p.level === "bad")).toEqual([]);
  return room;
}

function extra(id: string, name: string, type: Item["type"], center: [number, number], size: [number, number, number], angle = 0): Item {
  return { id, type, name, center, angle, size, size_source: "user", back_wall_id: null, size_note: null, check: false, check_reason: null, origin: "user", rules: [] };
}

const say = (cmd: unknown) => JSON.stringify(cmd);

async function chat(room: Room, message: string, script: FakeStep[], units: Units = "cm") {
  const ai = createFakeAi(script);
  const out = await runChat({ room, message, history: [], ai, units });
  return { out, ai };
}

function badKeys(room: Room): Set<string> {
  const out = new Set<string>();
  for (const [id, ps] of Object.entries(roomProblems(room))) for (const p of ps) if (p.level === "bad") out.add(`${id}|${p.code}|${p.otherId ?? ""}`);
  return out;
}

function expectNoNewBad(before: Room, after: Room) {
  const b = badKeys(before);
  expect([...badKeys(after)].filter((k) => !b.has(k))).toEqual([]);
  const reachBefore = new Set(walkway(before).unreachable);
  expect(walkway(after).unreachable.filter((id) => !reachBefore.has(id))).toEqual([]);
}

function changed(out: ChatOutcome): Room {
  if (out.kind !== "applied" && out.kind !== "preview") throw new Error(`expected a room change, got ${out.kind}: ${out.reply}`);
  expect(() => Room.parse(out.room)).not.toThrow();
  return out.room;
}

describe("room description and prompt", () => {
  it("names walls, doors and windows as the app does, items with their IDs, sizes in the user's units", () => {
    const text = describeRoom(roomContext(bedroom()), "cm");
    // Walls by the number Fix walls shows, doors and windows numbered per kind; no wall/door/window IDs at all.
    expect(text).toContain("- wall 2: 320 cm long, meets wall 1 and wall 3");
    expect(text).toContain("- door 1: door, 80 cm wide, on wall 4, centred 60 cm from the wall 1 corner");
    expect(text).toContain("- window 1: 100 cm wide, bottom edge 80 cm above the floor, on wall 2, centred 140 cm from the wall 3 corner");
    expect(text).not.toMatch(/\b(w\d+|d\d+|win\d+)\b/);
    // Furniture: name first, its ID (for commands) in brackets.
    expect(text).toContain('- "Desk" (ID i3; desk), 120 × 60 × 75 cm, back against wall 1, 80 cm from the wall 2 corner; front faces wall 3');
    expect(text).toMatch(/- "Desk chair" \(ID i4; chair\), 50 × 50 × 90 cm, free-standing, 63 cm from wall 1 and 115 cm from wall 2/);
    expect(describeRoom(roomContext(bedroom()), "ft")).toContain("- wall 1: 11′ 10″ long");
  });

  it("tells the model to reference walls, doors and windows by their listed names, never IDs", () => {
    const prompt = systemPrompt(roomContext(bedroom()), "cm");
    expect(prompt).toContain('refer to them exactly by their listed names ("wall 2", "door 1", "window 1", "mirror 1")');
    expect(prompt).toContain('("wall 6" → "wall 6")');
    expect(prompt).toContain("Never show an ID to the user.");
  });

  it("sends the room, history and the message to the model as JSON", async () => {
    const room = bedroom();
    const ai = createFakeAi([say({ command: "answer", text: "It's a bedroom." })]);
    const out = await runChat({ room, message: "what room is this?", history: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }], ai, units: "cm" });
    expect(out).toEqual({ kind: "answer", reply: "It's a bedroom." });
    expect(ai.calls[0]!.json).toBe(true);
    expect(ai.calls[0]!.system).toContain('"Desk" (ID i3; desk)');
    expect(ai.calls[0]!.messages.map((m) => m.text)).toEqual(["hi", "hello", "what room is this?"]);
    expect(ai.calls[0]).toMatchObject({ thinking: CHAT_THINKING, timeoutMs: CHAT_BUDGET_MS });
  });

  it("the retry after an unreadable reply only gets what is left of the turn's budget", async () => {
    let t = 0;
    const slowJunk = () => ((t += 20_000), "not json");
    const ai = createFakeAi([slowJunk, say({ command: "answer", text: "ok" })]);
    expect(await runChat({ room: bedroom(), message: "hm", history: [], ai, units: "cm", now: () => t })).toMatchObject({ kind: "answer", reply: "ok" });
    expect(ai.calls[1]!.timeoutMs).toBe(CHAT_BUDGET_MS - 20_000);

    t = 0;
    const slower = () => ((t += CHAT_BUDGET_MS - 2_000), "not json");
    const late = createFakeAi([slower]);
    expect(await runChat({ room: bedroom(), message: "hm", history: [], ai: late, units: "cm", now: () => t })).toMatchObject({ kind: "clarify" });
    expect(late.calls).toHaveLength(1);
  });
});

describe("commands are applied only when the checks pass", () => {
  it("move the desk under the window: back against the window wall, no new problems", async () => {
    const room = bedroom();
    const { out } = await chat(room, "move the desk under the window", [say({ command: "move", item: "i3", to: { target: "win0", relation: "under" } })]);
    expect(out.kind).toBe("applied");
    const after = changed(out);
    const desk = after.items.find((i) => i.id === "i3")!;
    expect(desk.back_wall_id).toBe("w1");
    expect(desk.origin).toBe("chat");
    // Back (local -y) faces +x, the window wall at x = 3.6, and the desk sits across the window's span (y 1.3–2.3).
    expect(Math.cos(desk.angle)).toBeCloseTo(0, 6);
    expect(Math.sin(desk.angle)).toBeCloseTo(1, 6);
    expect(3.6 - (desk.center[0] + desk.size[1] / 2)).toBeLessThan(0.1);
    expect(Math.abs(desk.center[1] - 1.8)).toBeLessThan(0.35);
    expectNoNewBad(room, after);
    // Everything else is untouched.
    expect(after.items.filter((i) => i.id !== "i3")).toEqual(room.items.filter((i) => i.id !== "i3"));
    expect(out.reply).toMatch(/^Moved the desk under the window: it's now back against wall 2, 80 cm from the wall 3 corner; front faces wall 4\. /);
    expect(out.reply).toContain("nothing new is in the way");
    expect(out).toMatchObject({ command: { command: "move", item: "i3", to: { target: "win0", relation: "under" } } });
  });

  it("resolves names as well as IDs and accepts relation synonyms", async () => {
    const room = bedroom();
    const { out } = await chat(room, "put the desk below the window", [say({ command: "move", item: "desk", to: { target: "window", relation: "below" } })]);
    expect(changed(out).items.find((i) => i.id === "i3")!.back_wall_id).toBe("w1");
  });

  it("place_near puts the item next to its target", async () => {
    const room = bedroom();
    const { out } = await chat(room, "put nightstand 1 next to the desk", [say({ command: "place_near", item: "i1", target: "i3", side: null })]);
    const after = changed(out);
    expect(out.kind).toBe("applied");
    const ns = after.items.find((i) => i.id === "i1")!;
    const desk = after.items.find((i) => i.id === "i3")!;
    const gap = Math.hypot(ns.center[0] - desk.center[0], ns.center[1] - desk.center[1]);
    expect(gap).toBeLessThan(1.6);
    expectNoNewBad(room, after);
  });

  it("a nightstand next to the bed goes by the head, not the middle of a side", async () => {
    const room = bedroom();
    const ns1 = room.items.find((i) => i.id === "i1")!;
    ns1.center = [3.3, 1.0];
    const { out } = await chat(room, "put nightstand 1 next to the bed", [say({ command: "place_near", item: "i1", target: "i0", side: null })]);
    const after = changed(out);
    const bed = after.items.find((i) => i.id === "i0")!;
    const ns = after.items.find((i) => i.id === "i1")!;
    const front: [number, number] = [-Math.sin(bed.angle), Math.cos(bed.angle)];
    const rel = [ns.center[0] - bed.center[0], ns.center[1] - bed.center[1]];
    // Back in line with the bed's head (within 10 cm), beside a long side, facing the same way.
    expect(-(rel[0]! * front[0] + rel[1]! * front[1])).toBeGreaterThan(bed.size[1] / 2 - ns.size[1] / 2 - 0.1);
    expect(Math.abs(rel[0]! * front[1] - rel[1]! * front[0])).toBeGreaterThan(bed.size[0] / 2);
    expect(Math.cos(ns.angle - bed.angle)).toBeGreaterThan(0.999);
    expect(out.reply).toMatch(/^Moved Nightstand 1 next to the bed, by its head: /);
    expectNoNewBad(room, after);
  });

  it("move against a wall and to the middle of the room", async () => {
    const room = bedroom();
    const a = await chat(room, "move the chair against wall w1", [say({ command: "move", item: "i4", to: { target: "w1", relation: "against" } })]);
    expect(changed(a.out).items.find((i) => i.id === "i4")!.back_wall_id).toBe("w1");
    expectNoNewBad(room, changed(a.out));

    // The bedroom's middle is the bed: refused, naming it.
    const b = await chat(room, "move the chair to the middle", [say({ command: "move", item: "i4", to: { target: null, relation: "center of room" } })]);
    expect(b.out).toMatchObject({ kind: "refused", reasons: ["The bed is in the way"] });

    // The office has free floor in the middle.
    const office = fixtureRoom("l-shape-office");
    const c = await chat(office, "move the plant to the middle", [say({ command: "move", item: "i6", to: { target: null, relation: "middle" } })]);
    const plant = changed(c.out).items.find((i) => i.id === "i6")!;
    expect(plant.origin).toBe("chat");
    expectNoNewBad(office, changed(c.out));
  });

  it("rotate snaps to 15° and keeps the checks", async () => {
    const room = bedroom();
    const { out } = await chat(room, "turn the desk around", [say({ command: "rotate", item: "i3", degrees: 178 })]);
    expect(out.kind).toBe("applied");
    const desk = changed(out).items.find((i) => i.id === "i3")!;
    expect(desk.angle).toBeCloseTo(Math.PI, 6);
    expect(desk.origin).toBe("chat");
    expect(out.kind === "applied" && out.command).toMatchObject({ degrees: 180 });
    expect(out.reply).toContain("Turned the desk 180°");
  });

  it("a move that covers a window goes ahead and says so; one that blocks a door is refused", async () => {
    const room = bedroom();
    room.items.push(extra("b1", "Tall bookshelf", "bookshelf", [3.0, 1.0], [0.8, 0.3, 1.8]));
    const { out } = await chat(room, "put the tall bookshelf under the window", [say({ command: "move", item: "b1", to: { target: "win0", relation: "under" } })]);
    const after = changed(out);
    expect(after.items.find((i) => i.id === "b1")!.back_wall_id).toBe("w1");
    expect(out.reply).toMatch(/Heads up: .*covers part of the window/);

    // Code-level: an item moved into a door's swing is refused, whatever the user asked.
    const ctx = roomContext(room);
    const inSwing = placeItem(room, "b1", [0.45, 0.6], 0);
    const refused = finish(ctx, inSwing, { command: "move" }, "applied", "Moved it.", "move the tall bookshelf", "cm");
    expect(refused).toMatchObject({ kind: "refused" });
    expect(refused.reply).toMatch(/door/);
  });

  it("refuses a rotation that would push the bed through a wall", async () => {
    const { out } = await chat(bedroom(), "rotate the bed 90 degrees", [say({ command: "rotate", item: "i0", degrees: 90 })]);
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.reasons).toEqual(["The bed overlaps Nightstand 1", "The bed overlaps Nightstand 2"]);
    expect(out.reply).toMatch(/^I didn't turn the bed: /);
  });

  it("refuses a move when the target spot is fully occupied, naming what's in the way", async () => {
    const room = bedroom();
    room.items.push(extra("i9", "Dresser", "dresser", [3.35, 1.8], [1.6, 0.5, 0.7], Math.PI / 2));
    expect(badKeys(room).size).toBe(0);
    const { out } = await chat(room, "move the desk under the window", [say({ command: "move", item: "i3", to: { target: "win0", relation: "under" } })]);
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.reasons).toContain("The dresser is in the way");
    expect(out.reply).toBe("I can't move the desk under the window: The dresser is in the way.");
  });

  it("a headboard behind the bed is not in the way: moving the bed against its wall puts the head end at the headboard", async () => {
    const room = bedroom();
    room.items = room.items.filter((i) => i.type !== "nightstand" && i.type !== "chair");
    const hb = extra("i9", "Headboard", "headboard", [1.8, 3.15], [1.58, 0.1, 1.0], Math.PI);
    room.items.push(hb);
    expect(badKeys(room).size).toBe(0); // the bed already touches it: intended, no overlap
    // Turn the bed sideways in the middle of the room, then ask for it back against the headboard wall.
    Object.assign(room.items.find((i) => i.id === "i0")!, { center: [1.8, 1.9], angle: Math.PI / 2, back_wall_id: null });
    expect(badKeys(room).size).toBe(0);
    expect(resolveRef(room, "headboard", ["item"])).toEqual({ ok: true, kind: "item", id: "i9" });
    expect(resolveRef(room, "the bed", ["item"])).toEqual({ ok: true, kind: "item", id: "i0" });

    const { out } = await chat(room, "move the bed back against the headboard wall", [say({ command: "move", item: "bed", to: { target: "w2", relation: "against" } })]);
    const after = changed(out);
    const bed = after.items.find((i) => i.id === "i0")!;
    expect(isHeadboardOf(bed, after.items.find((i) => i.id === "i9")!)).toBe(true);
    expect(bed.center[0]).toBeCloseTo(1.8, 6);
    expectNoNewBad(room, after);
  });

  it("a bed already along the wall it's asked to go against stays put (long side on the wall, head on the other)", async () => {
    // As in "My Friend's Room": the bed in a corner, its long side along the longest wall (wall 3) with a 2 cm gap,
    // its head end against wall 2. Its back (local −y) is not against wall 3, but it is already against it.
    const room = bedroom();
    room.items = room.items.filter((i) => i.type !== "nightstand" && i.type !== "chair");
    Object.assign(room.items.find((i) => i.id === "i0")!, { center: [3.6 - 2.03 / 2, 3.2 - 0.02 - 1.52 / 2], angle: Math.PI / 2, back_wall_id: null });
    const ask = (r: Room, wall: string) => chat(r, `move the bed against ${wall}`, [say({ command: "move", item: "i0", to: { target: wall, relation: "against" } })]);
    const { out } = await ask(room, "wall 3");
    expect(out).toEqual({ kind: "answer", reply: "The bed is already against wall 3: its long side is along it. I left it where it is." });
    // Its head end is its back, so wall 2 gets the other reply.
    expect((await ask(room, "wall 2")).out.reply).toBe("The bed is already against wall 2: its back is against it. I left it where it is.");

    // 30 cm off wall 3, still parallel to it: it slides over to the wall without turning.
    room.items.find((i) => i.id === "i0")!.center[1] -= 0.3;
    const after = changed((await ask(room, "wall 3")).out);
    const bed = after.items.find((i) => i.id === "i0")!;
    expect(normalizeAngle(bed.angle)).toBeCloseTo(Math.PI / 2, 9); // not flipped end for end
    expect(bed.center[1]).toBeCloseTo(3.2 - 0.05 - 1.52 / 2, 6);
    expectNoNewBad(room, after);

    // The other way round (head towards wall 4, in the middle of the wall): still slides without flipping.
    const flipped = structuredClone(room);
    Object.assign(flipped.items.find((i) => i.id === "i0")!, { center: [1.8, 2.12], angle: -Math.PI / 2 });
    const kept = changed((await ask(flipped, "wall 3")).out).items.find((i) => i.id === "i0")!;
    expect(normalizeAngle(kept.angle)).toBeCloseTo(normalizeAngle(-Math.PI / 2), 9);
    expect(kept.center[1]).toBeCloseTo(3.2 - 0.05 - 1.52 / 2, 6);

    // Farther than NEXT_TO_GAP (here 1 m off wall 3), its back goes to the wall as before: it turns head-first.
    room.items.find((i) => i.id === "i0")!.center[1] -= 0.7;
    const far = changed((await ask(room, "wall 3")).out).items.find((i) => i.id === "i0")!;
    expect(far.back_wall_id).toBe("w2");
  });

  it("only the back or a long side counts as already against a wall: a front or short end still moves", async () => {
    const room = bedroom();
    room.items = room.items.filter((i) => i.type !== "nightstand" && i.type !== "chair" && i.type !== "bed");
    // A dresser facing wall 3 (front on the wall, as when the scan got its facing wrong): turned so its back meets it.
    room.items.push(extra("dr", "Dresser", "dresser", [1.0, 3.2 - 0.25], [1.0, 0.5, 0.9], 0));
    let { out } = await chat(room, "put the dresser against wall 3", [say({ command: "move", item: "dr", to: { target: "wall 3", relation: "against" } })]);
    expect(changed(out).items.find((i) => i.id === "dr")!.back_wall_id).toBe("w2");

    // A wardrobe with its back on wall 1 and a short end on wall 4, asked to go against wall 4: its back goes there.
    room.items = room.items.filter((i) => i.id !== "dr");
    room.items.push(extra("wd", "Wardrobe", "wardrobe", [0.5, 1.6], [1.0, 0.6, 1.9], -Math.PI / 2));
    room.items.find((i) => i.id === "wd")!.center = [0.3, 2.5];
    ({ out } = await chat(room, "put the wardrobe against wall 4", [say({ command: "move", item: "wd", to: { target: "wall 4", relation: "against" } })]));
    expect(out.kind).toBe("answer"); // its back already is
    const wd = room.items.find((i) => i.id === "wd")!;
    Object.assign(wd, { center: [3.6 - 0.3 - 0.01, 3.2 - 0.5 - 0.01], angle: -Math.PI / 2 });
    ({ out } = await chat(room, "put the wardrobe against wall 3", [say({ command: "move", item: "wd", to: { target: "wall 3", relation: "against" } })]));
    expect(changed(out).items.find((i) => i.id === "wd")!.back_wall_id).toBe("w2");
  });

  it("an item near the end of a collinear wall piece is not against that piece", async () => {
    // Wall 3 (w2, y = 3.2) split at x = 1.0: the dresser stands on the x > 1 piece, its back ending 5 cm short of the split.
    const room = splitWall(bedroom(), "w2", 2.6);
    room.items = room.items.filter((i) => i.type !== "nightstand" && i.type !== "chair" && i.type !== "bed");
    room.items.push(extra("dr", "Dresser", "dresser", [1.45, 3.2 - 0.25], [0.8, 0.5, 0.9], Math.PI));
    const other = room.walls.find((w) => Math.max(w.a[0], w.b[0]) <= 1.0 + 1e-9 && w.a[1] === 3.2)!;
    const { out } = await chat(room, "move the dresser against the short piece", [say({ command: "move", item: "dr", to: { target: other.id, relation: "against" } })]);
    expect(out.kind).toBe("applied");
    expect(changed(out).items.find((i) => i.id === "dr")!.back_wall_id).toBe(other.id);
  });

  it("remove returns a preview without the item", async () => {
    const room = bedroom();
    const { out } = await chat(room, "get rid of the desk", [say({ command: "remove", item: "i3" })]);
    expect(out.kind).toBe("preview");
    const after = changed(out);
    expect(after.items.map((i) => i.id)).toEqual(["i0", "i1", "i2", "i4"]);
    expect(room.items).toHaveLength(5);
    expect(out.reply).toMatch(/^Remove the desk\? This is a preview/);
  });

  it("suggest_layout previews a layout with more open floor and no new problems", async () => {
    const room = bedroom();
    const { out } = await chat(room, "give me more walking space", [say({ command: "suggest_layout", goal: "more walking space" })]);
    expect(out.kind).toBe("preview");
    const after = changed(out);
    expect(walkway(after).openArea).toBeGreaterThan(walkway(room).openArea);
    expectNoNewBad(room, after);
    expect(after.items.filter((i) => i.origin === "chat").length).toBeGreaterThan(0);
    expect(out.reply).toMatch(/of open floor reachable from the door \(now /);
  });
});

describe("plans: several commands in one turn", () => {
  const plan = (goal: string, steps: unknown[]) => say({ command: "plan", goal, steps });

  it("parseCommand accepts a plan of 1 to 8 edit steps, and nothing else in it", () => {
    const move = { command: "move", item: "i3", to: { target: "window 1", relation: "under" } };
    expect(parseCommand(plan("study room", [move, { command: "rotate", item: "i4", degrees: 90 }]))).toMatchObject({ ok: true, command: { command: "plan", goal: "study room" } });
    expect(parseCommand(plan("study room", [])).ok).toBe(false);
    expect(parseCommand(plan("study room", Array(9).fill(move))).ok).toBe(false);
    expect(parseCommand(plan("study room", Array(8).fill(move))).ok).toBe(true);
    expect(parseCommand(plan("", [move])).ok).toBe(false);
    // No nested plans, fit checks or layouts inside a plan.
    expect(parseCommand(plan("x", [{ command: "suggest_layout", goal: "space" }])).ok).toBe(false);
    expect(parseCommand(plan("x", [{ command: "plan", goal: "y", steps: [move] }])).ok).toBe(false);
    expect(systemPrompt(roomContext(bedroom()), "cm")).toContain('{"command":"plan","goal":');
  });

  it("runs every step in order on the room the earlier steps left, and previews the result", async () => {
    const room = bedroom();
    const { out } = await chat(room, "make this a study: desk under the window, turn the chair", [
      plan("study room", [{ command: "move", item: "i3", to: { target: "window 1", relation: "under" } }, { command: "rotate", item: "i4", degrees: 90 }]),
    ]);
    expect(out.kind).toBe("preview");
    const after = changed(out);
    const desk = after.items.find((i) => i.id === "i3")!;
    const chair = after.items.find((i) => i.id === "i4")!;
    expect(desk.back_wall_id).toBe("w1");
    expect(chair.angle).toBeCloseTo(normalizeAngle(room.items.find((i) => i.id === "i4")!.angle + Math.PI / 2), 6);
    expect([desk.origin, chair.origin]).toEqual(["chat", "chat"]);
    expectNoNewBad(room, after);
    expect(room.items.find((i) => i.id === "i3")!.back_wall_id).not.toBe("w1"); // the input room is untouched
    expect(out).toMatchObject({
      command: {
        command: "plan",
        goal: "study room",
        steps: [
          { command: "move", item: "i3", to: { target: "win0", relation: "under" } },
          { command: "rotate", item: "i4", degrees: 90 },
        ],
      },
    });
    expect(out.reply).toMatch(/^Here's a new layout for your study room\. Moved the desk under the window: it's now .*\. Turned the desk chair 90° counter-clockwise\. It's a preview; confirm to apply it\. /);
    expect(out.reply).toContain("nothing new is in the way");
    expect(out.reply).not.toMatch(/\b(i\d|w\d|win\d)\b/);
  });

  it("a remove step carries its room forward like any other step", async () => {
    const room = bedroom();
    const { out } = await chat(room, "clear out the desk and turn the chair", [plan("reading corner", [{ command: "remove", item: "i3" }, { command: "rotate", item: "i4", degrees: 90 }])]);
    const after = changed(out);
    expect(after.items.map((i) => i.id)).toEqual(["i0", "i1", "i2", "i4"]);
    expect(out.reply).toMatch(/^Here's a new layout for your reading corner\. Removed the desk\. Turned the desk chair 90°/);
  });

  it("a step that can't be done is skipped and named; the others still happen", async () => {
    const room = bedroom();
    const { out } = await chat(room, "desk under the window and move the piano", [
      plan("study room", [{ command: "move", item: "piano", to: { target: "wall 3", relation: "against" } }, { command: "move", item: "i3", to: { target: "window 1", relation: "under" } }]),
    ]);
    expect(out.kind).toBe("preview");
    expect(changed(out).items.find((i) => i.id === "i3")!.back_wall_id).toBe("w1");
    expect(out).toMatchObject({ command: { steps: [{ command: "move", item: "i3" }] } });
    expect(out.reply).toMatch(/Skipped: I couldn't find "piano" in this room\. The furniture here is: .*Which one did you mean\? It's a preview; confirm to apply it\./);
  });

  it("a step blocked by something a later step moves away is tried again after the others", async () => {
    const room = bedroom();
    room.items.push(extra("s1", "Sofa", "sofa", [3.35, 1.8], [1.6, 0.5, 0.7], Math.PI / 2));
    expect(badKeys(room).size).toBe(0);
    const { out } = await chat(room, "desk under the window, sofa out of the way", [
      plan("study room", [
        { command: "move", item: "i3", to: { target: "window 1", relation: "under" } },
        { command: "move", item: "s1", to: { target: "wall 4", relation: "against" } },
      ]),
    ]);
    expect(out.kind).toBe("preview");
    const after = changed(out);
    expect(after.items.find((i) => i.id === "s1")!.back_wall_id).toBe("w3");
    expect(after.items.find((i) => i.id === "i3")!.back_wall_id).toBe("w1");
    expect([...badKeys(after)].filter((k) => !badKeys(room).has(k))).toEqual([]); // the walkway note is only a heads-up
    // Done in the order they happened; nothing left skipped.
    expect(out).toMatchObject({ command: { steps: [{ item: "s1" }, { item: "i3" }] } });
    expect(out.reply).toMatch(/^Here's a new layout for your study room\. Moved the sofa against wall 4: .* Moved the desk under the window: /);
    expect(out.reply).not.toContain("Skipped");
    // Without the plan the desk step alone is refused: the second pass is what made it work.
    const alone = await chat(room, "desk under the window", [say({ command: "move", item: "i3", to: { target: "window 1", relation: "under" } })]);
    expect(alone.out).toMatchObject({ kind: "refused", reasons: ["The sofa is in the way"] });
  });

  it("a step still refused on the second pass is skipped once, with its reason", async () => {
    const room = bedroom();
    room.items.push(extra("s1", "Sofa", "sofa", [3.35, 1.8], [1.6, 0.5, 0.7], Math.PI / 2));
    const { out } = await chat(room, "desk under the window, turn the chair", [
      plan("study room", [{ command: "move", item: "i3", to: { target: "window 1", relation: "under" } }, { command: "rotate", item: "i4", degrees: 90 }]),
    ]);
    expect(changed(out).items.find((i) => i.id === "i3")).toEqual(room.items.find((i) => i.id === "i3"));
    expect(out.reply.match(/I can't move the desk under the window: The sofa is in the way\./g)).toHaveLength(1);
    expect(out.reply).toMatch(/ Skipped: I can't move the desk under the window: The sofa is in the way\. It's a preview/);
  });

  it("only refused steps are tried again: an unknown item is named once", async () => {
    const { out } = await chat(bedroom(), "move the piano and turn the chair", [plan("music room", [{ command: "remove", item: "piano" }, { command: "rotate", item: "i4", degrees: 90 }])]);
    expect(out.reply.match(/I couldn't find "piano"/g)).toHaveLength(1);
  });

  it("a refused step is not redone after a later step was placed by (or moved) the same item", async () => {
    // Turning the bed 90° is refused only because of the nightstands; removing them lets the second pass turn it.
    const steps = [
      { command: "rotate", item: "i0", degrees: 90 },
      { command: "remove", item: "i1" },
      { command: "remove", item: "i2" },
    ];
    const free = await chat(bedroom(), "turn the bed, no nightstands", [plan("guest room", steps)]);
    const bed0 = bedroom().items.find((i) => i.id === "i0")!;
    expect(changed(free.out).items.find((i) => i.id === "i0")!.angle).toBeCloseTo(normalizeAngle(bed0.angle + Math.PI / 2), 6);
    expect(free.out.reply).not.toContain("Skipped");

    // With the chair then placed next to the bed, turning the bed afterwards would leave the chair beside its old spot.
    const { out } = await chat(bedroom(), "turn the bed, no nightstands, chair by the bed", [plan("guest room", [...steps, { command: "place_near", item: "i4", target: "i0", side: null }])]);
    const after = changed(out);
    expect(after.items.find((i) => i.id === "i0")).toEqual(bed0);
    expect(after.items.find((i) => i.id === "i4")!.origin).toBe("chat");
    expect(out.reply).toMatch(/ Skipped: I didn't turn the bed: The bed overlaps Nightstand 1; The bed overlaps Nightstand 2\. It's a preview/);
  });

  it("in feet and inches no reply says cm", async () => {
    const room = bedroom();
    room.items.push(extra("s1", "Sofa", "sofa", [3.35, 1.8], [1.6, 0.5, 0.7], Math.PI / 2));
    // The same plan as the second-pass test leaves Nightstand 1 out of reach: the heads-up names the walkway width.
    const { out } = await chat(room, "desk under the window, sofa out of the way", [
      plan("study room", [{ command: "move", item: "i3", to: { target: "window 1", relation: "under" } }, { command: "move", item: "s1", to: { target: "wall 4", relation: "against" } }]),
    ], "ft");
    expect(out.reply).toContain("You couldn't reach Nightstand 1 from the door with a 1′ 8″ walkway");
    expect(out.reply).not.toMatch(/\bcm\b/);
    // A refused move whose reason is findSpots' own message.
    const big = bedroom();
    big.items = [extra("t1", "Table", "table", [1.8, 1.9], [3.4, 1.2, 0.75])];
    const refused = await chat(big, "move the table against wall 2", [say({ command: "move", item: "t1", to: { target: "wall 2", relation: "against" } })], "ft");
    expect(refused.out.reply).toMatch(/[0-9]″ (gap|walkway)/);
    expect(refused.out.reply).not.toMatch(/\bcm\b/);
    const fit = await chat(room, "will a 390 x 390 x 75 cm rug fit?", [say({ command: "find_spot", size: "390 x 390 x 75 cm", name: "rug" })], "ft");
    expect(fit.out.reply).toMatch(/with a 2″ gap/);
    expect(fit.out.reply).not.toMatch(/\bcm\b/);
  });

  it("a step on an item an earlier step removed is skipped by name, never by ID", async () => {
    const noId = /\b(w\d+|d\d+|win\d+|i\d+)\b/;
    // Placed next to the removed desk.
    const near = await chat(bedroom(), "no desk; chair next to the desk", [plan("bedroom", [{ command: "remove", item: "i3" }, { command: "place_near", item: "i4", target: "i3", side: null }])]);
    expect(changed(near.out).items.map((i) => i.id)).toEqual(["i0", "i1", "i2", "i4"]);
    expect(near.out.reply).toMatch(/^Here's a new layout for your bedroom\. Removed the desk\. Skipped: The desk was removed in an earlier step\. It's a preview/);
    expect(near.out.reply).not.toMatch(noId);
    // The removed item itself, named by the model's words.
    const self = await chat(bedroom(), "no desk; turn the desk", [plan("bedroom", [{ command: "remove", item: "desk" }, { command: "rotate", item: "desk", degrees: 90 }])]);
    expect(self.out.reply).toContain("Skipped: The desk was removed in an earlier step.");
    expect(self.out.reply).not.toMatch(noId);
  });

  it("a step whose item is already in place counts as done, not skipped", async () => {
    // The bed's back is already against wall 3.
    const against = { command: "move", item: "i0", to: { target: "wall 3", relation: "against" } };
    const both = await chat(bedroom(), "bed against wall 3, turn the chair", [plan("bedroom", [against, { command: "rotate", item: "i4", degrees: 90 }])]);
    expect(both.out.kind).toBe("preview");
    expect(both.out.reply).toMatch(/^Here's a new layout for your bedroom\. Turned the desk chair 90° counter-clockwise\. Left the bed against wall 3\. It's a preview/);
    expect(both.out.reply).not.toContain("Skipped");
    // Nothing to do at all: a plain answer, no preview.
    const only = await chat(bedroom(), "bed against wall 3", [plan("bedroom", [against])]);
    expect(only.out).toEqual({ kind: "answer", reply: "Nothing needed to change: Left the bed against wall 3." });
  });

  it("when no step can be done the turn is an answer that says why", async () => {
    const { out } = await chat(bedroom(), "move the piano", [plan("music room", [{ command: "remove", item: "piano" }])]);
    expect(out.kind).toBe("answer");
    expect(out.reply).toMatch(/^I couldn't make any of those changes: I couldn't find "piano" in this room\./);
  });

  it("nothing in a plan may block a door: such a step is refused and the rest is checked against the original room", async () => {
    const room = bedroom();
    // A tall bookshelf beside the door's swing; turned 90° it would swing into it.
    room.items.push(extra("b1", "Tall bookshelf", "bookshelf", [0.4, 1.3], [0.8, 0.3, 1.8]));
    expect(badKeys(room).size).toBe(0);
    expect(roomProblems(room).b1 ?? []).toEqual([]);
    const { out } = await chat(room, "turn the bookshelf and the desk", [plan("tidy room", [{ command: "rotate", item: "b1", degrees: 90 }, { command: "rotate", item: "i3", degrees: 180 }])]);
    const after = changed(out);
    expect(after.items.find((i) => i.id === "b1")).toEqual(room.items.find((i) => i.id === "b1"));
    expect(after.items.find((i) => i.id === "i3")!.angle).toBeCloseTo(normalizeAngle(room.items.find((i) => i.id === "i3")!.angle + Math.PI), 6);
    expect(Object.values(roomProblems(after)).flat().filter((p) => p.code === "blocks_door")).toEqual([]);
    expect(out.reply).toMatch(/Skipped: I didn't turn the tall bookshelf: .*door/);

    // The plan's final check is finish() against the original room: a combined result that blocks the door is refused.
    const blocked = placeItem(room, "b1", room.items.find((i) => i.id === "b1")!.center, Math.PI / 2);
    expect(finish(roomContext(room), blocked, { command: "plan" }, "preview", "Here's a new layout.", "rearrange the room", "cm")).toMatchObject({
      kind: "refused",
      reply: expect.stringMatching(/^I didn't rearrange the room: .*door/),
    });
  });
});

describe("dismissed warnings", () => {
  const dismissed = [{ key: "unreachable|i9|", fingerprint: "abc", at: "2026-11-26T10:00:00.000Z" }];

  it("chat-made layouts keep the room's dismissed list", async () => {
    const turns: [string, unknown][] = [
      ["turn the desk around", { command: "rotate", item: "i3", degrees: 180 }],
      ["move the desk under the window", { command: "move", item: "i3", to: { target: "win0", relation: "under" } }],
      ["get rid of the desk", { command: "remove", item: "i3" }],
      ["give me more walking space", { command: "suggest_layout", goal: "more walking space" }],
    ];
    for (const [message, cmd] of turns) {
      const { out } = await chat({ ...bedroom(), dismissed }, message, [say(cmd)]);
      expect(changed(out).dismissed).toEqual(dismissed);
    }
  });

  it("a dismissal never lets the assistant create a problem: the checks stay strict", async () => {
    const room = bedroom();
    // Pre-dismiss the exact overlaps the 90° turn would cause.
    const bed = room.items.find((i) => i.id === "i0")!;
    const turned = { ...room, items: room.items.map((i) => (i.id === "i0" ? { ...i, angle: normalizeAngle(bed.angle + Math.PI / 2) } : i)) };
    const p = roomProblems(turned).i0!.filter((x) => x.code === "overlap");
    expect(p.length).toBeGreaterThan(0);
    const withD = withDismissals(room, p.map((target) => ({ itemId: "i0", target })));
    const { out } = await chat(withD, "rotate the bed 90 degrees", [say({ command: "rotate", item: "i0", degrees: 90 })]);
    expect(out.kind).toBe("refused");
  });
});

describe("references", () => {
  it("ambiguous 'move the chair' with two chairs asks which one", async () => {
    const room = bedroom();
    room.items.push(extra("i9", "Armchair", "chair", [0.6, 1.4], [0.7, 0.7, 0.9]));
    const { out } = await chat(room, "move the chair under the window", [say({ command: "move", item: "chair", to: { target: "win0", relation: "under" } })]);
    expect(out).toEqual({ kind: "clarify", reply: "Which one do you mean: Desk chair or Armchair?" });
  });

  it("unknown items and targets ask, naming the options", async () => {
    const room = bedroom();
    const a = await chat(room, "move the piano", [say({ command: "move", item: "piano", to: { target: "win0", relation: "under" } })]);
    expect(a.out.kind).toBe("clarify");
    expect(a.out.reply).toContain('I couldn\'t find "piano"');
    expect(a.out.reply).toContain("Bed, Nightstand 1, Nightstand 2, Desk or Desk chair");
    const b = await chat(room, "move the desk next to the nightstand", [say({ command: "place_near", item: "i3", target: "nightstand", side: null })]);
    expect(b.out).toEqual({ kind: "clarify", reply: "Where exactly: Nightstand 1 or Nightstand 2?" });
  });

  it("resolveRef prefers exact IDs and names", () => {
    const room = bedroom();
    expect(resolveRef(room, "i2", ["item"])).toEqual({ ok: true, kind: "item", id: "i2" });
    expect(resolveRef(room, "the desk", ["item"])).toEqual({ ok: true, kind: "item", id: "i3" });
    expect(resolveRef(room, "Desk chair", ["item"])).toEqual({ ok: true, kind: "item", id: "i4" });
    expect(resolveRef(room, "window", ["item", "door", "window", "wall"])).toEqual({ ok: true, kind: "window", id: "win0" });
    expect(resolveRef(room, "wall", ["wall"])).toMatchObject({ ok: false, reason: "ambiguous" });
  });
});

describe("walls, doors, windows and items are named as the app shows them", () => {
  const noIds = /\b(w\d+(-\d+)?|w-gap-\d+|d\d+|win\d+|i\d+)\b/;
  const bedOnly = () => {
    const room = bedroom();
    room.items = room.items.filter((i) => i.id === "i0");
    return room;
  };
  /** Walls w0, w1, w1-2 (a split), w2 and w-gap-2 (a bridged gap): "wall 4" is w2, not w3. */
  const splitIds = () => {
    const room = splitWall(bedOnly(), "w1", 1);
    const rename = (id: string | null) => (id === "w3" ? "w-gap-2" : id);
    room.walls = room.walls.map((w) => ({ ...w, id: rename(w.id)! }));
    room.doors = room.doors.map((d) => ({ ...d, wall_id: rename(d.wall_id) }));
    room.windows = room.windows.map((w) => ({ ...w, wall_id: rename(w.wall_id) }));
    room.items = room.items.map((i) => ({ ...i, back_wall_id: rename(i.back_wall_id) }));
    expect(room.walls.map((w) => w.id)).toEqual(["w0", "w1", "w1-2", "w2", "w-gap-2"]);
    return room;
  };
  /** The bedroom with a second door (on wall 2) and a mirror (on wall 3). */
  const moreOpenings = () => {
    const room = bedroom();
    room.doors.push({ ...room.doors[0]!, id: "d1", wall_id: "w1", center: [3.6, 0.6] });
    room.windows.push({ ...room.windows[0]!, id: "win1", kind: "mirror", wall_id: "w2", center: [2.8, 3.2] });
    return room;
  };

  it("'put the bed against wall 2': the recorded reply says \"wall 2\", code finds the wall, the reply says wall 2", async () => {
    const { out, ai } = await chat(bedOnly(), "put the bed against wall 2", [say({ command: "move", item: "i0", to: { target: "wall 2", relation: "against" } })]);
    expect(ai.calls[0]!.system).toContain("- wall 2: 320 cm long");
    expect(changed(out).items.find((i) => i.id === "i0")!.back_wall_id).toBe("w1");
    expect(out.reply).toMatch(/^Moved the bed against wall 2: it's now back against wall 2, \d+ cm from the wall [13] corner/);
    expect(out.reply).not.toMatch(noIds);
  });

  it("an internal ID from the model still works (kept for safety)", async () => {
    const { out } = await chat(bedOnly(), "put the bed against Wall 2", [say({ command: "move", item: "bed", to: { target: "w1", relation: "against" } })]);
    expect(changed(out).items.find((i) => i.id === "i0")!.back_wall_id).toBe("w1");
    expect(out.reply).not.toMatch(noIds);
  });

  it("'wall N' is the Nth wall in room order, with split and gap IDs (w0, w1, w1-2, w2, w-gap-2)", async () => {
    const room = splitIds();
    const { out, ai } = await chat(room, "put the bed against wall 4", [say({ command: "move", item: "i0", to: { target: "wall 4", relation: "against" } })]);
    expect(ai.calls[0]!.system).toContain("- wall 5: 320 cm long, meets wall 4 and wall 1 (approximate)");
    // The bed already stands with its back on w2 ("wall 4"): code finds that wall and leaves the bed there.
    expect(out).toEqual({ kind: "answer", reply: "The bed is already against wall 4: its back is against it. I left it where it is." });
    // Off the wall, the same request moves it there.
    const away = splitIds();
    away.items[0]!.center = [1.8, 1.6];
    const moved = await chat(away, "put the bed against wall 4", [say({ command: "move", item: "i0", to: { target: "wall 4", relation: "against" } })]);
    expect(changed(moved.out).items.find((i) => i.id === "i0")!.back_wall_id).toBe("w2");
    expect(moved.out.reply).toMatch(/^Moved the bed against wall 4: /);
    expect(moved.out.reply).not.toMatch(noIds);
    expect(out.reply).not.toMatch(noIds);
    expect(["w0", "w1", "w1-2", "w2", "w-gap-2"].map((id) => wallName(room, id))).toEqual(["wall 1", "wall 2", "wall 3", "wall 4", "wall 5"]);
    expect(["wall 3", "wall 5", "w-gap-2", "wall w1-2"].map((t) => resolveRef(room, t, ["wall"]))).toEqual([
      { ok: true, kind: "wall", id: "w1-2" },
      { ok: true, kind: "wall", id: "w-gap-2" },
      { ok: true, kind: "wall", id: "w-gap-2" },
      { ok: true, kind: "wall", id: "w1-2" },
    ]);
    expect(nameIds(room, "w1-2 meets w1; Wall w-gap-2 has the door; the w2 corner")).toBe("wall 3 meets wall 2; Wall 5 has the door; the wall 4 corner");
  });

  it("refusals name walls the same way", async () => {
    const { out } = await chat(bedroom(), "move the bed against wall 1", [say({ command: "move", item: "i0", to: { target: "wall 1", relation: "against" } })]);
    expect(out.kind).toBe("refused");
    expect(out.reply).toMatch(/^I can't move the bed against wall 1: /);
    expect(out.reply).not.toMatch(noIds);
  });

  it("fit answers name walls the same way", async () => {
    const { out } = await chat(fixtureRoom("l-shape-office"), "will a 180 x 90 x 85 cm sofa fit?", [say({ command: "find_spot", size: "180 x 90 x 85 cm", name: "sofa" })]);
    expect(out.reply).toMatch(/The best is .*wall \d/);
    expect(out.reply).not.toMatch(noIds);
  });

  it("IDs in the model's own answer or question are rewritten to the names users see", async () => {
    const room = bedroom();
    expect(nameIds(room, "The i3 is against w0, 80 cm from the w1 corner. Wall w3 has d0; win0 is on wall w1.")).toBe(
      "The Desk is against wall 1, 80 cm from the wall 2 corner. Wall 4 has the door; the window is on wall 2.",
    );
    expect(nameIds(room, "the door d0 and the d0")).toBe("the door and the door");
    // With two doors and a mirror, they are numbered per kind.
    expect(nameIds(moreOpenings(), "d1, door d0, win0 and mirror win1")).toBe("door 2, door 1, the window and the mirror");
    // Words that aren't IDs here are left alone.
    expect(nameIds(room, "w10 and i99 are not in this room")).toBe("w10 and i99 are not in this room");
    const a = await chat(room, "where is the desk?", [say({ command: "answer", text: "i3 is against wall w0." })]);
    expect(a.out).toEqual({ kind: "answer", reply: "Desk is against wall 1." });
    const c = await chat(room, "move the chair to the wall", [say({ command: "clarify", question: "Which wall: w0 or w2?" })]);
    expect(c.out).toEqual({ kind: "clarify", reply: "Which wall: wall 1 or wall 3?" });
  });

  it("resolveRef: 'wall N' by room order, IDs too; 'wall 1' is not also 'wall 10'", () => {
    const room = bedroom();
    const kinds = ["item", "door", "window", "wall"] as const;
    for (const text of ["wall 2", "Wall 2", "the wall 2", "w1", "wall w1"]) expect(resolveRef(room, text, kinds)).toEqual({ ok: true, kind: "wall", id: "w1" });
    expect(resolveRef(room, "wall", ["wall"])).toEqual({ ok: false, reason: "ambiguous", options: ["wall 1", "wall 2", "wall 3", "wall 4"] });
    expect(resolveRef(room, "wall 9", ["wall"])).toMatchObject({ ok: false });
    const many = { ...room, walls: Array.from({ length: 11 }, (_, i) => ({ ...room.walls[0]!, id: `w${i}` })) };
    expect(resolveRef(many, "wall 1", ["wall"])).toEqual({ ok: true, kind: "wall", id: "w0" });
    expect(resolveRef(many, "wall 10", ["wall"])).toEqual({ ok: true, kind: "wall", id: "w9" });
  });

  it("resolveRef: doors and windows/mirrors by number per kind; 'door 2' is not ambiguous; an item named 'Door 1' wins", async () => {
    const room = moreOpenings();
    const kinds = ["item", "door", "window", "wall"] as const;
    expect(resolveRef(room, "door 2", kinds)).toEqual({ ok: true, kind: "door", id: "d1" });
    expect(resolveRef(room, "Door 1", kinds)).toEqual({ ok: true, kind: "door", id: "d0" });
    expect(resolveRef(room, "window 1", kinds)).toEqual({ ok: true, kind: "window", id: "win0" });
    expect(resolveRef(room, "mirror 1", kinds)).toEqual({ ok: true, kind: "window", id: "win1" });
    expect(resolveRef(room, "mirror", kinds)).toEqual({ ok: true, kind: "window", id: "win1" });
    expect(resolveRef(room, "window 2", kinds)).toMatchObject({ ok: false }); // the second opening is a mirror
    expect(resolveRef(room, "door", kinds)).toEqual({ ok: false, reason: "ambiguous", options: ["door 1 (on wall 4)", "door 2 (on wall 2)"] });
    const { out } = await chat(room, "put the desk by the door", [say({ command: "place_near", item: "i3", target: "door", side: null })]);
    expect(out).toEqual({ kind: "clarify", reply: "Where exactly: door 1 (on wall 4) or door 2 (on wall 2)?" });

    room.items.push(extra("i9", "Door 1", "other", [1, 1.5], [0.4, 0.4, 0.4]));
    expect(resolveRef(room, "door 1", kinds)).toEqual({ ok: true, kind: "item", id: "i9" });
    expect(resolveRef(room, "d0", kinds)).toEqual({ ok: true, kind: "door", id: "d0" });
  });

  it("items sharing a name are told apart by where they are, then by their place in the furniture list", async () => {
    const room = bedroom();
    room.items.push(extra("i9", "Desk chair", "chair", [2.2, 2.5], [0.5, 0.5, 0.9]));
    const { out } = await chat(room, "move the desk chair", [say({ command: "move", item: "desk chair", to: { target: "wall 2", relation: "against" } })]);
    expect(out).toEqual({ kind: "clarify", reply: "Which one do you mean: Desk chair (by wall 1) or Desk chair (by wall 3)?" });
    // Both by the same wall: their order in the Furniture list.
    room.items.find((i) => i.id === "i9")!.center = [1.0, 0.9];
    const again = await chat(room, "move the desk chair", [say({ command: "move", item: "desk chair", to: { target: "wall 2", relation: "against" } })]);
    expect(again.out).toEqual({ kind: "clarify", reply: "Which one do you mean: Desk chair (5th in the furniture list) or Desk chair (6th in the furniture list)?" });
  });

  it("every option label from a 'which one?' question resolves back to its own ID", () => {
    const room = moreOpenings();
    room.items.push(extra("i9", "Desk chair", "chair", [2.2, 2.5], [0.5, 0.5, 0.9]));
    const kinds = ["item", "door", "window", "wall"] as const;
    const cases: [string, string][] = [
      ["Desk chair (by wall 1)", "i4"],
      ["desk chair by wall 3", "i9"],
      ["the Desk chair (by wall 3)", "i9"],
      ["door 1 (on wall 4)", "d0"],
      ["door 2 (on wall 2)", "d1"],
      ["window 1 (on wall 2)", "win0"],
      ["mirror 1 (on wall 3)", "win1"],
      ["wall 2", "w1"],
    ];
    for (const [text, id] of cases) expect(resolveRef(room, text, kinds), text).toMatchObject({ ok: true, id });
    // The furniture-list fallback labels too.
    room.items.find((i) => i.id === "i9")!.center = [1.0, 0.9];
    expect(itemLabel(room, room.items[4]!)).toBe("Desk chair (5th in the furniture list)");
    expect(resolveRef(room, "Desk chair (6th in the furniture list)", kinds)).toEqual({ ok: true, kind: "item", id: "i9" });
    // A plain name is still not a label: "chair" stays ambiguous.
    expect(resolveRef(room, "desk chair", kinds)).toMatchObject({ ok: false, reason: "ambiguous" });
  });

  it("two turns: ambiguous, the user picks an offered option, that item moves", async () => {
    const room = bedroom();
    room.items.push(extra("i9", "Desk chair", "chair", [2.2, 2.5], [0.5, 0.5, 0.9]));
    const first = await chat(room, "put the desk chair against wall 2", [say({ command: "move", item: "desk chair", to: { target: "wall 2", relation: "against" } })]);
    expect(first.out).toEqual({ kind: "clarify", reply: "Which one do you mean: Desk chair (by wall 1) or Desk chair (by wall 3)?" });
    // Turn 2: the model copies the option the user picked, as the prompt asks.
    const ai = createFakeAi([say({ command: "move", item: "Desk chair (by wall 3)", to: { target: "wall 2", relation: "against" } })]);
    const history = [
      { role: "user" as const, text: "put the desk chair against wall 2" },
      { role: "assistant" as const, text: first.out.reply },
    ];
    const out = await runChat({ room, message: "the one by wall 3", history, ai, units: "cm" });
    const after = changed(out);
    expect(after.items.find((i) => i.id === "i9")!.back_wall_id).toBe("w1");
    expect(after.items.find((i) => i.id === "i4")).toEqual(room.items.find((i) => i.id === "i4"));
    expect(ai.calls[0]!.system).toContain('copy that option\'s text exactly into "item" or "target"');
    expect(ai.calls[0]!.system).toContain("These numbers refer to the list below only.");
  });

  it("an item's label names the same wall as its description, also in a corner", () => {
    const room = bedroom();
    // Back against wall 1 (4 cm off), but nearer wall 4 (0.5 cm): the description starts from wall 1.
    const corner = extra("i9", "Stool", "chair", [0.255, 0.29], [0.5, 0.5, 0.9]);
    room.items.push(corner, extra("i10", "Stool", "chair", [2.2, 2.5], [0.5, 0.5, 0.9]));
    expect(describeRoom(roomContext(room), "cm")).toMatch(/- "Stool" \(ID i9; chair\), 50 × 50 × 90 cm, back against wall 1, .*in the corner with wall 4/);
    expect(itemLabel(room, corner)).toBe("Stool (by wall 1)");
  });

  it("windows and mirrors are numbered per kind even when interleaved; no doors means 'door 1' is unknown", () => {
    const room = bedroom();
    const w = room.windows[0]!;
    room.windows = [w, { ...w, id: "win1", kind: "mirror" }, { ...w, id: "win2", center: [3.6, 0.6] }];
    const kinds = ["item", "door", "window", "wall"] as const;
    expect(resolveRef(room, "window 2", kinds)).toEqual({ ok: true, kind: "window", id: "win2" });
    expect(resolveRef(room, "window 1", kinds)).toEqual({ ok: true, kind: "window", id: "win0" });
    expect(resolveRef(room, "mirror 1", kinds)).toEqual({ ok: true, kind: "window", id: "win1" });
    expect(resolveRef(room, "mirror 2", kinds)).toMatchObject({ ok: false });
    const text = describeRoom(roomContext(room), "cm");
    expect(text).toContain("- window 1: ");
    expect(text).toContain("- mirror 1: ");
    expect(text).toContain("- window 2: ");
    expect(nameIds(room, "win2 and win1")).toBe("window 2 and the mirror");

    room.doors = [];
    expect(resolveRef(room, "door 1", kinds)).toMatchObject({ ok: false, reason: "unknown" });
    expect(resolveRef(room, "the door", kinds)).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("nameIds leaves URLs and file names alone, handles punctuation, and keeps a kind word that doesn't fit", () => {
    const room = bedroom();
    expect(nameIds(room, "See https://example.com/w0/i3.html, w0. (d0) i3!")).toBe("See https://example.com/w0/i3.html, wall 1. (the door) Desk!");
    expect(nameIds(room, "the photo w0.png and rooms/i3")).toBe("the photo w0.png and rooms/i3");
    expect(nameIds(room, "w0, w1; w2: w3?")).toBe("wall 1, wall 2; wall 3: wall 4?");
    expect(nameIds(room, "the window i3 and the window win0")).toBe("the window Desk and the window");
  });

  it("an unknown target is not echoed as an ID; the reply says what can be named", async () => {
    const { out } = await chat(bedroom(), "put the desk against the far wall", [say({ command: "move", item: "i3", to: { target: "w9", relation: "against" } })]);
    expect(out).toEqual({ kind: "clarify", reply: "I couldn't find that in this room. You can name a piece of furniture, the door, the window or a wall (wall 1 to wall 4)." });
    const typed = await chat(moreOpenings(), "put the desk by the piano", [say({ command: "place_near", item: "i3", target: "piano", side: null })]);
    expect(typed.out.reply).toBe('I couldn\'t find "piano" in this room. You can name a piece of furniture, door 1 or door 2, the window, the mirror or a wall (wall 1 to wall 4).');
    const item = await chat(bedroom(), "move it", [say({ command: "move", item: "i42", to: { target: "wall 1", relation: "against" } })]);
    expect(item.out.reply).toMatch(/^I couldn't find that in this room\. The furniture here is: /);
  });
});

describe("find_spot answers come from findSpots", () => {
  it("'will a 180 x 90 x 85 cm sofa fit?' returns exactly findSpots' candidates", async () => {
    const room = fixtureRoom("l-shape-office");
    const { out } = await chat(room, "will a 180 x 90 x 85 cm sofa fit?", [say({ command: "find_spot", size: "180 x 90 x 85 cm", name: "sofa" })]);
    const fit = findSpots(room, { width: 1.8, depth: 0.9, height: 0.85 });
    expect(out.kind).toBe("answer");
    if (out.kind !== "answer") return;
    expect(out.candidates).toEqual(fit.spots.map((s) => ({ center: s.center, angle: s.angle, size: s.size })));
    expect(fit.spots.length).toBeGreaterThan(0);
    expect(out.reply).toMatch(new RegExp(`^Yes, a sofa \\(180 × 90 × 85 cm\\) fits in ${fit.spots.length} spots?\\. The best is `));
  });

  it("numbers come from the user's text, not the model's", async () => {
    const room = bedroom();
    const { out } = await chat(room, "is there room for a 6 ft by 3 ft rug?", [say({ command: "find_spot", size: "2 x 1 m", name: "rug" })], "ft");
    const fit = findSpots(room, { width: 6 * 0.3048, depth: 3 * 0.3048, height: 0.75 });
    expect(out.kind === "answer" && out.candidates).toEqual(fit.spots.map((s) => ({ center: s.center, angle: s.angle, size: s.size })));
    expect(out.reply).toContain("I assumed it's 2′ 6″ tall.");
  });

  it("an oversized item gets an answer naming the failed check", async () => {
    const room = bedroom();
    const { out } = await chat(room, "would a 3.9 x 3.5 x 1 m platform fit?", [say({ command: "find_spot", size: "3.9 x 3.5 x 1 m", name: "platform" })]);
    const fit = findSpots(room, { width: 3.9, depth: 3.5, height: 1 }, { units: "cm" });
    expect(fit.spots).toEqual([]);
    expect(out).toMatchObject({ kind: "answer", candidates: [] });
    expect(out.reply).toMatch(/^No, a platform \(390 × 350 × 100 cm\) doesn't fit: /);
    // The reason continues the sentence, lower case: "…doesn't fit: no spot inside the walls is big enough…".
    expect(out.reply).toContain(`doesn't fit: ${fit.failed[0]!.message.charAt(0).toLowerCase()}${fit.failed[0]!.message.slice(1)}`);
    expect(fit.failed[0]!.check).toBe("room");
  });

  it("absurd or missing sizes ask again", async () => {
    const room = bedroom();
    const a = await chat(room, "will a 900 x 90 x 85 cm sofa fit?", [say({ command: "find_spot", size: "900 x 90 x 85 cm", name: "sofa" })]);
    expect(a.out.kind).toBe("clarify");
    expect(a.out.reply).toContain("doesn't look right");
    const b = await chat(room, "will a sofa fit?", [say({ command: "find_spot", size: "sofa", name: "sofa" })]);
    expect(b.out.kind).toBe("clarify");
    expect(b.out.reply).toContain("What size is it?");
  });

  it("a fit question the model tried to answer itself still goes through findSpots", async () => {
    const room = fixtureRoom("l-shape-office");
    const { out } = await chat(room, "can I fit a 180 x 90 x 85 cm sofa?", [say({ command: "answer", text: "Yes, easily!" })]);
    expect(out.kind).toBe("answer");
    expect(out.reply).not.toContain("easily");
    expect(out.kind === "answer" && out.candidates).toEqual(
      findSpots(room, { width: 1.8, depth: 0.9, height: 0.85 }).spots.map((s) => ({ center: s.center, angle: s.angle, size: s.size })),
    );
  });

  it("extractSize parses typed sizes in free text", () => {
    expect(extractSize("will a 180 x 90 x 85 cm sofa fit?", "cm")).toEqual([1.8, 0.9, 0.85]);
    expect(extractSize("6 ft by 3 ft", "ft")).toEqual([6 * 0.3048, 3 * 0.3048]);
    expect(extractSize(`a 6' 2" × 3' bed`, "ft")).toEqual([6 * 0.3048 + 2 * 0.0254, 3 * 0.3048]);
    expect(extractSize("move the desk", "cm")).toBeNull();
  });
});

describe("model output handling", () => {
  it("invalid JSON is retried once with the error, then succeeds", async () => {
    const room = bedroom();
    const { out, ai } = await chat(room, "remove the desk", ["Sure! I'll remove it.", say({ command: "remove", item: "i3" })]);
    expect(out.kind).toBe("preview");
    expect(ai.calls).toHaveLength(2);
    const retry = ai.calls[1]!.messages;
    expect(retry[retry.length - 2]).toEqual({ role: "assistant", text: "Sure! I'll remove it." });
    expect(retry[retry.length - 1]!.text).toContain("The reply was not a JSON object.");
  });

  it("invalid twice → polite clarify", async () => {
    const { out, ai } = await chat(bedroom(), "do the thing", [say({ command: "teleport", item: "i3" }), "{not json"]);
    expect(out.kind).toBe("clarify");
    expect(out.reply).toMatch(/^Sorry, I didn't catch that/);
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[1]!.messages.at(-1)!.text).toContain("didn't match a command");
  });

  it("parseCommand tolerates code fences", () => {
    expect(parseCommand('```json\n{"command":"remove","item":"i1"}\n```')).toEqual({ ok: true, command: { command: "remove", item: "i1" } });
    expect(parseCommand('{"command":"move","item":"i1","to":{"target":"w1","relation":"next_to"}}')).toMatchObject({ ok: true });
    expect(parseCommand('{"command":"rotate","item":"i1","degrees":"lots"}').ok).toBe(false);
  });

  it("the model's clarify question is passed through", async () => {
    const { out } = await chat(bedroom(), "move it", [say({ command: "clarify", question: "Which item should I move?" })]);
    expect(out).toEqual({ kind: "clarify", reply: "Which item should I move?" });
  });
});

describe("providers", () => {
  const base = { vertexProject: "p", getAccessToken: async () => "t" };

  it("Gemini down → AiUnavailableError", async () => {
    const fetch = (async () => new Response("down", { status: 503 })) as typeof globalThis.fetch;
    await expect(runChat({ room: bedroom(), message: "remove the desk", history: [], ai: createAiClient({ ...base, fetch }), units: "cm" })).rejects.toBeInstanceOf(
      AiUnavailableError,
    );
  });
});

describe("l-shaped office", () => {
  it("'move the chair' with Chair 1 and Chair 2 asks which one", async () => {
    const { out } = await chat(fixtureRoom("l-shape-office"), "move the chair", [say({ command: "move", item: "the chair", to: { target: "w2", relation: "against" } })]);
    expect(out).toEqual({ kind: "clarify", reply: "Which one do you mean: Chair 1 or Chair 2?" });
  });

  it("descriptions carry footprints for every item", () => {
    const room = fixtureRoom("l-shape-office");
    const text = describeRoom(roomContext(room), "cm");
    for (const it of room.items) expect(text).toContain(`- "${it.name}" (ID ${it.id}; ${it.type})`);
    expect(footprint(room.items[0]!).width).toBe(room.items[0]!.size[0]);
  });
});
