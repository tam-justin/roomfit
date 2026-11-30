import { dist } from "./geom.js";
import {
  MAX_ITEMS,
  MAX_WALLS,
  type Door,
  type Item,
  type ItemType,
  type Room,
  type RoomStatus,
  type SizeSource,
  type Vec2,
  type Wall,
  type Window,
} from "./room.js";
import { checkRoom, MIN_WALL_LENGTH, TYPE_NAMES } from "./validate.js";

/**
 * Converts a scan pipeline `results.json` (roomfit-modal-test, after gemini_review + rewall)
 * into Room JSON, then runs the review checks from validate.ts.
 *
 * Axis convention (verified in roomtools.py `box_polygon` and `snap_to_walls`):
 *   A box's footprint corners are center + R(angle) * (±size[0]/2, ±size[1]/2), with angle in radians
 *   counter-clockwise from +x. So size[0] runs along the item's local x axis (the `angle` direction)
 *   and size[1] across it; size[2] is height. `snap_to_walls` sets angle = the wall's direction and
 *   size[0] = the extent along the wall. Room JSON also has [width, depth, height] with width on local x,
 *   but adds a front: local +y is the front and local −y the back, so the back points along (sin θ, −cos θ)
 *   and an item backed against a wall with normal n (wall -> room) has θ = atan2(−n.x, n.y). Pipeline boxes
 *   carry no front/back (and some snapped items have the wall along size[1]), so `orientItem`:
 *     - beds: makes depth >= width (swap + quarter turn, same footprint), since a bed's length runs head to foot;
 *     - finds the back wall (see below) and turns the item by a multiple of 90° so local −y points at it,
 *       swapping size[0]/size[1] on odd quarter turns (same footprint, the measured values are only relabelled
 *       width <-> depth); if that leaves the item within 15° of the wall it is snapped to the wall direction;
 *     - with no such wall: any other item (not a bed or seat) with a side within 0.4 m of a parallel (≤ 15°) wall gets
 *       its back to the nearest one (a long item prefers a wall along its long side);
 *     - a seat (chair) with no back wall takes the quarter turn that points its front at the nearest desk/table within
 *       1.2 m (edge to edge);
 *     - anything else keeps the detector's pose (size[1] may be the longer side) and gets a "Facing unknown" rule.
 *   A saved AI review answer (`box.orientation`: back_wall, faces {kind: item|wall|none, id}, source) comes first: its
 *   back_wall (source wall id) must pass the same check as a rule-referenced wall and agree with faces_wall_with; for an item with no back wall after
 *   the bed rule, faces item/wall turns the front toward that box's centre or that wall, before the heuristics above.
 *   Centres never move. Each turn adds a line to the item's `rules`.
 *
 * Source quirks handled here:
 *   - scale.label / scale.status (older runs said "measured" or "approximate size") is ignored: every scanned room
 *     starts with sizes "from_video" (see `scaleStatus` in @roomfit/geometry).
 *   - gemini_review already moves windows it judged to be doors into `doors` and drops windows it judged
 *     "neither" (mirrors included). A window still carrying kind/type/actually = "door" becomes a door;
 *     kind/type/actually = "mirror" (or mirror: true) becomes a mirror.
 *   - Opening and wall IDs are per-list integers that can collide (door 0 and window 0); they are remapped.
 *   - Boxes carry no explicit back wall today; `back_wall`/`back_wall_id` is used if present, otherwise
 *     `back_dir` (sofas), otherwise the first wall of the last "snapped to wall(s) W#" rule (source wall ids),
 *     accepted when it is within 15° of parallel to either footprint side and that side is within 0.25 m of it.
 *     A bed with none of these gets the wall within 0.4 m of one of its short ends (the nearer one).
 */

export type ConvertResult =
  | { ok: true; room: Room; status: Extract<RoomStatus, "ready" | "needs_review">; warnings: string[] }
  | { ok: false; reason: string };

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

class Reject extends Error {}

function num(v: unknown, what: string): number {
  if (!isNum(v)) throw new Reject(`${what} is not a finite number`);
  return v;
}

function xyz(v: unknown, what: string): [number, number, number | null] {
  if (!Array.isArray(v) || v.length < 2) throw new Reject(`${what} is not a point`);
  const z = v.length > 2 ? num(v[2], `${what} z`) : null;
  return [num(v[0], `${what} x`), num(v[1], `${what} y`), z];
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Ordered: first match wins, so "desk chair" is a chair, "bedside table" a nightstand and "headboard shelf" a headboard. */
const LABEL_TYPES: [RegExp, ItemType][] = [
  [/\bhead ?boards?\b/, "headboard"],
  [/\btv\b|television|media (console|unit)/, "tv_stand"],
  [/night ?stand|bedside|night table/, "nightstand"],
  [/book ?shel|book ?case|\bshel(f|ves|ving)\b/, "bookshelf"],
  [/wardrobe|closet|armoire/, "wardrobe"],
  [/dresser|chest of drawers|drawer chest|\bdrawers\b|\bchest\b/, "dresser"],
  [/sofa|couch|loveseat|sectional|settee/, "sofa"],
  [/chair|stool|armchair/, "chair"],
  [/\bdesk\b/, "desk"],
  [/table/, "table"],
  [/cabinet|cupboard|sideboard/, "cabinet"],
  [/\bbeds?\b|mattress|bunk/, "bed"],
];

function normLabel(label: string): string {
  return label.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

export function labelToType(label: string): ItemType {
  const l = normLabel(label);
  for (const [re, t] of LABEL_TYPES) if (re.test(l)) return t;
  return "other";
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "tall dresser" -> "Tall dresser"; "couch" -> "Sofa"; "lamp" (other) -> "Lamp". */
function baseName(label: string, type: ItemType): string {
  const l = normLabel(label);
  if (!l) return capitalise(TYPE_NAMES[type]);
  const noun = TYPE_NAMES[type].toLowerCase();
  if (type === "other" || (l.includes(noun) && l !== noun)) return capitalise(l).slice(0, 50);
  return capitalise(TYPE_NAMES[type]);
}

export function sizeSourceFromNote(note: string | null): SizeSource {
  if (!note) return "measured";
  const n = note.toLowerCase();
  if (/standard|mattress/.test(n)) return "standard";
  if (/sam ?3d|inferred|estimated|hidden/.test(n)) return "inferred";
  return "measured";
}

/** Kind of a raw window entry: a door, a mirror or a real window. */
function windowKind(w: Rec): "door" | "mirror" | "window" {
  const tags = [w.kind, w.type, w.actually].filter((t): t is string => typeof t === "string").map((t) => t.toLowerCase());
  if (tags.includes("door")) return "door";
  if (w.mirror === true || tags.includes("mirror")) return "mirror";
  return "window";
}

interface RawWall {
  srcId: unknown;
  a: Vec2;
  b: Vec2;
  z: number | null;
  height: number | null;
  seen: boolean;
  approximate: boolean;
}

function median(xs: number[]): number {
  const s = [...xs].sort((p, q) => p - q);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
}

type Size3 = [number, number, number];

const SNAP_ANGLE = (15 * Math.PI) / 180; // a wall counts as parallel to an item side within this
const RULE_GAP = 0.25; // m: a rule-referenced wall must be this close to the item's matching side
const HEADBOARD_GAP = 0.4; // m: a bed's short end must be this close to a wall to make it the headboard wall
const NEAR_WALL_GAP = 0.4; // m: a free-standing item's side this close to a parallel wall puts its back to that wall
const SEAT_REACH = 1.2; // m: a chair turns to face a desk or table whose footprint is within this (edge to edge)
const SEAT_TYPES = new Set<ItemType>(["chair"]);
const WORK_SURFACE_TYPES = new Set<ItemType>(["desk", "table"]);
const FACING_UNKNOWN = "Facing unknown — check in the editor";

/** A desk or table footprint, as the scan gave it. */
interface Surface {
  type: ItemType;
  center: Vec2;
  angle: number;
  size: Size3;
}

/** The point of a footprint nearest to p (p itself when inside). */
function nearestOnRect(p: Vec2, center: Vec2, angle: number, size: Size3): Vec2 {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const rel: Vec2 = [p[0] - center[0], p[1] - center[1]];
  const x = Math.max(-size[0] / 2, Math.min(size[0] / 2, rel[0] * c + rel[1] * s));
  const y = Math.max(-size[1] / 2, Math.min(size[1] / 2, -rel[0] * s + rel[1] * c));
  return [center[0] + x * c - y * s, center[1] + x * s + y * c];
}

function rectCorners(center: Vec2, angle: number, size: Size3): Vec2[] {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return [
    [1, 1],
    [1, -1],
    [-1, -1],
    [-1, 1],
  ].map(([i, j]) => {
    const x = (i! * size[0]) / 2;
    const y = (j! * size[1]) / 2;
    return [center[0] + x * c - y * s, center[1] + x * s + y * c] as Vec2;
  });
}

/** Edge-to-edge distance between two footprints (exact when apart, 0 when a corner is inside the other). */
function rectGap(a: { center: Vec2; angle: number; size: Size3 }, b: { center: Vec2; angle: number; size: Size3 }): number {
  const d = (p: Vec2, r: typeof a) => dist(p, nearestOnRect(p, r.center, r.angle, r.size));
  return Math.min(...rectCorners(a.center, a.angle, a.size).map((p) => d(p, b)), ...rectCorners(b.center, b.angle, b.size).map((p) => d(p, a)));
}

/** Angle in (−π, π]. */
function normAngle(a: number): number {
  const r = Math.atan2(Math.sin(a), Math.cos(a));
  return r <= -Math.PI + 1e-9 ? Math.PI : r + 0; // + 0 turns −0 into 0
}

/** The item centre relative to a wall: `n` is the wall normal pointing toward the centre, `gap` the distance to the wall line. */
function wallFrame(w: Wall, center: Vec2) {
  const L = dist(w.a, w.b) || 1;
  const u: Vec2 = [(w.b[0] - w.a[0]) / L, (w.b[1] - w.a[1]) / L];
  const rel: Vec2 = [center[0] - w.a[0], center[1] - w.a[1]];
  const s = rel[1] * u[0] - rel[0] * u[1];
  const n: Vec2 = s >= 0 ? [-u[1], u[0]] : [u[1], -u[0]];
  return { L, u, t: rel[0] * u[0] + rel[1] * u[1], gap: Math.abs(s), n };
}

/**
 * Turns an item by a multiple of 90° so its back (local −y, direction (sin θ, −cos θ)) points along −n, i.e. at the
 * wall whose normal toward the item is n. Odd quarter turns relabel width and depth, so the footprint is unchanged.
 * If the result is within SNAP_ANGLE of the wall it is snapped to the wall's exact direction.
 */
function faceWall(angle: number, size: Size3, n: Vec2) {
  const target = Math.atan2(-n[0], n[1]);
  const k = Math.round((target - angle) / (Math.PI / 2));
  const off = target - angle - (k * Math.PI) / 2;
  const turns = ((k % 4) + 4) % 4;
  const turned: Size3 = turns % 2 ? [size[1], size[0], size[2]] : size;
  const snapped = Math.abs(off) <= SNAP_ANGLE;
  return { angle: snapped ? normAngle(target) : turns ? normAngle(angle + (k * Math.PI) / 2) : angle, size: turned, turns, off };
}

interface Oriented {
  angle: number;
  size: Size3;
  back_wall_id: string | null;
  notes: string[];
}

/**
 * Finds the wall behind an item (explicit back_wall/back_wall_id, else back_dir, else the first wall of the last
 * "snapped to wall(s) W#" rule, else for beds the wall nearest a short end, else for non-seats the nearest parallel
 * wall within NEAR_WALL_GAP) and turns the item so its back faces it. A seat with no back wall turns to face the
 * nearest desk/table within SEAT_REACH; anything left gets the FACING_UNKNOWN rule.
 * The centre never moves and the footprint stays the same apart from the snap to the wall direction.
 */
function orientItem(
  box: Rec,
  type: ItemType,
  center: Vec2,
  angle: number,
  size: Size3,
  walls: Wall[],
  idMap: Map<string, string>,
  surfaces: Surface[],
  boxes: Map<string, { center: Vec2; name: string }>,
): Oriented {
  const notes: string[] = [];
  const isBed = type === "bed";
  if (isBed && size[0] > size[1]) {
    size = [size[1], size[0], size[2]];
    angle = normAngle(angle + Math.PI / 2);
    notes.push("Swapped width and depth (a bed's length runs head to foot)");
  }
  const byId = (v: unknown) => (typeof v === "number" || typeof v === "string" ? walls.find((w) => w.id === idMap.get(String(v))) : undefined);

  /** The pose against wall w, or null when it doesn't fit. maxGap null = trusted source, only the bed rule applies. */
  const fit = (w: Wall | undefined, maxGap: number | null) => {
    if (!w) return null;
    const f = wallFrame(w, center);
    const p = faceWall(angle, size, f.n);
    if (isBed && p.turns % 2) return null; // would put the headboard on a long side
    const gapErr = Math.abs(f.gap - p.size[1] / 2);
    if (maxGap !== null && (Math.abs(p.off) > SNAP_ANGLE || f.t < -0.3 || f.t > f.L + 0.3 || gapErr > maxGap)) return null;
    return { ...p, wall: w, gapErr };
  };

  // Saved AI review answer (`orientation`): its back wall wins when it passes the same check as a rule-referenced wall.
  // Its faces_wall_with ("long side"/"short side") must agree with the side the turn puts against that wall (5% slack).
  const ori = isRec(box.orientation) ? box.orientation : null;
  let hit = ori ? fit(byId(ori.back_wall), RULE_GAP) : null;
  if (hit && ori?.faces_wall_with === "long side" && hit.size[0] < 0.95 * hit.size[1]) hit = null;
  if (hit && ori?.faces_wall_with === "short side" && hit.size[0] > 1.05 * hit.size[1]) hit = null;
  if (hit) notes.push(`Facing from AI review: back to wall ${hit.wall.id}`);

  if (!hit) hit = fit(byId(box.back_wall ?? box.back_wall_id), null);

  // Port of roomtools.back_wall_of: a wall across back_dir, on the back side, within reach.
  const bd = box.back_dir;
  const hasBackDir = Array.isArray(bd) && isNum(bd[0]) && isNum(bd[1]);
  if (!hit && hasBackDir) {
    let best: [number, Wall] | null = null;
    for (const w of walls) {
      const L = dist(w.a, w.b) || 1;
      const u: Vec2 = [(w.b[0] - w.a[0]) / L, (w.b[1] - w.a[1]) / L];
      const n: Vec2 = [-u[1], u[0]];
      const rel: Vec2 = [center[0] - w.a[0], center[1] - w.a[1]];
      const t = rel[0] * u[0] + rel[1] * u[1];
      const d = rel[0] * n[0] + rel[1] * n[1];
      if (Math.abs(u[0] * bd[0] + u[1] * bd[1]) > 0.3 || t < -0.2 || t > L + 0.2) continue;
      if (d * (n[0] * bd[0] + n[1] * bd[1]) >= 0) continue;
      if (Math.abs(d) <= 0.6 + Math.max(size[0], size[1]) / 2 && (!best || Math.abs(d) < best[0])) best = [Math.abs(d), w];
    }
    hit = fit(best?.[1], null);
  }

  // The first wall in the last "snapped to wall(s) W2, W3" rule (source wall ids); either footprint side may touch it.
  if (!hit && !hasBackDir) {
    const rules = list(box.rules).filter((r): r is string => typeof r === "string");
    const m = rules
      .map((r) => /snapped to wall\(s\) W(\d+)/.exec(r))
      .filter((x) => x !== null)
      .pop();
    if (m) hit = fit(byId(m[1]), RULE_GAP);
  }

  // A bed with no back wall: the headboard goes against the wall nearest one of its short ends.
  if (!hit && isBed) {
    for (const w of walls) {
      const c = fit(w, HEADBOARD_GAP);
      if (c && (!hit || c.gapErr < hit.gapErr)) hit = c;
    }
    if (hit) notes.push(`Headboard set against wall ${hit.wall.id} (nearest short end)`);
  }

  if (hit) {
    if (hit.turns) notes.push(`Turned to face away from wall ${hit.wall.id}`);
    return { angle: hit.angle, size: hit.size, back_wall_id: hit.wall.id, notes };
  }

  /** The quarter turn whose front (−sin θ, cos θ) points most directly from the centre at p (beds: half turns only). */
  const turnToward = (p: Vec2) => {
    const dir = Math.atan2(p[1] - center[1], p[0] - center[0]);
    const score = (j: number) => Math.cos(angle + (j * Math.PI) / 2 + Math.PI / 2 - dir);
    let k = 0;
    for (let j = isBed ? 2 : 1; j < 4; j += isBed ? 2 : 1) if (score(j) > score(k)) k = j;
    return { angle: k ? normAngle(angle + (k * Math.PI) / 2) : angle, size: k % 2 ? ([size[1], size[0], size[2]] as Size3) : size, back_wall_id: null };
  };

  // Saved AI review answer for a free-standing item: what it faces (another box, or a wall).
  const faces = ori && isRec(ori.faces) ? ori.faces : null;
  const facesItem = faces?.kind === "item" ? boxes.get(String(faces.id)) : undefined;
  const facesWall = faces?.kind === "wall" ? byId(faces.id) : undefined;
  if (facesItem && dist(facesItem.center, center) > 1e-6) {
    return { ...turnToward(facesItem.center), notes: [...notes, `Facing from AI review: faces ${facesItem.name}`] };
  }
  if (facesWall) {
    const f = wallFrame(facesWall, center);
    return { ...turnToward([center[0] - f.n[0], center[1] - f.n[1]]), notes: [...notes, `Facing from AI review: faces wall ${facesWall.id}`] };
  }

  const isSeat = SEAT_TYPES.has(type);

  // Any other free-standing item with a side close to a parallel wall: its back goes to the nearest such wall,
  // preferring a wall along the long side of a long item (beds have the headboard rule instead, seats the desk rule).
  if (!isBed && !isSeat) {
    const long = Math.max(size[0], size[1]) >= 1.3 * Math.min(size[0], size[1]);
    const rank = (c: NonNullable<ReturnType<typeof fit>>) => (long && c.size[0] < c.size[1] ? 1 : 0);
    for (const w of walls) {
      const c = fit(w, NEAR_WALL_GAP);
      if (c && (!hit || rank(c) < rank(hit) || (rank(c) === rank(hit) && c.gapErr < hit.gapErr))) hit = c;
    }
    if (hit) {
      notes.push(`Back set against wall ${hit.wall.id} (nearest wall)`);
      if (hit.turns) notes.push(`Turned to face away from wall ${hit.wall.id}`);
      return { angle: hit.angle, size: hit.size, back_wall_id: hit.wall.id, notes };
    }
  }

  // A seat faces the nearest desk or table within reach: the quarter turn that points its front at the nearest point
  // of that surface (its centre if the seat's centre is over it).
  const self = { center, angle, size };
  const desk = isSeat
    ? surfaces
        .map((s) => ({ s, gap: rectGap(self, s) }))
        .filter((x) => x.gap <= SEAT_REACH)
        .sort((p, q) => p.gap - q.gap)[0]?.s
    : undefined;
  if (desk) {
    let to = nearestOnRect(center, desk.center, desk.angle, desk.size);
    if (dist(to, center) < 1e-6) to = desk.center;
    const pose = turnToward(to);
    const what = TYPE_NAMES[desk.type];
    return { ...pose, notes: [...notes, `${pose.angle !== angle ? "Turned to face" : "Faces"} the ${what} (nearest work surface)`] };
  }

  notes.push(FACING_UNKNOWN);
  return { angle, size, back_wall_id: null, notes };
}

export function convertScanResult(raw: unknown): ConvertResult {
  try {
    return convert(raw);
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.message };
    throw e;
  }
}

function convert(raw: unknown): ConvertResult {
  let data = raw;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      throw new Reject("Scan result is not valid JSON");
    }
  }
  if (!isRec(data) || !isRec(data.layout)) throw new Reject("Scan result has no layout");
  const layout = data.layout;
  const warnings: string[] = [];

  // Walls
  const rawWalls: RawWall[] = list(layout.walls).map((w, i) => {
    if (!isRec(w)) throw new Reject(`Wall ${i} is not an object`);
    const [ax, ay, az] = xyz(w.a, `Wall ${i} start`);
    const [bx, by] = xyz(w.b, `Wall ${i} end`);
    return {
      srcId: w.id ?? i,
      a: [ax, ay],
      b: [bx, by],
      z: az,
      height: w.height === undefined || w.height === null ? null : num(w.height, `Wall ${i} height`),
      seen: w.seen !== false,
      approximate: w.approximate === true,
    };
  });
  const kept = rawWalls.filter((w) => dist(w.a, w.b) > 1e-6).slice(0, MAX_WALLS);
  const usable = kept.filter((w) => dist(w.a, w.b) >= MIN_WALL_LENGTH).length;
  if (usable < 3) throw new Reject(`Only ${usable} usable wall${usable === 1 ? "" : "s"} found; a room needs at least 3`);

  const pc = isRec(data.point_cloud) ? data.point_cloud : {};
  const maxWallH = Math.max(0, ...kept.map((w) => w.height ?? 0));
  let ceiling = isNum(pc.ceiling_height_m) && pc.ceiling_height_m > 0 ? pc.ceiling_height_m : maxWallH;
  if (!(ceiling > 0)) {
    ceiling = 2.4;
    warnings.push("No ceiling height in the scan; assumed 2.4 m");
  }
  const floorZ = median(kept.flatMap((w) => (w.z === null ? [] : [w.z])));

  const wallIdMap = new Map<string, string>();
  const walls: Wall[] = kept.map((w, i) => {
    const id = `w${i}`;
    wallIdMap.set(String(w.srcId), id);
    return {
      id,
      a: w.a,
      b: w.b,
      height: w.height && w.height > 0 ? w.height : ceiling,
      approximate: w.approximate,
      seen: w.seen,
      open: false,
      origin: "scan",
    };
  });
  const mapWall = (v: unknown) => (typeof v === "number" || typeof v === "string" ? (wallIdMap.get(String(v)) ?? null) : null);

  // Openings. base_z is the sill/threshold height above the floor (the floor is at the walls' z, not 0).
  const opening = (o: unknown, what: string) => {
    if (!isRec(o)) throw new Reject(`${what} is not an object`);
    const [cx, cy, cz] = xyz(o.center, `${what} center`);
    const width = num(o.width, `${what} width`);
    const height = num(o.height, `${what} height`);
    // Derived value: rounded to the millimetre so float noise doesn't show as 0.00000001 m.
    const base_z = cz === null ? 0 : Math.max(0, Math.round((cz - height / 2 - floorZ) * 1000) / 1000);
    return { o, what, center: [cx, cy] as Vec2, width, height, base_z, wall_id: mapWall(o.wall_id) };
  };
  const rawDoors = list(layout.doors).map((d, i) => opening(d, `Door ${i}`));
  const rawWindows = list(layout.windows).map((w, i) => opening(w, `Window ${i}`));
  const usableOpening = (x: { width: number; height: number; what: string }) => {
    if (x.width > 0 && x.height > 0) return true;
    warnings.push(`${x.what} has no size; left out`);
    return false;
  };
  const doorSrc = [...rawDoors, ...rawWindows.filter((w) => windowKind(w.o) === "door")];
  const doors: Door[] = doorSrc
    .filter(usableOpening)
    .slice(0, 50)
    .map((d, i) => ({
      id: `d${i}`,
      wall_id: d.wall_id,
      center: d.center,
      width: d.width,
      height: d.height,
      base_z: d.base_z,
      hinge: "unknown",
      swing: "unknown",
      // The scan review marks a doorway with no door as open; a window reclassified as a door never is.
      ...(d.o.open === true ? { open: true } : {}),
      origin: "scan",
    }));
  const windows: Window[] = rawWindows
    .filter((w) => windowKind(w.o) !== "door")
    .filter(usableOpening)
    .slice(0, 50)
    .map((w, i) => ({
      id: `win${i}`,
      wall_id: w.wall_id,
      kind: windowKind(w.o) === "mirror" ? "mirror" : "window",
      center: w.center,
      width: w.width,
      height: w.height,
      base_z: w.base_z,
      origin: "scan",
    }));

  // Items
  let boxes = list(layout.boxes).map((b, i) => {
    if (!isRec(b)) throw new Reject(`Item ${i} is not an object`);
    const [cx, cy] = xyz(b.center, `Item ${i} center`);
    const angle = b.angle === undefined ? 0 : num(b.angle, `Item ${i} angle`);
    if (!Array.isArray(b.size) || b.size.length < 3) throw new Reject(`Item ${i} has no size`);
    const size: [number, number, number] = [num(b.size[0], `Item ${i} width`), num(b.size[1], `Item ${i} depth`), num(b.size[2], `Item ${i} height`)];
    const confidence = isNum(b.confidence) ? b.confidence : 0;
    return { b, center: [cx, cy] as Vec2, angle, size, confidence, index: i };
  });
  boxes = boxes.filter((x) => {
    if (x.size.every((s) => s > 0)) return true;
    warnings.push(`Item ${x.index} (${String(x.b.label ?? "unlabelled")}) has no size; left out`);
    return false;
  });
  if (boxes.length > MAX_ITEMS) {
    warnings.push(`Scan found ${boxes.length} items; kept the ${MAX_ITEMS} most confident`);
    const keep = new Set([...boxes].sort((p, q) => q.confidence - p.confidence).slice(0, MAX_ITEMS));
    boxes = boxes.filter((x) => keep.has(x));
  }

  const typed = boxes.map((x) => {
    const label = typeof x.b.label === "string" ? x.b.label : "";
    const type = labelToType(label);
    return { ...x, type, base: baseName(label, type) };
  });
  const counts = new Map<string, number>();
  for (const t of typed) counts.set(t.base, (counts.get(t.base) ?? 0) + 1);
  const seen = new Map<string, number>();
  const named = typed.map((x) => {
    const n = (seen.get(x.base) ?? 0) + 1;
    seen.set(x.base, n);
    return { ...x, name: (counts.get(x.base)! > 1 ? `${x.base} ${n}` : x.base).slice(0, 60) };
  });
  const surfaces: Surface[] = typed.filter((x) => WORK_SURFACE_TYPES.has(x.type)).map((x) => ({ type: x.type, center: x.center, angle: x.angle, size: x.size }));
  // Source box id -> centre and name, for an AI answer that says what an item faces.
  const byBoxId = new Map(named.flatMap((x) => (typeof x.b.id === "number" || typeof x.b.id === "string" ? [[String(x.b.id), { center: x.center, name: x.name }] as const] : [])));

  const items: Item[] = named.map((x, i) => {
    const note = typeof x.b.size_source === "string" && x.b.size_source.trim() ? x.b.size_source.trim().slice(0, 200) : null;
    const o = orientItem(x.b, x.type, x.center, x.angle, x.size, walls, wallIdMap, surfaces, byBoxId);
    return {
      id: `i${i}`,
      type: x.type,
      name: x.name,
      center: x.center,
      angle: o.angle,
      size: o.size,
      size_source: sizeSourceFromNote(note),
      back_wall_id: o.back_wall_id,
      size_note: note,
      check: false,
      check_reason: null,
      ...(x.b.top_cut_off === true ? { height_lower_bound: true } : {}),
      origin: "scan",
      rules: [
        ...list(x.b.rules)
          .filter((r): r is string => typeof r === "string")
          .slice(0, 40 - o.notes.length)
          .map((r) => r.slice(0, 300)),
        ...o.notes,
      ],
    };
  });

  const room: Room = {
    schema_version: 1,
    units: "m",
    scale: { ceiling_m: ceiling },
    walls,
    doors,
    windows,
    items,
    review: [],
  };
  const extra = data.review_skipped ? ["Furniture wasn't double-checked by AI"] : [];
  const checked = checkRoom(room, extra);
  return { ok: true, room: checked.room, status: checked.status, warnings: [...warnings, ...checked.warnings] };
}
