import type { Item, Room } from "@roomfit/schema";
import { roomContext, type RoomContext } from "./zones.js";
import { itemRef } from "./names.js";
import {
  add,
  convexOverlap,
  dot,
  footprint,
  footprintAxes,
  footprintCorners,
  inflate,
  pointInPolygon,
  rectsOverlap,
  scale,
  segmentHitsRect,
  sub,
  type Footprint,
} from "./vec.js";

/** Penetration the live checks forgive (the mockup's 5 mm). */
export const TOLERANCE = 0.005;

/** A bed's head end may be this far in front of, or into, a headboard's front and still stand against it. */
export const HEADBOARD_GAP = 0.15;
/** Bed and headboard must face the same way within this angle. */
const HEADBOARD_ANGLE = (20 * Math.PI) / 180;

/**
 * Is `hb` a headboard standing right behind the head end of `bed`? Both face the same way, the bed's back edge is
 * within HEADBOARD_GAP of the headboard's front (in front of it or pushed into it), and the headboard covers at least
 * half the bed's width. Such a pair touching or overlapping is intended, not an overlap problem.
 */
export function isHeadboardOf(bed: Pick<Item, "type" | "center" | "angle" | "size">, hb: Pick<Item, "type" | "center" | "angle" | "size">): boolean {
  if (bed.type !== "bed" || hb.type !== "headboard") return false;
  const [, bedFront] = footprintAxes(footprint(bed));
  const [hbX, hbFront] = footprintAxes(footprint(hb));
  if (dot(bedFront, hbFront) < Math.cos(HEADBOARD_ANGLE)) return false;
  const bedBack = sub(bed.center, scale(bedFront, bed.size[1] / 2));
  const hbFace = add(hb.center, scale(hbFront, hb.size[1] / 2));
  if (Math.abs(dot(sub(bedBack, hbFace), hbFront)) > HEADBOARD_GAP) return false;
  const off = dot(sub(bed.center, hb.center), hbX);
  const half = bed.size[0] / 2;
  const covered = Math.min(off + half, hb.size[0] / 2) - Math.max(off - half, -hb.size[0] / 2);
  return covered >= 0.5 * bed.size[0];
}

/** A bed and the headboard behind its head end, in either order. */
export function isBedHeadboardPair(a: Pick<Item, "type" | "center" | "angle" | "size">, b: Pick<Item, "type" | "center" | "angle" | "size">): boolean {
  return isHeadboardOf(a, b) || isHeadboardOf(b, a);
}

export type ProblemCode = "outside_room" | "overlap" | "blocks_door" | "covers_window" | "too_tall";
export type ProblemLevel = "bad" | "warn";

/**
 * One thing wrong with an item. `message` is a sentence fragment in the mockup's style, meant to follow the
 * item's name: `${item.name} ${message}.` (e.g. "Bed overlaps the desk.") or `This ${message}.`
 */
export interface Problem {
  code: ProblemCode;
  level: ProblemLevel;
  message: string;
  /** The other item, door or window involved. */
  otherId?: string;
  /** Set when the problem rests on an assumption (unknown door swing or hinge). */
  uncertain?: boolean;
}

/** Accept either a room or a precomputed context. */
export function toContext(room: Room | RoomContext): RoomContext {
  return "boundary" in room ? room : roomContext(room);
}

/** Is the footprint inside the room and clear of every wall by `clearance` (negative = tolerated penetration)? */
export function wallHit(ctx: RoomContext, f: Footprint, clearance: number): "solid" | "outside" | null {
  const { boundary, room } = ctx;
  if (boundary.polygon.length < 3) return null;
  for (const w of room.walls) {
    if (!w.open && segmentHitsRect(w.a, w.b, f, clearance)) return "solid";
  }
  const grown = clearance >= 0 ? inflate(f, clearance) : f;
  for (const c of footprintCorners(grown)) {
    if (!pointInPolygon(c, boundary.polygon)) return "outside";
  }
  for (const e of boundary.edges) {
    if (e.open && segmentHitsRect(e.a, e.b, f, clearance)) return "outside";
  }
  return null;
}

/** Port of the mockup's `problems(it)`, for any wall outline and rotated items. */
export function itemProblems(room: Room | RoomContext, item: Item, items?: readonly Item[]): Problem[] {
  const ctx = toContext(room);
  const list = items ?? ctx.room.items;
  const f = footprint(item);
  const out: Problem[] = [];

  const shrunk = inflate(f, -TOLERANCE);
  const hit = wallHit(ctx, shrunk, 0);
  if (hit === "solid") out.push({ code: "outside_room", level: "bad", message: "goes through a wall" });
  else if (hit === "outside") {
    const anyInside = footprintCorners(f).some((c) => pointInPolygon(c, ctx.boundary.polygon));
    out.push({
      code: "outside_room",
      level: "bad",
      message: anyInside || pointInPolygon(f.center, ctx.boundary.polygon) ? "sticks out of the room" : "is outside the room",
    });
  }

  for (const o of list) {
    if (o === item || o.id === item.id) continue;
    if (rectsOverlap(f, footprint(o), -TOLERANCE) && !isBedHeadboardPair(item, o)) {
      out.push({ code: "overlap", level: "bad", message: `overlaps ${itemRef(o)}`, otherId: o.id });
    }
  }

  const corners = footprintCorners(f);
  for (const z of ctx.doorZones) {
    if (!z.shapes.some((s) => convexOverlap(corners, s, -TOLERANCE))) continue;
    out.push(
      z.uncertain
        ? {
            code: "blocks_door",
            level: "warn",
            message: "may block the door from opening (we don't know which way it swings)",
            otherId: z.doorId,
            uncertain: true,
          }
        : { code: "blocks_door", level: "bad", message: "blocks the door from opening", otherId: z.doorId },
    );
  }

  for (const z of ctx.windowZones) {
    if (item.size[2] > z.baseZ && rectsOverlap(f, z.rect, -TOLERANCE)) {
      out.push({ code: "covers_window", level: "warn", message: `covers part of the ${z.kind}`, otherId: z.windowId });
    }
  }

  if (item.size[2] > ctx.ceiling + 1e-6) {
    out.push({ code: "too_tall", level: "bad", message: "is taller than the ceiling" });
  }
  return out;
}

/** Problems for every item, keyed by item id. */
export function roomProblems(room: Room | RoomContext): Record<string, Problem[]> {
  const ctx = toContext(room);
  const out: Record<string, Problem[]> = {};
  for (const it of ctx.room.items) out[it.id] = itemProblems(ctx, it);
  return out;
}

/** How far a copy is set from its original, along both axes by default. */
export const COPY_OFFSET = 0.3;

/**
 * Where to put a copy of `item` ("Duplicate"): 30 cm from the original, in the first direction that keeps the copy
 * inside the room and clear of every wall. The usual offset (+x, −y) comes first, then the other diagonals, then
 * straight along each axis. Falls back to the usual offset when none fits (or the room has no closed outline).
 */
export function copyCenter(room: Room | RoomContext, item: Item): [number, number] {
  const ctx = toContext(room);
  const d = COPY_OFFSET;
  const offsets: [number, number][] = [[d, -d], [-d, -d], [d, d], [-d, d], [d, 0], [-d, 0], [0, d], [0, -d]];
  const centers = offsets.map(([dx, dy]): [number, number] => [item.center[0] + dx, item.center[1] + dy]);
  if (ctx.boundary.polygon.length < 3) return centers[0]!;
  const inside = (c: [number, number]) => wallHit(ctx, inflate(footprint({ ...item, center: c }), -TOLERANCE), 0) === null;
  return centers.find(inside) ?? centers[0]!;
}
