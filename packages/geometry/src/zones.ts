import type { Door, Room, Vec2, Wall, Window } from "@roomfit/schema";
import { buildBoundary, type Boundary } from "./boundary.js";
import {
  add,
  closestOnSegment,
  dist,
  normalize,
  perp,
  pointInPolygon,
  pointSegmentDistance,
  scale,
  sub,
  type Footprint,
} from "./vec.js";

/** Depth of the strip in front of a window that a tall item must stay out of. */
export const WINDOW_ZONE_DEPTH = 0.3;
/**
 * Only items taller than this (and than the sill) count as covering a window: a chair, desk, bed or nightstand in
 * front of a window is normal, a wardrobe or bookshelf is not. Mirrors don't use it: anything taller than a mirror's
 * bottom edge covers part of it.
 */
export const WINDOW_BLOCK_HEIGHT = 1.0;
/** How far into the room the walkway search starts from a door. */
export const ENTRY_DEPTH = 0.6;

/** Where an opening sits: on which wall, with the wall direction and the room-side normal. */
export interface OpeningFrame {
  wall: Wall | null;
  /** Opening centre projected onto its wall. */
  center: Vec2;
  /** Unit vector along the wall. */
  u: Vec2;
  /** Unit normal pointing into the room. */
  n: Vec2;
}

/** A door's swing clearance: one or two convex quarter-disc polygons on the swing side. */
export interface DoorZone {
  doorId: string;
  /** Convex polygons; the item must not overlap any of them. Empty when the door swings out of the room. */
  shapes: Vec2[][];
  /** True when the hinge or swing is unknown and the conservative (inward, both hinges) zone was assumed. */
  uncertain: boolean;
}

export interface WindowZone {
  windowId: string;
  kind: "window" | "mirror";
  /** The strip in front of the window, WINDOW_ZONE_DEPTH deep. */
  rect: Footprint;
  baseZ: number;
}

/**
 * Whether an item this tall blocks the window or mirror when it stands in the zone: taller than the sill (bottom edge)
 * and, for a window, also taller than WINDOW_BLOCK_HEIGHT.
 */
export function blocksWindow(height: number, zone: Pick<WindowZone, "baseZ" | "kind">): boolean {
  return height > zone.baseZ && (zone.kind === "mirror" || height > WINDOW_BLOCK_HEIGHT);
}

/** A place where the walkway search can start: a door or an open wall. */
export interface Entry {
  id: string;
  kind: "door" | "open_wall";
  center: Vec2;
  u: Vec2;
  n: Vec2;
  width: number;
}

/** Everything the checks need about a room, computed once. */
export interface RoomContext {
  room: Room;
  boundary: Boundary;
  doorZones: DoorZone[];
  windowZones: WindowZone[];
  entries: Entry[];
  ceiling: number;
}

/** Find an opening's wall (by id, else nearest), and its direction and inward normal. */
export function openingFrame(
  room: Pick<Room, "walls">,
  boundary: Boundary,
  opening: { wall_id: string | null; center: Vec2 },
): OpeningFrame {
  let wall = opening.wall_id ? (room.walls.find((w) => w.id === opening.wall_id) ?? null) : null;
  if (!wall) {
    let best = Infinity;
    for (const w of room.walls) {
      const d = pointSegmentDistance(opening.center, w.a, w.b);
      if (d < best) {
        best = d;
        wall = w;
      }
    }
  }
  if (!wall) return { wall: null, center: opening.center, u: [1, 0], n: [0, 1] };
  const u = normalize(sub(wall.b, wall.a));
  const center = closestOnSegment(opening.center, wall.a, wall.b).point;
  let n = perp(u);
  if (boundary.polygon.length >= 3) {
    const probe = add(center, scale(n, 0.05));
    if (!pointInPolygon(probe, boundary.polygon)) n = scale(n, -1);
  }
  return { wall, center, u, n };
}

function quarterDisc(hinge: Vec2, toLatch: Vec2, n: Vec2, r: number, steps = 8): Vec2[] {
  const pts: Vec2[] = [hinge];
  for (let i = 0; i <= steps; i++) {
    const t = ((Math.PI / 2) * i) / steps;
    const dir: Vec2 = add(scale(toLatch, Math.cos(t)), scale(n, Math.sin(t)));
    pts.push(add(hinge, scale(dir, r)));
  }
  return pts;
}

/**
 * Door swing clearance: a quarter disc of radius = door width, centred on the hinge, on the swing side.
 * "left"/"right" hinge is as seen standing inside the room facing the door.
 * Unknown swing is assumed to open into the room; unknown hinge uses both quarter discs. Both mark the zone uncertain.
 */
export function doorZone(door: Door, frame: OpeningFrame): DoorZone {
  // A doorway with no leaf has nothing to swing; its walkway entry still applies.
  if (door.open) return { doorId: door.id, shapes: [], uncertain: false };
  const uncertain = door.swing === "unknown" || (door.swing !== "out" && door.hinge === "unknown");
  if (door.swing === "out") return { doorId: door.id, shapes: [], uncertain: false };
  const facing = scale(frame.n, -1);
  const left = perp(facing);
  const half = door.width / 2;
  const shapes: Vec2[][] = [];
  const sides: ("left" | "right")[] = door.hinge === "unknown" ? ["left", "right"] : [door.hinge];
  for (const side of sides) {
    const toHinge = side === "left" ? left : scale(left, -1);
    const hinge = add(frame.center, scale(toHinge, half));
    shapes.push(quarterDisc(hinge, scale(toHinge, -1), frame.n, door.width));
  }
  return { doorId: door.id, shapes, uncertain };
}

export function windowZone(win: Window, frame: OpeningFrame): WindowZone {
  return {
    windowId: win.id,
    kind: win.kind,
    rect: {
      center: add(frame.center, scale(frame.n, WINDOW_ZONE_DEPTH / 2)),
      angle: Math.atan2(frame.u[1], frame.u[0]),
      width: win.width,
      depth: WINDOW_ZONE_DEPTH,
    },
    baseZ: win.base_z,
  };
}

/** Precompute the boundary, door and window zones and entries of a room. */
export function roomContext(room: Room): RoomContext {
  const boundary = buildBoundary(room.walls);
  const doorZones: DoorZone[] = [];
  const entries: Entry[] = [];
  for (const d of room.doors) {
    const f = openingFrame(room, boundary, d);
    doorZones.push(doorZone(d, f));
    entries.push({ id: d.id, kind: "door", center: f.center, u: f.u, n: f.n, width: d.width });
  }
  for (const w of room.walls) {
    if (!w.open) continue;
    const f = openingFrame(room, boundary, { wall_id: w.id, center: scale(add(w.a, w.b), 0.5) });
    entries.push({ id: w.id, kind: "open_wall", center: f.center, u: f.u, n: f.n, width: dist(w.a, w.b) });
  }
  const windowZones = room.windows.map((w) => windowZone(w, openingFrame(room, boundary, w)));
  return { room, boundary, doorZones, windowZones, entries, ceiling: room.scale.ceiling_m };
}
