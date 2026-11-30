import type { Item, Room } from "@roomfit/schema";
import { toContext } from "./problems.js";
import type { RoomContext } from "./zones.js";
import { ENTRY_DEPTH } from "./zones.js";
import { bounds, dot, footprint, footprintAxes, footprintCorners, pointInPolygon, pointSegmentDistance, type Footprint } from "./vec.js";

/** Walkway width the checks require (metres). */
export const WALKWAY = 0.5;
/** Raster cell size for the walkway search (metres). */
export const WALK_CELL = 0.05;
/** An item counts as reachable when a walkway cell is within WALKWAY/2 + this of one of its edges (mockup value). */
export const REACH_SLACK = 0.13;

export interface WalkwayOptions {
  /** Items to treat as obstacles (defaults to the room's items). */
  items?: readonly Item[];
  /** Start only from this door or open wall id (defaults to every door and open wall). */
  entryId?: string;
  cell?: number;
  walkway?: number;
}

/** The walkable raster. Cell (i, j) has its centre at (originX + (i+0.5)·cell, originY + (j+0.5)·cell); index j·nx + i. */
export interface WalkGrid {
  originX: number;
  originY: number;
  cell: number;
  nx: number;
  ny: number;
  /** 1 where a person can stand with WALKWAY/2 clearance from walls and items. */
  free: Uint8Array;
  /** 1 where the cell is connected to an entry. */
  reached: Uint8Array;
}

export interface WalkwayResult {
  grid: WalkGrid;
  /** Ids of items with no walkway to any of their edges. */
  unreachable: string[];
  /** Square metres of floor connected to an entry. */
  openArea: number;
  /** False when the room has no door or open wall, or every entry is blocked; then nothing is reachable. */
  entryOk: boolean;
  /** Ids of the doors / open walls the search started from. */
  entryIds: string[];
}

/** @internal Prepared raster shared by `walkway` and `findSpots`. */
export interface WalkBase extends Omit<WalkGrid, "reached"> {
  half: number;
  lim: number;
  /** Cell indices to start the flood from (before items are added). */
  seedCells: Int32Array;
  entryIds: string[];
}

/** @internal Build the raster with walls (and the given items) blocked. */
export function walkBase(ctx: RoomContext, items: readonly Item[], opts: WalkwayOptions = {}): WalkBase {
  const cell = opts.cell ?? WALK_CELL;
  const half = (opts.walkway ?? WALKWAY) / 2;
  const poly = ctx.boundary.polygon;
  const pts = poly.length >= 3 ? poly : ctx.room.walls.flatMap((w) => [w.a, w.b]);
  const b = pts.length ? bounds(pts) : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const nx = Math.max(1, Math.ceil((b.maxX - b.minX) / cell - 1e-9));
  const ny = Math.max(1, Math.ceil((b.maxY - b.minY) / cell - 1e-9));
  const free = new Uint8Array(nx * ny);
  const solid = ctx.room.walls.filter((w) => !w.open);
  if (poly.length >= 3) {
    for (let j = 0; j < ny; j++) {
      const y = b.minY + (j + 0.5) * cell;
      for (let i = 0; i < nx; i++) {
        const x = b.minX + (i + 0.5) * cell;
        const p: [number, number] = [x, y];
        if (!pointInPolygon(p, poly)) continue;
        let ok = true;
        for (const w of solid) {
          if (pointSegmentDistance(p, w.a, w.b) < half) {
            ok = false;
            break;
          }
        }
        if (ok) free[j * nx + i] = 1;
      }
    }
  }
  const base: WalkBase = {
    originX: b.minX,
    originY: b.minY,
    cell,
    nx,
    ny,
    free,
    half,
    lim: half + REACH_SLACK,
    seedCells: new Int32Array(0),
    entryIds: [],
  };

  // Seeds: free cells just inside each entry, before furniture is placed (furniture is applied below).
  const entries = ctx.entries.filter((e) => !opts.entryId || e.id === opts.entryId);
  const seeds: number[] = [];
  for (const e of entries) {
    const reach = Math.max(e.width / 2, 0) + cell;
    const corners = [
      [e.center[0] + e.u[0] * reach, e.center[1] + e.u[1] * reach],
      [e.center[0] - e.u[0] * reach, e.center[1] - e.u[1] * reach],
      [e.center[0] + e.u[0] * reach + e.n[0] * ENTRY_DEPTH, e.center[1] + e.u[1] * reach + e.n[1] * ENTRY_DEPTH],
      [e.center[0] - e.u[0] * reach + e.n[0] * ENTRY_DEPTH, e.center[1] - e.u[1] * reach + e.n[1] * ENTRY_DEPTH],
    ] as [number, number][];
    const eb = bounds(corners);
    const [i0, i1, j0, j1] = cellRange(base, eb.minX, eb.maxX, eb.minY, eb.maxY);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * nx + i;
        if (!free[k]) continue;
        const d: [number, number] = [b.minX + (i + 0.5) * cell - e.center[0], b.minY + (j + 0.5) * cell - e.center[1]];
        const along = dot(d, e.u);
        const into = dot(d, e.n);
        if (Math.abs(along) <= e.width / 2 && into > 0 && into <= ENTRY_DEPTH) seeds.push(k);
      }
    }
  }
  base.seedCells = Int32Array.from(seeds);
  base.entryIds = entries.map((e) => e.id);
  for (const it of items) blockFootprint(base, footprint(it), free);
  return base;
}

function cellRange(g: Omit<WalkGrid, "reached" | "free">, x0: number, x1: number, y0: number, y1: number): [number, number, number, number] {
  return [
    Math.max(0, Math.floor((x0 - g.originX) / g.cell)),
    Math.min(g.nx - 1, Math.floor((x1 - g.originX) / g.cell)),
    Math.max(0, Math.floor((y0 - g.originY) / g.cell)),
    Math.min(g.ny - 1, Math.floor((y1 - g.originY) / g.cell)),
  ];
}

/** @internal Clear cells within WALKWAY/2 of the footprint (square inflation in the item's frame, as in the mockup). */
export function blockFootprint(base: WalkBase, f: Footprint, free: Uint8Array): void {
  const [ux, uy] = footprintAxes(f);
  const hw = f.width / 2 + base.half;
  const hd = f.depth / 2 + base.half;
  const bb = bounds(footprintCorners({ ...f, width: hw * 2, depth: hd * 2 }));
  const [i0, i1, j0, j1] = cellRange(base, bb.minX, bb.maxX, bb.minY, bb.maxY);
  for (let j = j0; j <= j1; j++) {
    const y = base.originY + (j + 0.5) * base.cell - f.center[1];
    for (let i = i0; i <= i1; i++) {
      const x = base.originX + (i + 0.5) * base.cell - f.center[0];
      const lx = x * ux[0] + y * ux[1];
      const ly = x * uy[0] + y * uy[1];
      if (lx > -hw && lx < hw && ly > -hd && ly < hd) free[j * base.nx + i] = 0;
    }
  }
}

/** @internal 4-neighbour flood fill from the seeds over `free`. */
export function flood(base: WalkBase, free: Uint8Array): Uint8Array {
  const { nx, ny } = base;
  const reached = new Uint8Array(nx * ny);
  const stack = new Int32Array(nx * ny);
  let top = 0;
  for (const s of base.seedCells) {
    if (free[s] && !reached[s]) {
      reached[s] = 1;
      stack[top++] = s;
    }
  }
  while (top > 0) {
    const c = stack[--top]!;
    const i = c % nx;
    const j = (c - i) / nx;
    if (i > 0 && free[c - 1] && !reached[c - 1]) {
      reached[c - 1] = 1;
      stack[top++] = c - 1;
    }
    if (i < nx - 1 && free[c + 1] && !reached[c + 1]) {
      reached[c + 1] = 1;
      stack[top++] = c + 1;
    }
    if (j > 0 && free[c - nx] && !reached[c - nx]) {
      reached[c - nx] = 1;
      stack[top++] = c - nx;
    }
    if (j < ny - 1 && free[c + nx] && !reached[c + nx]) {
      reached[c + nx] = 1;
      stack[top++] = c + nx;
    }
  }
  return reached;
}

/** @internal Is some reached cell within `lim` of the footprint's edges? */
export function canReach(base: WalkBase, reached: Uint8Array, f: Footprint): boolean {
  const [ux, uy] = footprintAxes(f);
  const hw = f.width / 2;
  const hd = f.depth / 2;
  const lim = base.lim;
  const bb = bounds(footprintCorners({ ...f, width: f.width + 2 * lim, depth: f.depth + 2 * lim }));
  const [i0, i1, j0, j1] = cellRange(base, bb.minX, bb.maxX, bb.minY, bb.maxY);
  const lim2 = lim * lim;
  for (let j = j0; j <= j1; j++) {
    const y = base.originY + (j + 0.5) * base.cell - f.center[1];
    for (let i = i0; i <= i1; i++) {
      if (!reached[j * base.nx + i]) continue;
      const x = base.originX + (i + 0.5) * base.cell - f.center[0];
      const lx = x * ux[0] + y * ux[1];
      const ly = x * uy[0] + y * uy[1];
      const dx = Math.max(Math.abs(lx) - hw, 0);
      const dy = Math.max(Math.abs(ly) - hd, 0);
      if (dx * dx + dy * dy <= lim2) return true;
    }
  }
  return false;
}

/**
 * Port of the mockup's `reach`: rasterize the room, keep cells with a 50 cm walkway (WALKWAY/2 from walls and
 * items), flood from just inside each door / open wall, and report items with no walkway next to any edge.
 */
export function walkway(room: Room | RoomContext, opts: WalkwayOptions = {}): WalkwayResult {
  const ctx = toContext(room);
  const items = opts.items ?? ctx.room.items;
  const base = walkBase(ctx, items, opts);
  const reached = flood(base, base.free);
  let count = 0;
  for (let k = 0; k < reached.length; k++) count += reached[k]!;
  // A headboard stands behind a bed and is never walked up to, so it doesn't need a walkway.
  const unreachable = items.filter((it) => it.type !== "headboard" && !canReach(base, reached, footprint(it))).map((it) => it.id);
  const { originX, originY, cell, nx, ny, free } = base;
  return {
    grid: { originX, originY, cell, nx, ny, free, reached },
    unreachable,
    openArea: count * cell * cell,
    entryOk: count > 0,
    entryIds: base.entryIds,
  };
}
