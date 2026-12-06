import { describe, expect, it } from "vitest";
import { checksFor, findSpots, itemProblems, walkway } from "../src/index.js";
import { mItemToItem, mockupRoom, rng } from "./helpers.js";
import { mockup, ROOM, START, type MItem } from "./mockup-original.js";

const M = mockup(ROOM);
const sample = mockupRoom(ROOM, START);

const ours = (items: MItem[]) => {
  const r = mockupRoom(ROOM, items);
  return Object.fromEntries(r.items.map((it) => [it.id, itemProblems(r, it).map((p) => p.message).sort()]));
};
const theirs = (items: MItem[]) => Object.fromEntries(items.map((it) => [it.id, M.problems(it, items).map((p) => p.t).sort()]));

/** Random layout of the sample furniture, snapped to 5 cm and 90° like the mockup's editor. */
function shuffled(seed: number): MItem[] {
  const r = rng(seed);
  return START.map((it) => {
    const rot = [0, 90, 180, 270][Math.floor(r() * 4)]!;
    const f = rot % 180 ? { w: it.d, d: it.w } : { w: it.w, d: it.d };
    const snap = (v: number) => Math.round(v / 0.05) * 0.05;
    return { ...it, rot, x: snap(f.w / 2 - 0.1 + r() * (ROOM.W - f.w + 0.2)), y: snap(f.d / 2 - 0.1 + r() * (ROOM.D - f.d + 0.2)) };
  });
}

describe("golden: the mockup's sample room", () => {
  it("gives the same per-item problems as the mockup", () => {
    expect(ours(START)).toEqual(theirs(START));
  });

  it("gives the same room checks as the mockup", () => {
    const m = M.checksFor(START);
    const c = checksFor(sample);
    const byId = Object.fromEntries(c.map((x) => [x.id, x]));
    expect(c.some((x) => x.id === "boundary")).toBe(false);
    expect(byId.overlaps!.ok).toBe(!m[0]!.x);
    expect(byId.doors!.ok).toBe(!m[1]!.x);
    expect(byId.reach!.ok).toBe(!m[2]!.x);
    expect(byId.walkway!.ok).toBe(true);
    expect(byId.overlaps!.message).toBe("Nothing overlaps");
    expect(byId.doors!.message).toBe("Door opens fully");
    expect(byId.windows!.ok).toBe(true);
  });

  it("gives the same walkway result as the mockup", () => {
    const m = M.reach(START);
    const w = walkway(sample);
    expect(w.unreachable).toEqual(m.unreached.map((i) => i.id));
    expect(w.entryOk).toBe(m.startOk);
    expect(w.openArea).toBeCloseTo(m.open, 6);
  });

  it("finds spots for the mockup's standing desk like the mockup, and each spot passes the mockup's own checks", () => {
    const spec = { width: 1.2, depth: 0.6, height: 0.75 };
    const theirSpots = M.findSpots(spec.width, spec.depth, spec.height, START);
    const res = findSpots(sample, spec, { angleStepDeg: 90 });
    expect(theirSpots.length).toBeGreaterThan(0);
    expect(res.spots.length).toBeGreaterThan(0);
    expect(res.uncertain).toBeNull();
    for (const s of res.spots) {
      const rot = (((Math.round((s.angle * 180) / Math.PI / 90) * 90) % 360) + 360) % 360;
      const m: MItem = { id: "new", name: "New", kind: "desk", w: spec.width, d: spec.depth, h: spec.height, x: s.center[0], y: s.center[1], rot };
      expect(M.problems(m, [...START, m])).toEqual([]);
      expect(M.reach([...START, m]).unreached).toEqual([]);
    }
    // And the mockup's own spots are clean in the generalised checks.
    for (const t of theirSpots) {
      const r = mockupRoom(ROOM, [...START, { ...t, id: "new", name: "New" }]);
      const it = r.items.find((i) => i.id === "new")!;
      expect(itemProblems(r, it)).toEqual([]);
      expect(walkway(r).unreachable).toEqual([]);
    }
  });

  it("agrees with the mockup that a 5 m item fits nowhere", () => {
    expect(M.findSpots(5, 0.6, 0.75, START)).toEqual([]);
    const res = findSpots(sample, { width: 5, depth: 0.6, height: 0.75 });
    expect(res.spots).toEqual([]);
    expect(res.failed[0]!.check).toBe("room");
  });

  it("hand-checked: the bed moved onto the desk overlaps it and the chair", () => {
    const items = START.map((i) => (i.id === "bed" ? { ...i, x: 1.0, y: 1.015 } : i));
    const p = ours(items).bed!;
    expect(p).toEqual(theirs(items).bed);
    expect(p).toContain("overlaps the desk");
    expect(p).toContain("overlaps the desk chair");
  });

  it("hand-checked: the wardrobe in front of the door blocks it", () => {
    const items = START.map((i) => (i.id === "ward" ? { ...i, x: 0.9, y: 3.15 } : i));
    expect(ours(items).ward).toEqual(theirs(items).ward);
    expect(ours(items).ward).toContain("blocks the door from opening");
  });

  it("hand-checked: the bookshelf in front of the window covers it, a low desk does not", () => {
    const items = START.map((i) => (i.id === "shelf" ? { ...i, y: 1.6 } : i.id === "desk" ? { ...i, x: 0.35, y: 2.0, rot: 90 } : i));
    const o = ours(items);
    expect(o.shelf).toEqual(theirs(items).shelf);
    expect(o.shelf).toContain("covers part of the window");
    expect(o.desk).not.toContain("covers part of the window");
  });

  // Differs from the mockup on purpose: its window rule is a fixed "taller than 1.1 m"; ours is "taller than the sill
  // and than WINDOW_BLOCK_HEIGHT (1.0 m)". mockupRoom gives the window a 1.1 m sill, so the golden tests above agree;
  // with a lower sill an item between 1.0 and 1.1 m covers the window for us and not for the mockup.
  it("differs on purpose: with a 0.9 m sill a 1.05 m cabinet covers the window for us, not for the mockup", () => {
    const items = START.map((i) => (i.id === "shelf" ? { ...i, y: 1.6, h: 1.05 } : i));
    const r = mockupRoom(ROOM, items);
    r.windows[0] = { ...r.windows[0]!, base_z: 0.9 };
    const shelf = r.items.find((i) => i.id === "shelf")!;
    expect(itemProblems(r, shelf).map((p) => p.message)).toContain("covers part of the window");
    expect(theirs(items).shelf).not.toContain("covers part of the window");
  });

  it("hand-checked: an item pushed through the right wall", () => {
    const items = START.map((i) => (i.id === "ns" ? { ...i, x: 4.1 } : i));
    expect(ours(items).ns).toEqual(theirs(items).ns);
    expect(ours(items).ns).toContain("goes through a wall");
  });

  it("fuzz: 300 random layouts agree on overlaps and walls; door/window warnings are a subset of the mockup's square zones", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const items = shuffled(seed);
      const o = ours(items);
      const t = theirs(items);
      for (const it of items) {
        const core = (l: string[]) => l.filter((x) => x.startsWith("overlaps") || x === "goes through a wall");
        expect(core(o[it.id]!), `seed ${seed} ${it.id}`).toEqual(core(t[it.id]!));
        const extra = (l: string[]) => l.filter((x) => x.startsWith("blocks") || x.startsWith("covers"));
        for (const x of extra(o[it.id]!)) expect(t[it.id], `seed ${seed} ${it.id}`).toContain(x);
      }
    }
  });

  it("fuzz: walkway reachability matches the mockup whenever its single start cell is free", () => {
    let compared = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const items = shuffled(seed);
      const m = M.reach(items);
      if (!m.startOk) continue;
      // The mockup has no "out of the room" handling in reach; skip layouts with items through walls.
      if (Object.values(theirs(items)).some((l) => l.includes("goes through a wall"))) continue;
      compared++;
      const r = mockupRoom(ROOM, items);
      expect(walkway(r).unreachable.sort(), `seed ${seed}`).toEqual(m.unreached.map((i) => i.id).sort());
    }
    expect(compared).toBeGreaterThan(20);
  });

  it("converts mockup items (x/y/w/d/rot) to Room items (center/angle/size)", () => {
    const shelf = mItemToItem(START.find((i) => i.id === "shelf")!);
    expect(shelf.center).toEqual([0.25, 3.0]);
    expect(shelf.size).toEqual([0.8, 0.3, 1.8]);
    expect(shelf.angle).toBeCloseTo((3 * Math.PI) / 2);
    expect(shelf.type).toBe("bookshelf");
  });
});
