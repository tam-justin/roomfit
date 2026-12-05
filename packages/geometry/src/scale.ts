import { SCALE_FACTOR_MAX, SCALE_FACTOR_MIN, type Room, type ScaleCorrection, type ScaleReferenceType, type ScaleStatus, type Vec2, type Wall } from "@roomfit/schema";
import { hasScannedSize } from "./openings.js";
import { setWallLength } from "./walls.js";
import { dist } from "./vec.js";

/**
 * "Correct the size": the user types the true length of one reference (a wall or a door's width) and every scanned
 * length is multiplied by factor = typed / scanned about the room origin, so the plan keeps its shape. The ceiling
 * height is not offered: scans get it wrong by much more than floor lengths (+14% to +37% on public iPad scans while
 * floor lengths were within about 10%), so scaling to it would shrink the floor sizes wrongly. Pure functions;
 * inputs are never mutated.
 *
 * Scaled: every wall corner (so the outline stays closed) and wall height, `scale.ceiling_m`, every door and
 * window centre (so they stay on their walls) and the width, height and base_z of scanned ones, and scanned
 * items' centres. Scanned items' sizes are scaled unless the user fixed them (`size_source: "user"`) or they are a
 * standard catalog size (`"standard"`). Items the user added (origin user or chat) keep their size and position.
 * `check`, `check_reason`, wall `approximate` and `review` are never touched.
 */

export const FACTOR_WARN_MIN = 0.85;
export const FACTOR_WARN_MAX = 1.15;

export type TypedUnit = "in" | "cm";
export interface ScaleReference {
  type: ScaleReferenceType;
  /** Wall or door id; null while none is picked yet. */
  id: string | null;
}
export interface TypedMeasurement extends ScaleReference {
  typed_value: number;
  typed_unit: TypedUnit;
}

const EPS = 1e-9;
const near = (x: number, y: number) => Math.abs(x - y) <= EPS * Math.max(1, Math.abs(x), Math.abs(y));
const nearVec = (p: readonly number[], q: readonly number[]) => p.length === q.length && p.every((v, i) => near(v, q[i]!));
const mul = (p: Vec2, f: number): Vec2 => [p[0] * f, p[1] * f];

export function typedToMetres(value: number, unit: TypedUnit): number {
  return unit === "in" ? value * 0.0254 : value / 100;
}

/**
 * The scanned length of a reference, always from before any correction: a wall's `|b − a|` or a door's width, read
 * from `scale_correction.originals` when a correction is on. A wall whose length was typed in Fix walls uses the
 * length it had from the scan (`scanned_length_m`). Null when the wall or door doesn't exist.
 */
export function scanLengthOf(room: Room, ref: ScaleReference): number | null {
  const orig = room.scale_correction?.originals;
  if (ref.type === "wall") {
    const w = room.walls.find((x) => x.id === ref.id);
    if (!w) return null;
    // Only a typed wall uses its pre-edit scan length: for one merely moved (a closed gap, a dragged neighbour) the
    // current geometry is the base the factor applies to, so its length now is the right denominator.
    if (w.typed_length_m !== undefined && w.scanned_length_m !== undefined) return w.scanned_length_m;
    const o = orig?.walls[w.id];
    return o ? dist(o.a, o.b) : dist(w.a, w.b);
  }
  const d = room.doors.find((x) => x.id === ref.id);
  if (!d) return null;
  // Only a scanned width can be the denominator: an edited or user-added door has none.
  return orig?.doors[d.id]?.width ?? (hasScannedSize(d) ? d.width : null);
}

/** typed / scanned. NaN when either is not a positive finite number. */
export function correctionFactor(typedValue: number, unit: TypedUnit, scannedM: number): number {
  if (!(Number.isFinite(typedValue) && typedValue > 0 && Number.isFinite(scannedM) && scannedM > 0)) return NaN;
  return typedToMetres(typedValue, unit) / scannedM;
}

/** True outside 0.85–1.15 (the limits themselves don't warn): the number probably isn't the picked wall/door. */
export function needsFactorWarning(factor: number): boolean {
  return !(factor >= FACTOR_WARN_MIN - EPS && factor <= FACTOR_WARN_MAX + EPS);
}

/** Finite, positive and inside the hard 0.5–2.0 sanity range the API also enforces. */
export function isUsableFactor(factor: number): boolean {
  return Number.isFinite(factor) && factor >= SCALE_FACTOR_MIN && factor <= SCALE_FACTOR_MAX;
}

/** The wall whose length was typed in Fix walls most recently (and whose scanned length is known), if any. */
export function latestTypedWall(room: Room): Wall | null {
  let best: Wall | null = null;
  for (const w of room.walls) {
    if (w.typed_length_m === undefined || w.scanned_length_m === undefined) continue;
    if (!best || (w.typed_at ?? "") >= (best.typed_at ?? "")) best = w;
  }
  return best;
}

/**
 * Apply a typed measurement. A correction already on is reset first (so "Change" and a second reference never
 * compound). Throws when the reference doesn't exist or the factor is outside the hard 0.5–2.0 range; the 0.85–1.15
 * warning is the caller's job (`needsFactorWarning`).
 */
export function applyScaleCorrection(room: Room, m: TypedMeasurement, at: string = new Date().toISOString()): Room {
  const base = resetScaleCorrection(room);
  const scanned = scanLengthOf(base, m);
  if (scanned === null || m.id === null) throw new Error(m.type === "wall" ? `No wall with id ${m.id}` : `No door with id ${m.id}`);
  const factor = correctionFactor(m.typed_value, m.typed_unit, scanned);
  if (!isUsableFactor(factor)) throw new Error(`A factor of ${factor.toFixed(3)} is outside the ${SCALE_FACTOR_MIN}–${SCALE_FACTOR_MAX} range`);
  const reference: ScaleCorrection["reference"] = {
    type: m.type,
    id: m.id,
    typed_value: m.typed_value,
    typed_unit: m.typed_unit,
    scanned_m: scanned,
  };
  return scaleRoom(base, factor, reference, at);
}

/** Scale an uncorrected room by `factor` and record the correction with the values from before. */
function scaleRoom(base: Room, f: number, reference: ScaleCorrection["reference"], at: string): Room {
  const originals: ScaleCorrection["originals"] = { ceiling_m: base.scale.ceiling_m, walls: {}, doors: {}, windows: {}, items: {} };

  const walls = base.walls.map((w) => {
    originals.walls[w.id] = { a: [...w.a], b: [...w.b], height: w.height };
    return { ...w, a: mul(w.a, f), b: mul(w.b, f), height: w.height * f };
  });
  const opening = <T extends Room["doors"][number] | Room["windows"][number]>(o: T, into: Record<string, unknown>): T => {
    if (!hasScannedSize(o)) {
      into[o.id] = { center: [...o.center] };
      return { ...o, center: mul(o.center, f) };
    }
    into[o.id] = { center: [...o.center], width: o.width, height: o.height, base_z: o.base_z };
    return { ...o, center: mul(o.center, f), width: o.width * f, height: o.height * f, base_z: o.base_z * f };
  };
  const doors = base.doors.map((d) => opening(d, originals.doors));
  const windows = base.windows.map((w) => opening(w, originals.windows));
  const items = base.items.map((it) => {
    if (it.origin !== "scan") return it;
    const scaleSize = it.size_source !== "user" && it.size_source !== "product" && it.size_source !== "standard";
    originals.items[it.id] = scaleSize ? { center: [...it.center], size: [...it.size] } : { center: [...it.center] };
    return {
      ...it,
      center: mul(it.center, f),
      size: scaleSize ? ([it.size[0] * f, it.size[1] * f, it.size[2] * f] as [number, number, number]) : it.size,
    };
  });

  let out: Room = { ...base, scale: { ...base.scale, ceiling_m: base.scale.ceiling_m * f }, walls, doors, windows, items };

  // A wall typed in Fix walls was scaled from its typed length, not its scanned one: put it back to the typed length
  // (moving its far corner along the wall, as Fix walls does) so it matches what the user measured.
  if (reference.type === "wall" && reference.id) {
    const typedM = typedToMetres(reference.typed_value, reference.typed_unit);
    const w = out.walls.find((x) => x.id === reference.id);
    if (w && !near(dist(w.a, w.b), typedM)) {
      const moved = setWallLength(out, w.id, typedM, "a", null);
      // Keep only the moved corners (and what rode on them); this is not a user edit of the walls or the review.
      const scaledById = new Map(out.walls.map((x) => [x.id, x]));
      out = {
        ...moved,
        walls: moved.walls.map((x) => ({ ...scaledById.get(x.id)!, a: x.a, b: x.b })),
        review: out.review,
      };
    }
  }

  return { ...out, scale_correction: { factor: f, reference, originals, at } };
}

/**
 * Undo a correction. Each value the user hasn't changed since goes back to its original exactly; a position
 * changed since (or a wall, door or window added since) is divided by the factor so it stays where the user put it
 * relative to the room; a size changed since is left alone. Items added since keep their size and position. Then
 * `scale_correction` is removed. A room without a correction is returned as is.
 */
export function resetScaleCorrection(room: Room): Room {
  const sc = room.scale_correction;
  if (!sc) return room;
  const f = sc.factor;
  const o = sc.originals;

  // What the correction made of the original values, to tell values the user left alone from ones changed since.
  const { scale_correction: _sc, ...rest } = room;
  const before: Room = {
    ...rest,
    scale: { ...room.scale, ceiling_m: o.ceiling_m },
    walls: room.walls.map((w) => (o.walls[w.id] ? { ...w, ...o.walls[w.id]! } : w)),
    doors: room.doors.map((d) => (o.doors[d.id] ? { ...d, center: o.doors[d.id]!.center } : d)),
    windows: room.windows.map((w) => (o.windows[w.id] ? { ...w, center: o.windows[w.id]!.center } : w)),
    // Positions only: `expected` is used for positions (which a typed-wall fix-up can move); sizes use originals × factor.
    items: room.items.map((it) => (o.items[it.id] ? { ...it, center: o.items[it.id]!.center } : it)),
  };
  const expected = scaleRoom(before, f, sc.reference, sc.at);
  const byId = <T extends { id: string }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
  const eWalls = byId(expected.walls);
  const eDoors = byId(expected.doors);
  const eWindows = byId(expected.windows);
  const eItems = byId(expected.items);

  const pos = (cur: Vec2, exp: Vec2 | undefined, orig: Vec2 | undefined): Vec2 =>
    exp && orig && nearVec(cur, exp) ? [orig[0], orig[1]] : [cur[0] / f, cur[1] / f];
  // A size was scaled iff its original is stored; it is untouched since iff it still equals original × factor.
  const size = (cur: number, orig: number | undefined): number => (orig !== undefined && near(cur, orig * f) ? orig : cur);

  const walls = room.walls.map((w) => {
    const ow = o.walls[w.id];
    const ew = eWalls.get(w.id);
    // A wall added since (split, closed gap) took a corrected height from its neighbours: divide it too.
    return { ...w, a: pos(w.a, ew?.a, ow?.a), b: pos(w.b, ew?.b, ow?.b), height: ow ? size(w.height, ow.height) : w.height / f };
  });
  const opening = <T extends Room["doors"][number] | Room["windows"][number]>(x: T, ox: ScaleCorrection["originals"]["doors"][string] | undefined, ex: T | undefined): T => ({
    ...x,
    center: pos(x.center, ex?.center, ox?.center),
    width: size(x.width, ox?.width),
    height: size(x.height, ox?.height),
    base_z: size(x.base_z, ox?.base_z),
  });
  const doors = room.doors.map((d) => opening(d, o.doors[d.id], eDoors.get(d.id)));
  const windows = room.windows.map((w) => opening(w, o.windows[w.id], eWindows.get(w.id)));
  const items = room.items.map((it) => {
    const oi = o.items[it.id];
    if (!oi) return it;
    const ei = eItems.get(it.id);
    const s = it.size;
    const sz: [number, number, number] = oi.size
      ? [size(s[0], oi.size[0]), size(s[1], oi.size[1]), size(s[2], oi.size[2])]
      : s;
    return { ...it, center: pos(it.center, ei?.center, oi.center), size: sz };
  });

  return {
    ...rest,
    scale: { ...room.scale, ceiling_m: size(room.scale.ceiling_m, o.ceiling_m) },
    walls,
    doors,
    windows,
    items,
  };
}

/** "user_corrected" while a typed-measurement correction is on, else "from_video" (the scan's own size). */
export function scaleStatus(room: Room): ScaleStatus {
  return room.scale_correction ? "user_corrected" : "from_video";
}

/** Plain name of the reference for the banner, e.g. "wall 2", "the door's width". */
export function referenceName(room: Room, ref: ScaleReference): string {
  if (ref.type === "wall") {
    const i = room.walls.findIndex((w) => w.id === ref.id);
    return i >= 0 ? `wall ${i + 1}` : "a wall";
  }
  const doors = room.doors;
  const i = doors.findIndex((d) => d.id === ref.id);
  return doors.length > 1 && i >= 0 ? `door ${i + 1}'s width` : "the door's width";
}
