import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { convertScanResult, Room } from "../src/index.js";

// Local only (`npm run test:real`): converts real scan runs from SCAN_RESULTS_DIR.
const dir = (process.env.SCAN_RESULTS_DIR ?? "~/dev/CS486/roomfit-modal-test/results").replace(/^~(?=$|\/)/, homedir());
if (!existsSync(dir)) {
  throw new Error(`Real scan results not found at ${dir}. Set SCAN_RESULTS_DIR to the roomfit-modal-test results folder.`);
}

type V2 = [number, number];
type RoomT = ReturnType<typeof Room.parse>;

function corners(center: readonly number[], angle: number, size: readonly number[]): V2[] {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return (
    [
      [1, 1],
      [1, -1],
      [-1, -1],
      [-1, 1],
    ] as const
  )
    .map(([i, j]): V2 => {
      const x = (i * size[0]!) / 2;
      const y = (j * size[1]!) / 2;
      return [center[0]! + c * x - s * y, center[1]! + s * x + c * y];
    })
    .sort((p, q) => (Math.abs(p[0] - q[0]) > 1e-6 ? p[0] - q[0] : p[1] - q[1]));
}

/** Distances from the back-edge and front-edge midpoints to the item's back wall line. */
function backFront(room: RoomT, item: RoomT["items"][number]) {
  const wall = room.walls.find((w) => w.id === item.back_wall_id)!;
  const L = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]);
  const n: V2 = [-(wall.b[1] - wall.a[1]) / L, (wall.b[0] - wall.a[0]) / L];
  const lineDist = (p: V2) => Math.abs((p[0] - wall.a[0]) * n[0] + (p[1] - wall.a[1]) * n[1]);
  const bd: V2 = [Math.sin(item.angle), -Math.cos(item.angle)];
  const h = item.size[1] / 2;
  return {
    back: lineDist([item.center[0] + bd[0] * h, item.center[1] + bd[1] * h]),
    front: lineDist([item.center[0] - bd[0] * h, item.center[1] - bd[1] * h]),
  };
}

function convertRun(run: string) {
  const file = join(dir, run, "results.json");
  if (!existsSync(file)) throw new Error(`Missing ${file}`);
  const text = readFileSync(file, "utf8");
  const r = convertScanResult(text);
  if (!r.ok) throw new Error(`${run} was rejected: ${r.reason}`);
  expect(Room.parse(r.room)).toEqual(r.room);
  // Turning keeps an item's centre and footprint, apart from the snap (≤ 15°) to its back wall's direction,
  // and every back faces its wall.
  const boxes = JSON.parse(text).layout.boxes as { center: number[]; angle?: number; size: number[] }[];
  expect(boxes).toHaveLength(r.room.items.length);
  r.room.items.forEach((it, i) => {
    const b = boxes[i]!;
    expect(it.center).toEqual(b.center.slice(0, 2));
    const turn = it.angle - (b.angle ?? 0);
    const snap = turn - (Math.PI / 2) * Math.round(turn / (Math.PI / 2));
    expect(Math.abs(snap)).toBeLessThanOrEqual((15 * Math.PI) / 180);
    if (!it.back_wall_id) expect(snap).toBeCloseTo(0, 9);
    if (it.type === "bed") expect(it.size[1]).toBeGreaterThanOrEqual(it.size[0]);
    const before = corners(b.center, b.angle ?? 0, b.size);
    corners(it.center, it.angle - snap, it.size).forEach((p, k) => {
      expect(p[0]).toBeCloseTo(before[k]![0], 6);
      expect(p[1]).toBeCloseTo(before[k]![1], 6);
    });
    if (it.back_wall_id) {
      const { back, front } = backFront(r.room, it);
      expect(back, `${it.name} back vs front`).toBeLessThan(front);
      expect(back, `${it.name} back gap`).toBeLessThan(0.4);
    } else if (it.rules.some((x) => x.endsWith("(nearest work surface)"))) {
      // A seat facing a work surface: its front points toward some desk or table.
      expect(it.type).toBe("chair");
      const toward = r.room.items.filter((s) => s.type === "desk" || s.type === "table").map((s) => facing(it, s.center));
      expect(Math.max(...toward), `${it.name} faces a desk/table`).toBeGreaterThan(0.5);
    } else if (!it.rules.some((x) => x.startsWith("Facing from AI review: faces "))) {
      expect(it.rules, `${it.name} orientation`).toContain("Facing unknown — check in the editor");
    }
  });
  return r;
}

/** Cosine between an item's front (−sin θ, cos θ) and the direction from its centre to p. */
function facing(item: RoomT["items"][number], p: readonly number[]): number {
  const v: V2 = [p[0]! - item.center[0], p[1]! - item.center[1]];
  return (-Math.sin(item.angle) * v[0] + Math.cos(item.angle) * v[1]) / Math.hypot(v[0], v[1]);
}

describe("real scan runs", () => {
  it("IMG_3408 rewall: 8 walls, 2 doors, 1 window, 9 items, tall dresser flagged", () => {
    const { room, status } = convertRun("IMG_3408-20261125-220922-rewall");
    expect(room.walls).toHaveLength(8);
    expect(room.doors).toHaveLength(2);
    expect(room.windows).toHaveLength(1);
    expect(room.items).toHaveLength(9);
    expect(room.scale).not.toHaveProperty("label");
    expect(room.review).toEqual([]);
    // The tall dresser is labelled "wardrobe" by the scan, 7.5 cm deep
    const tall = room.items.find((i) => i.size[1] < 0.1)!;
    expect(tall.type).toBe("wardrobe");
    expect(tall.check).toBe(true);
    expect(tall.check_reason).toContain("too shallow");
    expect(room.items.filter((i) => i.check)).toEqual([tall]);
    expect(room.items.find((i) => i.type === "bed")).toMatchObject({ size_source: "standard", size_note: "standard queen mattress", back_wall_id: "w2" });
    expect(room.items.find((i) => i.type === "sofa")!.back_wall_id).toBe("w1");
    expect(status).toBe("needs_review");
  });

  it("IMG_3408: bed headboard on w2 (north), tv stand backed onto w1 (east)", () => {
    const { room } = convertRun("IMG_3408-20261125-220922-rewall");
    const bed = room.items.find((i) => i.type === "bed")!;
    expect(bed.back_wall_id).toBe("w2");
    expect(Math.cos(bed.angle)).toBeCloseTo(-1, 9); // angle π: back (0, 1)
    expect(bed.size[1]).toBeGreaterThanOrEqual(bed.size[0]);
    const tv = room.items.find((i) => i.type === "tv_stand")!;
    expect(tv.back_wall_id).toBe("w1");
    expect(tv.size[0]).toBeCloseTo(0.877, 3);
    expect(tv.size[1]).toBeCloseTo(0.446, 3);
    expect(tv.angle).toBeCloseTo(Math.PI / 2, 9); // back (1, 0)
    expect(tv.rules).toContain("Turned to face away from wall w1");
  });

  it("IMG_3408: the free-standing chair turns to face the desk on the south wall", () => {
    const { room } = convertRun("IMG_3408-20261125-220922-rewall");
    const chair = room.items.find((i) => i.type === "chair")!;
    const desk = room.items.find((i) => i.type === "desk")!;
    expect(desk.back_wall_id).toBe("w0");
    expect(chair.back_wall_id).toBeNull();
    expect(chair.center).toEqual([expect.closeTo(2.53, 2), expect.closeTo(0.79, 2)]);
    expect(facing(chair, desk.center)).toBeGreaterThan(0.7);
    expect(chair.rules).toContain("Turned to face the desk (nearest work surface)");
  });

  it("IMG_3401 rewall (Gemini-reviewed) converts (12 walls, 11 items, one bed)", () => {
    const { room } = convertRun("IMG_3401-20261124-160103-rewall");
    expect(room.walls).toHaveLength(12);
    expect(room.doors).toHaveLength(2);
    expect(room.windows).toHaveLength(2);
    expect(room.items).toHaveLength(11);
    expect(room.items.filter((i) => i.type === "bed")).toHaveLength(1);
    // Both chairs face the desk, whose back is on w2.
    const desk = room.items.find((i) => i.type === "desk")!;
    expect(desk.back_wall_id).toBe("w2");
    for (const c of room.items.filter((i) => i.type === "chair")) expect(c.rules).toContain("Turned to face the desk (nearest work surface)");
  });

  it("IMG_1476 rewall-nov25 converts (8 walls; its old \"approximate size\" label is dropped)", () => {
    const { room } = convertRun("IMG_1476-20261123-232648-rewall-nov25");
    expect(room.walls).toHaveLength(8);
    expect(room.doors).toHaveLength(1);
    expect(room.windows).toHaveLength(1);
    expect(room.items).toHaveLength(7);
    expect(room.scale).not.toHaveProperty("label");
  });

  it("IMG_1476: the bed runs head to foot with its headboard on the east wall (w1)", () => {
    const { room } = convertRun("IMG_1476-20261123-232648-rewall-nov25");
    const bed = room.items.find((i) => i.type === "bed")!;
    expect(bed.size[1]).toBeGreaterThanOrEqual(bed.size[0]);
    expect(bed.size).toEqual([0.989, 1.889, 0.614].map((v) => expect.closeTo(v, 3)));
    expect(bed.back_wall_id).toBe("w1");
    expect(bed.angle).toBeCloseTo(Math.PI / 2, 9); // back (1, 0)
    expect(bed.rules).toContain("Headboard set against wall w1 (nearest short end)");
  });
});
