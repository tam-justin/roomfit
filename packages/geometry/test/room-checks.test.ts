import { describe, expect, it } from "vitest";
import { checksFor, isBedHeadboardPair, isHeadboardOf, itemProblems, roomProblems, walkway, WINDOW_BLOCK_HEIGHT } from "../src/index.js";
import { deg, door, item, rectRoom, room, wallsFrom, windowAt } from "./helpers.js";
import type { Vec2 } from "@roomfit/schema";

// L-shaped room: 4 × 4 with the top-right 2 × 2 cut out. w1 y=0, w2 x=4, w3 y=2 (x 2..4), w4 x=2 (y 2..4), w5 y=4, w6 x=0.
const LPTS: Vec2[] = [
  [0, 0],
  [4, 0],
  [4, 2],
  [2, 2],
  [2, 4],
  [0, 4],
];
const lRoom = (items = [] as ReturnType<typeof item>[]) =>
  room(wallsFrom(LPTS), { doors: [door("d1", "w1", [1, 0], 0.8)], items });

const codes = (ps: { code: string }[]) => ps.map((p) => p.code);

describe("L-shaped room", () => {
  it("an item in the cut-out corner is outside / through a wall; one in the leg is fine", () => {
    const r = lRoom([item("box", [3, 3], [0.5, 0.5, 0.5]), item("cab", [1, 3.5], [0.6, 0.4, 0.8]), item("tv", [2.1, 2.5], [0.6, 0.4, 0.5])]);
    const p = roomProblems(r);
    expect(p.box!.map((x) => x.message)).toEqual(["is outside the room"]);
    expect(p.cab).toEqual([]);
    expect(p.tv!.map((x) => x.message)).toEqual(["goes through a wall"]);
  });

  it("an item across the inner corner crosses the walls even though its corners look inside", () => {
    // A long thin item from (1.5,2.5) towards (2.5,1.5) cuts the notch corner at (2,2).
    const r = lRoom([item("bar", [2.05, 2.05], [1.6, 0.1, 0.5], deg(-45))]);
    expect(codes(itemProblems(r, r.items[0]!))).toEqual(["outside_room"]);
  });

  it("the walkway reaches into the leg of the L", () => {
    const r = lRoom([item("cab", [1, 3.7], [0.8, 0.4, 0.8])]);
    const w = walkway(r);
    expect(w.entryOk).toBe(true);
    expect(w.unreachable).toEqual([]);
  });
});

describe("rotated items", () => {
  it("items at 30° and 45° overlap only when their rotated footprints do", () => {
    const a = item("desk", [1.5, 1.5], [1.2, 0.6, 0.75], deg(30));
    const b = item("chair", [2.4, 2.0], [0.8, 0.5, 0.9], deg(45));
    const r = rectRoom(4, 4, { items: [a, b] });
    expect(itemProblems(r, a).map((p) => p.message)).toEqual(["overlaps the chair"]);
    const moved = { ...b, center: [2.8, 2.3] as Vec2 };
    expect(itemProblems(rectRoom(4, 4, { items: [a, moved] }), a)).toEqual([]);
  });

  it("a 45° item in a corner pokes through the wall although its centre is inside", () => {
    const r = rectRoom(4, 4, { items: [item("bed", [0.6, 0.6], [1.6, 0.6, 0.5], deg(45))] });
    expect(codes(itemProblems(r, r.items[0]!))).toEqual(["outside_room"]);
  });
});

describe("doors", () => {
  // Door on the bottom wall (y=0) of a 4 × 4 room, centre x=1, width 0.8 → hinge "left" seen from inside.
  // Inside looking at the door you face -y, so your left is +x: the hinge is at x=1.4 and the swing disc is centred there.
  it("blocks the door when inside the swing quarter-disc", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [1, 0], 0.8)], items: [item("box", [1.2, 0.3], [0.3, 0.3, 0.5])] });
    const p = itemProblems(r, r.items[0]!);
    expect(p).toEqual([{ code: "blocks_door", level: "bad", message: "blocks the door from opening", otherId: "d1" }]);
  });

  it("an item in the square corner outside the quarter disc does not block it", () => {
    // Far corner of the door's bounding square, away from the hinge: (0.6, 0.8). The disc (centre (1.4,0), r 0.8) misses it.
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [1, 0], 0.8)], items: [item("box", [0.55, 0.85], [0.1, 0.1, 0.5])] });
    expect(itemProblems(r, r.items[0]!)).toEqual([]);
  });

  it("a door swinging out needs no clearance inside", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [1, 0], 0.8, { swing: "out" })], items: [item("box", [1.2, 0.3], [0.3, 0.3, 0.5])] });
    expect(itemProblems(r, r.items[0]!)).toEqual([]);
  });

  it("unknown swing: assume inward, warn and mark uncertain", () => {
    const r = rectRoom(4, 4, {
      doors: [door("d1", "w1", [1, 0], 0.8, { swing: "unknown", hinge: "unknown" })],
      items: [item("box", [0.75, 0.3], [0.3, 0.3, 0.5])],
    });
    const [p] = itemProblems(r, r.items[0]!);
    expect(p).toMatchObject({ code: "blocks_door", level: "warn", uncertain: true, otherId: "d1" });
    const doors = checksFor(r).find((c) => c.id === "doors")!;
    expect(doors.level).toBe("warn");
  });

  it("an open doorway (no door leaf) keeps no swing clear but is still a way in", () => {
    const r = rectRoom(4, 4, {
      doors: [door("d1", "w1", [1, 0], 0.8, { swing: "unknown", hinge: "unknown", open: true })],
      items: [item("box", [0.75, 0.3], [0.3, 0.3, 0.5])],
    });
    expect(itemProblems(r, r.items[0]!)).toEqual([]);
    expect(checksFor(r).find((c) => c.id === "doors")!.level).not.toBe("warn");
    expect(walkway(r).entryOk).toBe(true);
  });

  it("works for a door on a slanted wall", () => {
    const pts: Vec2[] = [
      [0, 0],
      [4, 0],
      [4, 3],
      [1, 4],
      [0, 3],
    ];
    // Door in the middle of the slanted wall w3 from (4,3) to (1,4).
    const c: Vec2 = [2.5, 3.5];
    const inward: Vec2 = [-1 / Math.sqrt(10), -3 / Math.sqrt(10)];
    const inFront: Vec2 = [c[0] + inward[0] * 0.3, c[1] + inward[1] * 0.3];
    const r = room(wallsFrom(pts), { doors: [door("d1", "w3", c, 0.8, { hinge: "unknown" })], items: [item("box", inFront, [0.2, 0.2, 0.5])] });
    expect(codes(itemProblems(r, r.items[0]!))).toEqual(["blocks_door"]);
  });
});

describe("windows and ceiling", () => {
  const base = () => rectRoom(4, 4, { windows: [windowAt("win1", "w4", [0, 2], 1.2, 0.9)] });

  it("a tall item in front of a window covers it; a low one does not; one 40 cm away does not", () => {
    const r = base();
    const tall = item("shelf", [0.2, 2], [0.8, 0.3, 1.8], deg(90));
    const low = item("bench", [0.2, 2], [0.8, 0.3, 0.5], deg(90));
    const away = item("shelf2", [0.6, 2], [0.8, 0.3, 1.8], deg(90));
    expect(itemProblems(r, tall, [tall])).toEqual([{ code: "covers_window", level: "warn", message: "covers part of the window", otherId: "win1" }]);
    expect(itemProblems(r, low, [low])).toEqual([]);
    expect(itemProblems(r, away, [away])).toEqual([]);
  });

  it("only items taller than WINDOW_BLOCK_HEIGHT cover a window, even a floor-length one (sill 0)", () => {
    // As in "My Friend's Room": a window reaching (nearly) the floor, so every item is taller than its sill.
    const r = rectRoom(4, 4, { windows: [windowAt("win1", "w4", [0, 2], 3.3, 0)] });
    const chair = item("chair", [0.25, 2], [0.5, 0.5, 0.9], deg(90));
    const desk = item("desk", [0.3, 2], [1.2, 0.6, 0.75], deg(90));
    const atLimit = item("cabinet", [0.2, 2], [0.8, 0.4, WINDOW_BLOCK_HEIGHT], deg(90));
    const shelf = item("shelf", [0.2, 2], [0.8, 0.3, 1.8], deg(90));
    for (const low of [chair, desk, atLimit]) expect(itemProblems(r, low, [low])).toEqual([]);
    expect(itemProblems(r, shelf, [shelf])).toEqual([{ code: "covers_window", level: "warn", message: "covers part of the window", otherId: "win1" }]);
  });

  it("an item lower than a high sill never covers the window, even above WINDOW_BLOCK_HEIGHT", () => {
    const r = rectRoom(4, 4, { windows: [windowAt("win1", "w4", [0, 2], 1.2, 1.5)] });
    const dresser = item("dresser", [0.25, 2], [1.0, 0.5, 1.4], deg(90));
    const shelf = item("shelf", [0.2, 2], [0.8, 0.3, 1.8], deg(90));
    expect(itemProblems(r, dresser, [dresser])).toEqual([]);
    expect(codes(itemProblems(r, shelf, [shelf]))).toEqual(["covers_window"]);
  });

  it("a mirror has no height threshold: a low chair in front of a full-length mirror covers part of it", () => {
    const mirror = { ...windowAt("m1", "w4", [0, 2], 0.6, 0.1), kind: "mirror" as const, height: 1.8 };
    const r = rectRoom(4, 4, { windows: [mirror] });
    const chair = item("chair", [0.25, 2], [0.5, 0.5, 0.9], deg(90));
    const stool = item("stool", [0.15, 2], [0.3, 0.3, 0.05], deg(90));
    expect(itemProblems(r, chair, [chair])).toEqual([{ code: "covers_window", level: "warn", message: "covers part of the mirror", otherId: "m1" }]);
    expect(itemProblems(r, stool, [stool])).toEqual([]);
  });

  it("flags an item taller than the ceiling", () => {
    const r = rectRoom(4, 4, { items: [item("ward", [2, 2], [1, 0.6, 2.7])] });
    expect(codes(itemProblems(r, r.items[0]!))).toEqual(["too_tall"]);
  });
});

describe("walkway", () => {
  it("an item boxed in behind a bed is unreachable", () => {
    // 3 × 3 room, door at the bottom-left. A bed spans the room's width at y 1.0..3.0 except a 30 cm slot at the right,
    // and a nightstand sits in the top-right corner behind it.
    const r = rectRoom(3, 3, {
      doors: [door("d1", "w1", [0.6, 0], 0.8)],
      items: [item("bed", [1.35, 2.0], [2.7, 2.0, 0.6]), item("nightstand", [2.85, 2.8], [0.3, 0.4, 0.5])],
    });
    const w = walkway(r);
    expect(w.entryOk).toBe(true);
    expect(w.unreachable).toEqual(["nightstand"]);
    const reach = checksFor(r).find((c) => c.id === "reach")!;
    expect(reach.ok).toBe(false);
    expect(reach.itemIds).toEqual(["nightstand"]);
    expect(reach.message).toContain("nightstand");
  });

  it("reports when there is no door to start from", () => {
    const r = rectRoom(3, 3, { items: [item("box", [1, 1], [0.5, 0.5, 0.5])] });
    expect(walkway(r).entryOk).toBe(false);
    expect(checksFor(r).find((c) => c.id === "reach")!.message).toMatch(/No door/);
  });

  it("an open wall counts as a way in", () => {
    const r = rectRoom(3, 3, { items: [item("box", [1.5, 1.5], [0.5, 0.5, 0.5])] });
    r.walls[1] = { ...r.walls[1]!, open: true };
    const w = walkway(r);
    expect(w.entryIds).toEqual(["w2"]);
    expect(w.unreachable).toEqual([]);
  });
});

describe("checksFor", () => {
  it("lists overlaps, doors, windows, reach and walkway, plus a boundary warning for an open outline", () => {
    const r = rectRoom(4, 4, {
      doors: [door("d1", "w1", [1, 0], 0.8)],
      windows: [windowAt("win1", "w4", [0, 2], 1.2)],
      items: [item("desk", [2, 2], [1.2, 0.6, 0.75]), item("chair", [2.3, 2.2], [0.5, 0.5, 0.9])],
    });
    r.walls[2] = { ...r.walls[2]!, b: [0.5, 4] };
    const c = checksFor(r, { units: "cm" });
    expect(c.map((x) => x.id)).toEqual(["boundary", "overlaps", "doors", "windows", "reach", "walkway"]);
    expect(c[0]!.message).toBe("The walls don't close (50 cm gap), so these checks are a best guess");
    expect(c[1]).toMatchObject({ ok: false, level: "bad", message: "Desk overlaps the chair (and 1 more)" });
    expect(c[2]).toMatchObject({ ok: true, message: "Door opens fully" });
    expect(c[5]!.message).toMatch(/m² open floor/);
  });
});

describe("headboards", () => {
  // 4 × 4 room, door on the south wall. A 10 cm headboard panel against the north wall (w3, back to +y, angle π) and a
  // queen bed in front of it, head end north.
  const hb = (center: Vec2 = [2, 3.95], size: [number, number, number] = [1.6, 0.1, 1.1]) =>
    item("headboard", center, size, Math.PI, { type: "headboard", name: "Headboard", back_wall_id: "w3" });
  const bed = (centerY: number, angle = Math.PI, x = 2) => item("bed", [x, centerY], [1.52, 2.03, 0.6], angle, { type: "bed", name: "Bed" });
  const withItems = (...items: ReturnType<typeof item>[]) => rectRoom(4, 4, { doors: [door("d1", "w1", [3.4, 0], 0.8)], items });

  it("a bed touching or pushed a little into the headboard at its head end is not an overlap", () => {
    for (const y of [3.9 - 1.015, 3.9 - 1.015 + 0.03, 3.9 - 1.015 - 0.1]) {
      const r = withItems(hb(), bed(y));
      expect(isHeadboardOf(r.items[1]!, r.items[0]!)).toBe(true);
      expect(isBedHeadboardPair(r.items[0]!, r.items[1]!)).toBe(true);
      expect(roomProblems(r)).toEqual({ headboard: [], bed: [] });
      expect(checksFor(r).find((c) => c.id === "overlaps")).toMatchObject({ ok: true, message: "Nothing overlaps" });
    }
  });

  it("still counts a bed overlapping the headboard with its foot end, or barely covered by it", () => {
    const foot = withItems(hb(), bed(2.92, 0)); // back to the south: the foot runs into the headboard
    expect(codes(itemProblems(foot, foot.items[1]!))).toEqual(["overlap"]);
    expect(codes(itemProblems(foot, foot.items[0]!))).toEqual(["overlap"]);
    const narrow = withItems(hb([0.95, 3.95], [0.6, 0.1, 1.1]), bed(2.9)); // covers 6 cm of a 152 cm bed
    expect(isHeadboardOf(narrow.items[1]!, narrow.items[0]!)).toBe(false);
    expect(codes(itemProblems(narrow, narrow.items[1]!))).toEqual(["overlap"]);
  });

  it("other items overlapping a headboard still count", () => {
    const r = withItems(hb(), item("chair", [2, 3.85], [0.5, 0.5, 0.9], 0, { type: "chair" }));
    expect(itemProblems(r, r.items[0]!)).toMatchObject([{ code: "overlap", otherId: "chair" }]);
  });

  it("a headboard behind a bed doesn't need a walkway", () => {
    const r = withItems(hb(), bed(2.885));
    expect(walkway(r).unreachable).toEqual([]);
    expect(checksFor(r).find((c) => c.id === "reach")).toMatchObject({ ok: true });
  });
});
