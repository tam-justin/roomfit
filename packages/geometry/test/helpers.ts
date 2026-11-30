import type { Door, Item, ItemType, Room, Vec2, Wall, Window } from "@roomfit/schema";
import { ITEM_TYPES } from "@roomfit/schema";
import type { MItem, MRoom } from "./mockup-original.js";

export const deg = (d: number) => (d * Math.PI) / 180;

/** Closed loop of walls through the given corners (w1: p0→p1, …). */
export function wallsFrom(points: Vec2[], extra: Partial<Wall> = {}): Wall[] {
  return points.map((a, i) => ({
    id: `w${i + 1}`,
    a,
    b: points[(i + 1) % points.length]!,
    height: 2.5,
    approximate: false,
    seen: true,
    open: false,
    origin: "scan" as const,
    ...extra,
  }));
}

export function item(id: string, center: Vec2, size: [number, number, number], angle = 0, extra: Partial<Item> = {}): Item {
  return {
    id,
    type: "other",
    name: id[0]!.toUpperCase() + id.slice(1),
    center,
    angle,
    size,
    size_source: "measured",
    back_wall_id: null,
    size_note: null,
    check: false,
    check_reason: null,
    origin: "scan",
    rules: [],
    ...extra,
  };
}

export function door(id: string, wallId: string, center: Vec2, width: number, extra: Partial<Door> = {}): Door {
  return { id, wall_id: wallId, center, width, height: 2.03, base_z: 0, hinge: "left", swing: "in", origin: "scan", ...extra };
}

export function windowAt(id: string, wallId: string, center: Vec2, width: number, baseZ = 0.9): Window {
  return { id, wall_id: wallId, kind: "window", center, width, height: 1.2, base_z: baseZ, origin: "scan" };
}

export function room(walls: Wall[], parts: Partial<Room> = {}): Room {
  return {
    schema_version: 1,
    units: "m",
    scale: { ceiling_m: 2.5 },
    walls,
    doors: [],
    windows: [],
    items: [],
    review: [],
    ...parts,
  };
}

/** A W×D rectangle with corners (0,0)…(W,D): w1 y=0, w2 x=W, w3 y=D, w4 x=0. */
export function rectRoom(W: number, D: number, parts: Partial<Room> = {}): Room {
  return room(
    wallsFrom([
      [0, 0],
      [W, 0],
      [W, D],
      [0, D],
    ]),
    parts,
  );
}

export function mItemToItem(m: MItem): Item {
  const type: ItemType = (ITEM_TYPES as readonly string[]).includes(m.kind) ? (m.kind as ItemType) : "other";
  return item(m.id, [m.x, m.y], [m.w, m.d, m.h], deg(m.rot), { name: m.name, type });
}

/**
 * The mockup's sample room as Room JSON. Door on the y=D wall (w3), hinge at x0 ("left" seen from inside),
 * swinging in; window on the x=0 wall (w4) with base_z 1.1 so "tall" matches the mockup's h > 1.1 rule.
 */
export function mockupRoom(R: MRoom, items: MItem[]): Room {
  return rectRoom(R.W, R.D, {
    scale: { ceiling_m: R.H },
    doors: [door("d1", "w3", [(R.door.x0 + R.door.x1) / 2, R.D], R.door.x1 - R.door.x0)],
    windows: [windowAt("win1", "w4", [0, (R.win.y0 + R.win.y1) / 2], R.win.y1 - R.win.y0, 1.1)],
    items: items.map(mItemToItem),
  });
}

/** Small deterministic PRNG for fuzz tests. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
