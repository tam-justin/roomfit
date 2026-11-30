import { describe, expect, it } from "vitest";
import { distToSegment, largestWallGap, pointInPolygon, wallOutline } from "../src/geom.js";
import type { Vec2 } from "../src/room.js";

const seg = (a: Vec2, b: Vec2) => ({ a, b });
const square = [seg([0, 0], [2, 0]), seg([2, 0], [2, 2]), seg([2, 2], [0, 2]), seg([0, 2], [0, 0])];

describe("geom helpers", () => {
  it("largestWallGap is 0 for a closed loop and the gap size for an open one", () => {
    expect(largestWallGap(square)).toBe(0);
    const open = [...square.slice(0, 3), seg([0, 2], [0, 0.5])];
    expect(largestWallGap(open)).toBeCloseTo(0.5);
    expect(largestWallGap(square.slice(0, 1))).toBe(Infinity);
  });

  it("wallOutline chains walls given in any order and direction", () => {
    const shuffled = [square[2]!, seg([2, 0], [0, 0]), square[3]!, seg([2, 2], [2, 0])];
    const poly = wallOutline(shuffled);
    expect(poly).toHaveLength(4);
    expect(pointInPolygon([1, 1], poly)).toBe(true);
    expect(pointInPolygon([3, 1], poly)).toBe(false);
  });

  it("pointInPolygon handles a concave L shape", () => {
    const L: Vec2[] = [[0, 0], [5, 0], [5, 2.5], [2.5, 2.5], [2.5, 4.5], [0, 4.5]];
    expect(pointInPolygon([1, 4], L)).toBe(true);
    expect(pointInPolygon([4, 4], L)).toBe(false);
    expect(pointInPolygon([4, 1], L)).toBe(true);
  });

  it("distToSegment clamps to the endpoints", () => {
    expect(distToSegment([1, 1], seg([0, 0], [2, 0]))).toBe(1);
    expect(distToSegment([3, 0], seg([0, 0], [2, 0]))).toBe(1);
    expect(distToSegment([1, 0], seg([1, 0], [1, 0]))).toBe(0);
  });
});
