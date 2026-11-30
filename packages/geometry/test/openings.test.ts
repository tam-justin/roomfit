import { describe, expect, it } from "vitest";
import type { Door, Room, Window } from "@roomfit/schema";
import {
  addOpening,
  alongWall,
  clampOpening,
  convertOpening,
  findOpening,
  moveOpeningAlongWall,
  removeOpening,
  resizeOpening,
  roomContext,
  setDoorSwing,
  uniqueOpeningId,
} from "../src/index.js";
import { door, rectRoom, windowAt } from "./helpers.js";

// 4 × 3 room: w1 (0,0)→(4,0), w2 (4,0)→(4,3), w3 (4,3)→(0,3), w4 (0,3)→(0,0).
function base(): Room {
  return rectRoom(4, 3, {
    doors: [door("d0", "w1", [1, 0], 0.8)],
    windows: [windowAt("win0", "w1", [3, 0], 1.0), windowAt("win1", "w2", [4, 1.5], 1.0)],
  });
}
const wall = (r: Room, id: string) => r.walls.find((w) => w.id === id)!;
const doorOf = (r: Room, id: string) => r.doors.find((d) => d.id === id)!;
const winOf = (r: Room, id: string) => r.windows.find((w) => w.id === id)!;
const span = (r: Room, o: Door | Window) => {
  const s = alongWall(wall(r, o.wall_id!), o.center);
  return [s - o.width / 2, s + o.width / 2];
};

describe("openings", () => {
  it("findOpening tells doors, windows and mirrors apart", () => {
    const r = base();
    expect(findOpening(r, "d0")?.kind).toBe("door");
    expect(findOpening(r, "win1")?.kind).toBe("window");
    expect(findOpening(r, "nope")).toBeNull();
  });

  it("moveOpeningAlongWall stays within the wall ends and marks the door as the user's", () => {
    const r0 = base();
    const r = moveOpeningAlongWall(r0, "d0", -5);
    expect(doorOf(r, "d0").center).toEqual([0.4, 0]);
    expect(doorOf(r, "d0").origin).toBe("user");
    // Input unchanged.
    expect(doorOf(r0, "d0").center).toEqual([1, 0]);
    const r2 = moveOpeningAlongWall(base(), "win1", 99);
    expect(winOf(r2, "win1").center).toEqual([4, 2.5]);
  });

  it("moveOpeningAlongWall never overlaps another opening on the same wall", () => {
    // Window win0 covers 2.5–3.5 on w1; asking for 2.8 puts the door just before it.
    const r = moveOpeningAlongWall(base(), "d0", 2.8);
    const [, d1] = span(r, doorOf(r, "d0"));
    expect(d1).toBeLessThanOrEqual(2.5 + 1e-9);
    expect(doorOf(r, "d0").center[0]).toBeCloseTo(2.1);
    // After the window only 50 cm are free, so asking for 3.8 still lands before the window.
    expect(doorOf(moveOpeningAlongWall(base(), "d0", 3.8), "d0").center[0]).toBeCloseTo(2.1);
    // win1 alone on w2 goes where asked.
    expect(winOf(moveOpeningAlongWall(base(), "win1", 0.9), "win1").center).toEqual([4, 0.9]);
  });

  it("clampOpening rejects with a reason when nothing fits", () => {
    const r = base();
    expect(() => clampOpening(r, "w1", 1, 5)).toThrow(/wider than its wall/);
    expect(() => clampOpening(r, "w1", 1, 0.1)).toThrow(/at least 30 cm/);
    // w1 is 4 m; d0 takes 0.6–1.4, win0 2.5–3.5: no 1.2 m stretch is free.
    expect(() => clampOpening(r, "w1", 2, 1.2, "nothing")).toThrow(/overlap another opening/);
    expect(() => resizeOpening(r, "d0", { width: 2.6 })).toThrow(/overlap another opening/);
  });

  it("resizeOpening clamps the position and keeps the top under the ceiling", () => {
    const r = resizeOpening(base(), "d0", { width: 1.4 });
    const [a, b] = span(r, doorOf(r, "d0"));
    expect(a).toBeGreaterThanOrEqual(-1e-9);
    expect(b).toBeLessThanOrEqual(2.5 + 1e-9);
    const r2 = resizeOpening(base(), "win1", { base_z: 1.0, height: 3 });
    expect(winOf(r2, "win1").base_z).toBe(1.0);
    expect(winOf(r2, "win1").height).toBeCloseTo(1.5); // ceiling 2.5
  });

  it("removeOpening drops it, and the door's swing zone goes with it", () => {
    const r = removeOpening(base(), "d0");
    expect(r.doors).toHaveLength(0);
    expect(roomContext(r).doorZones).toHaveLength(0);
    expect(() => removeOpening(r, "d0")).toThrow();
  });

  it("convertOpening door → window keeps a real sill, else uses 90 cm, with a new unique win id", () => {
    const r0 = base();
    r0.doors[0] = { ...r0.doors[0]!, base_z: 0.51, height: 1.4 };
    const { room: r, id } = convertOpening(r0, "d0", "window");
    expect(id).toBe("win2");
    expect(r.doors).toHaveLength(0);
    const w = winOf(r, id);
    expect(w).toMatchObject({ kind: "window", wall_id: "w1", center: [1, 0], width: 0.8, base_z: 0.51, height: 1.4, origin: "user" });

    const { room: r2, id: id2 } = convertOpening(base(), "d0", "window");
    expect(winOf(r2, id2).base_z).toBe(0.9);
    // 2.03 m tall door → window under a 2.5 m ceiling: top clamped to the ceiling.
    expect(winOf(r2, id2).height).toBeCloseTo(1.6);
    expect(roomContext(r2).windowZones.find((z) => z.windowId === id2)?.baseZ).toBe(0.9);
  });

  it("convertOpening window → door puts it on the floor with unknown hinge and swing", () => {
    const { room: r, id } = convertOpening(base(), "win1", "door");
    expect(id).toBe("d1");
    expect(doorOf(r, id)).toMatchObject({ wall_id: "w2", center: [4, 1.5], width: 1.0, base_z: 0, height: 2.03, hinge: "unknown", swing: "unknown" });
    const tall = base();
    tall.windows[1] = { ...tall.windows[1]!, height: 2.1, base_z: 0.1 };
    expect(doorOf(convertOpening(tall, "win1", "door").room, "d1").height).toBe(2.1);
  });

  it("convertOpening window ↔ mirror keeps the id", () => {
    const { room: r, id } = convertOpening(base(), "win1", "mirror");
    expect(id).toBe("win1");
    expect(winOf(r, "win1").kind).toBe("mirror");
  });

  it("setDoorSwing changes the swing zone", () => {
    const r = setDoorSwing(base(), "d0", { swing: "out" });
    expect(roomContext(r).doorZones[0]!.shapes).toHaveLength(0);
    const r2 = setDoorSwing(base(), "d0", { hinge: "right" });
    expect(doorOf(r2, "d0").hinge).toBe("right");
    expect(() => setDoorSwing(base(), "win0", { hinge: "left" })).toThrow();
  });

  it("setDoorSwing marks a doorway with no door, and back (no `open` field left behind)", () => {
    const r = setDoorSwing(base(), "d0", { open: true });
    expect(doorOf(r, "d0").open).toBe(true);
    expect(roomContext(r).doorZones[0]!.shapes).toHaveLength(0);
    const back = setDoorSwing(r, "d0", { open: false });
    expect("open" in doorOf(back, "d0")).toBe(false);
    expect(roomContext(back).doorZones[0]!.shapes.length).toBeGreaterThan(0);
  });

  it("addOpening places a default door in the middle, or in the largest free stretch", () => {
    const { room: r, id } = addOpening(base(), "w3", "door");
    expect(doorOf(r, id)).toMatchObject({ wall_id: "w3", center: [2, 3], width: 0.8, base_z: 0, origin: "user" });
    // w1's middle (2) is between d0 (0.6–1.4) and win0 (2.5–3.5): the free stretch 1.4–2.5 fits 1.0 m.
    const { room: r2, id: id2 } = addOpening(base(), "w1", "window");
    const w = winOf(r2, id2);
    expect(w).toMatchObject({ width: 1.0, base_z: 0.9, height: 1.2 });
    const [a, b] = span(r2, w);
    expect(a).toBeGreaterThanOrEqual(1.4 - 1e-9);
    expect(b).toBeLessThanOrEqual(2.5 + 1e-9);
  });

  it("addOpening narrows to the free stretch, then refuses", () => {
    // w1's free stretches: 0–0.6, 1.4–2.5, 3.5–4.
    const first = addOpening(base(), "w1", "window"); // middle: 1.5–2.5
    const second = addOpening(first.room, "w1", "door"); // widest left is 0–0.6
    expect(doorOf(second.room, second.id)).toMatchObject({ width: 0.6, center: [0.3, 0] });
    const third = addOpening(second.room, "w1", "door"); // 3.5–4
    expect(doorOf(third.room, third.id).width).toBeCloseTo(0.5);
    // Only 1.4–1.5 is left.
    expect(() => addOpening(third.room, "w1", "door")).toThrow(/no free stretch/);
    const ids = [...third.room.doors, ...third.room.windows].map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uniqueOpeningId skips every id in the room", () => {
    expect(uniqueOpeningId(base(), "door")).toBe("d1");
    expect(uniqueOpeningId(base(), "window")).toBe("win2");
    const r = base();
    r.walls[0] = { ...r.walls[0]!, id: "d1" };
    expect(uniqueOpeningId(r, "door")).toBe("d2");
  });
});
