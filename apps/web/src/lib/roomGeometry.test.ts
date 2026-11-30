import { describe, expect, it } from "vitest";
import type { Door, Wall } from "@roomfit/schema";
import { DOOR, doorParts, doorSwing, interiorNormal, itemBackDir, itemCorners, wallEndExtensions, wallOutline, wallPieces } from "./roomGeometry";

const wall = (a: [number, number], b: [number, number]): Wall => ({ id: "w", a, b, height: 2.5, approximate: false, seen: true, open: false, origin: "scan" });
const square = [wall([0, 0], [4, 0]), wall([4, 0], [4, 4]), wall([4, 4], [0, 4]), wall([0, 4], [0, 0])];

describe("room geometry conventions", () => {
  it("an item's back is its local −y side (south at angle 0, north at angle π)", () => {
    const back0 = itemBackDir(0);
    expect(back0[0]).toBeCloseTo(0);
    expect(back0[1]).toBeCloseTo(-1);
    const backPi = itemBackDir(Math.PI);
    expect(backPi[1]).toBeCloseTo(1);
    const backHalf = itemBackDir(Math.PI / 2);
    expect(backHalf[0]).toBeCloseTo(1); // against an east wall
  });

  it("item corners rotate counter-clockwise", () => {
    const [bl] = itemCorners({ center: [0, 0], angle: Math.PI / 2, size: [2, 1, 1] });
    // back-left (-1, -0.5) turned 90° CCW → (0.5, -1)
    expect(bl![0]).toBeCloseTo(0.5);
    expect(bl![1]).toBeCloseTo(-1);
  });

  it("interior normals point into the room", () => {
    const outline = wallOutline(square);
    const south = interiorNormal(square[0]!, outline);
    expect(south[0]).toBeCloseTo(0);
    expect(south[1]).toBeCloseTo(1);
    const north = interiorNormal(square[2]!, outline);
    expect(north[1]).toBeCloseTo(-1);
  });
});

describe("wallPieces", () => {
  it("leaves a full wall when there are no openings", () => {
    expect(wallPieces(square[0]!, [])).toEqual([{ s0: 0, s1: 4, z0: 0, z1: 2.5 }]);
  });

  it("cuts a door (lintel above) and a window (sill below, header above)", () => {
    const pieces = wallPieces(square[0]!, [
      { span: [1, 2], z0: 0, z1: 2 },
      { span: [2.5, 3.5], z0: 0.9, z1: 2.1 },
    ]);
    expect(pieces).toEqual([
      { s0: 0, s1: 1, z0: 0, z1: 2.5 },
      { s0: 1, s1: 2, z0: 2, z1: 2.5 },
      { s0: 2, s1: 2.5, z0: 0, z1: 2.5 },
      { s0: 2.5, s1: 3.5, z0: 0, z1: 0.9 },
      { s0: 2.5, s1: 3.5, z0: 2.1, z1: 2.5 },
      { s0: 3.5, s1: 4, z0: 0, z1: 2.5 },
    ]);
  });
});

describe("doorSwing", () => {
  const door: Door = { id: "d", wall_id: "w", center: [1, 0], width: 0.8, height: 2, base_z: 0, hinge: "left", swing: "in", origin: "scan" };
  const outline = wallOutline(square);

  it("swings into the room from the left jamb (seen from inside)", () => {
    const sw = doorSwing(door, square[0]!, outline);
    // Standing inside facing the south wall (−y), your left hand points to +x.
    expect(sw.hinge[0]).toBeCloseTo(1.4);
    expect(sw.openEnd[1]).toBeCloseTo(0.8);
    expect(sw.unknown).toBe(false);
  });

  it("marks unknown hinge or swing as unknown", () => {
    expect(doorSwing({ ...door, swing: "unknown" }, square[0]!, outline).unknown).toBe(true);
  });
});

describe("wallEndExtensions", () => {
  const T = 0.1;
  const chain = (pts: [number, number][]): Wall[] => pts.map((p, i) => ({ ...wall(p, pts[(i + 1) % pts.length]!), id: `w${i}` }));
  /** Is floor point p inside wall w's solid body (outside its line, thickness T), extended by [e0, e1]? */
  const inBody = (w: Wall, outline: [number, number][], ext: [number, number], p: [number, number]) => {
    const L = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
    const u = [(w.b[0] - w.a[0]) / L, (w.b[1] - w.a[1]) / L];
    const n = interiorNormal(w, outline);
    const d = [p[0] - w.a[0], p[1] - w.a[1]];
    const s = d[0]! * u[0]! + d[1]! * u[1]!;
    const o = d[0]! * n[0] + d[1]! * n[1];
    return s >= -ext[0] - 1e-9 && s <= L + ext[1] + 1e-9 && o <= 1e-9 && o >= -T - 1e-9;
  };

  it("extends both walls by the thickness at a square corner, so the outer corner is filled", () => {
    const outline = wallOutline(square);
    const all = square.map((w, i) => ({ ...w, id: `s${i}` }));
    for (const w of all) expect(wallEndExtensions(w, all, outline, T)).toEqual([T, T].map((x) => expect.closeTo(x)) as unknown as [number, number]);
    // Outer corner square at (4, 0): the old half-size posts left (4.07, −0.07) empty.
    const ext = wallEndExtensions(all[0]!, all, outline, T);
    expect(inBody(all[0]!, outline, ext, [4.07, -0.07])).toBe(true);
    expect(inBody(all[0]!, outline, [T / 2, T / 2], [4.07, -0.07])).toBe(false);
  });

  it("handles a 12 cm jog: convex corners extend, reflex corners don't poke into the room", () => {
    // West wall with a 12 cm deep, 33 cm tall bump into the room (like a pillar), as in a real scan.
    const pts: [number, number][] = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 1.4], [0.12, 1.4], [0.12, 1.07], [0, 1.07]];
    const walls = chain(pts);
    const outline = wallOutline(walls);
    const ext = walls.map((w) => wallEndExtensions(w, walls, outline, T));
    // (0,1.4) and (0,1.07) are convex corners of the room; (0.12,1.4) and (0.12,1.07) are reflex.
    expect(ext[3]![1]).toBeCloseTo(T); // west upper wall, end at (0,1.4)
    expect(ext[4]![0]).toBeCloseTo(T); // jog top, start at (0,1.4)
    expect(ext[4]![1]).toBe(0); // jog top, end at reflex (0.12,1.4)
    expect(ext[5]![0]).toBe(0);
    expect(ext[5]![1]).toBe(0);
    expect(ext[6]![0]).toBe(0);
    // No extended body reaches into the room interior.
    const inside: [number, number][] = [[0.2, 1.3], [0.2, 1.45], [0.2, 1.02], [0.06, 1.45], [0.06, 1.02]];
    walls.forEach((w, i) => {
      for (const p of inside) expect(inBody(w, outline, ext[i]!, p)).toBe(false);
    });
  });

  it("does not extend straight continuations or ends with no neighbour", () => {
    const walls = chain([[0, 0], [2, 0], [4, 0], [4, 4], [0, 4]]);
    const outline = wallOutline(walls);
    expect(wallEndExtensions(walls[0]!, walls, outline, T)[1]).toBe(0);
    const lone = { ...wall([10, 10], [12, 10]), id: "lone" };
    expect(wallEndExtensions(lone, [...walls, lone], outline, T)).toEqual([0, 0]);
  });

  it("uses the mitre length at oblique corners, capped for very sharp ones", () => {
    const walls = chain([[0, 0], [4, 0], [3, 2], [0, 2]]);
    const outline = wallOutline(walls);
    const [, e1] = wallEndExtensions(walls[0]!, walls, outline, T);
    const turn = Math.acos(((3 - 4) * 1 + 0) / Math.hypot(1, 2)); // angle between (1,0) and (−1,2)/√5
    expect(e1).toBeCloseTo(Math.min(2 * T, T * Math.tan(turn / 2)));
  });
});

describe("doorParts", () => {
  const T = 0.1;
  const outline = wallOutline(square);
  // South wall (0,0)→(4,0), interior normal +y; opening spans x 0.6..1.4.
  const south = square[0]!;
  const door: Door = { id: "d", wall_id: "w", center: [1, 0], width: 0.8, height: 2, base_z: 0, hinge: "left", swing: "in", origin: "scan" };
  const inset = DOOR.jamb + DOOR.gap;
  const into = (p: readonly [number, number]) => p[1]; // signed offset along the interior normal (+y)

  it.each([
    ["left", "in", 1.4 - inset, 1],
    ["right", "in", 0.6 + inset, 1],
    ["left", "out", 1.4 - inset, -1],
    ["right", "out", 0.6 + inset, -1],
    ["unknown", "in", 1.4 - inset, 1],
    ["left", "unknown", 1.4 - inset, 1],
    ["unknown", "unknown", 1.4 - inset, 1],
  ] as const)("hinge %s, swing %s: hangs on the right jamb and opens to the right side", (hinge, swing, pivotX, sideSign) => {
    const d = { ...door, hinge, swing };
    const p = doorParts(d, south, outline, T);
    expect(p.leaf.pivot[0]).toBeCloseTo(pivotX);
    expect(p.side[1]).toBeCloseTo(sideSign);
    expect(p.hingeSide).toBe(hinge === "right" ? "right" : "left");
    // Same hinge jamb as the 2D plan.
    expect(Math.abs(doorSwing(d, south, outline).hinge[0] - pivotX)).toBeCloseTo(inset);
    // Pivot on the face of the wall the leaf swings toward.
    expect(into(p.leaf.pivot)).toBeCloseTo(sideSign > 0 ? 0 : -T);
    // Free edge goes toward the far jamb and out past that face, at the open angle.
    const tip = p.leaf.corners[1]!;
    expect(Math.sign(tip[0] - pivotX)).toBe(pivotX > 1 ? -1 : 1);
    const reach = sideSign > 0 ? into(tip) : -T - into(tip);
    expect(reach).toBeCloseTo(p.leaf.width * Math.sin(DOOR.openAngle));
    // Every leaf corner stays on the swing side of the wall body, or inside the opening.
    for (const c of p.leaf.corners) {
      const y = into(c);
      if (sideSign > 0) expect(y).toBeGreaterThan(-T - 1e-9);
      else expect(y).toBeLessThan(1e-9);
      if (y < -1e-9 && y > -T + 1e-9) {
        expect(c[0]).toBeGreaterThanOrEqual(0.6 + DOOR.jamb);
        expect(c[0]).toBeLessThanOrEqual(1.4 - DOOR.jamb);
      }
    }
  });

  it.each([
    ["left", "in"],
    ["right", "in"],
    ["left", "out"],
    ["right", "out"],
    ["unknown", "unknown"],
  ] as const)("closed (hinge %s, swing %s): the leaf lies in the wall plane, inside the frame", (hinge, swing) => {
    const d = { ...door, hinge, swing };
    const p = doorParts(d, south, outline, T, 0);
    for (const c of p.leaf.corners) {
      expect(c[1]).toBeGreaterThanOrEqual(-T - 1e-9);
      expect(c[1]).toBeLessThanOrEqual(1e-9);
      expect(c[0]).toBeGreaterThanOrEqual(0.6 + DOOR.jamb - 1e-9);
      expect(c[0]).toBeLessThanOrEqual(1.4 - DOOR.jamb + 1e-9);
    }
    // Leaf runs along the wall, and the open pose is the closed one turned by openSign·φ.
    expect(Math.abs(Math.sin(p.leaf.angle))).toBeCloseTo(0);
    expect(Math.cos(p.leaf.closedAngle)).toBeCloseTo(Math.cos(p.leaf.angle));
    const open = doorParts(d, south, outline, T);
    const turned = open.leaf.closedAngle + open.leaf.openSign * DOOR.openAngle;
    expect(Math.cos(turned)).toBeCloseTo(Math.cos(open.leaf.angle));
    expect(Math.sin(turned)).toBeCloseTo(Math.sin(open.leaf.angle));
    expect(open.leaf.depthSign).toBe(p.leaf.depthSign);
  });

  it("sizes the frame and leaf to the opening and wall thickness", () => {
    const p = doorParts(door, south, outline, T);
    const byKey = Object.fromEntries(p.frame.map((b) => [b.key, b]));
    expect(byKey["jamb-0"]!.depth).toBeCloseTo(T);
    expect(byKey["jamb-0"]!.z1 - byKey["jamb-0"]!.z0).toBeCloseTo(2);
    expect(byKey["jamb-0"]!.center[0]).toBeCloseTo(0.6 + DOOR.jamb / 2);
    expect(byKey["jamb-1"]!.center[0]).toBeCloseTo(1.4 - DOOR.jamb / 2);
    expect(byKey["jamb-0"]!.center[1]).toBeCloseTo(-T / 2);
    expect(byKey["head"]!.length).toBeCloseTo(0.8 - 2 * DOOR.jamb);
    expect(byKey["head"]!.z1).toBeCloseTo(2);
    // Casings stand proud of both wall faces.
    expect(byKey["casing-in-0"]!.center[1]).toBeGreaterThan(0);
    expect(byKey["casing-out-0"]!.center[1]).toBeLessThan(-T);
    expect(p.leaf.width).toBeCloseTo(0.8 - 2 * inset);
    expect(p.leaf.height).toBeCloseTo(2 - DOOR.jamb - DOOR.gap - DOOR.floorGap);
    expect(p.leaf.thickness).toBeCloseTo(DOOR.leafThickness);
    const leafLen = Math.hypot(p.leaf.corners[1]![0] - p.leaf.pivot[0], p.leaf.corners[1]![1] - p.leaf.pivot[1]);
    expect(leafLen).toBeCloseTo(p.leaf.width);
  });

  it("keeps the frame inside the wall height and works on walls running the other way", () => {
    const north = square[2]!; // (4,4)→(0,4), interior normal −y
    const d: Door = { ...door, center: [2, 4], height: 2.48, hinge: "right", swing: "in" };
    const p = doorParts(d, north, outline, T);
    for (const b of p.frame) expect(b.z1).toBeLessThanOrEqual(north.height + 1e-9);
    // Facing north from inside, the right hand points to +x: hinge at x = 2.4.
    expect(p.leaf.pivot[0]).toBeCloseTo(2.4 - inset);
    expect(p.leaf.corners[1]![1]).toBeLessThan(4);
    // depthSign puts the slab on the thickness side of the leaf line.
    const dir: [number, number] = [Math.cos(p.leaf.angle), Math.sin(p.leaf.angle)];
    const thick = [p.leaf.corners[3]![0] - p.leaf.pivot[0], p.leaf.corners[3]![1] - p.leaf.pivot[1]];
    expect(Math.sign(thick[0]! * dir[1] - thick[1]! * dir[0])).toBe(p.leaf.depthSign);
  });
});
