import type { Door, Item, Room, Vec2, Wall, Window } from "@roomfit/schema";

/**
 * Shared floor-plan geometry for the 2D plan and the 3D view.
 *
 * COORDINATES (single source of truth, keep 2D and 3D consistent):
 *   Floor: metres, x to the right/east, y "up the page"/north, Z up. Angles are
 *   radians, counter-clockwise from +x (as in @roomfit/schema).
 *   2D SVG: screenX = x·scale + tx, screenY = −y·scale + ty (y flipped because
 *   SVG y grows downward). No mirroring: a CCW turn on the floor is a CCW turn
 *   on screen.
 *   3D (three.js, Y up): three = (x, z, −y). This is a proper rotation of the
 *   floor frame (x × −z = y), so nothing is mirrored; an item angle θ becomes
 *   rotation.y = θ.
 *
 * ITEM ORIENTATION:
 *   Local +x is the item's width, local +y its depth, size = [w, d, h].
 *   The BACK of an item (headboard, sofa back, the side against the wall) is its
 *   local −y edge; the front is local +y. At angle 0 an item's back faces south
 *   (bottom of the screen). The back direction is (sin θ, −cos θ), so an item
 *   standing against a wall whose interior normal is n has θ = atan2(−n.x, n.y)
 *   (north wall, n = (0, −1) → θ = π).
 *   3D models are turned so their back matches this edge (see view3d/models.ts).
 */

export type V = readonly [number, number];

export const sub = (a: V, b: V): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const add = (a: V, b: V): Vec2 => [a[0] + b[0], a[1] + b[1]];
export const scale = (a: V, k: number): Vec2 => [a[0] * k, a[1] * k];
export const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1];
export const len = (a: V) => Math.hypot(a[0], a[1]);
export const dist = (a: V, b: V) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const perpLeft = (a: V): Vec2 => [-a[1], a[0]];

export function unit(a: V): Vec2 {
  const l = len(a);
  return l === 0 ? [1, 0] : [a[0] / l, a[1] / l];
}

/** Rotate a vector CCW by `angle` radians. */
export function rotate(v: V, angle: number): Vec2 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c];
}

/** Item-local point (metres) → floor point. */
export function itemToFloor(item: Pick<Item, "center" | "angle">, local: V): Vec2 {
  return add(item.center, rotate(local, item.angle));
}

/** Floor corners of an item's footprint, CCW starting back-left. */
export function itemCorners(item: Pick<Item, "center" | "angle" | "size">): Vec2[] {
  const [w, d] = item.size;
  return (
    [
      [-w / 2, -d / 2],
      [w / 2, -d / 2],
      [w / 2, d / 2],
      [-w / 2, d / 2],
    ] as const
  ).map((p) => itemToFloor(item, p));
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function roomBounds(room: Pick<Room, "walls" | "items">): Bounds {
  const pts: V[] = [];
  for (const w of room.walls) pts.push(w.a, w.b);
  for (const it of room.items) pts.push(...itemCorners(it));
  if (pts.length === 0) return { minX: 0, minY: 0, maxX: 4, maxY: 4 };
  return {
    minX: Math.min(...pts.map((p) => p[0])),
    minY: Math.min(...pts.map((p) => p[1])),
    maxX: Math.max(...pts.map((p) => p[0])),
    maxY: Math.max(...pts.map((p) => p[1])),
  };
}

/**
 * Chains walls end to end (greedy nearest endpoint) into one outline polygon.
 * Same algorithm as packages/schema's wallOutline; duplicated because that
 * helper is not part of the schema package's public exports.
 */
export function wallOutline(walls: Pick<Wall, "a" | "b">[]): Vec2[] {
  const first = walls[0];
  if (!first) return [];
  const used = new Set<number>([0]);
  const pts: Vec2[] = [[...first.a], [...first.b]];
  let end: V = first.b;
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
    if (dist(end, p) > 1e-6) pts.push([...p]);
    pts.push([...q]);
    end = q;
  }
  const last = pts[pts.length - 1]!;
  if (pts.length > 1 && dist(last, pts[0]!) < 1e-6) pts.pop();
  return pts;
}

export function pointInPolygon(p: V, poly: V[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Unit normal of a wall pointing into the room (falls back to the left normal). */
export function interiorNormal(wall: Pick<Wall, "a" | "b">, outline: V[]): Vec2 {
  const u = unit(sub(wall.b, wall.a));
  const left = perpLeft(u);
  const mid: Vec2 = [(wall.a[0] + wall.b[0]) / 2, (wall.a[1] + wall.b[1]) / 2];
  if (outline.length < 3) return left;
  const probe = add(mid, scale(left, 0.05));
  return pointInPolygon(probe, outline) ? left : [-left[0], -left[1]];
}

/** The wall an opening sits on: by wall_id, else the nearest wall to its centre. */
export function wallFor(opening: Pick<Door, "wall_id" | "center">, walls: Wall[]): Wall | null {
  if (opening.wall_id) {
    const w = walls.find((x) => x.id === opening.wall_id);
    if (w) return w;
  }
  let best: Wall | null = null;
  let bestD = 0.3; // openings further than 30 cm from any wall are not attached
  for (const w of walls) {
    const d = distToSegment(opening.center, w.a, w.b);
    if (d < bestD) [best, bestD] = [w, d];
  }
  return best;
}

export function distToSegment(p: V, a: V, b: V): number {
  const ab = sub(b, a);
  const L2 = dot(ab, ab);
  const t = L2 === 0 ? 0 : Math.max(0, Math.min(1, dot(sub(p, a), ab) / L2));
  return dist(p, add(a, scale(ab, t)));
}

/** Position of an opening along its wall: [start, end] distances from wall.a, clamped. */
export function openingSpan(opening: Pick<Door, "center" | "width">, wall: Pick<Wall, "a" | "b">): [number, number] {
  const L = dist(wall.a, wall.b);
  const u = unit(sub(wall.b, wall.a));
  const t = dot(sub(opening.center, wall.a), u);
  return [Math.max(0, t - opening.width / 2), Math.min(L, t + opening.width / 2)];
}

export interface DoorSwing {
  /** Hinge point and the closed-leaf far jamb (floor coords). */
  hinge: Vec2;
  closedEnd: Vec2;
  /** Leaf tip when fully open (90°). */
  openEnd: Vec2;
  radius: number;
  /** True when hinge or swing is unknown; draw neutrally. */
  unknown: boolean;
  /** Direction the leaf opens toward (unit). */
  side: Vec2;
}

/**
 * Door swing geometry. Hinge "left"/"right" is the jamb on your left/right when
 * standing inside the room facing the door. Swing "in" opens into the room.
 */
export function doorSwing(door: Door, wall: Wall, outline: V[]): DoorSwing {
  const n = interiorNormal(wall, outline);
  const facing: Vec2 = [-n[0], -n[1]]; // standing inside, looking at the door
  const leftDir = perpLeft(facing);
  const [s0, s1] = openingSpan(door, wall);
  const u = unit(sub(wall.b, wall.a));
  const p0 = add(wall.a, scale(u, s0));
  const p1 = add(wall.a, scale(u, s1));
  const radius = s1 - s0;
  // Which end of the opening is on the left when facing the door?
  const p0IsLeft = dot(sub(p0, p1), leftDir) > 0;
  const leftEnd = p0IsLeft ? p0 : p1;
  const rightEnd = p0IsLeft ? p1 : p0;
  const unknown = door.hinge === "unknown" || door.swing === "unknown";
  const hinge = door.hinge === "right" ? rightEnd : leftEnd;
  const closedEnd = door.hinge === "right" ? leftEnd : rightEnd;
  const side: Vec2 = door.swing === "out" ? facing : n;
  return { hinge, closedEnd, openEnd: add(hinge, scale(side, radius)), radius, unknown, side };
}

/** A box in floor coords: centre, height band, length along `angle` and depth across it. */
export interface DoorBox {
  key: string;
  center: Vec2;
  z0: number;
  z1: number;
  /** Size along the box's long floor axis (direction `angle`) and across it. */
  length: number;
  depth: number;
  /** Direction of the long axis, radians CCW from +x (three.js rotation.y). */
  angle: number;
}

export interface DoorLeaf {
  /** Hinge axis on the floor: the leaf's corner on its swing-side face at the hinge jamb. */
  pivot: Vec2;
  z0: number;
  width: number;
  height: number;
  thickness: number;
  /** Direction from the pivot to the leaf's free edge (radians CCW from +x), at the requested opening. */
  angle: number;
  /** Same direction with the door shut (leaf in the wall plane). The leaf at opening φ points at closedAngle + openSign·φ. */
  closedAngle: number;
  openSign: 1 | -1;
  /** The leaf's thickness lies on three-local +z (1) or −z (−1) of a group turned by `angle`. */
  depthSign: 1 | -1;
  /** Floor footprint of the open leaf: pivot, free edge, free edge + thickness, pivot + thickness. */
  corners: Vec2[];
  /** Height of the handle above the floor. */
  handleZ: number;
}

export interface DoorParts {
  /** Jamb the leaf hangs on, as seen from inside facing the door (unknown → left, as the 2D plan). */
  hingeSide: "left" | "right";
  /** Unit direction the leaf opens toward (interior normal for in/unknown). */
  side: Vec2;
  frame: DoorBox[];
  leaf: DoorLeaf;
}

export const DOOR = {
  /** Jamb/head lining thickness (along the wall / down from the head). */
  jamb: 0.03,
  /** Casing (trim) width on the wall faces and how far it stands proud of them. */
  casing: 0.06,
  casingProud: 0.015,
  leafThickness: 0.04,
  /** Clearance between leaf and jambs, and above the floor. */
  gap: 0.004,
  floorGap: 0.01,
  openAngle: (70 * Math.PI) / 180,
} as const;

/**
 * Door frame and open leaf for the 3D view, in floor coords. The wall's solid
 * body sits outside its measured line: offsets −wallThickness..0 along the
 * interior normal (see Room3D's walls). Hinge side and swing direction follow
 * doorSwing, so 2D and 3D agree (unknown hinge → left jamb, unknown swing → in).
 * The leaf hangs on the face of the wall it swings toward and is opened by
 * `openAngle` (default DOOR.openAngle; 0 = shut, flush in the frame), so it never cuts into the wall.
 */
export function doorParts(door: Door, wall: Wall, outline: V[], wallThickness = 0.1, openAngle: number = DOOR.openAngle): DoorParts {
  const T = wallThickness;
  const { jamb: J, casing: C, casingProud: CP, leafThickness: LT, gap, floorGap } = DOOR;
  const sw = doorSwing(door, wall, outline);
  const n = interiorNormal(wall, outline);
  const u = unit(sub(wall.b, wall.a));
  const angle = Math.atan2(u[1], u[0]);
  const L = dist(wall.a, wall.b);
  const [s0, s1] = openingSpan(door, wall);
  const z0 = door.base_z;
  const z1 = Math.min(door.base_z + door.height, wall.height);
  const at = (s: number, off: number): Vec2 => add(add(wall.a, scale(u, s)), scale(n, off));
  const box = (key: string, a: number, b: number, za: number, zb: number, off: number, depth: number): DoorBox => {
    const sa = Math.max(0, a);
    const sb = Math.min(L, b);
    return { key, center: at((sa + sb) / 2, off), z0: za, z1: zb, length: sb - sa, depth, angle };
  };

  const frame: DoorBox[] = [
    box("jamb-0", s0, s0 + J, z0, z1, -T / 2, T),
    box("jamb-1", s1 - J, s1, z0, z1, -T / 2, T),
    box("head", s0 + J, s1 - J, z1 - J, z1, -T / 2, T),
  ];
  const casingTop = Math.min(z1 - J + C, wall.height);
  for (const [face, off] of [
    ["in", CP / 2],
    ["out", -T - CP / 2],
  ] as const) {
    frame.push(box(`casing-${face}-0`, s0 - C + J, s0 + J, z0, casingTop, off, CP));
    frame.push(box(`casing-${face}-1`, s1 - J, s1 + C - J, z0, casingTop, off, CP));
    if (casingTop > z1 - J + 1e-3) frame.push(box(`casing-${face}-head`, s0 + J, s1 - J, z1 - J, casingTop, off, CP));
  }

  // Hinge jamb: doorSwing's hinge is one end of the span; which one decides the closing direction.
  const hingeAtS0 = dist(sw.hinge, at(s0, 0)) <= dist(sw.hinge, at(s1, 0));
  const dc: Vec2 = hingeAtS0 ? u : [-u[0], -u[1]];
  const sh = hingeAtS0 ? s0 + J + gap : s1 - J - gap;
  const out = door.swing === "out";
  const side = sw.side;
  const pivot = at(sh, out ? -T : 0);
  const width = Math.max(0.05, s1 - s0 - 2 * J - 2 * gap);
  const leafZ0 = z0 + floorGap;
  const height = Math.max(0.05, z1 - J - gap - leafZ0);
  const c = Math.cos(openAngle);
  const s = Math.sin(openAngle);
  const dir: Vec2 = add(scale(dc, c), scale(side, s));
  const thick: Vec2 = add(scale(side, -c), scale(dc, s));
  const tip = add(pivot, scale(dir, width));
  const corners = [pivot, tip, add(tip, scale(thick, LT)), add(pivot, scale(thick, LT))];
  // three local +z of a group turned by θ about Y is floor (sin θ, −cos θ).
  const depthSign = dot(thick, [dir[1], -dir[0]]) > 0 ? 1 : -1;
  return {
    hingeSide: door.hinge === "right" ? "right" : "left",
    side,
    frame,
    leaf: {
      pivot,
      z0: leafZ0,
      width,
      height,
      thickness: LT,
      angle: Math.atan2(dir[1], dir[0]),
      closedAngle: Math.atan2(dc[1], dc[0]),
      openSign: dc[0] * side[1] - dc[1] * side[0] > 0 ? 1 : -1,
      depthSign,
      corners,
      handleZ: leafZ0 + Math.min(0.95, height * 0.5),
    },
  };
}

/**
 * How far to extend a wall's solid body past its a and b ends (metres along the
 * wall) so it meets its neighbours without a notch. 3D walls are boxes that sit
 * outside their measured line (thickness T); at a convex corner the two boxes
 * leave the outer corner empty unless each runs on by T·tan(turn/2) (T at 90°,
 * capped at 2T for very sharp corners). Reflex corners (jogs into the room) and
 * straight continuations already overlap, so they get 0 and never poke into
 * the room. An end with no neighbour within `tol` gets 0.
 */
export function wallEndExtensions(wall: Wall, walls: Wall[], outline: V[], thickness: number, tol = 0.02): [number, number] {
  const n = interiorNormal(wall, outline);
  const ext = (end: V, other: V) => {
    const dA = unit(sub(end, other));
    let best = 0;
    for (const w of walls) {
      if (w === wall || w.id === wall.id) continue;
      for (const [p, q] of [
        [w.a, w.b],
        [w.b, w.a],
      ] as const) {
        if (dist(p, end) > tol) continue;
        const dB = unit(sub(q, p));
        if (dot(dB, n) <= 1e-6) continue;
        const turn = Math.acos(Math.max(-1, Math.min(1, dot(dA, dB))));
        best = Math.max(best, Math.min(2 * thickness, thickness * Math.tan(turn / 2)));
      }
    }
    return best;
  };
  return [ext(wall.a, wall.b), ext(wall.b, wall.a)];
}

export type Opening = (Door & { kind: "door" }) | Window;

/**
 * Splits a wall into solid pieces around its openings, for 3D extrusion.
 * Each piece is [s0, s1] along the wall (metres from wall.a) and [z0, z1] height.
 * Doors cut from base_z up to base_z + height; windows cut a band; mirrors don't cut.
 */
export function wallPieces(
  wall: Pick<Wall, "a" | "b" | "height">,
  openings: { span: [number, number]; z0: number; z1: number }[],
): { s0: number; s1: number; z0: number; z1: number }[] {
  const L = dist(wall.a, wall.b);
  const H = wall.height;
  const cuts = openings
    .map((o) => ({ s0: Math.max(0, o.span[0]), s1: Math.min(L, o.span[1]), z0: Math.max(0, o.z0), z1: Math.min(H, o.z1) }))
    .filter((o) => o.s1 - o.s0 > 1e-3 && o.z1 - o.z0 > 1e-3)
    .sort((a, b) => a.s0 - b.s0);
  const pieces: { s0: number; s1: number; z0: number; z1: number }[] = [];
  let cursor = 0;
  for (const c of cuts) {
    const start = Math.max(c.s0, cursor);
    if (start > cursor + 1e-3) pieces.push({ s0: cursor, s1: start, z0: 0, z1: H });
    if (c.s1 > start) {
      if (c.z0 > 1e-3) pieces.push({ s0: start, s1: c.s1, z0: 0, z1: c.z0 });
      if (c.z1 < H - 1e-3) pieces.push({ s0: start, s1: c.s1, z0: c.z1, z1: H });
    }
    cursor = Math.max(cursor, c.s1);
  }
  if (L - cursor > 1e-3) pieces.push({ s0: cursor, s1: L, z0: 0, z1: H });
  return pieces;
}

/** Back direction of an item (unit, floor coords): local −y rotated by angle. */
export function itemBackDir(angle: number): Vec2 {
  return rotate([0, -1], angle);
}
