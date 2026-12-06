import { describe, expect, it } from "vitest";
import { checksFor, findSpots, footprint, itemProblems, rectsOverlap, walkway, WINDOW_ZONE_DEPTH } from "../src/index.js";
import { deg, door, item, rectRoom, room, wallsFrom, windowAt } from "./helpers.js";
import type { Item, Room, Vec2 } from "@roomfit/schema";

/** A furnished 4 × 4 m bedroom with ten items and a door on the bottom wall. */
function bedroom(): Room {
  return rectRoom(4, 4, {
    doors: [door("d1", "w1", [0.7, 0], 0.8)],
    windows: [windowAt("win1", "w2", [4, 2], 1.2)],
    items: [
      item("bed", [2.7, 3.0], [1.4, 2.0, 0.6], deg(180)),
      item("nightstand", [1.75, 3.8], [0.4, 0.4, 0.5]),
      item("nightstand2", [3.8, 1.8], [0.4, 0.4, 0.5]),
      item("dresser", [0.25, 2.2], [1.0, 0.5, 0.9], deg(-90)),
      item("lamp", [0.2, 3.8], [0.3, 0.3, 1.5]),
      item("chair", [1.4, 1.6], [0.5, 0.5, 0.9], deg(30)),
      item("plant", [3.8, 0.2], [0.3, 0.3, 1.0]),
      item("bin", [2.0, 0.15], [0.25, 0.25, 0.4]),
      item("ottoman", [2.6, 1.6], [0.5, 0.4, 0.4], deg(45)),
      item("basket", [0.2, 1.4], [0.3, 0.3, 0.3]),
    ],
  });
}

function asItem(s: { center: Vec2; angle: number; size: [number, number, number] }): Item {
  return item("new", s.center, s.size, s.angle);
}

describe("findSpots", () => {
  it("a 2.0 × 0.9 m desk fits in a reasonable room, against a wall, and every spot passes the live checks", () => {
    const r = rectRoom(4.5, 4, {
      doors: [door("d1", "w1", [0.7, 0], 0.8)],
      items: [item("bed", [3.6, 2.9], [1.6, 2.1, 0.6], deg(90)), item("dresser", [2.0, 3.75], [1.0, 0.5, 0.9], deg(180))],
    });
    const res = findSpots(r, { width: 2.0, depth: 0.9, height: 0.75 });
    expect(res.uncertain).toBeNull();
    expect(res.failed).toEqual([]);
    expect(res.spots.length).toBeGreaterThan(0);
    expect(res.spots.length).toBeLessThanOrEqual(8);
    expect(res.spots[0]!.wallIds.length).toBeGreaterThan(0);
    for (let i = 1; i < res.spots.length; i++) expect(res.spots[i - 1]!.score).toBeGreaterThanOrEqual(res.spots[i]!.score);
    for (const s of res.spots) {
      const it = asItem(s);
      expect(itemProblems(r, it, [...r.items, it])).toEqual([]);
      const w = walkway(r, { items: [...r.items, it] });
      expect(w.unreachable).toEqual([]);
    }
    // Deduped: no two spots on top of each other.
    for (let i = 0; i < res.spots.length; i++)
      for (let j = i + 1; j < res.spots.length; j++) expect(rectsOverlap(footprint(asItem(res.spots[i]!)), footprint(asItem(res.spots[j]!)))).toBe(false);
  });

  it("a desk against a wall faces into the room (its back to the wall)", () => {
    const r = rectRoom(3, 3, { doors: [door("d1", "w1", [0.6, 0], 0.8)] });
    const s = findSpots(r, { width: 1.2, depth: 0.6, height: 0.75 }).spots[0]!;
    const back: Vec2 = [Math.sin(s.angle), -Math.cos(s.angle)]; // local -y
    // Back edge is 0.3 m behind the centre, plus the 5 cm margin: 0.45 m back is through the wall.
    const p: Vec2 = [s.center[0] + back[0] * 0.45, s.center[1] + back[1] * 0.45];
    const out = p[0] < 0 || p[1] < 0 || p[0] > 3 || p[1] > 3;
    expect(out).toBe(true);
  });

  it("a 5 m item returns no spots and names the failing check", () => {
    const res = findSpots(bedroom(), { width: 5, depth: 0.6, height: 0.75 });
    expect(res.spots).toEqual([]);
    expect(res.failed[0]!.check).toBe("room");
    expect(res.failed[0]!.message).toMatch(/inside the walls/);
    expect(res.failed[0]!.count).toBeGreaterThan(0);
  });

  it("failure messages follow the user's units: no cm in feet and inches", () => {
    const ft = findSpots(bedroom(), { width: 5, depth: 0.6, height: 0.75 }, { units: "ft" });
    expect(ft.failed[0]!.message).toBe("No spot inside the walls is big enough for 16′ 5″ × 2′ 0″ with a 2″ gap");
    const cm = findSpots(bedroom(), { width: 5, depth: 0.6, height: 0.75 }, { units: "cm" });
    expect(cm.failed[0]!.message).toBe("No spot inside the walls is big enough for 500 cm × 60 cm with a 5 cm gap");
  });

  it("an item taller than the ceiling fails on the ceiling", () => {
    const res = findSpots(bedroom(), { width: 1, depth: 0.5, height: 2.8 });
    expect(res.spots).toEqual([]);
    expect(res.failed[0]!.check).toBe("ceiling");
  });

  it("never blocks the door swing, keeps 5 cm from items, and avoids the window when tall", () => {
    const r = bedroom();
    const res = findSpots(r, { width: 0.8, depth: 0.4, height: 1.8 });
    expect(res.spots.length).toBeGreaterThan(0);
    for (const s of res.spots) {
      const it = asItem(s);
      expect(itemProblems(r, it, [...r.items, it])).toEqual([]);
      for (const o of r.items) expect(rectsOverlap(footprint(it), footprint(o), 0.0499)).toBe(false);
      expect(s.wallIds.length).toBeGreaterThan(0); // tall items stand against a wall
    }
  });

  it("offers spots in front of a floor-length window for low items, never for tall ones", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [3, 0], 0.8)], windows: [windowAt("win1", "w4", [0, 2], 3.3, 0)] });
    const strip = { center: [WINDOW_ZONE_DEPTH / 2, 2] as Vec2, angle: 0, width: WINDOW_ZONE_DEPTH, depth: 3.3 };
    const inStrip = (s: { center: Vec2; angle: number }, size: [number, number]) =>
      rectsOverlap({ center: s.center, angle: s.angle, width: size[0], depth: size[1] }, strip, -0.01);
    const desk = findSpots(r, { width: 1.2, depth: 0.6, height: 0.75 }, { maxSpots: 400 });
    expect(desk.spots.some((s) => inStrip(s, [1.2, 0.6]))).toBe(true);
    const shelf = findSpots(r, { width: 0.8, depth: 0.3, height: 1.8 }, { maxSpots: 400 });
    expect(shelf.spots.length).toBeGreaterThan(0);
    expect(shelf.spots.some((s) => inStrip(s, [0.8, 0.3]))).toBe(false);
  });

  it("never offers spots in front of a full-length mirror, even for low items", () => {
    const mirror = { ...windowAt("m1", "w4", [0, 2], 1.0, 0.05), kind: "mirror" as const, height: 1.9 };
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [3, 0], 0.8)], windows: [mirror] });
    const strip = { center: [WINDOW_ZONE_DEPTH / 2, 2] as Vec2, angle: 0, width: WINDOW_ZONE_DEPTH, depth: 1.0 };
    const res = findSpots(r, { width: 0.5, depth: 0.5, height: 0.9 }, { maxSpots: 400 });
    expect(res.spots.length).toBeGreaterThan(0);
    for (const s of res.spots) expect(rectsOverlap({ center: s.center, angle: s.angle, width: 0.5, depth: 0.5 }, strip, -0.01)).toBe(false);
  });

  it("refuses spots that would cut off the walkway to another item", () => {
    // Narrow 2.2 m wide room: a cabinet at the far end; a 1.4 m wide table in the middle would wall it off.
    const r = rectRoom(2.2, 5, {
      doors: [door("d1", "w1", [1.1, 0], 0.8)],
      items: [item("cabinet", [1.1, 4.75], [1.0, 0.5, 0.9], deg(180))],
    });
    const res = findSpots(r, { width: 1.4, depth: 0.8, height: 0.75 });
    for (const s of res.spots) {
      const w = walkway(r, { items: [...r.items, asItem(s)] });
      expect(w.unreachable).toEqual([]);
    }
    // A 2.0 m table turned across the 2.2 m room would wall the cabinet off, so it is only offered lengthwise.
    const wide = findSpots(r, { width: 2.0, depth: 0.8, height: 0.75 }, { angleStepDeg: 90 });
    expect(wide.spots.length).toBeGreaterThan(0);
    for (const s of wide.spots) expect(Math.abs(Math.cos(s.angle))).toBeLessThan(0.1);
  });

  it("explains a full room: walkway or furniture", () => {
    const r = rectRoom(2, 2, {
      doors: [door("d1", "w1", [1, 0], 0.8)],
      items: [item("bed", [1, 1.4], [2, 1.2, 0.6])],
    });
    const res = findSpots(r, { width: 1.0, depth: 0.5, height: 0.75 });
    expect(res.spots).toEqual([]);
    expect(res.failed.length).toBeGreaterThan(0);
    expect(res.failed.map((f) => f.check)).toEqual(expect.arrayContaining(["items"]));
  });

  it("is uncertain when the walls don't close", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [0.7, 0], 0.8)] });
    r.walls[2] = { ...r.walls[2]!, b: [1, 4] };
    const res = findSpots(r, { width: 1, depth: 0.5, height: 0.75 });
    expect(res.uncertain).toMatch(/don't close/);
  });

  it("is uncertain for a self-intersecting outline", () => {
    const r = room(
      wallsFrom([
        [0, 0],
        [4, 4],
        [4, 0],
        [0, 4],
      ]),
      { doors: [door("d1", "w2", [4, 2], 0.8)] },
    );
    expect(findSpots(r, { width: 0.5, depth: 0.5, height: 0.5 }).uncertain).toMatch(/cross/);
  });

  it("is uncertain next to an approximate wall or an item whose size needs checking", () => {
    const r = rectRoom(3, 3, { doors: [door("d1", "w1", [0.6, 0], 0.8)] });
    r.walls = r.walls.map((w) => ({ ...w, approximate: true }));
    const res = findSpots(r, { width: 1, depth: 0.5, height: 0.75 });
    expect(res.spots.length).toBeGreaterThan(0);
    expect(res.uncertain).toMatch(/wall we couldn't measure/);
    expect(res.spots[0]!.uncertain).not.toBeNull();

    const r2 = rectRoom(2.2, 2.2, {
      doors: [door("d1", "w1", [0.6, 0], 0.8)],
      items: [item("box", [1.1, 1.3], [0.6, 0.6, 0.5], 0, { check: true })],
    });
    const res2 = findSpots(r2, { width: 0.4, depth: 0.4, height: 0.5 });
    expect(res2.uncertain).toMatch(/box, whose size needs checking/);
  });

  it("is uncertain when an unknown door swing affects a spot", () => {
    // Tiny room where the only free floor is right next to the door.
    const r = rectRoom(1.6, 1.6, { doors: [door("d1", "w1", [0.8, 0], 0.8, { swing: "unknown" })] });
    const res = findSpots(r, { width: 0.4, depth: 0.3, height: 0.5 });
    expect(res.uncertain).toMatch(/door/);
  });

  it("uses 15° steps: a long item fits diagonally in a room where straight placements fail", () => {
    // 2.6 × 2.6 room: a 3.0 m pole does not fit straight but does along the diagonal.
    const r = rectRoom(2.6, 2.6, { doors: [door("d1", "w1", [1.3, 0], 0.4, { swing: "out" })] });
    const res = findSpots(r, { width: 3.0, depth: 0.1, height: 0.1 }, { maxSpots: 2 });
    expect(res.spots.length).toBeGreaterThan(0);
    const a = ((res.spots[0]!.angle % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
    expect(Math.abs(a - Math.PI / 4)).toBeLessThan(deg(16));
  });

  it("can ignore furniture or one item being moved", () => {
    const r = rectRoom(2, 2, { doors: [door("d1", "w1", [1, 0], 0.8)], items: [item("bed", [1, 1.4], [2, 1.2, 0.6])] });
    expect(findSpots(r, { width: 1.0, depth: 0.5, height: 0.75 }, { ignoreItems: true }).spots.length).toBeGreaterThan(0);
    expect(findSpots(r, { width: 1.0, depth: 0.5, height: 0.75 }, { excludeItemIds: ["bed"] }).spots.length).toBeGreaterThan(0);
  });

  it("runs in under 500 ms for a 4 × 4 m room with 10 items", () => {
    const r = bedroom();
    findSpots(r, { width: 1.2, depth: 0.6, height: 0.75 }); // warm up
    const t0 = performance.now();
    const res = findSpots(r, { width: 1.2, depth: 0.6, height: 0.75 });
    const ms = performance.now() - t0;
    expect(res.spots.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(500);
  });
});

describe("walkway text follows the user's units", () => {
  it("a blocked way in names the walkway width in feet and inches or cm", () => {
    const r = rectRoom(4, 4, { doors: [door("d1", "w1", [0.7, 0], 0.8)], items: [item("chest", [0.7, 0.45], [1.6, 0.8, 0.8])] });
    const msg = (units: "ft" | "cm") => checksFor(r, { units }).find((c) => c.id === "walkway")!.message;
    expect(msg("ft")).toBe("No 1′ 8″ walkway from the door");
    expect(msg("cm")).toBe("No 50 cm walkway from the door");
  });
});
