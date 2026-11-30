import type { Vec2, Wall } from "@roomfit/schema";
import { dist, polygonArea, selfIntersections, signedArea } from "./vec.js";

/** Wall ends closer than this (metres) are treated as the same corner. */
export const CORNER_TOLERANCE = 0.05;

export type WallEnd = "a" | "b";

/** One end of one wall. */
export interface WallEndRef {
  wallId: string;
  end: WallEnd;
}

/** A missing piece of wall between two dangling wall ends. */
export interface Gap {
  a: Vec2;
  b: Vec2;
  length: number;
  from: WallEndRef;
  to: WallEndRef;
}

/** One edge of the room outline, oriented CCW (interior on the left). */
export interface BoundaryEdge {
  a: Vec2;
  b: Vec2;
  /** The wall this edge comes from, or null when it is a gap closed by a straight line. */
  wallId: string | null;
  /** Passable (open wall or gap). Still an edge of the boundary. */
  open: boolean;
}

export interface Boundary {
  /** Outline vertices in CCW order. Gaps are closed with straight lines so inside tests still work. */
  polygon: Vec2[];
  edges: BoundaryEdge[];
  /** True when the walls form one loop with no gaps. */
  closed: boolean;
  gaps: Gap[];
  selfIntersecting: boolean;
  /** Corners where more than two walls meet. */
  branching: boolean;
  /** Walls that are not part of the main outline (inner loops, stray pieces). They still block items. */
  strayWallIds: string[];
  area: number;
  /** closed, simple, and at least three corners. Checks on a room whose boundary is not ok are a best guess. */
  ok: boolean;
}

interface Endpoint {
  wall: number;
  end: WallEnd;
  p: Vec2;
}

/**
 * Build the room outline from walls given in any order and direction.
 * Ends within `tolerance` are joined into one corner; dangling ends are paired by distance into gaps.
 */
export function buildBoundary(walls: readonly Wall[], tolerance = CORNER_TOLERANCE): Boundary {
  const ends: Endpoint[] = [];
  walls.forEach((w, i) => {
    ends.push({ wall: i, end: "a", p: w.a }, { wall: i, end: "b", p: w.b });
  });

  // Cluster endpoints into corners (union-find).
  const parent = ends.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (let i = 0; i < ends.length; i++) {
    for (let j = i + 1; j < ends.length; j++) {
      if (dist(ends[i]!.p, ends[j]!.p) <= tolerance) parent[find(i)] = find(j);
    }
  }
  const vertexOf = new Map<number, number>();
  const vertices: { sum: Vec2; n: number; ends: number[] }[] = [];
  ends.forEach((_, i) => {
    const r = find(i);
    let v = vertexOf.get(r);
    if (v === undefined) {
      v = vertices.length;
      vertexOf.set(r, v);
      vertices.push({ sum: [0, 0], n: 0, ends: [] });
    }
    const vert = vertices[v]!;
    vert.sum = [vert.sum[0] + ends[i]!.p[0], vert.sum[1] + ends[i]!.p[1]];
    vert.n++;
    vert.ends.push(i);
  });
  const pos: Vec2[] = vertices.map((v) => [v.sum[0] / v.n, v.sum[1] / v.n]);
  const vtx = (endIdx: number) => vertexOf.get(find(endIdx))!;

  // Graph edges: walls (skip degenerate ones) and gap closures.
  interface GEdge {
    u: number;
    v: number;
    wall: number | null;
  }
  const gedges: GEdge[] = [];
  walls.forEach((_, i) => {
    const u = vtx(2 * i);
    const v = vtx(2 * i + 1);
    if (u !== v) gedges.push({ u, v, wall: i });
  });
  const degree = new Array<number>(vertices.length).fill(0);
  for (const e of gedges) {
    degree[e.u]!++;
    degree[e.v]!++;
  }
  const branching = degree.some((d) => d > 2);

  // Pair dangling corners (degree 1) greedily by distance.
  const dangling = degree.map((d, i) => (d === 1 ? i : -1)).filter((i) => i >= 0);
  const pairs: [number, number, number][] = [];
  for (let i = 0; i < dangling.length; i++) {
    for (let j = i + 1; j < dangling.length; j++) {
      pairs.push([dangling[i]!, dangling[j]!, dist(pos[dangling[i]!]!, pos[dangling[j]!]!)]);
    }
  }
  pairs.sort((x, y) => x[2] - y[2]);
  const paired = new Set<number>();
  const gaps: Gap[] = [];
  const endRefAt = (v: number): WallEndRef => {
    const e = ends[vertices[v]!.ends[0]!]!;
    return { wallId: walls[e.wall]!.id, end: e.end };
  };
  for (const [u, v, d] of pairs) {
    if (paired.has(u) || paired.has(v)) continue;
    paired.add(u);
    paired.add(v);
    gedges.push({ u, v, wall: null });
    gaps.push({ a: pos[u]!, b: pos[v]!, length: d, from: endRefAt(u), to: endRefAt(v) });
  }
  const unpaired = dangling.some((v) => !paired.has(v));

  // Walk the graph into loops (or paths when something can't be closed).
  const adj: number[][] = vertices.map(() => []);
  gedges.forEach((e, i) => {
    adj[e.u]!.push(i);
    adj[e.v]!.push(i);
  });
  const used = new Array<boolean>(gedges.length).fill(false);
  interface Walk {
    verts: number[];
    edges: number[];
    cycle: boolean;
  }
  const walks: Walk[] = [];
  for (let s = 0; s < gedges.length; s++) {
    if (used[s]) continue;
    // Start paths at a dead end if this component has one, so the walk covers it in one piece.
    let startEdge = s;
    let startVert = gedges[s]!.u;
    const deadEnd = findDeadEnd(s, gedges, adj, used);
    if (deadEnd) {
      startEdge = deadEnd.edge;
      startVert = deadEnd.vert;
    }
    const verts = [startVert];
    const es: number[] = [];
    let cur = startVert;
    let e: number | undefined = startEdge;
    while (e !== undefined) {
      used[e] = true;
      es.push(e);
      const ge: GEdge = gedges[e]!;
      cur = ge.u === cur ? ge.v : ge.u;
      if (cur === startVert) break;
      verts.push(cur);
      e = adj[cur]!.find((k) => !used[k]);
    }
    walks.push({ verts, edges: es, cycle: cur === startVert && es.length >= 3 });
  }

  // Main outline: the cycle enclosing the largest area (else the longest path).
  const polyOf = (w: Walk) => w.verts.map((v) => pos[v]!);
  let main: Walk | undefined;
  let best = -1;
  for (const w of walks) {
    const score = (w.cycle ? 1e6 : 0) + (w.cycle ? polygonArea(polyOf(w)) : w.edges.length);
    if (score > best) {
      best = score;
      main = w;
    }
  }

  let polygon: Vec2[] = [];
  let edges: BoundaryEdge[] = [];
  const mainWalls = new Set<number>();
  if (main) {
    polygon = polyOf(main);
    edges = main.edges.map((ei, k) => {
      const ge = gedges[ei]!;
      if (ge.wall !== null) mainWalls.add(ge.wall);
      const wall = ge.wall === null ? null : walls[ge.wall]!;
      return {
        a: pos[main.verts[k]!]!,
        b: pos[main.verts[(k + 1) % main.verts.length]!]!,
        wallId: wall ? wall.id : null,
        open: wall ? wall.open : true,
      };
    });
    if (!main.cycle && polygon.length >= 2) {
      // Close an unclosable path with an implied straight gap so inside tests still work.
      const a = polygon[polygon.length - 1]!;
      const b = polygon[0]!;
      edges = edges.slice(0, polygon.length - 1);
      edges.push({ a, b, wallId: null, open: true });
      gaps.push({
        a,
        b,
        length: dist(a, b),
        from: endRefAt(main.verts[main.verts.length - 1]!),
        to: endRefAt(main.verts[0]!),
      });
    }
    if (signedArea(polygon) < 0) {
      polygon = polygon.slice().reverse();
      edges = edges
        .slice()
        .reverse()
        .map((e) => ({ ...e, a: e.b, b: e.a }));
    }
  }

  const mainGaps = edges.some((e) => e.wallId === null);
  const closed = !!main && main.cycle && !mainGaps && !unpaired;
  const selfIntersecting = polygon.length >= 4 && selfIntersections(polygon).length > 0;
  const strayWallIds = walls.filter((_, i) => !mainWalls.has(i)).map((w) => w.id);
  return {
    polygon,
    edges,
    closed,
    gaps,
    selfIntersecting,
    branching,
    strayWallIds,
    area: polygon.length >= 3 ? polygonArea(polygon) : 0,
    ok: closed && !selfIntersecting && polygon.length >= 3,
  };
}

function findDeadEnd(
  s: number,
  gedges: { u: number; v: number }[],
  adj: number[][],
  used: boolean[],
): { edge: number; vert: number } | undefined {
  // Flood the component of edge s and look for a vertex with exactly one unused edge.
  const seen = new Set<number>();
  const stack = [gedges[s]!.u, gedges[s]!.v];
  while (stack.length) {
    const v = stack.pop()!;
    if (seen.has(v)) continue;
    seen.add(v);
    const free = adj[v]!.filter((k) => !used[k]);
    if (free.length === 1) return { edge: free[0]!, vert: v };
    for (const k of free) {
      const e = gedges[k]!;
      stack.push(e.u === v ? e.v : e.u);
    }
  }
  return undefined;
}
