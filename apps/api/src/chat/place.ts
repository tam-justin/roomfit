import type { Item, Room, Vec2, Wall } from "@roomfit/schema";
import {
  add,
  convexOverlap,
  dist,
  dot,
  findSpots,
  footprint,
  footprintAxes,
  footprintCorners,
  formatLength,
  isBedHeadboardPair,
  openingFrame,
  polygonArea,
  rectsOverlap,
  roomContext,
  scale,
  segmentDistance,
  sub,
  WALKWAY,
  type Footprint,
  type RoomContext,
  type Units,
} from "@roomfit/geometry";
import { blocking, cap, finish, issues, placeItem, type Issue } from "./checks.js";
import type { Relation, Side } from "./commands.js";
import { alongWall, backWallId, castRay, itemPlace, LONG_SIDE_MARGIN, the, wallFrame } from "./describe.js";
import { openingName, wallName } from "./names.js";
import type { ChatOutcome } from "./engine.js";
import { listOptions, notFoundText, resolveRef, type RefKind } from "./resolve.js";

/** How far "next to" may be (gap between footprints). */
export const NEXT_TO_GAP = 0.6;
/** How far from the ideal point an "opposite" / "middle of the room" spot may be. */
export const NEAR_POINT = 1.2;
/** Gap kept from walls and other furniture, as in findSpots. */
const MARGIN = 0.05;
const STEP = 0.05;
/** Cost (as metres of sliding along the wall) of turning an item a quarter turn to put it against a wall; a half turn costs twice this. */
const TURN_COST = 0.5;
const MANY_SPOTS = 400;
/** Most extra positions fully checked per move (each check floods the walkway grid). */
const MAX_POSE_CHECKS = 150;

interface Pose {
  center: Vec2;
  angle: number;
}

/**
 * What "under the window" / "next to the bed" means in code: which placements qualify, how to rank them, where
 * the ideal placement is, and extra positions to try besides findSpots' spots.
 */
interface Goal {
  label: string;
  accept(f: Footprint): boolean;
  cost(f: Footprint): number;
  /** Point the chosen placement should slide towards (along its wall / towards the target). */
  ideal?(f: Footprint): Vec2;
  /** Extra positions, nearest the ideal first. */
  poses(): Pose[];
  /** The ideal area, to name what's in the way when nothing qualifies. */
  zone?: Footprint;
}

interface Target {
  kind: RefKind;
  id: string;
  name: string;
  wall: Wall | null;
  center: Vec2;
  /** Along the wall (walls, openings) or the item's local x. */
  u: Vec2;
  /** Into the room (walls, openings) or the item's front. */
  n: Vec2;
  width: number;
  poly: Vec2[];
  item: Item | null;
}

function target(ctx: RoomContext, kind: RefKind, id: string): Target {
  const room = ctx.room;
  if (kind === "item") {
    const it = room.items.find((i) => i.id === id)!;
    const f = footprint(it);
    const [ux, uy] = footprintAxes(f);
    return { kind, id, name: the(it), wall: null, center: it.center, u: ux, n: uy, width: it.size[0], poly: footprintCorners(f), item: it };
  }
  if (kind === "wall") {
    const w = room.walls.find((x) => x.id === id)!;
    const fr = wallFrame(ctx, w);
    return { kind, id, name: wallName(room, id), wall: w, center: fr.center, u: fr.u, n: fr.n, width: dist(w.a, w.b), poly: [w.a, w.b], item: null };
  }
  const door = kind === "door" ? room.doors.find((d) => d.id === id)! : null;
  const win = kind === "window" ? room.windows.find((w) => w.id === id)! : null;
  const o = (door ?? win)!;
  const fr = openingFrame(room, ctx.boundary, o);
  const half = scale(fr.u, o.width / 2);
  const inward = scale(fr.n, 0.1);
  return {
    kind,
    id,
    name: openingName(room, id),
    wall: fr.wall,
    center: fr.center,
    u: fr.u,
    n: fr.n,
    width: o.width,
    poly: [sub(fr.center, half), add(fr.center, half), add(add(fr.center, half), inward), add(sub(fr.center, half), inward)],
    item: null,
  };
}

/** Gap between two convex shapes (0 when they touch or overlap). */
function gapBetween(a: readonly Vec2[], b: readonly Vec2[]): number {
  if (convexOverlap(a, b, 0)) return 0;
  let best = Infinity;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) best = Math.min(best, segmentDistance(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!));
  }
  return best;
}

function extentAlong(f: Footprint, u: Vec2): number {
  const [ax, ay] = footprintAxes(f);
  return Math.abs(dot(ax, u)) * f.width + Math.abs(dot(ay, u)) * f.depth;
}

const backAngle = (n: Vec2) => Math.atan2(-n[0], n[1]);
/** The angle putting an end (local ±x side) against a wall with room-side normal n, whichever is nearer `current`. */
const sideAngle = (n: Vec2, current: number) => {
  const [a, b] = [backAngle(n) + Math.PI / 2, backAngle(n) - Math.PI / 2];
  return Math.cos(a - current) >= Math.cos(b - current) ? a : b;
};

/**
 * The item with its back to a wall (or, with `side`, an end: a long side of an item deeper than wide, turned whichever
 * way is nearer its current angle so a bed is never flipped end for end), slid along it outwards from `anchor` in
 * 5 cm steps.
 */
function wallPoses(ctx: RoomContext, wall: Wall, anchor: Vec2, item: Item, side = false): Pose[] {
  const fr = wallFrame(ctx, wall);
  const L = dist(wall.a, wall.b);
  const [w, d] = side ? [item.size[1], item.size[0]] : item.size;
  const lo = w / 2 + MARGIN;
  const hi = L - w / 2 - MARGIN;
  if (hi < lo) return [];
  const t0 = Math.min(hi, Math.max(lo, dot(sub(anchor, wall.a), fr.u)));
  const ts = [t0];
  for (let k = 1; t0 - k * STEP >= lo - 1e-9 || t0 + k * STEP <= hi + 1e-9; k++) {
    if (t0 - k * STEP >= lo - 1e-9) ts.push(t0 - k * STEP);
    if (t0 + k * STEP <= hi + 1e-9) ts.push(t0 + k * STEP);
  }
  const back = backAngle(fr.n);
  const angle = side ? sideAngle(fr.n, item.angle) : back;
  return ts.map((t) => ({ center: add(add(wall.a, scale(fr.u, t)), scale(fr.n, d / 2 + MARGIN)), angle }));
}

/** The item beside a target item (same orientation), on one side or all four, nearest the middle of that side first. */
function besidePoses(t: Item, item: Item, side: Side | null): Pose[] {
  const f = footprint(t);
  const [ux, uy] = footprintAxes(f);
  const [w, d] = item.size;
  const all: { s: Side; dir: Vec2; off: number; lat: Vec2 }[] = [
    { s: "right", dir: ux, off: t.size[0] / 2 + w / 2 + MARGIN, lat: uy },
    { s: "left", dir: scale(ux, -1), off: t.size[0] / 2 + w / 2 + MARGIN, lat: uy },
    { s: "front", dir: uy, off: t.size[1] / 2 + d / 2 + MARGIN, lat: ux },
    { s: "behind", dir: scale(uy, -1), off: t.size[1] / 2 + d / 2 + MARGIN, lat: ux },
  ];
  const out: { p: Pose; k: number }[] = [];
  for (const a of all) {
    if (side && a.s !== side) continue;
    for (let k = 0; k <= 12; k++) {
      for (const sgn of k ? [-1, 1] : [1]) {
        out.push({ p: { center: add(add(t.center, scale(a.dir, a.off)), scale(a.lat, sgn * k * STEP)), angle: t.angle }, k });
      }
    }
  }
  return out.sort((p, q) => p.k - q.k).map((x) => x.p);
}

/**
 * A nightstand next to a bed belongs at the head end: beside a long side, its back in line with the bed's head and
 * facing the same way. Without this "next to" picked the middle of a side, a spot no one would choose.
 */
function bedsideGoal(t: Target, bed: Item, item: Item, side: "left" | "right" | null): Goal {
  const [w, d] = item.size;
  const head = scale(t.n, -1);
  const dirs = (side ? [side] : (["left", "right"] as const)).map((s) => (s === "right" ? t.u : scale(t.u, -1)));
  const off = bed.size[0] / 2 + w / 2 + MARGIN;
  const headLat = Math.max(0, bed.size[1] / 2 - d / 2);
  const anchors = dirs.map((dir) => add(add(bed.center, scale(dir, off)), scale(head, headLat)));
  const nearest = (p: Vec2) => anchors.reduce((b, a) => (dist(a, p) < dist(b, p) ? a : b));
  const gapTo = (f: Footprint) => gapBetween(footprintCorners(f), t.poly);
  const steps = Math.ceil(bed.size[1] / 2 / STEP);
  const poses: Pose[] = [];
  for (let k = 0; k <= steps; k++) for (const a of anchors) poses.push({ center: add(a, scale(head, -k * STEP)), angle: bed.angle });
  return {
    label: `next to ${t.name}${side ? ` (on its ${side})` : ""}, by its head`,
    accept: (f) => {
      const rel = sub(f.center, bed.center);
      return (
        gapTo(f) <= NEXT_TO_GAP &&
        Math.cos(f.angle - bed.angle) > 0.999 &&
        dirs.some((dir) => dot(rel, dir) > bed.size[0] / 2) &&
        dot(rel, head) >= 0
      );
    },
    cost: (f) => dist(f.center, nearest(f.center)) + gapTo(f),
    ideal: (f) => nearest(f.center),
    poses: () => poses,
    zone: { center: anchors[0]!, angle: bed.angle, width: w, depth: d },
  };
}

function centroid(poly: readonly Vec2[]): Vec2 {
  if (poly.length < 3 || polygonArea(poly) < 1e-9) {
    const n = Math.max(1, poly.length);
    return [poly.reduce((s, p) => s + p[0], 0) / n, poly.reduce((s, p) => s + p[1], 0) / n];
  }
  let cx = 0;
  let cy = 0;
  let a2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    const c = p[0] * q[1] - q[0] * p[1];
    a2 += c;
    cx += (p[0] + q[0]) * c;
    cy += (p[1] + q[1]) * c;
  }
  return [cx / (3 * a2), cy / (3 * a2)];
}

function buildGoal(ctx: RoomContext, item: Item, relation: Relation, t: Target | null, side: Side | null): Goal | { clarify: string } {
  const room = ctx.room;
  const fp = (center: Vec2, angle: number): Footprint => ({ center, angle, width: item.size[0], depth: item.size[1] });

  if (relation === "center of room") {
    const c = centroid(ctx.boundary.polygon);
    return {
      label: "to the middle of the room",
      accept: (f) => dist(f.center, c) <= NEAR_POINT,
      cost: (f) => dist(f.center, c),
      ideal: () => c,
      poses: () => {
        const out: Pose[] = [];
        const r = Math.round(NEAR_POINT / 0.1);
        for (let i = -r; i <= r; i++) {
          for (let j = -r; j <= r; j++) {
            for (const a of [item.angle, item.angle + Math.PI / 2]) out.push({ center: [c[0] + i * 0.1, c[1] + j * 0.1], angle: a });
          }
        }
        return out.sort((p, q) => dist(p.center, c) - dist(q.center, c));
      },
      zone: fp(c, item.angle),
    };
  }
  if (!t) return { clarify: `Where should ${the(item)} go? For example "under the window" or "next to the bed".` };

  let rel = relation;
  if ((t.kind === "item" || t.kind === "door") && (rel === "under" || rel === "against")) rel = "next to";
  if (t.kind === "wall" && rel === "next to") rel = "against";

  if (rel === "under" || rel === "against") {
    const wall = t.wall;
    if (!wall) return { clarify: `I couldn't tell which wall ${t.name} is on. Which wall should ${the(item)} go against?` };
    const isWindow = t.kind === "window";
    // A window: centred on it. A plain wall: keep the item's position along the wall as far as possible.
    const anchor = isWindow ? t.center : add(t.center, scale(t.u, dot(sub(item.center, t.center), t.u)));
    // An item clearly deeper than wide (a bed, say) whose long side is already near a plain wall (within NEXT_TO_GAP,
    // e.g. 30 cm off it) may also end with that long side against the wall, and placements that keep its orientation
    // are preferred: it slides over instead of turning end-first into the wall. From farther away its back goes to the
    // wall, as for anything else.
    const sideways =
      !isWindow && item.size[1] > item.size[0] + LONG_SIDE_MARGIN && alongWall(room, footprint(item), wall.id, NEXT_TO_GAP) === "long side";
    // 0 for no turn, TURN_COST for a quarter turn, twice that for flipping it end for end.
    const turn = (f: Footprint) => (sideways ? TURN_COST * (1 - Math.cos(f.angle - item.angle)) : 0);
    return {
      label: isWindow ? `${rel === "under" ? "under" : "against the wall by"} ${t.name}` : `against ${wallName(room, wall.id)}`,
      accept: (f) => {
        if (backWallId(room, f) !== wall.id) return sideways && alongWall(room, f, wall.id) === "long side";
        if (!isWindow) return true;
        // The item must cover at least half of the window's span (or half its own width, if narrower).
        const along = extentAlong(f, t.u);
        const off = dot(sub(f.center, t.center), t.u);
        const overlap = Math.min(off + along / 2, t.width / 2) - Math.max(off - along / 2, -t.width / 2);
        return overlap >= 0.5 * Math.min(along, t.width) - 1e-9;
      },
      cost: (f) => Math.abs(dot(sub(f.center, anchor), t.u)) + turn(f),
      ideal: (f) => sub(f.center, scale(t.u, dot(sub(f.center, anchor), t.u))),
      poses: () => [...wallPoses(ctx, wall, anchor, item), ...(sideways ? wallPoses(ctx, wall, anchor, item, true) : [])],
      zone: sideways
        ? fp(add(anchor, scale(t.n, item.size[0] / 2 + MARGIN)), sideAngle(t.n, item.angle))
        : fp(add(anchor, scale(t.n, item.size[1] / 2 + MARGIN)), backAngle(t.n)),
    };
  }

  if (rel === "opposite") {
    const hit = castRay(ctx, add(t.center, scale(t.n, 0.01)), t.n);
    const wall = hit?.wallId ? room.walls.find((w) => w.id === hit.wallId) : undefined;
    if (!hit || !wall) return { clarify: `I couldn't tell what's opposite ${t.name}. Could you name a wall instead?` };
    const fr = wallFrame(ctx, wall);
    return {
      label: `opposite ${t.name}`,
      accept: (f) => backWallId(room, f) === wall.id && Math.abs(dot(sub(f.center, hit.point), fr.u)) <= NEAR_POINT,
      cost: (f) => dist(f.center, hit.point),
      ideal: (f) => add(f.center, scale(fr.u, dot(sub(hit.point, f.center), fr.u))),
      poses: () => wallPoses(ctx, wall, hit.point, item),
      zone: fp(add(hit.point, scale(fr.n, item.size[1] / 2 + MARGIN)), backAngle(fr.n)),
    };
  }

  // next to
  if (t.item?.type === "bed" && item.type === "nightstand" && side !== "front" && side !== "behind") return bedsideGoal(t, t.item, item, side);
  const sideDir: Vec2 | null =
    side && t.item ? (side === "front" ? t.n : side === "behind" ? scale(t.n, -1) : side === "right" ? t.u : scale(t.u, -1)) : null;
  const targetHalf = sideDir && t.item ? extentAlong(footprint(t.item), sideDir) / 2 : 0;
  const poses = () => (t.item ? besidePoses(t.item, item, side) : t.wall ? wallPoses(ctx, t.wall, t.center, item) : []);
  const sideText = side ? (side === "behind" ? " (behind it)" : side === "front" ? " (in front)" : ` (on its ${side})`) : "";
  const gapTo = (f: Footprint) => gapBetween(footprintCorners(f), t.poly);
  const first = poses()[0];
  return {
    label: `next to ${t.name}${sideText}`,
    accept: (f) => gapTo(f) <= NEXT_TO_GAP && (!sideDir || dot(sub(f.center, t.center), sideDir) > targetHalf),
    cost: (f) => gapTo(f) + 0.01 * dist(f.center, t.center),
    ideal: (f) => {
      const g = gapTo(f);
      const toward = sub(t.center, f.center);
      const L = Math.hypot(toward[0], toward[1]);
      return L > 1e-9 ? add(f.center, scale(toward, Math.max(0, g - MARGIN) / L)) : f.center;
    },
    poses,
    zone: first ? fp(first.center, first.angle) : undefined,
  };
}

/**
 * A position is usable when it keeps the 5 cm gap from furniture and adds no blocking problem (see `blocking`):
 * the item fits physically and every door still opens. Window and walkway notes don't stop it; the reply names them.
 * With `reachable`, it must also leave nothing newly out of reach of the walkway (the first choice when picking spots).
 */
function poseOk(ctx: RoomContext, item: Item, f: Footprint, before: Map<string, Issue>, units: Units, reachable: boolean): boolean {
  // A bed may stand right against (or slightly into) the headboard behind its head end: no gap needed there.
  const posed = { ...item, center: f.center, angle: f.angle };
  for (const o of ctx.room.items) {
    if (o.id !== item.id && rectsOverlap(f, footprint(o), MARGIN - 1e-6) && !isBedHeadboardPair(posed, o)) return false;
  }
  const cand = placeItem(ctx.room, item.id, f.center, f.angle);
  const now = issues(roomContext(cand), units);
  if (blocking(before, now).length) return false;
  return !reachable || ![...now.values()].some((i) => i.code === "reach" && !before.has(i.key));
}

/**
 * Slide a chosen placement towards the goal's ideal point in 5 cm steps; keep the closest usable position that still
 * meets the goal (the ideal point may lie past the end of the target wall, e.g. on the next piece of a split wall).
 */
function slide(ctx: RoomContext, item: Item, f: Footprint, goal: Goal, before: Map<string, Issue>, units: Units, reachable: boolean): Vec2 {
  if (!goal.ideal) return f.center;
  const ideal = goal.ideal(f);
  const D = dist(ideal, f.center);
  if (!(D > 0.01)) return f.center;
  const n = Math.ceil(D / STEP);
  for (let k = 0; k < n; k++) {
    const p = add(ideal, scale(sub(f.center, ideal), k / n));
    if (goal.accept({ ...f, center: p }) && poseOk(ctx, item, { ...f, center: p }, before, units, reachable)) return [Math.round(p[0] * 1e4) / 1e4, Math.round(p[1] * 1e4) / 1e4];
  }
  return f.center;
}

function blockedReasons(ctx: RoomContext, item: Item, goal: Goal, fitFailure: string | null, units: Units): string[] {
  const reasons: string[] = [];
  if (goal.zone) {
    const zone = goal.zone;
    for (const o of ctx.room.items) {
      if (o.id !== item.id && rectsOverlap(zone, footprint(o), 0) && !isBedHeadboardPair({ ...item, center: zone.center, angle: zone.angle }, o)) reasons.push(`${cap(the(o))} is in the way`);
    }
    const corners = footprintCorners(zone);
    if (ctx.doorZones.some((z) => z.shapes.some((s) => convexOverlap(corners, s, 0)))) reasons.push("it would block the door from opening");
  }
  if (!reasons.length && fitFailure) reasons.push(fitFailure);
  if (!reasons.length) {
    reasons.push(
      `there's no free spot there for ${formatLength(item.size[0], units)} × ${formatLength(item.size[1], units)} that keeps a ${formatLength(MARGIN, units)} gap, the doors clear and the ${formatLength(WALKWAY, units)} walkway open`,
    );
  }
  return reasons;
}

/** What a target can be, by the names users see: "You can name a piece of furniture, the door, window 1 to window 2 or a wall (wall 1 to wall 4)." */
function placesYouCanName(room: Room): string {
  const parts = ["a piece of furniture"];
  for (const kind of ["door", "window", "mirror"] as const) {
    const list = kind === "door" ? room.doors : room.windows.filter((w) => w.kind === kind);
    if (list.length === 1) parts.push(`the ${kind}`);
    else if (list.length === 2) parts.push(`${kind} 1 or ${kind} 2`);
    else if (list.length > 2) parts.push(`${kind} 1 to ${kind} ${list.length}`);
  }
  if (room.walls.length) parts.push(`a wall (wall 1 to wall ${room.walls.length})`);
  return `You can name ${listOptions(parts)}.`;
}

/**
 * move(item, to) / place_near(item, target, side): resolve the target, collect placements that satisfy the checks
 * (findSpots' spots for the item's own size with the item left out, plus positions slid along the target wall or
 * around the target, each fully checked), take the one closest to the target, and compare problems before/after.
 */
export function relocate(
  ctx: RoomContext,
  item: Item,
  verb: "move" | "place_near",
  relation: Relation,
  targetText: string | null,
  side: Side | null,
  units: Units,
): ChatOutcome {
  const room = ctx.room;
  let t: Target | null = null;
  if (targetText && relation !== "center of room") {
    const r = resolveRef(room, targetText, ["item", "door", "window", "wall"]);
    if (!r.ok) {
      return {
        kind: "clarify",
        reply:
          r.reason === "ambiguous"
            ? `Where exactly: ${listOptions(r.options)}?`
            : `I couldn't find ${notFoundText(targetText)} in this room. ${placesYouCanName(room)}`,
      };
    }
    if (r.id === item.id) return { kind: "clarify", reply: `Where should ${the(item)} go? Please name somewhere other than itself.` };
    t = target(ctx, r.kind, r.id);
  }
  // "Against wall N" for an item whose back or long side is already on wall N: nothing to do. Without this a bed with
  // its long side on the wall was turned so its head end (its back) met the wall instead.
  const already = t?.kind === "wall" && relation !== "opposite" ? alongWall(room, footprint(item), t.id) : null;
  if (t && already) {
    const how = already === "back" ? "its back is against it" : "its long side is along it";
    return { kind: "answer", reply: `${cap(the(item))} is already against ${t.name}: ${how}. I left it where it is.` };
  }
  const goal = buildGoal(ctx, item, relation, t, side);
  if ("clarify" in goal) return { kind: "clarify", reply: goal.clarify };
  const command =
    verb === "move"
      ? { command: "move", item: item.id, to: { target: t?.id ?? null, relation } }
      : { command: "place_near", item: item.id, target: t?.id ?? null, side };

  const [w, d, h] = item.size;
  const fit = findSpots(ctx, { width: w, depth: d, height: h }, { excludeItemIds: [item.id], maxSpots: MANY_SPOTS, units });
  const asFootprint = (p: Pose): Footprint => ({ center: p.center, angle: p.angle, width: w, depth: d });
  const cands = [
    ...fit.spots.map((s) => ({ f: asFootprint(s), checked: true })),
    ...goal.poses().map((p) => ({ f: asFootprint(p), checked: false })),
  ]
    .filter((c) => goal.accept(c.f))
    .sort((p, q) => goal.cost(p.f) - goal.cost(q.f));

  const before = issues(ctx, units);
  // First choice: spots that keep everything reachable; failing that, any spot the item physically fits in.
  let chosen: Footprint | null = null;
  let reachable = true;
  for (const strict of [true, false]) {
    let tries = 0;
    for (const c of cands) {
      if (c.checked) {
        chosen = c.f;
        break;
      }
      if (tries++ >= MAX_POSE_CHECKS) continue;
      if (poseOk(ctx, item, c.f, before, units, strict)) {
        chosen = c.f;
        break;
      }
    }
    if (chosen) {
      reachable = strict;
      break;
    }
  }
  if (!chosen) {
    const reasons = blockedReasons(ctx, item, goal, fit.spots.length ? null : (fit.failed[0]?.message ?? null), units);
    return { kind: "refused", command, reasons, reply: `I can't move ${the(item)} ${goal.label}: ${reasons.join("; ")}.` };
  }
  const center = slide(ctx, item, chosen, goal, before, units, reachable);
  const after = placeItem(room, item.id, center, chosen.angle);
  const where = itemPlace(roomContext(after), after.items.find((i) => i.id === item.id)!, units);
  return finish(ctx, after, command, "applied", `Moved ${the(item)} ${goal.label}: it's now ${where}.`, `move ${the(item)} ${goal.label}`, units);
}
