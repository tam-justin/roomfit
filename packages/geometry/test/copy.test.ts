import { describe, expect, it } from "vitest";
import { COPY_OFFSET, copyCenter, freeCenter, itemProblems } from "../src/index.js";
import { door, item, rectRoom, room, windowAt } from "./helpers.js";

const d = COPY_OFFSET;
const near = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]!) < 1e-9);
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!);

describe("copyCenter: where Duplicate puts the copy", () => {
  it.each([
    ["the middle of the room", [2, 2]],
    ["the bottom-right corner", [3.5, 0.3]],
    ["the bottom wall", [2, 0.3]],
    ["the right wall", [3.5, 2]],
  ] as const)("from %s, puts the copy right beside the original with no problems", (_, center) => {
    const dresser = item("dresser-1", [...center], [0.9, 0.45, 0.8]);
    const r = rectRoom(4, 4, { items: [dresser] });
    const c = copyCenter(r, dresser);
    const copy = { ...dresser, id: "dresser-2", center: c };
    expect(itemProblems({ ...r, items: [dresser, copy] }, copy)).toEqual([]);
    // Touching distance plus one 10 cm grid step at most.
    expect(dist(c, center)).toBeLessThanOrEqual(0.45 + 0.1 + 1e-9);
  });

  it("steps around other furniture", () => {
    const desk = item("desk-1", [2, 2], [1.2, 0.6, 0.75]);
    const ring = [item("a-1", [2, 2.7], [1.4, 0.6, 1]), item("b-1", [2, 1.3], [1.4, 0.6, 1])];
    const r = rectRoom(4, 4, { items: [desk, ...ring] });
    const copy = { ...desk, id: "desk-2", center: copyCenter(r, desk) };
    expect(itemProblems({ ...r, items: [desk, ...ring, copy] }, copy)).toEqual([]);
  });

  it("in a room too full for a clear spot, still keeps the copy inside the walls", () => {
    // A dresser against the right wall, the rest of the floor taken: +x would go through the wall, so −x.
    const dresser = item("dresser-1", [3.5, 2], [0.9, 0.45, 0.8]);
    const fillers = [item("a-1", [2, 0.85], [4, 1.7, 1]), item("b-1", [2, 3.15], [4, 1.7, 1]), item("c-1", [1.3, 2], [2.6, 0.6, 1])];
    const r = rectRoom(4, 4, { items: [dresser, ...fillers] });
    expect(freeCenter(r, { ...dresser, id: "dresser-2" })).toBeNull();
    const c = copyCenter(r, dresser);
    expect(c[0]).toBeLessThan(dresser.center[0]);
    const copy = { ...dresser, id: "dresser-2", center: c };
    expect(itemProblems({ ...r, items: [dresser, ...fillers, copy] }, copy).filter((p) => p.code === "outside_room")).toEqual([]);
  });

  it("falls back to the usual offset when nothing fits, or the room has no outline", () => {
    const big = item("w-1", [1, 1], [1.9, 1.9, 2]);
    expect(near(copyCenter(rectRoom(2, 2, { items: [big] }), big), [1 + d, 1 - d])).toBe(true);
    const loose = item("x-1", [0, 0], [1, 1, 1]);
    expect(near(copyCenter(room([], { items: [loose] }), loose), [d, -d])).toBe(true);
  });
});

describe("freeCenter: the clear spot nearest a point", () => {
  it("keeps the point when it is already clear", () => {
    const chair = item("chair-1", [2, 2], [0.5, 0.5, 1]);
    expect(freeCenter(rectRoom(4, 4), chair)).toEqual([2, 2]);
  });

  it("moves off an item sitting on the point", () => {
    const table = item("table-1", [2, 2], [1, 1, 0.75]);
    const chair = item("chair-1", [2, 2], [0.5, 0.5, 1]);
    const r = rectRoom(4, 4, { items: [table] });
    const c = freeCenter(r, chair)!;
    expect(itemProblems(r, { ...chair, center: c })).toEqual([]);
    expect(dist(c, [2, 2])).toBeLessThanOrEqual(0.75 + 0.1 + 1e-9);
  });

  it("keeps out of a door's swing", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [2, 0], 0.9)] });
    const chair = item("chair-1", [2, 0.3], [0.5, 0.5, 1]);
    const c = freeCenter(r, chair)!;
    expect(itemProblems(r, { ...chair, center: c }).filter((p) => p.code === "blocks_door")).toEqual([]);
  });

  it("ignores problems that don't depend on the spot (taller than the ceiling)", () => {
    const wardrobe = item("wardrobe-1", [2, 2], [1, 0.6, 2.6]);
    const r = rectRoom(4, 4, { items: [wardrobe] });
    const c = copyCenter(r, wardrobe);
    const copy = { ...wardrobe, id: "wardrobe-2", center: c };
    expect(itemProblems({ ...r, items: [wardrobe, copy] }, copy).map((p) => p.code)).toEqual(["too_tall"]);
  });

  it("takes a spot that only may block a door whose swing is unknown when nothing else is free", () => {
    // A 1 m square room whose unknown door (both hinges, swinging in) sweeps nearly all of it.
    const r = rectRoom(1, 1, { doors: [door("d1", "w1", [0.5, 0], 0.9, { hinge: "unknown", swing: "unknown" })] });
    const chair = item("chair-1", [0.5, 0.5], [0.4, 0.4, 1]);
    const c = freeCenter(r, chair);
    expect(c).not.toBeNull();
    const problems = itemProblems(r, { ...chair, center: c! });
    expect(problems.some((p) => p.code === "blocks_door" && p.uncertain)).toBe(true);
    expect(problems.every((p) => p.level === "warn")).toBe(true);
  });

  it("stays beside the original under a window rather than crossing the room for a spot with no warning", () => {
    // A tall bookshelf under a 3 m window on the bottom wall: every spot beside it also covers the window.
    const r = rectRoom(6, 4, { windows: [windowAt("win1", "w1", [3, 0], 3, 0.9)] });
    const shelf = item("shelf-1", [3, 0.2], [0.8, 0.3, 1.8]);
    const room = { ...r, items: [shelf] };
    const c = copyCenter(room, shelf);
    const copy = { ...shelf, id: "shelf-2", center: c };
    expect(itemProblems({ ...room, items: [shelf, copy] }, copy).every((p) => p.level === "warn")).toBe(true);
    expect(dist(c, shelf.center)).toBeLessThanOrEqual(0.8 + 0.1 + 1e-9);
  });

  it("is null when nothing fits or there is no outline", () => {
    expect(freeCenter(rectRoom(1, 1), item("w-1", [0.5, 0.5], [2, 2, 1]))).toBeNull();
    expect(freeCenter(room([]), item("x-1", [0, 0], [1, 1, 1]))).toBeNull();
  });
});
