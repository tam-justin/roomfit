import type { Item, Room, Vec2 } from "@roomfit/schema";
import { boundaryIssue } from "./checks.js";
import { itemRefs } from "./names.js";
import { toContext, TOLERANCE, wallHit } from "./problems.js";
import { blockFootprint, canReach, flood, walkBase, WALKWAY } from "./reach.js";
import { formatLength, type Units } from "./units.js";
import {
  add,
  bounds,
  convexOverlap,
  dist,
  dot,
  footprint,
  footprintAxes,
  footprintCorners,
  len,
  normalize,
  normalizeAngle,
  perp,
  rectsOverlap,
  scale,
  segmentHitsRect,
  sub,
  type Footprint,
} from "./vec.js";
import { blocksWindow, type RoomContext } from "./zones.js";

/** Size of the thing to place, metres. `width` runs along the item's local x axis. */
export interface FitSpec {
  width: number;
  depth: number;
  height: number;
}

export interface FindSpotsOptions {
  /** Grid step for candidate centres (default 0.1 m). */
  grid?: number;
  /** Rotation step in degrees (default 15). */
  angleStepDeg?: number;
  /** Gap kept from walls, other items and door swings (default 0.05 m). */
  margin?: number;
  /** Most spots to return (default 8). */
  maxSpots?: number;
  /** Walkway width that must connect the entry to the new item (default 0.5 m). */
  walkway?: number;
  /** Route from this door / open wall only (default: any). */
  entryId?: string;
  /** Pretend the room is empty (the mockup's "start from an empty room"). */
  ignoreItems?: boolean;
  /** Leave these items out, e.g. the item being moved. */
  excludeItemIds?: readonly string[];
  /** Units used in messages (default "ft"). */
  units?: Units;
}

/** A place where the item fits. */
export interface Spot {
  center: Vec2;
  /** Radians. When the spot is against a wall, the item's back (local -y) faces that wall. */
  angle: number;
  size: [number, number, number];
  /** Higher is better; spots come best first. */
  score: number;
  /** Plain descriptions, e.g. "Against a wall", "In a corner", plus any uncertainty. */
  notes: string[];
  /** Walls the item stands against. */
  wallIds: string[];
  /** Why this spot can't be trusted fully, or null. */
  uncertain: string | null;
}

export type FitCheck = "ceiling" | "room" | "items" | "door" | "window" | "against_wall" | "walkway";

export interface FitFailure {
  check: FitCheck;
  /** Candidate placements ruled out by this check (first failing check only). */
  count: number;
  message: string;
}

export interface FitResult {
  spots: Spot[];
  /** Why nothing fits; filled only when `spots` is empty. Most common reason first. */
  failed: FitFailure[];
  /** Set when the answer rests on unreliable geometry; then treat spots as a best guess, not a confident yes. */
  uncertain: string | null;
}

/**
 * Items taller than this must stand against a wall (mockup rule). A separate rule from WINDOW_BLOCK_HEIGHT (1.0 m, which
 * items may cover a window): an item between the two covers a window but need not stand against a wall.
 */
export const TALL_HEIGHT = 1.1;
/** Distance within which unconfirmed geometry or an unknown door swing makes a spot uncertain. */
export const NEAR = 0.3;
/** Spots closer than this to an already chosen spot are treated as duplicates (mockup value). */
export const SPOT_SPACING = 0.15;
const MAX_ROUTE_CHECKS = 4000;

interface Candidate {
  f: Footprint;
  order: number;
  score: number;
  touches: Touch[];
}

interface Touch {
  wallId: string;
  /** Inward normal of the wall. */
  n: Vec2;
  /** The touching side is a width side (front/back). */
  widthSide: boolean;
  longSide: boolean;
}

/**
 * Port of the mockup's `findSpots`, generalised to any wall outline: tries a 10 cm grid of centres at 15° steps,
 * plus positions slid along every wall, keeping a 5 cm margin from walls, items and door swings, respecting the
 * ceiling and windows, preferring spots against a wall, and verifying a 50 cm walkway from an entry to the new item
 * without cutting anything else off.
 */
export function findSpots(room: Room | RoomContext, spec: FitSpec, opts: FindSpotsOptions = {}): FitResult {
  const ctx = toContext(room);
  const grid = opts.grid ?? 0.1;
  const step = ((opts.angleStepDeg ?? 15) * Math.PI) / 180;
  const margin = opts.margin ?? 0.05;
  const maxSpots = opts.maxSpots ?? 8;
  const units = opts.units ?? "ft";
  const walkwayWidth = opts.walkway ?? WALKWAY;
  const exclude = new Set(opts.excludeItemIds ?? []);
  const obstacles: Item[] = opts.ignoreItems ? [] : ctx.room.items.filter((i) => !exclude.has(i.id));
  const obstacleFps = obstacles.map(footprint);
  const { width: w, depth: d, height: h } = spec;
  const square = Math.abs(w - d) < 1e-9;
  const period = square ? Math.PI / 2 : Math.PI;
  const tall = h > TALL_HEIGHT;
  const fmt = (m: number) => formatLength(m, units);

  const boundaryMsg = boundaryIssue(ctx.boundary, units);
  const counts = new Map<FitCheck, number>();
  const fail = (c: FitCheck) => counts.set(c, (counts.get(c) ?? 0) + 1);
  let doorUncertainFails = 0;

  // ---- candidate generation ----
  const seen = new Set<string>();
  const cands: Candidate[] = [];
  const consider = (center: Vec2, angle: number) => {
    const a = ((angle % period) + period) % period;
    const key = `${Math.round(center[0] * 100)},${Math.round(center[1] * 100)},${Math.round((a * 1800) / Math.PI) % Math.round((period * 1800) / Math.PI)}`;
    if (seen.has(key)) return;
    seen.add(key);
    const f: Footprint = { center, angle, width: w, depth: d };
    const check = firstFailure(f);
    if (check) {
      fail(check);
      return;
    }
    const touches = touching(f);
    const along = touches.some((t) => t.longSide);
    if (tall && !along) {
      fail("against_wall");
      return;
    }
    const nearestDoor = Math.min(5, ...ctx.entries.map((e) => dist(e.center, center)));
    const score = (along ? 20 : 0) + new Set(touches.map((t) => t.wallId)).size * 4 + (nearestDoor / 5) * 0.5;
    cands.push({ f, order: cands.length, score, touches });
  };

  const solidWalls = ctx.room.walls.filter((x) => !x.open);
  const firstFailure = (f: Footprint): FitCheck | null => {
    if (h > ctx.ceiling + 1e-6) return "ceiling";
    if (ctx.boundary.polygon.length >= 3 && wallHit(ctx, f, margin - 1e-6)) return "room";
    for (const o of obstacleFps) if (rectsOverlap(f, o, margin - 1e-6)) return "items";
    const corners = footprintCorners(f);
    let doorHit = false;
    let allUncertain = true;
    for (const z of ctx.doorZones) {
      if (z.shapes.some((s) => convexOverlap(corners, s, margin - 1e-6))) {
        doorHit = true;
        if (!z.uncertain) allUncertain = false;
      }
    }
    if (doorHit) {
      if (allUncertain) doorUncertainFails++;
      return "door";
    }
    for (const z of ctx.windowZones) if (blocksWindow(h, z) && rectsOverlap(f, z.rect, -TOLERANCE)) return "window";
    return null;
  };

  const touching = (f: Footprint): Touch[] => {
    const [ux, uy] = footprintAxes(f);
    const sides: { m: Vec2; half: number; widthSide: boolean; length: number }[] = [
      { m: scale(uy, -1), half: f.depth / 2, widthSide: true, length: f.width },
      { m: uy, half: f.depth / 2, widthSide: true, length: f.width },
      { m: scale(ux, -1), half: f.width / 2, widthSide: false, length: f.depth },
      { m: ux, half: f.width / 2, widthSide: false, length: f.depth },
    ];
    const out: Touch[] = [];
    for (const wall of solidWalls) {
      const wu = normalize(sub(wall.b, wall.a));
      if (len(wu) === 0) continue;
      for (const s of sides) {
        if (Math.abs(dot(s.m, wu)) > 0.02) continue;
        const mid = add(f.center, scale(s.m, s.half));
        const gap = dot(sub(wall.a, mid), s.m);
        if (gap < -0.01 || gap > margin + 0.02) continue;
        const sideDir = perp(s.m);
        const s0 = dot(sub(mid, wall.a), wu) - (Math.abs(dot(sideDir, wu)) * s.length) / 2;
        const s1 = s0 + Math.abs(dot(sideDir, wu)) * s.length;
        const wl = dist(wall.a, wall.b);
        if (Math.min(s1, wl) - Math.max(s0, 0) < 0.05) continue;
        out.push({
          wallId: wall.id,
          n: scale(s.m, -1),
          widthSide: s.widthSide,
          longSide: s.length >= (s.widthSide ? f.depth : f.width) - 1e-9,
        });
      }
    }
    return out;
  };

  if (ctx.boundary.polygon.length >= 3) {
    // Slide along each wall, with the width or the depth against it (mockup: flush positions plus the far end).
    for (const e of ctx.boundary.edges) {
      if (e.wallId === null || e.open) continue;
      const L = dist(e.a, e.b);
      if (L < 1e-6) continue;
      const u = normalize(sub(e.b, e.a));
      const n = perp(u);
      const orients: { angle: number; along: number; across: number }[] = [
        { angle: Math.atan2(-n[0], n[1]), along: w, across: d },
      ];
      if (!square) orients.push({ angle: Math.atan2(n[1], n[0]), along: d, across: w });
      for (const o of orients) {
        const lo = o.along / 2 + margin;
        const hi = L - o.along / 2 - margin;
        const ts: number[] = [];
        if (hi < lo) ts.push(lo, hi, L / 2);
        else {
          for (let t = lo; t <= hi + 1e-9; t += grid) ts.push(t);
          ts.push(hi);
        }
        for (const t of ts) consider(add(add(e.a, scale(u, t)), scale(n, o.across / 2 + margin)), o.angle);
      }
    }
    // Free-standing grid.
    const b = bounds(ctx.boundary.polygon);
    const nAngles = Math.max(1, Math.round(period / step));
    for (let x = b.minX; x <= b.maxX + 1e-9; x += grid) {
      for (let y = b.minY; y <= b.maxY + 1e-9; y += grid) {
        for (let k = 0; k < nAngles; k++) consider([x, y], k * step);
      }
    }
  }

  cands.sort((p, q) => q.score - p.score || p.order - q.order);

  // ---- walkway verification, best first ----
  const canRoute = ctx.entries.length > 0 && ctx.boundary.polygon.length >= 3;
  const base = canRoute ? walkBase(ctx, obstacles, { entryId: opts.entryId, walkway: walkwayWidth }) : null;
  let before: boolean[] = [];
  if (base) {
    const reached0 = flood(base, base.free);
    // Headboards don't need a walkway (see walkway), so cutting one off doesn't count.
    before = obstacleFps.map((f, i) => obstacles[i]!.type !== "headboard" && canReach(base, reached0, f));
  }
  const spots: Spot[] = [];
  const chosen: Footprint[] = [];
  let routeChecks = 0;
  for (const c of cands) {
    if (spots.length >= maxSpots) break;
    if (chosen.some((o) => rectsOverlap(c.f, o, SPOT_SPACING))) continue;
    if (base) {
      if (routeChecks >= MAX_ROUTE_CHECKS) break;
      routeChecks++;
      const free = base.free.slice();
      blockFootprint(base, c.f, free);
      const reached = flood(base, free);
      const ok = canReach(base, reached, c.f) && obstacleFps.every((f, i) => !before[i] || canReach(base, reached, f));
      if (!ok) {
        fail("walkway");
        continue;
      }
    }
    chosen.push(c.f);
    spots.push(toSpot(c));
  }

  function toSpot(c: Candidate): Spot {
    let angle = c.f.angle;
    const back = c.touches.find((t) => t.widthSide && t.longSide) ?? c.touches.find((t) => t.widthSide);
    if (back) angle = Math.atan2(-back.n[0], back.n[1]);
    else if (square && c.touches[0]) angle = Math.atan2(-c.touches[0].n[0], c.touches[0].n[1]);
    const f: Footprint = { ...c.f, angle };
    const wallIds = [...new Set(c.touches.map((t) => t.wallId))];
    const notes: string[] = [];
    if (!wallIds.length) notes.push("In the open middle of the room");
    else notes.push(wallIds.length > 1 ? "Against a wall, in a corner" : "Against a wall");
    const why: string[] = [];
    const corners = footprintCorners(f);
    for (const z of ctx.doorZones) {
      if (z.uncertain && z.shapes.some((s) => convexOverlap(corners, s, NEAR))) {
        why.push("we don't know which way the nearby door swings");
        break;
      }
    }
    if (ctx.room.walls.some((x) => x.approximate && segmentHitsRect(x.a, x.b, f, NEAR))) {
      why.push("it's next to a wall we couldn't measure well");
    }
    const unsure = obstacles.filter((o) => o.check && rectsOverlap(f, footprint(o), NEAR));
    if (unsure.length) {
      why.push(`it's next to ${itemRefs(unsure)}, whose size needs checking`);
    }
    if (!base) why.push("there's no door to check the walkway from");
    const uncertain = why.length ? `Not sure: ${why.join("; ")}` : null;
    if (uncertain) notes.push(uncertain);
    return {
      center: [Math.round(c.f.center[0] * 1e4) / 1e4, Math.round(c.f.center[1] * 1e4) / 1e4],
      angle: normalizeAngle(angle),
      size: [w, d, h],
      score: Math.round(c.score * 1000) / 1000,
      notes,
      wallIds,
      uncertain,
    };
  }

  const messages: Record<FitCheck, string> = {
    ceiling: `It's taller than the ceiling (${fmt(ctx.ceiling)})`,
    room: `No spot inside the walls is big enough for ${fmt(w)} × ${fmt(d)} with a ${formatLength(margin, "cm")} gap`,
    items: "Other furniture is in the way everywhere it would fit",
    door: "It would block a door from opening",
    window: "It's too tall to stand in front of the window",
    against_wall: `Items taller than ${fmt(TALL_HEIGHT)} need to stand against a wall, and no wall spot is free`,
    walkway: `It would block the ${formatLength(walkwayWidth, "cm")} walkway from the door, or couldn't be reached`,
  };
  const failed: FitFailure[] = spots.length
    ? []
    : [...counts.entries()]
        .filter(([, n]) => n > 0)
        .sort((p, q) => q[1] - p[1])
        .map(([check, count]) => ({ check, count, message: messages[check] }));

  let uncertain: string | null = null;
  if (boundaryMsg) uncertain = `${boundaryMsg}, so this is a best guess`;
  else if (spots.some((s) => s.uncertain)) uncertain = spots.find((s) => s.uncertain)!.uncertain;
  else if (!spots.length && doorUncertainFails > 0 && !counts.has("ceiling")) {
    uncertain = "We don't know which way a door swings; it might fit if the door opens the other way";
  }
  if (ctx.boundary.polygon.length < 3 && !failed.length && !spots.length) {
    failed.push({ check: "room", count: 0, message: "There aren't enough walls to make a room" });
  }
  return { spots, failed, uncertain };
}
