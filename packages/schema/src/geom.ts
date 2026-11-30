import type { Vec2 } from "./room.js";

/**
 * Small floor-plan helpers used by conversion and validation.
 * Kept local to the schema package on purpose (packages/geometry is separate).
 */

export interface Segment {
  a: Vec2;
  b: Vec2;
}

export function dist(p: Vec2, q: Vec2): number {
  return Math.hypot(p[0] - q[0], p[1] - q[1]);
}

/**
 * Largest gap between a wall endpoint and the nearest endpoint of any other wall.
 * 0 for a perfectly closed outline. Order-independent.
 */
export function largestWallGap(walls: Segment[]): number {
  if (walls.length < 2) return Infinity;
  let worst = 0;
  walls.forEach((w, i) => {
    for (const p of [w.a, w.b]) {
      let best = Infinity;
      walls.forEach((o, j) => {
        if (j !== i) best = Math.min(best, dist(p, o.a), dist(p, o.b));
      });
      worst = Math.max(worst, best);
    }
  });
  return worst;
}

/**
 * Chains walls end to end (greedy nearest endpoint) into one outline polygon.
 * Works for walls listed in any order or direction; a gap is bridged by a straight edge.
 */
export function wallOutline(walls: Segment[]): Vec2[] {
  const first = walls[0];
  if (!first) return [];
  const used = new Set<number>([0]);
  const pts: Vec2[] = [first.a, first.b];
  let end = first.b;
  while (used.size < walls.length) {
    let bestI = -1;
    let bestD = Infinity;
    let flip = false;
    walls.forEach((w, i) => {
      if (used.has(i)) return;
      const da = dist(end, w.a);
      const db = dist(end, w.b);
      if (da < bestD) [bestI, bestD, flip] = [i, da, false];
      if (db < bestD) [bestI, bestD, flip] = [i, db, true];
    });
    const w = walls[bestI]!;
    used.add(bestI);
    const [p, q] = flip ? [w.b, w.a] : [w.a, w.b];
    if (dist(end, p) > 1e-6) pts.push(p);
    pts.push(q);
    end = q;
  }
  const last = pts[pts.length - 1]!;
  if (pts.length > 1 && dist(last, pts[0]!) < 1e-6) pts.pop();
  return pts;
}

/** Even-odd ray casting. Points exactly on an edge may land either way. */
export function pointInPolygon(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from a point to a segment. */
export function distToSegment(p: Vec2, s: Segment): number {
  const dx = s.b[0] - s.a[0];
  const dy = s.b[1] - s.a[1];
  const L2 = dx * dx + dy * dy;
  const t = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / L2));
  return dist(p, [s.a[0] + t * dx, s.a[1] + t * dy]);
}
