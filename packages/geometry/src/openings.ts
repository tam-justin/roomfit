import type { Door, Room, Vec2, Wall, Window } from "@roomfit/schema";
import { add, dist, dot, normalize, pointSegmentDistance, scale, sub } from "./vec.js";

/**
 * Door, window and mirror edits. Each takes a room and returns a new room (the input is not changed). Edited
 * openings get origin "user" and are pinned to their wall (`wall_id` set, centre on the wall line). Positions along a
 * wall are metres from the wall's end a to the opening's centre. Impossible edits throw an Error whose message says
 * why, in plain words.
 */

export type OpeningKind = "door" | "window" | "mirror";
export type Opening = Door | Window;

/** Openings narrower than this are not allowed. */
export const OPENING_MIN_WIDTH = 0.3;
/** Defaults for "Add door" / "Add window". */
export const DEFAULT_DOOR = { width: 0.8, height: 2.03, base_z: 0 } as const;
export const DEFAULT_WINDOW = { width: 1.0, height: 1.2, base_z: 0.9 } as const;
/** A window made from a door whose sill is this low or lower gets DEFAULT_WINDOW.base_z. */
const LOW_SILL = 0.3;
/** A door made from a window keeps the window's height when it is at least this tall. */
const DOOR_MIN_HEIGHT = 1.9;
const EPS = 1e-6;

export interface FoundOpening {
  kind: OpeningKind;
  opening: Opening;
}

/** A door, window or mirror by id. */
export function findOpening(room: Pick<Room, "doors" | "windows">, id: string): FoundOpening | null {
  const d = room.doors.find((x) => x.id === id);
  if (d) return { kind: "door", opening: d };
  const w = room.windows.find((x) => x.id === id);
  if (w) return { kind: w.kind, opening: w };
  return null;
}

/** The wall an opening sits on: its `wall_id`, else the nearest wall. */
export function openingWall(room: Pick<Room, "walls">, opening: Pick<Opening, "wall_id" | "center">): Wall | null {
  const byId = opening.wall_id ? room.walls.find((w) => w.id === opening.wall_id) : undefined;
  if (byId) return byId;
  let best: Wall | null = null;
  let bestD = Infinity;
  for (const w of room.walls) {
    const d = pointSegmentDistance(opening.center, w.a, w.b);
    if (d < bestD) [best, bestD] = [w, d];
  }
  return best;
}

/** Where an opening's centre is along a wall: metres from end a (not clamped). */
export function alongWall(wall: Pick<Wall, "a" | "b">, p: Vec2): number {
  return dot(sub(p, wall.a), normalize(sub(wall.b, wall.a)));
}

const pointOnWall = (wall: Pick<Wall, "a" | "b">, s: number): Vec2 => {
  const p = add(wall.a, scale(normalize(sub(wall.b, wall.a)), s));
  return [Math.round(p[0] * 1e4) / 1e4, Math.round(p[1] * 1e4) / 1e4];
};

/** Free stretches of a wall ([start, end] metres from end a), between the other openings on it. */
export function freeStretches(room: Pick<Room, "walls" | "doors" | "windows">, wallId: string, ignoreId?: string): [number, number][] {
  const wall = room.walls.find((w) => w.id === wallId);
  if (!wall) return [];
  const L = dist(wall.a, wall.b);
  const taken = [...room.doors, ...room.windows]
    .filter((o) => o.id !== ignoreId && openingWall(room, o)?.id === wallId)
    .map((o) => {
      const s = alongWall(wall, o.center);
      return [Math.max(0, s - o.width / 2), Math.min(L, s + o.width / 2)] as [number, number];
    })
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const free: [number, number][] = [];
  let cursor = 0;
  for (const [a, b] of taken) {
    if (a > cursor + EPS) free.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (L > cursor + EPS) free.push([cursor, L]);
  return free;
}

/**
 * Clamp an opening of `width` centred `s` metres from wall end a so it stays between the wall's ends and does not
 * overlap the other openings on that wall (`ignoreId` = the opening being edited). Returns the nearest allowed centre;
 * throws when no free stretch of the wall is wide enough.
 */
export function clampOpening(
  room: Pick<Room, "walls" | "doors" | "windows">,
  wallId: string,
  s: number,
  width: number,
  ignoreId?: string,
): number {
  const wall = room.walls.find((w) => w.id === wallId);
  if (!wall) throw new Error(`No wall with id ${wallId}`);
  if (!(width >= OPENING_MIN_WIDTH - EPS)) throw new Error("An opening must be at least 30 cm wide");
  const L = dist(wall.a, wall.b);
  if (width > L + EPS) throw new Error("The opening is wider than its wall");
  let best: number | null = null;
  for (const [a, b] of freeStretches(room, wallId, ignoreId)) {
    if (b - a < width - EPS) continue;
    const c = Math.min(b - width / 2, Math.max(a + width / 2, s));
    if (best === null || Math.abs(c - s) < Math.abs(best - s)) best = c;
  }
  if (best === null) throw new Error("There's no free stretch of this wall wide enough; it would overlap another opening");
  return best;
}

function orThrow(room: Room, id: string): FoundOpening {
  const f = findOpening(room, id);
  if (!f) throw new Error(`No door, window or mirror with id ${id}`);
  return f;
}

function wallOfOrThrow(room: Room, o: Opening): Wall {
  const w = openingWall(room, o);
  if (!w) throw new Error("This opening isn't on a wall");
  return w;
}

/** True while an opening's width, height and sill are the scan's (see `size_from_scan`). */
export function hasScannedSize(o: Pick<Opening, "origin" | "size_from_scan">): boolean {
  return o.size_from_scan ?? o.origin === "scan";
}

/**
 * Replace one opening (same collection, same id) with `next`, marked as the user's. `edited`: the dimensions the user
 * typed or confirmed. Then its size no longer counts as scanned, and a size correction that is on won't reset those
 * dimensions (the others still go back to their originals).
 */
function replace(room: Room, kind: OpeningKind, next: Opening, edited: ReadonlyArray<"width" | "height"> = []): Room {
  const sizeEdited = edited.length > 0;
  const prev = findOpening(room, next.id)?.opening;
  const marked = { ...next, origin: "user" as const, size_from_scan: sizeEdited ? false : prev ? hasScannedSize(prev) : false };
  let out: Room =
    kind === "door"
      ? { ...room, doors: room.doors.map((d) => (d.id === next.id ? (marked as Door) : d)) }
      : { ...room, windows: room.windows.map((w) => (w.id === next.id ? (marked as Window) : w)) };
  const sc = out.scale_correction;
  const list = kind === "door" ? "doors" : "windows";
  const orig = sc?.originals[list][next.id];
  if (sc && orig && edited.some((k) => orig[k] !== undefined)) {
    const kept = { ...orig };
    for (const k of edited) delete kept[k];
    out = { ...out, scale_correction: { ...sc, originals: { ...sc.originals, [list]: { ...sc.originals[list], [next.id]: kept } } } };
  }
  return out;
}

/** A door or window id not used anywhere in the room: `d0`, `d1`, … or `win0`, `win1`, … */
export function uniqueOpeningId(room: Room, kind: OpeningKind): string {
  const prefix = kind === "door" ? "d" : "win";
  const taken = new Set([...room.walls, ...room.doors, ...room.windows, ...room.items].map((x) => x.id));
  for (let k = 0; ; k++) if (!taken.has(`${prefix}${k}`)) return `${prefix}${k}`;
}

/** Slide an opening along its wall so its centre is `s` metres from wall end a (clamped, see clampOpening). */
export function moveOpeningAlongWall(room: Room, id: string, s: number): Room {
  const { kind, opening } = orThrow(room, id);
  const wall = wallOfOrThrow(room, opening);
  const c = clampOpening(room, wall.id, s, opening.width, id);
  return replace(room, kind, { ...opening, wall_id: wall.id, center: pointOnWall(wall, c) });
}

/**
 * Change an opening's width, height or sill (`base_z`). A new width keeps the centre where it can and is clamped like
 * a move; the top (base_z + height) is kept at or under the ceiling.
 */
export function resizeOpening(room: Room, id: string, size: { width?: number; height?: number; base_z?: number }): Room {
  const { kind, opening } = orThrow(room, id);
  const width = size.width ?? opening.width;
  const base_z = Math.max(0, size.base_z ?? opening.base_z);
  const ceiling = room.scale.ceiling_m;
  if (base_z > ceiling - 0.1) throw new Error("The sill would be above the ceiling");
  const height = Math.min(size.height ?? opening.height, ceiling - base_z);
  if (!(height > 0)) throw new Error("The height must be positive");
  let next: Opening = { ...opening, base_z, height };
  if (size.width !== undefined) {
    const wall = wallOfOrThrow(room, opening);
    const c = clampOpening(room, wall.id, alongWall(wall, opening.center), width, id);
    next = { ...next, width, wall_id: wall.id, center: pointOnWall(wall, c) };
  }
  // A sill-only change (set a sill, move a mirror up) is a move: width and height stay the scan's.
  const edited = (["width", "height"] as const).filter((k) => size[k] !== undefined);
  return replace(room, kind, next, edited);
}

/** Set a door's hinge side and/or swing direction, or whether it is a doorway with no door (`open`). */
export function setDoorSwing(room: Room, id: string, patch: { hinge?: Door["hinge"]; swing?: Door["swing"]; open?: boolean }): Room {
  const { kind, opening } = orThrow(room, id);
  if (kind !== "door") throw new Error("Only doors have a hinge and swing");
  const next: Door = { ...(opening as Door), ...patch };
  if (!next.open) delete next.open;
  return replace(room, kind, next);
}

/** Remove a door, window or mirror. */
export function removeOpening(room: Room, id: string): Room {
  orThrow(room, id);
  return { ...room, doors: room.doors.filter((d) => d.id !== id), windows: room.windows.filter((w) => w.id !== id) };
}

/**
 * Turn a door into a window or mirror, or back. Keeps the wall, centre and width. Door → window: the sill stays when
 * it is above 30 cm (a "door" with a 51 cm sill is really a window), else 90 cm; the height is kept but its top stays
 * under the ceiling. Window → door: on the floor, 2.03 m tall unless the window was already at least 1.9 m, hinge and
 * swing unknown. Moving between collections gives a new id (`d…` / `win…`); window ↔ mirror keeps it.
 */
export function convertOpening(room: Room, id: string, to: OpeningKind): { room: Room; id: string } {
  const { kind, opening } = orThrow(room, id);
  if (kind === to) return { room, id };
  const ceiling = room.scale.ceiling_m;
  const base = {
    wall_id: opening.wall_id,
    center: [opening.center[0], opening.center[1]] as Vec2,
    width: opening.width,
    origin: "user" as const,
    // Still the scanned opening: its size keeps scaling with a size correction.
    size_from_scan: hasScannedSize(opening),
  };
  if (to === "door") {
    const door: Door = {
      ...base,
      id: uniqueOpeningId(room, "door"),
      height: Math.min(opening.height >= DOOR_MIN_HEIGHT ? opening.height : DEFAULT_DOOR.height, ceiling),
      base_z: 0,
      hinge: "unknown",
      swing: "unknown",
    };
    const out = { ...room, windows: room.windows.filter((w) => w.id !== id), doors: [...room.doors, door] };
    return { room: moveOriginals(out, "windows", id, "doors", door.id), id: door.id };
  }
  if (kind !== "door") return { room: replace(room, kind, { ...(opening as Window), kind: to }), id };
  const base_z = opening.base_z > LOW_SILL ? opening.base_z : DEFAULT_WINDOW.base_z;
  const win: Window = {
    ...base,
    id: uniqueOpeningId(room, to),
    kind: to,
    base_z,
    height: Math.max(0.1, Math.min(opening.height, ceiling - base_z)),
  };
  const out = { ...room, doors: room.doors.filter((d) => d.id !== id), windows: [...room.windows, win] };
  return { room: moveOriginals(out, "doors", id, "windows", win.id), id: win.id };
}

/** Under a size correction, a converted opening's originals follow it to its new id (so Reset still restores it). */
function moveOriginals(room: Room, from: "doors" | "windows", fromId: string, to: "doors" | "windows", toId: string): Room {
  const sc = room.scale_correction;
  const entry = sc?.originals[from][fromId];
  if (!sc || !entry) return room;
  const { [fromId]: _gone, ...rest } = sc.originals[from];
  const originals = { ...sc.originals, [from]: rest };
  originals[to] = { ...originals[to], [toId]: entry };
  return { ...room, scale_correction: { ...sc, originals } };
}

/**
 * Add a default door (80 cm) or window (1 m wide, 90 cm sill, 1.2 m tall) on a wall: at its middle when that is
 * free, else in the middle of the largest free stretch. When no stretch is wide enough the opening is made narrower
 * (down to OPENING_MIN_WIDTH); below that it throws.
 */
export function addOpening(room: Room, wallId: string, kind: OpeningKind): { room: Room; id: string } {
  const wall = room.walls.find((w) => w.id === wallId);
  if (!wall) throw new Error(`No wall with id ${wallId}`);
  const def = kind === "door" ? DEFAULT_DOOR : DEFAULT_WINDOW;
  const L = dist(wall.a, wall.b);
  const free = freeStretches(room, wallId);
  const widest = free.reduce((m, [a, b]) => Math.max(m, b - a), 0);
  const width = Math.min(def.width, widest);
  if (width < OPENING_MIN_WIDTH - EPS) throw new Error("This wall has no free stretch wide enough for another opening");
  const mid = L / 2;
  const fitsMiddle = free.some(([a, b]) => b - a >= width - EPS && mid - width / 2 >= a - EPS && mid + width / 2 <= b + EPS);
  let s = mid;
  if (!fitsMiddle) {
    const [a, b] = free.reduce((m, x) => (x[1] - x[0] > m[1] - m[0] ? x : m));
    s = (a + b) / 2;
  }
  s = clampOpening(room, wallId, s, width);
  const id = uniqueOpeningId(room, kind);
  const center = pointOnWall(wall, s);
  const height = Math.min(def.height, room.scale.ceiling_m - def.base_z);
  if (kind === "door") {
    const door: Door = { id, wall_id: wallId, center, width, height, base_z: 0, hinge: "unknown", swing: "unknown", origin: "user" };
    return { room: { ...room, doors: [...room.doors, door] }, id };
  }
  const win: Window = { id, wall_id: wallId, kind, center, width, height, base_z: def.base_z, origin: "user" };
  return { room: { ...room, windows: [...room.windows, win] }, id };
}
