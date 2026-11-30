import { describe, expect, it } from "vitest";
import { convertScanResult, labelToType, MAX_ITEMS, Room, sizeSourceFromNote, type Room as RoomT } from "../src/index.js";
import { FIXTURE_NAMES, loadFixture } from "../src/fixtures.js";

type Raw = { layout: Record<string, any>; [k: string]: any };
const raw = (name: Parameters<typeof loadFixture>[0]) => loadFixture(name) as Raw;

function ok(input: unknown): { room: RoomT; status: string; warnings: string[] } {
  const r = convertScanResult(input);
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r;
}

describe("every fixture", () => {
  it.each(FIXTURE_NAMES.filter((n) => n !== "broken-two-walls"))("%s converts to a valid Room", (name) => {
    const { room } = ok(loadFixture(name));
    expect(Room.parse(room)).toEqual(room);
    for (const list of [room.walls, room.doors, room.windows, room.items]) {
      for (const x of list) expect(x.origin).toBe("scan");
    }
  });
});

describe("rect-bedroom", () => {
  const { room, status, warnings } = ok(loadFixture("rect-bedroom"));

  it("is ready with no review reasons", () => {
    expect(status).toBe("ready");
    expect(room.review).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("maps walls to w0.. and drops Z", () => {
    expect(room.walls.map((w) => w.id)).toEqual(["w0", "w1", "w2", "w3"]);
    expect(room.walls[1]).toMatchObject({ a: [3.6, 0], b: [3.6, 3.2], height: 2.44, open: false, seen: true, approximate: false });
    expect(room.walls[3]!.approximate).toBe(true);
  });

  it("takes ceiling and scale label from the scan", () => {
    expect(room.scale).toEqual({ ceiling_m: 2.46 });
    expect(room.schema_version).toBe(1);
    expect(room.units).toBe("m");
  });

  it("maps openings with base_z above the floor and new wall IDs", () => {
    expect(room.doors).toEqual([
      { id: "d0", wall_id: "w3", center: [0, 0.6], width: 0.8, height: 2, base_z: 0, hinge: "unknown", swing: "unknown", origin: "scan" },
    ]);
    expect(room.windows).toHaveLength(1);
    expect(room.windows[0]).toMatchObject({ id: "win0", wall_id: "w1", kind: "window", center: [3.6, 1.8], width: 1, height: 1.2 });
    expect(room.windows[0]!.base_z).toBeCloseTo(0.8, 6);
  });

  it("keeps the scan review's open-doorway verdict (a doorway with no door)", () => {
    const input = raw("rect-bedroom");
    input.layout.doors = input.layout.doors.map((d: object) => ({ ...d, open: true }));
    const { room: r } = ok(input);
    expect(r.doors[0]).toMatchObject({ id: "d0", open: true, hinge: "unknown", swing: "unknown" });
    expect(Room.parse(r)).toEqual(r);
    expect("open" in room.doors[0]!).toBe(false);
  });

  it("maps items: ids, types, names, sizes, provenance and rules", () => {
    expect(room.items.map((i) => [i.id, i.type, i.name])).toEqual([
      ["i0", "bed", "Bed"],
      ["i1", "nightstand", "Nightstand 1"],
      ["i2", "nightstand", "Nightstand 2"],
      ["i3", "desk", "Desk"],
      ["i4", "chair", "Desk chair"],
    ]);
    const bed = room.items[0]!;
    // Against W2 (north): back (local −y) toward +y means angle π.
    expect(bed).toMatchObject({ center: [1.8, 2.165], angle: Math.PI, size: [1.52, 2.03, 0.6], size_source: "standard", size_note: "standard queen mattress", check: false, check_reason: null });
    expect(bed.rules).toEqual(["Gemini: keep, high confidence", "snapped to wall(s) W2 (moved 10 cm)", "Turned to face away from wall w2"]);
    expect(room.items[3]).toMatchObject({ size_source: "measured", size_note: null });
    expect(room.items[4]!.rules).toEqual(["Gemini: keep, medium confidence", "Turned to face the desk (nearest work surface)"]);
  });

  it("derives back_wall_id from the wall the item was snapped against", () => {
    expect(room.items.map((i) => i.back_wall_id)).toEqual(["w2", "w2", "w2", "w0", null]);
  });

  it("turns items so their back faces the back wall (desk already did) and the chair to face the desk", () => {
    expect(room.items.map((i) => i.angle)).toEqual([Math.PI, Math.PI, Math.PI, 0, expect.closeTo(0.2 - Math.PI, 12)]);
  });
});

// ---- Orientation: back (local −y) = (sin θ, −cos θ) must point at the back wall ----

type V2 = [number, number];
const backDir = (a: number): V2 => [Math.sin(a), -Math.cos(a)];

/** Footprint corners, sorted so two descriptions of the same rectangle compare equal. */
function corners(center: V2, angle: number, size: readonly number[]): V2[] {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const pts: V2[] = [];
  for (const [i, j] of [
    [1, 1],
    [1, -1],
    [-1, -1],
    [-1, 1],
  ] as const) {
    const x = (i * size[0]!) / 2;
    const y = (j * size[1]!) / 2;
    pts.push([center[0] + c * x - s * y, center[1] + s * x + c * y]);
  }
  return pts.sort((p, q) => (Math.abs(p[0] - q[0]) > 1e-6 ? p[0] - q[0] : p[1] - q[1]));
}

function expectSameFootprint(a: V2[], b: V2[]) {
  a.forEach((p, i) => {
    expect(p[0]).toBeCloseTo(b[i]![0], 9);
    expect(p[1]).toBeCloseTo(b[i]![1], 9);
  });
}

/** The item's back points at the wall: the back edge is the side nearer the wall's line. */
function expectBackToward(item: RoomT["items"][number], wall: RoomT["walls"][number]) {
  const L = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]);
  const n: V2 = [-(wall.b[1] - wall.a[1]) / L, (wall.b[0] - wall.a[0]) / L];
  const lineDist = (p: V2) => Math.abs((p[0] - wall.a[0]) * n[0] + (p[1] - wall.a[1]) * n[1]);
  const bd = backDir(item.angle);
  const half = item.size[1] / 2;
  const back: V2 = [item.center[0] + bd[0] * half, item.center[1] + bd[1] * half];
  const front: V2 = [item.center[0] - bd[0] * half, item.center[1] - bd[1] * half];
  expect(lineDist(back)).toBeLessThan(lineDist(front));
  // The back direction is (nearly) perpendicular to the wall.
  expect(Math.abs(bd[0] * n[0] + bd[1] * n[1])).toBeGreaterThan(Math.cos((15 * Math.PI) / 180));
}

const rot = (p: V2, a: number): V2 => [p[0] * Math.cos(a) - p[1] * Math.sin(a), p[0] * Math.sin(a) + p[1] * Math.cos(a)];

/** A rectangular W x H room (w0 south, w1 east, w2 north, w3 west), optionally rotated about the origin. */
function rectRoom(boxes: Record<string, unknown>[], W = 4, H = 3, turn = 0) {
  const pts: V2[] = [
    [0, 0],
    [W, 0],
    [W, H],
    [0, H],
  ].map((p) => rot(p as V2, turn));
  return {
    point_cloud: { ceiling_height_m: 2.4 },
    layout: {
      walls: pts.map((a, i) => ({ id: i, a: [...a, 0], b: [...pts[(i + 1) % 4]!, 0], height: 2.4 })),
      doors: [],
      windows: [],
      boxes: boxes.map((b, i) => ({ id: i, confidence: 0.5, label: "desk", angle: 0, rules: [], ...b })),
    },
  };
}

describe("orientation", () => {
  it("turns an item that has its back away from the wall (angle 0, wall on +y -> π)", () => {
    const box = { center: [2, 2.7, 0.4], size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W2 (moved 5 cm)"] };
    const it0 = ok(rectRoom([box])).room.items[0]!;
    expect(it0.back_wall_id).toBe("w2");
    expect(it0.angle).toBeCloseTo(Math.PI, 12);
    expect(it0.size).toEqual([1.2, 0.6, 0.75]);
    expect(it0.center).toEqual([2, 2.7]);
    expect(backDir(it0.angle)[1]).toBeCloseTo(1, 12);
    expect(it0.rules).toEqual(["snapped to wall(s) W2 (moved 5 cm)", "Turned to face away from wall w2"]);
    expectSameFootprint(corners([2, 2.7], it0.angle, it0.size), corners([2, 2.7], 0, box.size));
  });

  it("relabels width/depth for an item sideways against a wall (wall along its depth axis)", () => {
    const east = { center: [3.75, 1.5, 0.4], size: [0.5, 1.0, 1.2], rules: ["snapped to wall(s) W1 (moved 17 cm)"] };
    const west = { center: [0.25, 1.5, 0.4], size: [0.5, 1.0, 1.2], rules: ["snapped to wall(s) W3 (moved 4 cm)"] };
    const { room } = ok(rectRoom([east, west]));
    const [e, w] = room.items;
    expect(e).toMatchObject({ back_wall_id: "w1", size: [1.0, 0.5, 1.2] });
    expect(e!.angle).toBeCloseTo(Math.PI / 2, 12); // back (1, 0)
    expect(backDir(e!.angle)[0]).toBeCloseTo(1, 12);
    expect(w).toMatchObject({ back_wall_id: "w3", size: [1.0, 0.5, 1.2] });
    expect(w!.angle).toBeCloseTo(-Math.PI / 2, 12); // back (−1, 0)
    expect(backDir(w!.angle)[0]).toBeCloseTo(-1, 12);
    expectBackToward(e!, room.walls[1]!);
    expectBackToward(w!, room.walls[3]!);
    expectSameFootprint(corners(e!.center, e!.angle, e!.size), corners([3.75, 1.5], 0, east.size));
    expectSameFootprint(corners(w!.center, w!.angle, w!.size), corners([0.25, 1.5], 0, west.size));
  });

  it("handles a rotated room (walls at 30°): backwards, sideways and slightly-off items against slanted walls", () => {
    const t = Math.PI / 6;
    const backwards = { center: [...rot([2, 2.7], t), 0.4], angle: t, size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W2"] };
    const sideways = { center: [...rot([3.75, 1.5], t), 0.4], angle: t, size: [0.5, 1.0, 1.2], rules: ["snapped to wall(s) W1"] };
    const slightlyOff = { center: [...rot([2, 0.3], t), 0.4], angle: t + 0.05, size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W0"] };
    const { room } = ok(rectRoom([backwards, sideways, slightlyOff], 4, 3, t));
    const [b, s, o] = room.items;
    expect(b!.back_wall_id).toBe("w2");
    expect(b!.angle).toBeCloseTo(t + Math.PI - 2 * Math.PI, 12);
    expect(b!.size).toEqual([1.2, 0.6, 0.75]);
    expectBackToward(b!, room.walls[2]!);
    expectSameFootprint(corners(b!.center, b!.angle, b!.size), corners(b!.center, t, backwards.size));

    expect(s!.back_wall_id).toBe("w1");
    expect(s!.size).toEqual([1.0, 0.5, 1.2]);
    expect(s!.angle).toBeCloseTo(t + Math.PI / 2, 12);
    expectBackToward(s!, room.walls[1]!);
    expectSameFootprint(corners(s!.center, s!.angle, s!.size), corners(s!.center, t, sideways.size));

    // Already facing the right way but 3° off: snapped to the wall direction, no turn recorded.
    expect(o!.back_wall_id).toBe("w0");
    expect(o!.angle).toBeCloseTo(t, 12);
    expect(o!.rules).toEqual(["snapped to wall(s) W0"]);
    expectBackToward(o!, room.walls[0]!);
  });

  it("leaves a free-standing chair with no desk nearby untouched, marked facing unknown", () => {
    const box = { label: "chair", center: [2, 1.5, 0.4], angle: 0.4, size: [0.5, 0.6, 0.9], rules: ["Gemini: keep, medium confidence"] };
    const it0 = ok(rectRoom([box])).room.items[0]!;
    expect(it0).toMatchObject({
      back_wall_id: null,
      angle: 0.4,
      size: [0.5, 0.6, 0.9],
      center: [2, 1.5],
      rules: ["Gemini: keep, medium confidence", "Facing unknown — check in the editor"],
    });
  });

  it("leaves any other item far from the walls untouched, marked facing unknown", () => {
    const box = { label: "dresser", center: [2, 1.5, 0.4], angle: 0.3, size: [1.0, 0.5, 0.8] };
    const it0 = ok(rectRoom([box])).room.items[0]!;
    expect(it0).toMatchObject({ back_wall_id: null, angle: 0.3, size: [1.0, 0.5, 0.8], center: [2, 1.5], rules: ["Facing unknown — check in the editor"] });
  });

  it("turns a chair behind a desk, facing away, by 180° to face it", () => {
    const desk = { label: "desk", center: [2, 0.3, 0.4], size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W0"] };
    const chair = { label: "chair", center: [2, 1.0, 0.4], angle: 0.1, size: [0.5, 0.6, 0.9] };
    const c = ok(rectRoom([desk, chair])).room.items[1]!;
    expect(c.back_wall_id).toBeNull();
    expect(c.angle).toBeCloseTo(0.1 - Math.PI, 12);
    expect(c.size).toEqual([0.5, 0.6, 0.9]);
    expect(c.center).toEqual([2, 1.0]);
    expect(-Math.sin(c.angle)).toBeCloseTo(0.1, 1); // front (−sin θ, cos θ) points south at the desk
    expect(Math.cos(c.angle)).toBeLessThan(-0.99);
    expect(c.rules).toEqual(["Turned to face the desk (nearest work surface)"]);
    expectSameFootprint(corners(c.center, c.angle, c.size), corners([2, 1.0], 0.1, chair.size));
  });

  it("turns a chair beside a desk (desk to its east) a quarter turn, even next to a wall", () => {
    // The chair's west side is 10 cm from w3, but the desk 30 cm east wins: front points east.
    const desk = { label: "desk", center: [1.2, 1.5, 0.4], size: [0.6, 1.2, 0.75] };
    const chair = { label: "chair", center: [0.35, 1.5, 0.4], angle: 0, size: [0.5, 0.6, 0.9] };
    const c = ok(rectRoom([desk, chair])).room.items[1]!;
    expect(c.back_wall_id).toBeNull();
    expect(c.angle).toBeCloseTo(-Math.PI / 2, 12);
    expect(c.size).toEqual([0.6, 0.5, 0.9]);
    expect(-Math.sin(c.angle)).toBeCloseTo(1, 12);
    expect(c.rules).toEqual(["Turned to face the desk (nearest work surface)"]);
    expectSameFootprint(corners(c.center, c.angle, c.size), corners([0.35, 1.5], 0, chair.size));
  });

  it("puts the back of a free-standing item 20 cm from a wall against that wall", () => {
    const box = { label: "dresser", center: [2, 2.55, 0.4], angle: 0.05, size: [1.0, 0.5, 0.8] };
    const { room } = ok(rectRoom([box]));
    const d = room.items[0]!;
    expect(d.back_wall_id).toBe("w2");
    expect(d.angle).toBeCloseTo(Math.PI, 12); // snapped (≤ 15°) to the wall, back (0, 1)
    expect(d.size).toEqual([1.0, 0.5, 0.8]);
    expect(d.center).toEqual([2, 2.55]);
    expectBackToward(d, room.walls[2]!);
    expect(d.rules).toEqual(["Back set against wall w2 (nearest wall)", "Turned to face away from wall w2"]);
  });

  describe("saved AI review answers (box.orientation)", () => {
    const ai = (o: Record<string, unknown>) => ({ orientation: { back_wall: null, faces_wall_with: null, faces: { kind: "none", id: null }, source: "gemini", ...o } });

    it("uses the AI back wall ahead of the heuristics when it passes the wall check", () => {
      // In the south-east corner (east end 5 cm from w1, south side 15 cm from w0): the near-wall heuristic alone
      // would pick w0 (long side); the AI says w1.
      const box = { label: "dresser", center: [3.45, 0.4, 0.4], size: [1.0, 0.5, 0.8], ...ai({ back_wall: 1, faces_wall_with: "short side" }) };
      const { room } = ok(rectRoom([box]));
      const d = room.items[0]!;
      expect(d.back_wall_id).toBe("w1");
      expect(d.angle).toBeCloseTo(Math.PI / 2, 12);
      expect(d.size).toEqual([0.5, 1.0, 0.8]);
      expectBackToward(d, room.walls[1]!);
      expect(d.rules).toEqual(["Facing from AI review: back to wall w1", "Turned to face away from wall w1"]);
      expectSameFootprint(corners(d.center, d.angle, d.size), corners([3.45, 0.4], 0, box.size));
    });

    it("ignores an AI back wall that would put the wrong side (long/short) against it", () => {
      const box = { label: "dresser", center: [3.45, 0.4, 0.4], size: [1.0, 0.5, 0.8], ...ai({ back_wall: 1, faces_wall_with: "long side" }) };
      const d = ok(rectRoom([box])).room.items[0]!;
      expect(d.back_wall_id).toBe("w0");
      expect(d.rules).toEqual(["Back set against wall w0 (nearest wall)"]);
    });

    it("falls back to the heuristics when the AI back wall is far away", () => {
      const box = { label: "dresser", center: [2, 1.5, 0.4], angle: 0.3, size: [1.0, 0.5, 0.8], ...ai({ back_wall: 2 }) };
      const d = ok(rectRoom([box])).room.items[0]!;
      expect(d).toMatchObject({ back_wall_id: null, angle: 0.3, rules: ["Facing unknown — check in the editor"] });
    });

    it("turns a free-standing item to face the box the AI named, ahead of the seat heuristic", () => {
      const desk = { id: 3, label: "desk", center: [2.8, 1.5, 0.4], size: [0.6, 1.2, 0.75] };
      const tv = { id: 5, label: "tv stand", center: [0.3, 1.5, 0.4], angle: Math.PI / 2, size: [1.2, 0.4, 0.6], rules: ["snapped to wall(s) W3"] };
      const chair = { id: 7, label: "chair", center: [2, 1.5, 0.4], size: [0.5, 0.6, 0.9], ...ai({ faces: { kind: "item", id: 5 } }) };
      const c = ok(rectRoom([desk, tv, chair])).room.items[2]!;
      expect(c.back_wall_id).toBeNull();
      expect(c.angle).toBeCloseTo(Math.PI / 2, 12); // front (−1, 0): west, at the TV stand
      expect(c.size).toEqual([0.6, 0.5, 0.9]);
      expect(c.rules).toEqual(["Facing from AI review: faces TV stand"]);
      expectSameFootprint(corners(c.center, c.angle, c.size), corners([2, 1.5], 0, chair.size));
    });

    it("turns a free-standing item to face the wall the AI named", () => {
      const chair = { label: "chair", center: [2, 1.5, 0.4], angle: Math.PI, size: [0.5, 0.6, 0.9], ...ai({ faces: { kind: "wall", id: 2 } }) };
      const c = ok(rectRoom([chair])).room.items[0]!;
      expect(c.angle).toBeCloseTo(0, 12); // front (0, 1): north, at w2
      expect(c.size).toEqual([0.5, 0.6, 0.9]);
      expect(c.rules).toEqual(["Facing from AI review: faces wall w2"]);
    });
  });

  it("backs a long item in a corner onto the wall along its long side", () => {
    // West side 5 cm from w3 (short end), south side 15 cm from w0 (long side): w0 wins.
    const box = { label: "bookshelf", center: [0.65, 0.35, 0.4], size: [1.2, 0.4, 1.8] };
    const { room } = ok(rectRoom([box]));
    const b = room.items[0]!;
    expect(b.back_wall_id).toBe("w0");
    expect(b).toMatchObject({ angle: 0, size: [1.2, 0.4, 1.8] });
    expect(b.rules).toEqual(["Back set against wall w0 (nearest wall)"]);
  });

  it("backs a thin headboard onto its wall and does not flag it as too shallow", () => {
    // 10 cm deep panel standing 3 cm off w2 (north), detected facing the wrong way.
    const box = { label: "headboard shelf", center: [2, 2.92, 0.5], size: [1.6, 0.1, 1.1] };
    const { room } = ok(rectRoom([box]));
    const h = room.items[0]!;
    expect(h).toMatchObject({ type: "headboard", name: "Headboard shelf", back_wall_id: "w2", size: [1.6, 0.1, 1.1], check: false, check_reason: null });
    expect(h.angle).toBeCloseTo(Math.PI, 12);
    expectBackToward(h, room.walls[2]!);
  });

  it("does not use a rule-referenced wall that is too far away or not parallel", () => {
    const far = { center: [2, 1.5, 0.4], size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W2 (moved 8 cm)"] };
    const slanted = { center: [2, 2.6, 0.4], angle: 0.6, size: [1.2, 0.6, 0.75], rules: ["snapped to wall(s) W2 (moved 8 cm)"] };
    const [a, b] = ok(rectRoom([far, slanted])).room.items;
    expect(a).toMatchObject({ back_wall_id: null, angle: 0, size: [1.2, 0.6, 0.75] });
    expect(b).toMatchObject({ back_wall_id: null, angle: 0.6, size: [1.2, 0.6, 0.75] });
  });

  it("makes a wide-not-long bed's depth its length, keeping the footprint", () => {
    const box = { label: "bed", center: [2, 1.5, 0.3], angle: 0.1, size: [2.0, 1.5, 0.6] };
    const bed = ok(rectRoom([box])).room.items[0]!;
    expect(bed.size).toEqual([1.5, 2.0, 0.6]);
    expect(bed.angle).toBeCloseTo(0.1 + Math.PI / 2, 12);
    expect(bed.back_wall_id).toBeNull(); // short ends at x ≈ 1 and 3, far from the walls
    expect(bed.rules).toEqual(["Swapped width and depth (a bed's length runs head to foot)", "Facing unknown — check in the editor"]);
    expectSameFootprint(corners(bed.center, bed.angle, bed.size), corners([2, 1.5], 0.1, box.size));
  });

  it("puts a bed's headboard against the wall nearest a short end", () => {
    // 2.4 m wide room: the bed's ends are 0.25 m from w3 (west) and 0.15 m from w1 (east); east wins.
    const box = { label: "bed", center: [1.25, 1.5, 0.3], size: [2.0, 1.4, 0.6] };
    const { room } = ok(rectRoom([box], 2.4, 3));
    const bed = room.items[0]!;
    expect(bed.back_wall_id).toBe("w1");
    expect(bed.size).toEqual([1.4, 2.0, 0.6]);
    expect(bed.angle).toBeCloseTo(Math.PI / 2, 12);
    expectBackToward(bed, room.walls[1]!);
    expect(bed.rules).toEqual(["Swapped width and depth (a bed's length runs head to foot)", "Headboard set against wall w1 (nearest short end)"]);
    expectSameFootprint(corners(bed.center, bed.angle, bed.size), corners([1.25, 1.5], 0, box.size));
  });

  it("turns a bed whose headboard wall is on its −x end the right way", () => {
    const box = { label: "bed", center: [1.05, 1.5, 0.3], size: [2.0, 1.4, 0.6] };
    const { room } = ok(rectRoom([box]));
    const bed = room.items[0]!;
    expect(bed.back_wall_id).toBe("w3");
    expect(bed.angle).toBeCloseTo(-Math.PI / 2, 12);
    expectBackToward(bed, room.walls[3]!);
    expect(bed.rules.at(-1)).toBe("Turned to face away from wall w3");
    expectSameFootprint(corners(bed.center, bed.angle, bed.size), corners([1.05, 1.5], 0, box.size));
  });

  it("does not put a bed's long side against a rule-referenced wall", () => {
    // Snapped along W2 with its long side: W2 is a side wall, the headboard search finds no short-end wall.
    const box = { label: "bed", center: [2, 2.25, 0.3], size: [2.0, 1.5, 0.6], rules: ["snapped to wall(s) W2"] };
    const bed = ok(rectRoom([box])).room.items[0]!;
    expect(bed.back_wall_id).toBeNull();
    expect(bed.size).toEqual([1.5, 2.0, 0.6]);
  });

  it("leaves doors and windows alone", () => {
    const { room } = ok(loadFixture("rect-bedroom"));
    expect(room.doors[0]).toMatchObject({ center: [0, 0.6], width: 0.8, wall_id: "w3" });
    expect(room.windows[0]).toMatchObject({ center: [3.6, 1.8], width: 1, wall_id: "w1" });
  });

  it("orients from back_dir and from an explicit back_wall", () => {
    const { room } = ok(loadFixture("l-shape-office"));
    expectBackToward(room.items[0]!, room.walls[2]!); // couch, back_dir +y
    expect(room.items[0]!.angle).toBeCloseTo(Math.PI, 12);
    expectBackToward(room.items[4]!, room.walls[5]!); // bookcase, back_wall 15 (west)
    expect(room.items[4]!.angle).toBeCloseTo(-Math.PI / 2, 12);
  });
});

describe("l-shape-office", () => {
  const { room, status } = ok(loadFixture("l-shape-office"));

  it("is ready, 6 walls remapped from source ids 10..15, no scale label kept", () => {
    expect(status).toBe("ready");
    expect(room.scale).not.toHaveProperty("label");
    expect(room.walls.map((w) => w.id)).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    // wall 13 is listed backwards in the source; kept as given
    expect(room.walls[3]).toMatchObject({ a: [2.5, 4.5], b: [2.5, 2.5] });
  });

  it("turns a window marked as a door into a door, and keeps mirrors as mirrors", () => {
    expect(room.doors.map((d) => [d.id, d.wall_id])).toEqual([
      ["d0", "w0"],
      ["d1", "w3"],
    ]);
    expect(room.windows.map((w) => [w.id, w.wall_id, w.kind])).toEqual([
      ["win0", "w1", "window"],
      ["win1", "w5", "mirror"],
    ]);
  });

  it("keeps non-axis angles (chairs turned by quarter turns to face the desk) and maps label synonyms", () => {
    expect(room.items.map((i) => [i.type, i.name])).toEqual([
      ["sofa", "Sofa"],
      ["chair", "Chair 1"],
      ["chair", "Chair 2"],
      ["desk", "Desk"],
      ["bookshelf", "Bookshelf"],
      ["dresser", "Dresser"],
      ["other", "Plant"],
    ]);
    const quarter = (a: number) => a - (Math.PI / 2) * Math.floor(a / (Math.PI / 2));
    expect(quarter(room.items[1]!.angle)).toBeCloseTo(0.7, 12);
    expect(quarter(room.items[2]!.angle)).toBeCloseTo(2.3 - Math.PI / 2, 12);
    expect(room.items[3]!.angle).toBe(0.52);
    expect(room.items[1]!.rules.at(-1)).toMatch(/face the desk \(nearest work surface\)$/);
    expect(room.items[2]!.rules.at(-1)).toMatch(/face the desk \(nearest work surface\)$/);
  });

  it("maps size provenance text to the enum and keeps the note", () => {
    expect(room.items[3]).toMatchObject({ size_source: "inferred", size_note: "SAM 3D Objects (whole shape)" });
    expect(room.items[5]).toMatchObject({ size_source: "inferred", size_note: "estimated (partly hidden)" });
  });

  it("finds the back wall from back_dir and from an explicit back_wall", () => {
    expect(room.items[0]!.back_wall_id).toBe("w2"); // couch, back_dir +y -> wall 12
    expect(room.items[4]!.back_wall_id).toBe("w5"); // bookcase, back_wall: 15
    expect(room.items[1]!.back_wall_id).toBeNull();
  });
});

describe("mapping details", () => {
  it.each([
    ["bed", "bed"],
    ["queen bed", "bed"],
    ["sofa", "sofa"],
    ["couch", "sofa"],
    ["desk", "desk"],
    ["chair", "chair"],
    ["desk chair", "chair"],
    ["office_chair", "chair"],
    ["dresser", "dresser"],
    ["tall dresser", "dresser"],
    ["chest of drawers", "dresser"],
    ["drawer chest", "dresser"],
    ["nightstand", "nightstand"],
    ["bedside table", "nightstand"],
    ["bookshelf", "bookshelf"],
    ["shelf", "bookshelf"],
    ["bookcase", "bookshelf"],
    ["wardrobe", "wardrobe"],
    ["closet", "wardrobe"],
    ["tv stand", "tv_stand"],
    ["TV_stand", "tv_stand"],
    ["table", "table"],
    ["cabinet", "cabinet"],
    ["headboard", "headboard"],
    ["head board", "headboard"],
    ["headboard shelf", "headboard"],
    ["Head_board", "headboard"],
    ["other furniture", "other"],
    ["", "other"],
  ])("label %j -> %s", (label, type) => {
    expect(labelToType(label)).toBe(type);
  });

  it.each([
    [null, "measured"],
    ["", "measured"],
    ["outline from 14 photos", "measured"],
    ["standard queen mattress", "standard"],
    ["Standard size", "standard"],
    ["SAM 3D Objects", "inferred"],
    ["sam3d", "inferred"],
    ["inferred from the matching nightstand", "inferred"],
    ["estimated", "inferred"],
    ["partly hidden", "inferred"],
  ])("size_source %j -> %s", (note, src) => {
    expect(sizeSourceFromNote(note)).toBe(src);
  });

  it("maps door/window wall_id to null when the wall is unknown", () => {
    const r = raw("rect-bedroom");
    r.layout.doors[0].wall_id = 99;
    delete r.layout.windows[0].wall_id;
    const { room } = ok(r);
    expect(room.doors[0]!.wall_id).toBeNull();
    expect(room.windows[0]!.wall_id).toBeNull();
  });

  it("clamps base_z at 0 for openings that reach below the floor", () => {
    const r = raw("rect-bedroom");
    r.layout.doors[0].center[2] = 0.5;
    expect(ok(r).room.doors[0]!.base_z).toBe(0);
  });

  it("accepts mirror: true on a window", () => {
    const r = raw("rect-bedroom");
    r.layout.windows[0].mirror = true;
    expect(ok(r).room.windows[0]!.kind).toBe("mirror");
  });

  it("ignores a snapped-wall rule that does not match the item's geometry", () => {
    const r = raw("rect-bedroom");
    r.layout.boxes[3].rules = ["snapped to wall(s) W2 (moved 8 cm)"]; // desk sits on W0, not W2
    const desk = ok(r).room.items[3]!;
    // W2 is ignored; the near-wall rule then finds W0 from the geometry.
    expect(desk.back_wall_id).toBe("w0");
    expect(desk.rules.at(-1)).toBe("Back set against wall w0 (nearest wall)");
  });

  it("caps items at MAX_ITEMS keeping the most confident", () => {
    const r = raw("rect-bedroom");
    const base = r.layout.boxes[4];
    r.layout.boxes = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => ({ ...base, id: i, confidence: i === 0 ? 0.01 : 0.5 + i / 1000 }));
    const { room, warnings } = ok(r);
    expect(room.items).toHaveLength(MAX_ITEMS);
    expect(room.items.map((i) => i.id)).toEqual(Array.from({ length: MAX_ITEMS }, (_, i) => `i${i}`));
    expect(warnings.some((w) => w.includes(`kept the ${MAX_ITEMS} most confident`))).toBe(true);
    // the five lowest-confidence boxes (ids 0..4) were dropped
    expect(room.items[0]!.name).toBe("Desk chair 1");
  });

  it("leaves out items and openings with zero size, with a warning", () => {
    const r = raw("rect-bedroom");
    r.layout.boxes[0].size[1] = 0;
    r.layout.windows[0].width = 0;
    const { room, warnings } = ok(r);
    expect(room.items).toHaveLength(4);
    expect(room.windows).toHaveLength(0);
    expect(warnings).toHaveLength(2);
  });

  it("parses a JSON string payload", () => {
    expect(convertScanResult(JSON.stringify(loadFixture("rect-bedroom"))).ok).toBe(true);
  });

  it("falls back to the tallest wall when the ceiling height is missing", () => {
    const r = raw("rect-bedroom");
    delete r.point_cloud;
    expect(ok(r).room.scale.ceiling_m).toBe(2.44);
  });

  it("keeps the scan's cut-off-top flag as height_lower_bound (absent otherwise)", () => {
    const r = raw("rect-bedroom");
    r.layout.boxes[0].top_cut_off = true;
    const { room } = ok(r);
    expect(room.items[0]!.height_lower_bound).toBe(true);
    expect(room.items.slice(1).every((i) => !("height_lower_bound" in i))).toBe(true);
  });
});

describe("reject", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["broken JSON text", "{not json"],
    ["no layout", { scale: {} }],
  ])("rejects an unreadable payload (%s)", (_, input) => {
    expect(convertScanResult(input)).toMatchObject({ ok: false });
  });

  it("rejects fewer than three walls", () => {
    const r = convertScanResult(loadFixture("broken-two-walls"));
    expect(r).toEqual({ ok: false, reason: "Only 2 usable walls found; a room needs at least 3" });
  });

  it("does not count walls shorter than 0.2 m as usable", () => {
    const r = raw("rect-bedroom");
    r.layout.walls[2].b = [3.45, 3.2, 0.03];
    r.layout.walls[3].a = [0.1, 0.1, 0.03];
    r.layout.walls[3].b = [0.1, 0.0, 0.03];
    expect(convertScanResult(r)).toMatchObject({ ok: false, reason: expect.stringContaining("Only 2 usable walls") });
  });

  it.each([
    ["wall coordinate", (r: Raw) => (r.layout.walls[0].a[0] = Number.NaN)],
    ["wall coordinate (null)", (r: Raw) => (r.layout.walls[0].b[1] = null)],
    ["door center", (r: Raw) => (r.layout.doors[0].center[1] = Number.POSITIVE_INFINITY)],
    ["window width", (r: Raw) => (r.layout.windows[0].width = "1.0")],
    ["item size", (r: Raw) => (r.layout.boxes[0].size[2] = Number.NaN)],
    ["item angle", (r: Raw) => (r.layout.boxes[0].angle = Number.NEGATIVE_INFINITY)],
  ])("rejects a non-finite %s", (_, mutate) => {
    const r = raw("rect-bedroom");
    mutate(r);
    expect(convertScanResult(r)).toMatchObject({ ok: false, reason: expect.stringContaining("not a finite number") });
  });
});
