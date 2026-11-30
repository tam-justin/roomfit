import type { Item, Vec2 } from "@roomfit/schema";

/** Geometry primitives. Everything is in metres on the floor plane; angles in radians, CCW from +x. */

export const EPS = 1e-9;

export const add = (a: Vec2, b: Vec2): Vec2 => [a[0] + b[0], a[1] + b[1]];
export const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const scale = (a: Vec2, k: number): Vec2 => [a[0] * k, a[1] * k];
export const dot = (a: Vec2, b: Vec2): number => a[0] * b[0] + a[1] * b[1];
export const cross = (a: Vec2, b: Vec2): number => a[0] * b[1] - a[1] * b[0];
export const len = (a: Vec2): number => Math.hypot(a[0], a[1]);
export const dist = (a: Vec2, b: Vec2): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const normalize = (a: Vec2): Vec2 => {
  const l = len(a);
  return l < EPS ? [0, 0] : [a[0] / l, a[1] / l];
};
/** Rotate a vector CCW by `angle` radians. */
export const rotate = (a: Vec2, angle: number): Vec2 => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [a[0] * c - a[1] * s, a[0] * s + a[1] * c];
};
/** Left-hand perpendicular (CCW 90°). */
export const perp = (a: Vec2): Vec2 => [-a[1], a[0]];

/** A rotated rectangle on the floor. `width` runs along the local x axis (rotated by `angle`), `depth` along local y. */
export interface Footprint {
  center: Vec2;
  angle: number;
  width: number;
  depth: number;
}

/** An item's floor footprint. Local +y is the item's front; local -y is its back. */
export function footprint(item: Pick<Item, "center" | "angle" | "size">): Footprint {
  return { center: item.center, angle: item.angle, width: item.size[0], depth: item.size[1] };
}

/** Grow (or shrink, with a negative amount) a footprint on every side. */
export function inflate(f: Footprint, amount: number): Footprint {
  return { ...f, width: Math.max(0, f.width + 2 * amount), depth: Math.max(0, f.depth + 2 * amount) };
}

/** Unit vectors of the footprint's local x (width) and y (depth, towards the front) axes. */
export function footprintAxes(f: Footprint): [Vec2, Vec2] {
  const c = Math.cos(f.angle);
  const s = Math.sin(f.angle);
  return [
    [c, s],
    [-s, c],
  ];
}

/**
 * Corners in CCW order: back-left, back-right, front-right, front-left
 * (local (-w/2,-d/2), (w/2,-d/2), (w/2,d/2), (-w/2,d/2)).
 */
export function footprintCorners(f: Footprint): [Vec2, Vec2, Vec2, Vec2] {
  const [ux, uy] = footprintAxes(f);
  const hw = f.width / 2;
  const hd = f.depth / 2;
  const at = (sx: number, sy: number): Vec2 => [
    f.center[0] + ux[0] * hw * sx + uy[0] * hd * sy,
    f.center[1] + ux[1] * hw * sx + uy[1] * hd * sy,
  ];
  return [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
}

/** Axis-aligned bounds of a set of points. */
export function bounds(points: readonly Vec2[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function project(points: readonly Vec2[], axis: Vec2): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    const v = dot(p, axis);
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

/**
 * Separating-axis test for two convex polygons given as point lists (a segment is a 2-point polygon).
 * Returns true when the shapes overlap by more than `-clearance` on every axis:
 * - clearance = 0: any positive-area overlap counts (touching does not);
 * - clearance > 0: shapes closer than `clearance` count as overlapping (required gap);
 * - clearance < 0: up to `-clearance` of penetration is tolerated (the mockup's 5 mm slack is clearance = -0.005).
 * With a positive clearance this is the square (not rounded) inflation used by the mockup.
 * For a segment, touching the other shape counts as overlapping.
 */
export function convexOverlap(a: readonly Vec2[], b: readonly Vec2[], clearance = 0): boolean {
  const axes: Vec2[] = [];
  for (const poly of [a, b]) {
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const p = poly[i]!;
      const q = poly[(i + 1) % n]!;
      const e = sub(q, p);
      if (len(e) < EPS) continue;
      axes.push(normalize(perp(e)));
      if (n === 2) {
        axes.push(normalize(e));
        break;
      }
    }
  }
  for (const axis of axes) {
    const [a0, a1] = project(a, axis);
    const [b0, b1] = project(b, axis);
    const overlap = Math.min(a1, b1) - Math.max(a0, b0);
    // A segment has zero width across its own normal: there, touching counts (otherwise nothing could ever hit it).
    const flat = a1 - a0 < 1e-12 || b1 - b0 < 1e-12;
    if (flat ? overlap < -clearance - 1e-12 : overlap <= -clearance + 1e-12) return false;
  }
  return true;
}

/** Do two rotated rectangles overlap? See {@link convexOverlap} for the meaning of `clearance`. */
export function rectsOverlap(a: Footprint, b: Footprint, clearance = 0): boolean {
  const reach = (Math.hypot(a.width, a.depth) + Math.hypot(b.width, b.depth)) / 2 + Math.max(clearance, 0) * Math.SQRT2;
  if (dist(a.center, b.center) > reach) return false;
  return convexOverlap(footprintCorners(a), footprintCorners(b), clearance);
}

/** Does segment p–q pass through (or within `clearance` of) the rectangle? */
export function segmentHitsRect(p: Vec2, q: Vec2, f: Footprint, clearance = 0): boolean {
  if (pointSegmentDistance(f.center, p, q) > Math.hypot(f.width, f.depth) / 2 + Math.max(clearance, 0) * Math.SQRT2) return false;
  return convexOverlap([p, q], footprintCorners(f), clearance);
}

/** Even-odd point-in-polygon test. Points exactly on an edge may go either way. */
export function pointInPolygon(pt: Vec2, poly: readonly Vec2[]): boolean {
  let inside = false;
  const [x, y] = pt;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Closest point to `pt` on segment a–b, and the parameter t in [0, 1]. */
export function closestOnSegment(pt: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number } {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  const t = l2 < EPS ? 0 : Math.max(0, Math.min(1, dot(sub(pt, a), ab) / l2));
  return { point: add(a, scale(ab, t)), t };
}

/** Distance from a point to segment a–b. */
export function pointSegmentDistance(pt: Vec2, a: Vec2, b: Vec2): number {
  return dist(pt, closestOnSegment(pt, a, b).point);
}

/** Do segments p1–p2 and q1–q2 properly cross or touch? */
export function segmentsIntersect(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2, eps = 1e-9): boolean {
  const d1 = cross(sub(q2, q1), sub(p1, q1));
  const d2 = cross(sub(q2, q1), sub(p2, q1));
  const d3 = cross(sub(p2, p1), sub(q1, p1));
  const d4 = cross(sub(p2, p1), sub(q2, p1));
  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) {
    return true;
  }
  const on = (a: Vec2, b: Vec2, c: Vec2, d: number) =>
    Math.abs(d) <= eps &&
    Math.min(a[0], b[0]) - eps <= c[0] &&
    c[0] <= Math.max(a[0], b[0]) + eps &&
    Math.min(a[1], b[1]) - eps <= c[1] &&
    c[1] <= Math.max(a[1], b[1]) + eps;
  return on(q1, q2, p1, d1) || on(q1, q2, p2, d2) || on(p1, p2, q1, d3) || on(p1, p2, q2, d4);
}

/** Shortest distance between segments p1–p2 and q1–q2 (0 when they cross). */
export function segmentDistance(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2): number {
  if (segmentsIntersect(p1, p2, q1, q2)) return 0;
  return Math.min(
    pointSegmentDistance(p1, q1, q2),
    pointSegmentDistance(p2, q1, q2),
    pointSegmentDistance(q1, p1, p2),
    pointSegmentDistance(q2, p1, p2),
  );
}

/** Signed polygon area (positive when the vertices run CCW). */
export function signedArea(poly: readonly Vec2[]): number {
  let s = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    s += poly[j]![0] * poly[i]![1] - poly[i]![0] * poly[j]![1];
  }
  return s / 2;
}

/** Unsigned polygon area. */
export function polygonArea(poly: readonly Vec2[]): number {
  return Math.abs(signedArea(poly));
}

/**
 * Pairs of non-adjacent polygon edges (by index; edge i runs from vertex i to vertex i+1) that cross or touch.
 * Empty for a simple polygon.
 */
export function selfIntersections(poly: readonly Vec2[]): [number, number][] {
  const n = poly.length;
  const out: [number, number][] = [];
  if (n < 4) return out;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsIntersect(poly[i]!, poly[(i + 1) % n]!, poly[j]!, poly[(j + 1) % n]!)) out.push([i, j]);
    }
  }
  return out;
}

/** True when the polygon's edges cross each other. */
export function isSelfIntersecting(poly: readonly Vec2[]): boolean {
  return selfIntersections(poly).length > 0;
}

/** Wrap an angle to (-π, π]. */
export function normalizeAngle(a: number): number {
  let r = a % (2 * Math.PI);
  if (r <= -Math.PI) r += 2 * Math.PI;
  if (r > Math.PI) r -= 2 * Math.PI;
  return r;
}
