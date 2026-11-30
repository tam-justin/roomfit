import type { Room, Vec2, Wall } from "@roomfit/schema";
import { buildBoundary, CORNER_TOLERANCE, type Gap, type WallEndRef } from "./boundary.js";
import { add, dist, dot, normalize, perp, scale, sub } from "./vec.js";

/**
 * Fix-walls edits. Each takes a room and returns a new room (the input is not changed). Edited walls get
 * origin "user"; furniture whose back_wall_id is a moved wall moves (and turns) with it; doors and windows on a
 * moved wall keep their distance from the wall end that stayed put. Review reasons are cleared only when the edit
 * fixed them (walls now close / no longer cross).
 */

/** Review reasons that mean "the walls don't close". */
const GAP_REASON = /\b(walls?|room|outline|boundary)\b.*\b(close|closed|closing|gaps?|open)\b|\bgaps?\b/i;
/** Review reasons that mean "the walls cross". */
const CROSS_REASON = /\b(cross|crosses|crossing|self-intersect\w*|intersect\w*)\b/i;

function clone(room: Room): Room {
  return {
    ...room,
    scale: { ...room.scale },
    walls: room.walls.map((w) => ({ ...w, a: [...w.a] as Vec2, b: [...w.b] as Vec2 })),
    doors: room.doors.map((d) => ({ ...d, center: [...d.center] as Vec2 })),
    windows: room.windows.map((w) => ({ ...w, center: [...w.center] as Vec2 })),
    items: room.items.map((i) => ({ ...i, center: [...i.center] as Vec2, size: [...i.size] as Item3, rules: [...i.rules] })),
    review: [...room.review],
  };
}
type Item3 = [number, number, number];

/** Move a point (and turn an angle) that rides on `old` so it rides on `nw` in the same place relative to it. */
function carry(p: Vec2, old: Wall, nw: Wall, clampToWall: boolean): { p: Vec2; turn: number } {
  const aMoved = dist(old.a, nw.a) > 1e-9;
  const bMoved = dist(old.b, nw.b) > 1e-9;
  const fromB = aMoved && !bMoved;
  const o0 = fromB ? old.b : old.a;
  const o1 = fromB ? nw.b : nw.a;
  const u0 = normalize(sub(old.b, old.a));
  const u1 = normalize(sub(nw.b, nw.a));
  let s = dot(sub(p, o0), u0);
  const r = dot(sub(p, o0), perp(u0));
  if (clampToWall) {
    const L = dist(nw.a, nw.b);
    s = fromB ? Math.min(0, Math.max(-L, s)) : Math.min(L, Math.max(0, s));
  }
  const turn = Math.atan2(u1[1], u1[0]) - Math.atan2(u0[1], u0[0]);
  return { p: add(o1, add(scale(u1, s), scale(perp(u1), r))), turn };
}

/** The length a wall had from the scan, when known (under a size correction, from its stored original). */
function scannedLength(room: Room, w: Wall): number | undefined {
  if (w.scanned_length_m !== undefined) return w.scanned_length_m;
  if (w.origin !== "scan") return undefined;
  const orig = room.scale_correction?.originals.walls[w.id];
  return orig ? dist(orig.a, orig.b) : dist(w.a, w.b);
}

/**
 * Replace walls, carry attached openings and furniture, mark changed walls as user-edited, tidy review.
 * A scanned wall whose length changes remembers its scanned length (`scanned_length_m`), except the parts of a split
 * (`split`); a typed length no longer holds once the length changes (setWallLength re-adds it).
 */
function commit(before: Room, after: Room, touched: Set<string>, split: Set<string> = new Set()): Room {
  const oldById = new Map(before.walls.map((w) => [w.id, w]));
  after.walls = after.walls.map((w) => {
    const old = oldById.get(w.id);
    const moved = !old || dist(old.a, w.a) > 1e-9 || dist(old.b, w.b) > 1e-9;
    let out: Wall = moved || touched.has(w.id) ? { ...w, origin: "user" } : w;
    // Remember the scan's length the first time a scanned wall is edited at all (even just marked open).
    if (old && out !== w && !split.has(w.id) && out.scanned_length_m === undefined) {
      const scanned = scannedLength(before, old);
      if (scanned !== undefined && scanned > 0) out = { ...out, scanned_length_m: scanned };
    }
    const lengthChanged = !old || Math.abs(dist(w.a, w.b) - dist(old.a, old.b)) > 1e-6;
    if (!lengthChanged) return out;
    if (out.typed_length_m !== undefined) {
      const { typed_length_m: _t, typed_at: _at, ...rest } = out;
      out = rest;
    }
    return out;
  });
  const newById = new Map(after.walls.map((w) => [w.id, w]));
  const moved = (id: string | null) => {
    if (!id) return null;
    const o = oldById.get(id);
    const n = newById.get(id);
    if (!o || !n || (dist(o.a, n.a) <= 1e-9 && dist(o.b, n.b) <= 1e-9)) return null;
    return { o, n };
  };
  for (const op of [...after.doors, ...after.windows]) {
    const m = moved(op.wall_id);
    if (m) op.center = carry(op.center, m.o, m.n, true).p;
  }
  for (const it of after.items) {
    const m = moved(it.back_wall_id);
    if (!m) continue;
    const c = carry(it.center, m.o, m.n, true);
    it.center = c.p;
    it.angle += c.turn;
  }
  const b0 = buildBoundary(before.walls);
  const b1 = buildBoundary(after.walls);
  after.review = after.review.filter((r) => {
    if (!b0.closed && b1.closed && GAP_REASON.test(r)) return false;
    if (b0.selfIntersecting && !b1.selfIntersecting && CROSS_REASON.test(r)) return false;
    return true;
  });
  return after;
}

function wallOrThrow(room: Room, wallId: string): Wall {
  const w = room.walls.find((x) => x.id === wallId);
  if (!w) throw new Error(`No wall with id ${wallId}`);
  return w;
}

/** A wall id not used yet: `${base}-2`, `${base}-3`, … (max 40 characters). */
export function uniqueWallId(room: Room, base: string): string {
  const taken = new Set(room.walls.map((w) => w.id));
  for (let k = 2; ; k++) {
    const suffix = `-${k}`;
    const id = base.slice(0, 40 - suffix.length) + suffix;
    if (!taken.has(id)) return id;
  }
}

/**
 * Drag a corner: move one wall end, and every other wall end within `tolerance` of it, to `to`.
 */
export function moveCorner(room: Room, corner: WallEndRef, to: Vec2, tolerance = CORNER_TOLERANCE): Room {
  const from = wallOrThrow(room, corner.wallId)[corner.end];
  const next = clone(room);
  const touched = new Set<string>();
  for (const w of next.walls) {
    if (w.id === corner.wallId) {
      w[corner.end] = [to[0], to[1]];
      touched.add(w.id);
      continue;
    }
    for (const end of ["a", "b"] as const) {
      if (dist(w[end], from) <= tolerance) {
        w[end] = [to[0], to[1]];
        touched.add(w.id);
      }
    }
  }
  return commit(room, next, touched);
}

/**
 * Type a wall's length: the far corner (end b, or end a when `keep` is "b") moves along the wall's direction,
 * dragging the joined wall's end with it. The wall records the typed length (`typed_length_m`, `typed_at`) and,
 * the first time, the length it had from the scan (`scanned_length_m`), so "Correct the size" can use it as its
 * reference. Pass `at: null` to move the corner without recording a typed length.
 */
export function setWallLength(room: Room, wallId: string, length: number, keep: "a" | "b" = "a", at: string | null = new Date().toISOString()): Room {
  if (!(length > 0)) throw new Error("Wall length must be positive");
  const w = wallOrThrow(room, wallId);
  const near = keep === "a" ? w.a : w.b;
  const far = keep === "a" ? w.b : w.a;
  const u = normalize(sub(far, near));
  const out = moveCorner(room, { wallId, end: keep === "a" ? "b" : "a" }, add(near, scale(u, length)));
  if (at === null) return out;
  const scanned = scannedLength(room, w);
  out.walls = out.walls.map((x) =>
    x.id === wallId ? { ...x, typed_length_m: length, typed_at: at, ...(scanned !== undefined && scanned > 0 ? { scanned_length_m: scanned } : {}) } : x,
  );
  return out;
}

/**
 * Split a wall into two at `at` metres from end a (default: the middle). The first part keeps the id; the second gets
 * `newId` (default `uniqueWallId`). Doors, windows and furniture move to the part their centre is on; an opening
 * that straddles the new corner adds a review reason.
 */
export function splitWall(room: Room, wallId: string, at?: number, newId?: string): Room {
  const w = wallOrThrow(room, wallId);
  const L = dist(w.a, w.b);
  const t = at ?? L / 2;
  if (!(t > 0 && t < L)) throw new Error("Split point must be inside the wall");
  const u = normalize(sub(w.b, w.a));
  const p: Vec2 = add(w.a, scale(u, t));
  const id2 = newId ?? uniqueWallId(room, w.id);
  if (room.walls.some((x) => x.id === id2)) throw new Error(`Wall id ${id2} is already used`);
  const next = clone(room);
  const idx = next.walls.findIndex((x) => x.id === wallId);
  // Neither part is the scanned wall any more, so its typed and scanned lengths go.
  const { typed_length_m: _t, typed_at: _at, scanned_length_m: _s, ...base } = next.walls[idx]!;
  const first: Wall = { ...base, b: p, origin: "user" };
  const second: Wall = { ...base, id: id2, a: [p[0], p[1]], origin: "user" };
  next.walls.splice(idx, 1, first, second);
  const along = (c: Vec2) => dot(sub(c, w.a), u);
  for (const op of [...next.doors, ...next.windows]) {
    if (op.wall_id !== wallId) continue;
    const s = along(op.center);
    if (s > t) op.wall_id = id2;
    if (Math.abs(s - t) < op.width / 2) {
      // Stored for good in room.review, so no IDs (users never see them) and no wall or door numbers (a later split
      // or an added opening renumbers them): the kind and the corner stay true.
      const kind = "kind" in op ? op.kind : "door";
      const reason = `A ${kind} sits across the corner you added by splitting a wall; check which wall it belongs to`;
      if (!next.review.includes(reason)) next.review.push(reason);
    }
  }
  for (const it of next.items) {
    if (it.back_wall_id === wallId && along(it.center) > t) it.back_wall_id = id2;
  }
  return commit(room, next, new Set([wallId, id2]), new Set([wallId, id2]));
}

/** Mark a wall as an opening into another space (passable, still part of the outline), or back to solid. */
export function setWallOpen(room: Room, wallId: string, open: boolean): Room {
  wallOrThrow(room, wallId);
  const next = clone(room);
  next.walls = next.walls.map((w) => (w.id === wallId ? { ...w, open } : w));
  return commit(room, next, new Set([wallId]));
}

/** Gaps up to this long are closed by joining the two ends; longer ones get a new wall. */
export const JOIN_GAP_MAX = 0.3;

/**
 * Close a gap from `buildBoundary(room.walls).gaps`. "join" moves both ends to the midpoint; "wall" adds a new
 * straight wall across the gap; "auto" (default) joins gaps up to JOIN_GAP_MAX and adds a wall for longer ones.
 */
export function closeGap(room: Room, gap: Gap, mode: "auto" | "join" | "wall" = "auto"): Room {
  const wa = wallOrThrow(room, gap.from.wallId);
  const wb = wallOrThrow(room, gap.to.wallId);
  const pa = wa[gap.from.end];
  const pb = wb[gap.to.end];
  const join = mode === "join" || (mode === "auto" && dist(pa, pb) <= JOIN_GAP_MAX);
  const next = clone(room);
  if (join) {
    const mid: Vec2 = scale(add(pa, pb), 0.5);
    const touched = new Set([wa.id, wb.id]);
    for (const w of next.walls) {
      if (w.id === wa.id) w[gap.from.end] = [mid[0], mid[1]];
      if (w.id === wb.id) w[gap.to.end] = [mid[0], mid[1]];
    }
    return commit(room, next, touched);
  }
  const id = uniqueWallId(room, "w-gap");
  next.walls.push({
    id,
    a: [pa[0], pa[1]],
    b: [pb[0], pb[1]],
    height: (wa.height + wb.height) / 2,
    approximate: false,
    seen: false,
    open: false,
    origin: "user",
  });
  return commit(room, next, new Set([id]));
}
