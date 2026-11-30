import { describe, expect, it } from "vitest";
import {
  buildBoundary,
  footprintCorners,
  isSelfIntersecting,
  pointInPolygon,
  pointSegmentDistance,
  polygonArea,
  rectsOverlap,
  segmentDistance,
  signedArea,
  type Footprint,
} from "../src/index.js";
import { deg, wallsFrom } from "./helpers.js";
import type { Vec2 } from "@roomfit/schema";

const L: Vec2[] = [
  [0, 0],
  [4, 0],
  [4, 2],
  [2, 2],
  [2, 4],
  [0, 4],
];

describe("footprints and overlap", () => {
  it("rotates corners about the centre (CCW angles, back-left first)", () => {
    const c = footprintCorners({ center: [1, 1], angle: deg(90), width: 2, depth: 1 });
    expect(c[0][0]).toBeCloseTo(1.5);
    expect(c[0][1]).toBeCloseTo(0);
    expect(c[2][0]).toBeCloseTo(0.5);
    expect(c[2][1]).toBeCloseTo(2);
  });

  it("detects overlap of rotated rects that axis-aligned boxes would miss and vice versa", () => {
    const a: Footprint = { center: [0, 0], angle: deg(45), width: 2, depth: 0.2 };
    // The bounding boxes overlap, but the thin diagonal bar passes by the small square.
    const b: Footprint = { center: [0.6, -0.6], angle: 0, width: 0.4, depth: 0.4 };
    expect(rectsOverlap(a, b)).toBe(false);
    const c: Footprint = { center: [0.5, 0.5], angle: deg(30), width: 0.4, depth: 0.4 };
    expect(rectsOverlap(a, c)).toBe(true);
  });

  it("treats touching as no overlap, and supports clearance and tolerance", () => {
    const a: Footprint = { center: [0, 0], angle: 0, width: 1, depth: 1 };
    const b: Footprint = { center: [1, 0], angle: 0, width: 1, depth: 1 };
    expect(rectsOverlap(a, b)).toBe(false);
    const near: Footprint = { ...b, center: [1.04, 0] };
    expect(rectsOverlap(a, near, 0.05)).toBe(true);
    expect(rectsOverlap(a, near, 0.03)).toBe(false);
    const into: Footprint = { ...b, center: [0.996, 0] };
    expect(rectsOverlap(a, into)).toBe(true);
    expect(rectsOverlap(a, into, -0.005)).toBe(false);
  });

  it("handles two items rotated 30° and 45°", () => {
    const a: Footprint = { center: [1, 1], angle: deg(30), width: 1.2, depth: 0.6 };
    const b: Footprint = { center: [1.9, 1.5], angle: deg(45), width: 0.8, depth: 0.5 };
    expect(rectsOverlap(a, b)).toBe(true);
    expect(rectsOverlap(a, { ...b, center: [2.3, 1.8] })).toBe(false);
  });
});

describe("polygons and segments", () => {
  it("point in polygon for an L-shaped room", () => {
    expect(pointInPolygon([1, 1], L)).toBe(true);
    expect(pointInPolygon([3, 3], L)).toBe(false);
    expect(pointInPolygon([1, 3.5], L)).toBe(true);
  });

  it("area, orientation and self-intersection", () => {
    expect(polygonArea(L)).toBeCloseTo(12);
    expect(signedArea(L)).toBeGreaterThan(0);
    expect(isSelfIntersecting(L)).toBe(false);
    const bowtie: Vec2[] = [
      [0, 0],
      [2, 2],
      [2, 0],
      [0, 2],
    ];
    expect(isSelfIntersecting(bowtie)).toBe(true);
  });

  it("segment distances", () => {
    expect(pointSegmentDistance([1, 1], [0, 0], [2, 0])).toBeCloseTo(1);
    expect(pointSegmentDistance([3, 0], [0, 0], [2, 0])).toBeCloseTo(1);
    expect(segmentDistance([0, 0], [2, 0], [1, -1], [1, 1])).toBe(0);
    expect(segmentDistance([0, 0], [1, 0], [2, 1], [3, 1])).toBeCloseTo(Math.SQRT2);
  });
});

describe("buildBoundary", () => {
  it("chains walls given in any order and direction into a CCW loop", () => {
    const walls = wallsFrom(L);
    const shuffled = [walls[3]!, { ...walls[0]!, a: walls[0]!.b, b: walls[0]!.a }, walls[5]!, walls[1]!, walls[4]!, walls[2]!];
    // Wobble an endpoint by 2 cm: still the same corner.
    shuffled[3] = { ...shuffled[3]!, a: [4.02, 0.01] };
    const b = buildBoundary(shuffled);
    expect(b.closed).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.gaps).toEqual([]);
    expect(b.polygon).toHaveLength(6);
    expect(signedArea(b.polygon)).toBeGreaterThan(0);
    expect(b.area).toBeCloseTo(12, 1);
  });

  it("reports a gap when a wall is missing a piece", () => {
    const walls = wallsFrom([
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ]);
    walls[2] = { ...walls[2]!, b: [0.6, 3] }; // top wall stops 60 cm short
    const b = buildBoundary(walls);
    expect(b.closed).toBe(false);
    expect(b.ok).toBe(false);
    expect(b.gaps).toHaveLength(1);
    expect(b.gaps[0]!.length).toBeCloseTo(0.6);
    expect(b.edges.filter((e) => e.wallId === null)).toHaveLength(1);
    expect(pointInPolygon([2, 1.5], b.polygon)).toBe(true);
  });

  it("keeps open walls as passable edges of a closed boundary", () => {
    const walls = wallsFrom(L);
    walls[3] = { ...walls[3]!, open: true };
    const b = buildBoundary(walls);
    expect(b.closed).toBe(true);
    expect(b.edges.find((e) => e.wallId === walls[3]!.id)!.open).toBe(true);
  });

  it("reports self-intersection", () => {
    const b = buildBoundary(
      wallsFrom([
        [0, 0],
        [3, 3],
        [3, 0],
        [0, 3],
      ]),
    );
    expect(b.closed).toBe(true);
    expect(b.selfIntersecting).toBe(true);
    expect(b.ok).toBe(false);
  });
});
