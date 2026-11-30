import { describe, expect, it } from "vitest";
import { buildBoundary, closeGap, dist, moveCorner, setWallLength, setWallOpen, splitWall } from "../src/index.js";
import { deg, door, item, rectRoom, windowAt } from "./helpers.js";
import type { Room } from "@roomfit/schema";

// 4 × 3 room: w1 (0,0)→(4,0), w2 (4,0)→(4,3), w3 (4,3)→(0,3), w4 (0,3)→(0,0).
function base(): Room {
  return rectRoom(4, 3, {
    doors: [door("d1", "w1", [1, 0], 0.8)],
    windows: [windowAt("win1", "w2", [4, 1.5], 1.0)],
    items: [
      item("bed", [3.0, 1.5], [1.4, 2.0, 0.6], deg(90), { back_wall_id: "w2" }),
      item("desk", [1.5, 2.7], [1.2, 0.6, 0.75], deg(180), { back_wall_id: "w3" }),
    ],
  });
}
const wall = (r: Room, id: string) => r.walls.find((w) => w.id === id)!;

describe("fix walls", () => {
  it("setWallLength moves the far corner along the wall, keeps the loop closed, and carries furniture and openings", () => {
    const r0 = base();
    const r = setWallLength(r0, "w1", 5);
    expect(wall(r, "w1").b).toEqual([5, 0]);
    expect(wall(r, "w2").a).toEqual([5, 0]);
    expect(buildBoundary(r.walls).closed).toBe(true);
    expect(wall(r, "w1").origin).toBe("user");
    expect(wall(r, "w2").origin).toBe("user");
    expect(wall(r, "w4").origin).toBe("scan");
    // w2 now runs (5,0)→(4,3); the bed against it moves with it, keeping its distance from the fixed end (4,3).
    const bed = r.items.find((i) => i.id === "bed")!;
    const w2 = wall(r, "w2");
    const oldOffsetFromB = dist([4, 1.5], [4, 3]);
    const along = ((bed.center[0] - w2.b[0]) * (w2.a[0] - w2.b[0]) + (bed.center[1] - w2.b[1]) * (w2.a[1] - w2.b[1])) / dist(w2.a, w2.b);
    expect(along).toBeCloseTo(oldOffsetFromB, 6);
    expect(bed.angle).not.toBeCloseTo(deg(90));
    // Door on w1 keeps its offset from the corner that stayed (w1.a).
    expect(r.doors[0]!.center[0]).toBeCloseTo(1);
    // Input is unchanged.
    expect(wall(r0, "w1").b).toEqual([4, 0]);
  });

  it("moveCorner drags both walls at the corner and stays closed", () => {
    const r = moveCorner(base(), { wallId: "w3", end: "a" }, [4.5, 3.5]);
    expect(wall(r, "w2").b).toEqual([4.5, 3.5]);
    expect(wall(r, "w3").a).toEqual([4.5, 3.5]);
    const b = buildBoundary(r.walls);
    expect(b.closed && b.ok).toBe(true);
    // The desk on w3 keeps its distance from w3's fixed end (0,3) and its distance off the wall.
    const desk = r.items.find((i) => i.id === "desk")!;
    expect(dist(desk.center, [0, 3])).toBeCloseTo(dist([1.5, 2.7], [0, 3]), 6);
  });

  it("splitWall adds a corner and reassociates openings and furniture by position", () => {
    const r0 = rectRoom(4, 3, {
      doors: [door("d1", "w1", [1, 0], 0.8), door("d2", "w1", [3, 0], 0.8), door("d3", "w1", [2.1, 0], 0.6)],
      items: [item("shelf", [3.2, 0.2], [0.8, 0.3, 1.8], 0, { back_wall_id: "w1" })],
    });
    const r = splitWall(r0, "w1", 2);
    expect(r.walls.map((w) => w.id)).toEqual(["w1", "w1-2", "w2", "w3", "w4"]);
    expect(wall(r, "w1").b).toEqual([2, 0]);
    expect(wall(r, "w1-2").a).toEqual([2, 0]);
    expect(r.doors.map((d) => d.wall_id)).toEqual(["w1", "w1-2", "w1-2"]);
    expect(r.doors[0]!.center).toEqual([1, 0]);
    expect(r.items[0]!.back_wall_id).toBe("w1-2");
    // d3 straddles the new corner. The stored reason names no IDs and no wall/door numbers, which a later split
    // or added opening would make wrong.
    expect(r.review).toEqual(["A door sits across the corner you added by splitting a wall; check which wall it belongs to"]);
    const later = splitWall(splitWall(r, "w3", 1), "w1-2", 1);
    expect(later.review[0]).toBe(r.review[0]);
    // Two doors across the same new corner: one line, not the same line twice.
    const two = splitWall(rectRoom(4, 3, { doors: [door("d3", "w1", [2.1, 0], 0.6), door("d4", "w1", [1.9, 0], 0.6)] }), "w1", 2);
    expect(two.review).toEqual(["A door sits across the corner you added by splitting a wall; check which wall it belongs to"]);
    expect(buildBoundary(r.walls).closed).toBe(true);
    // Dragging the new corner outwards keeps the loop closed and the door on the second part moves with it.
    const r2 = moveCorner(r, { wallId: "w1", end: "b" }, [2, -0.5]);
    expect(buildBoundary(r2.walls).ok).toBe(true);
    expect(r2.doors[1]!.wall_id).toBe("w1-2");
  });

  it("setWallOpen keeps the wall as a boundary edge", () => {
    const r = setWallOpen(base(), "w4", true);
    expect(wall(r, "w4").open).toBe(true);
    expect(wall(r, "w4").origin).toBe("user");
    const b = buildBoundary(r.walls);
    expect(b.closed).toBe(true);
    expect(b.edges.find((e) => e.wallId === "w4")!.open).toBe(true);
  });

  it("closeGap joins a small gap, bridges a big one, and clears only the gap review reason", () => {
    const small = base();
    small.walls[2] = { ...small.walls[2]!, b: [0.1, 3.05] };
    small.review = ["Walls don't close", "The bed looks too small"];
    const gap = buildBoundary(small.walls).gaps[0]!;
    const joined = closeGap(small, gap);
    expect(buildBoundary(joined.walls).closed).toBe(true);
    expect(joined.walls).toHaveLength(4);
    expect(joined.review).toEqual(["The bed looks too small"]);

    const big = base();
    big.walls[2] = { ...big.walls[2]!, b: [1.5, 3] };
    big.review = ["Walls don't close"];
    const bridged = closeGap(big, buildBoundary(big.walls).gaps[0]!);
    expect(bridged.walls).toHaveLength(5);
    expect(bridged.walls[4]).toMatchObject({ id: "w-gap-2", origin: "user", open: false });
    expect(buildBoundary(bridged.walls).ok).toBe(true);
    expect(bridged.review).toEqual([]);
  });

  it("an edit that doesn't fix the gap keeps the review reason", () => {
    const r0 = base();
    r0.walls[2] = { ...r0.walls[2]!, b: [1.5, 3] };
    r0.review = ["Walls don't close"];
    const r = setWallLength(r0, "w1", 4.5);
    expect(r.review).toEqual(["Walls don't close"]);
  });
});
