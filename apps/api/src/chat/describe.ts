import type { Item, Room, Vec2, Wall } from "@roomfit/schema";
import {
  add,
  dist,
  dot,
  footprint,
  footprintAxes,
  footprintCorners,
  formatLength,
  itemRef,
  openingFrame,
  pointSegmentDistance,
  scale,
  segmentDistance,
  sub,
  type Footprint,
  type OpeningFrame,
  type RoomContext,
  type Units,
} from "@roomfit/geometry";
import { MAX_PLAN_STEPS } from "./commands.js";
import { openingName, openingNumber, wallName } from "./names.js";

/** Walls closer than this to an item count as "against" it. */
export const AGAINST = 0.1;
/** An item must be this much deeper than wide for its ends to be long sides. */
export const LONG_SIDE_MARGIN = 0.05;
const CORNER_JOIN = 0.1;

export function sizeText(size: readonly number[], units: Units): string {
  if (units === "cm") return `${size.map((v) => Math.round(v * 100)).join(" × ")} cm`;
  return size.map((v) => formatLength(v, "ft")).join(" × ");
}

/** "the desk chair", "the TV stand", "Chair 2": an item named as the furniture list shows it (see itemRef). */
export const the = (item: Pick<Item, "name" | "type">) => itemRef(item);

/** Wall position and room-side normal, the same way doors and windows are framed. */
export function wallFrame(ctx: RoomContext, wall: Wall): OpeningFrame {
  return openingFrame(ctx.room, ctx.boundary, { wall_id: wall.id, center: scale(add(wall.a, wall.b), 0.5) });
}

/** Wall meeting this wall at the given end, for naming corners ("the wall 1 corner"). */
function neighbourAt(room: Room, wall: Wall, end: Vec2): Wall | null {
  return room.walls.find((w) => w.id !== wall.id && (dist(w.a, end) < CORNER_JOIN || dist(w.b, end) < CORNER_JOIN)) ?? null;
}

/** "120 cm from the wall 4 corner" for a stretch [t0, t1] (metres from end a) along a wall. */
function alongText(room: Room, wall: Wall, t0: number, t1: number, units: Units): string {
  const L = dist(wall.a, wall.b);
  const fromA = Math.max(0, t0);
  const fromB = Math.max(0, L - t1);
  const [d, end] = fromA <= fromB ? [fromA, wall.a] : [fromB, wall.b];
  const n = neighbourAt(room, wall, end);
  return `${formatLength(d, units)} from the ${n ? `${wallName(room, n.id)} corner` : `end of ${wallName(room, wall.id)}`}`;
}

function rectWallDistance(f: Footprint, wall: Wall): number {
  const c = footprintCorners(f);
  let best = Infinity;
  for (let i = 0; i < 4; i++) best = Math.min(best, segmentDistance(c[i]!, c[(i + 1) % 4]!, wall.a, wall.b));
  return best;
}

/** The wall the item's back (local −y side) stands against, or null. */
export function backWallId(room: Room, f: Footprint): string | null {
  const [ux, uy] = footprintAxes(f);
  const backMid = add(f.center, scale(uy, -f.depth / 2));
  let best: { id: string; d: number } | null = null;
  for (const w of room.walls) {
    if (w.open) continue;
    const wl = dist(w.a, w.b);
    if (wl < 1e-6) continue;
    const wu = scale(sub(w.b, w.a), 1 / wl);
    if (Math.abs(dot(wu, ux)) < 0.98) continue;
    const d = pointSegmentDistance(backMid, w.a, w.b);
    if (d < AGAINST && (!best || d < best.d)) best = { id: w.id, d };
  }
  return best?.id ?? null;
}

/**
 * How the item stands along a wall: its back (local −y side) against it, a long side along it (an end of an item at
 * clearly deeper than it is wide, such as a bed's side; never a square item's), or neither. The front and short ends never count: a dresser
 * facing the wall, or a wardrobe with an end in the corner, is not "against" that wall. Measured from the whole side,
 * so a wall split into pieces still counts. `within` widens "against" (default AGAINST) to "near".
 */
export function alongWall(room: Room, f: Footprint, wallId: string, within = AGAINST): "back" | "long side" | null {
  const w = room.walls.find((x) => x.id === wallId);
  if (!w || w.open) return null;
  const wl = dist(w.a, w.b);
  if (wl < 1e-6) return null;
  const wu = scale(sub(w.b, w.a), 1 / wl);
  const [ux, uy] = footprintAxes(f);
  // Parallel, close, and overlapping the wall's own span (by 10 cm, or half the side if shorter): a side that only ends
  // near the end of a collinear wall piece is against the next piece, not this one.
  const on = (mid: Vec2, dir: Vec2, len: number) => {
    if (Math.abs(dot(wu, dir)) < 0.98) return false;
    const p = sub(mid, scale(dir, len / 2));
    const q = add(mid, scale(dir, len / 2));
    if (segmentDistance(p, q, w.a, w.b) >= within) return false;
    const [t0, t1] = [dot(sub(p, w.a), wu), dot(sub(q, w.a), wu)];
    return Math.min(Math.max(t0, t1), wl) - Math.max(Math.min(t0, t1), 0) >= Math.min(0.1, len / 2) - 1e-9;
  };
  if (on(add(f.center, scale(uy, -f.depth / 2)), ux, f.width)) return "back";
  if (f.depth > f.width + LONG_SIDE_MARGIN) {
    for (const s of [1, -1]) if (on(add(f.center, scale(ux, (s * f.width) / 2)), uy, f.depth)) return "long side";
  }
  return null;
}

/** First wall hit by a ray, with the hit point. */
export function castRay(ctx: RoomContext, from: Vec2, dir: Vec2): { wallId: string | null; point: Vec2 } | null {
  let best: { t: number; wallId: string | null; point: Vec2 } | null = null;
  for (const e of ctx.boundary.edges) {
    const s = sub(e.b, e.a);
    const den = dir[0] * s[1] - dir[1] * s[0];
    if (Math.abs(den) < 1e-12) continue;
    const w = sub(e.a, from);
    const t = (w[0] * s[1] - w[1] * s[0]) / den;
    const v = (w[0] * dir[1] - w[1] * dir[0]) / den;
    if (t > 1e-6 && v >= -1e-9 && v <= 1 + 1e-9 && (!best || t < best.t)) {
      best = { t, wallId: e.wallId, point: add(from, scale(dir, t)) };
    }
  }
  return best && { wallId: best.wallId, point: best.point };
}

/**
 * The walls an item's place is told from: walls sorted by distance, those it touches, and the one it is described
 * against first (the wall its back is against, else the nearest it touches, else the nearest wall). itemPlace and
 * itemLabel both use it, so a "which one?" label names the same wall as the description.
 */
function placeWalls(room: Room, f: Footprint) {
  const near = room.walls.map((w) => ({ w, d: rectWallDistance(f, w) })).sort((p, q) => p.d - q.d);
  const touching = near.filter((n) => n.d < AGAINST);
  const back = backWallId(room, f);
  const first = touching.find((t) => t.w.id === back) ?? touching[0] ?? null;
  return { near, touching, back, first };
}

/** Where an item is, relative to the walls: "back against wall 1, 160 cm from the wall 4 corner; front faces wall 3". */
export function itemPlace(ctx: RoomContext, item: Pick<Item, "center" | "angle" | "size">, units: Units): string {
  const room = ctx.room;
  const f = footprint(item);
  const { near, touching, back, first } = placeWalls(room, f);
  const parts: string[] = [];
  if (first) {
    const w = first.w;
    const L = dist(w.a, w.b);
    const u = scale(sub(w.b, w.a), 1 / Math.max(L, 1e-9));
    const ts = footprintCorners(f).map((c) => dot(sub(c, w.a), u));
    const label = first.w.id === back ? "back against" : "against";
    const corner = touching.length > 1 ? `, in the corner with ${wallName(room, touching.find((t) => t !== first)!.w.id)}` : "";
    parts.push(`${label} ${wallName(room, w.id)}, ${alongText(room, w, Math.min(...ts), Math.max(...ts), units)}${corner}`);
  } else {
    const [a, b] = near;
    parts.push(
      `free-standing, ${a ? `${formatLength(a.d, units)} from ${wallName(room, a.w.id)}` : ""}${b ? ` and ${formatLength(b.d, units)} from ${wallName(room, b.w.id)}` : ""}`,
    );
  }
  const front = footprintAxes(f)[1];
  const hit = castRay(ctx, item.center, front);
  if (hit?.wallId) parts.push(`front faces ${wallName(room, hit.wallId)}`);
  return parts.join("; ");
}

function openingPlace(ctx: RoomContext, o: { wall_id: string | null; center: Vec2 }, units: Units): string {
  const fr = openingFrame(ctx.room, ctx.boundary, o);
  if (!fr.wall) return "position unknown";
  const t = dot(sub(fr.center, fr.wall.a), fr.u);
  return `on ${wallName(ctx.room, fr.wall.id)}, centred ${alongText(ctx.room, fr.wall, t, t, units)}`;
}


const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
};

/**
 * An item as a user can tell it apart: its name, or for items sharing a name, the name with the wall its description
 * starts from ("Desk chair (by wall 1)": the wall it is against, or the nearest one); when that still repeats, its
 * place in the Furniture list ("Desk chair (2nd in the furniture list)"). resolveRef accepts these labels back.
 */
export function itemLabel(room: Room, it: Item): string {
  const same = room.items.filter((o) => o.name.toLowerCase() === it.name.toLowerCase());
  if (same.length <= 1) return it.name;
  const hint = (o: Item) => {
    const { near, first } = placeWalls(room, footprint(o));
    const w = first?.w ?? near[0]?.w;
    return w ? wallName(room, w.id) : null;
  };
  const mine = hint(it);
  if (mine && same.filter((o) => hint(o) === mine).length === 1) return `${it.name} (by ${mine})`;
  return `${it.name} (${ordinal(room.items.indexOf(it) + 1)} in the furniture list)`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The model's own words (answer and clarify text) with any internal ID it used anyway replaced by the name users see:
 * "w5" / "wall w5" → "wall 6", "d0" / "the door d0" → "the door" (or "door 1"), "win1" → "mirror 1", "i3" → "Desk".
 * IDs inside URLs or file names (touching "/" or ".") are left alone, and a kind word that doesn't fit the ID
 * ("the window i3") is kept rather than silently dropped.
 */
export function nameIds(room: Room, text: string): string {
  const names = new Map<string, { kind: string | null; name: string }>();
  for (const w of room.walls) names.set(w.id.toLowerCase(), { kind: "wall", name: wallName(room, w.id) });
  for (const d of room.doors) names.set(d.id.toLowerCase(), { kind: "door", name: openingName(room, d.id) });
  for (const w of room.windows) names.set(w.id.toLowerCase(), { kind: w.kind, name: openingName(room, w.id) });
  for (const it of room.items) names.set(it.id.toLowerCase(), { kind: null, name: itemLabel(room, it) });
  if (!names.size) return text;
  const ids = [...names.keys()].sort((p, q) => q.length - p.length).map(escapeRe);
  const re = new RegExp(String.raw`(?<![\w./-])(?:(the)\s+)?(?:(wall|door|window|mirror)\s+)?(${ids.join("|")})(?![\w-]|[./]\w)`, "gi");
  return text.replace(re, (m: string, article: string | undefined, kind: string | undefined, id: string) => {
    const hit = names.get(id.toLowerCase());
    if (!hit) return m;
    let out: string;
    if (kind && kind.toLowerCase() !== hit.kind) {
      // "the window i3": keep the words as written, replace only the ID.
      out = `${m.slice(0, m.length - id.length)}${hit.name}`;
    } else {
      // "the w7 corner" keeps its article; "the d0" with a one-door name ("the door") doesn't double it.
      out = article && !hit.name.startsWith("the ") ? `${article} ${hit.name}` : hit.name;
    }
    if (/^[A-Z]/.test(m)) out = out.charAt(0).toUpperCase() + out.slice(1);
    return out;
  });
}

/**
 * Compact room description for the model: names, sizes in the user's units, places relative to walls.
 * Walls, doors, windows and mirrors appear only by the names users see and say ("wall 2", "door 1", "mirror 1"); code
 * maps those names to IDs (resolveRef), so the model never has to translate a number into an ID. Furniture keeps
 * its stable ID next to its name, since names can repeat.
 */
export function describeRoom(ctx: RoomContext, units: Units): string {
  const room = ctx.room;
  const fmt = (m: number) => formatLength(m, units);
  const lines: string[] = [`Ceiling height ${fmt(room.scale.ceiling_m)}.`, "Walls (the outline, in order, numbered as in the app):"];
  for (const w of room.walls) {
    const ends = [neighbourAt(room, w, w.a), neighbourAt(room, w, w.b)].filter((x): x is Wall => !!x).map((x) => wallName(room, x.id));
    const extra = [w.open ? "open to another space" : "", w.approximate ? "approximate" : ""].filter(Boolean).join(", ");
    lines.push(`- ${wallName(room, w.id)}: ${fmt(dist(w.a, w.b))} long${ends.length ? `, meets ${ends.join(" and ")}` : ""}${extra ? ` (${extra})` : ""}`);
  }
  lines.push("Doors:");
  if (!room.doors.length) lines.push("- none");
  for (const d of room.doors) lines.push(`- ${openingNumber(room, d.id)}: ${d.open ? "doorway with no door" : "door"}, ${fmt(d.width)} wide, ${openingPlace(ctx, d, units)}`);
  lines.push("Windows and mirrors:");
  if (!room.windows.length) lines.push("- none");
  for (const w of room.windows) {
    lines.push(`- ${openingNumber(room, w.id)}: ${fmt(w.width)} wide, bottom edge ${fmt(w.base_z)} above the floor, ${openingPlace(ctx, w, units)}`);
  }
  lines.push("Furniture (size is width × depth × height):");
  if (!room.items.length) lines.push("- none");
  for (const it of room.items) {
    lines.push(`- "${it.name}" (ID ${it.id}; ${it.type}), ${sizeText(it.size, units)}, ${itemPlace(ctx, it, units)}`);
  }
  return lines.join("\n");
}

export function systemPrompt(ctx: RoomContext, units: Units): string {
  return `You are Roomfit's room-planning assistant. Turn the user's latest message into ONE JSON object: a single command, or a plan. Program code resolves the references, works out positions and checks the result; you never give coordinates or measurements of your own.

Commands (use exactly these shapes):
{"command":"move","item":"<item ID>","to":{"target":"<an item ID, or a wall, door, window or mirror by its listed name, or null>","relation":"under" | "next to" | "against" | "opposite" | "center of room"}}
{"command":"rotate","item":"<item ID>","degrees":<number, positive turns counter-clockwise, relative to now>}
{"command":"place_near","item":"<item ID>","target":"<an item ID, or a wall, door, window or mirror by its listed name>","side":"left" | "right" | "front" | "behind" | null}
{"command":"remove","item":"<item ID>"}
{"command":"find_spot","size":"<the size text exactly as the user wrote it, e.g. 180 x 90 x 85 cm>","name":"<what the thing is, or null>"}
{"command":"suggest_layout","goal":"<the user's goal in a few words, e.g. more walking space>"}
{"command":"plan","goal":"<the goal in a few words, e.g. study room>","steps":[<1 to ${MAX_PLAN_STEPS} move, rotate, place_near or remove commands, in the shapes above>]}
{"command":"clarify","question":"<one short question>"}
{"command":"answer","text":"<a short answer>"}

Rules:
- Furniture: use the item IDs listed below in commands. Never invent IDs, coordinates or sizes.
- Walls, doors, windows and mirrors have no IDs here: refer to them exactly by their listed names ("wall 2", "door 1", "window 1", "mirror 1"), copying the number the user said ("wall 6" → "wall 6"). These are the names the app shows; code finds the matching one.
- These numbers refer to the list below only. Earlier messages may use other numbers (walls get renumbered when they are edited); go by the list.
- In "question" and "text", call furniture by its name and walls, doors, windows and mirrors by their listed names. Never show an ID to the user.
- When you ask which one the user means, offer the options exactly as program code wrote them in its question (e.g. "Desk chair (by wall 1)"). When the user then picks one, copy that option's text exactly into "item" or "target"; code checks it.
- If the user's words could mean more than one item (for example "the chair" when there are two chairs) and nothing earlier in the conversation settles it, put the user's words in "item" (e.g. "chair") instead of picking an ID.
- "Will it fit?", "is there room for ...", "where could I put a ..." with a size → find_spot, copying the size text from the user. Without a size → clarify asking for the size.
- "under the window" → move with relation "under" and the window's name (e.g. "window 1"). "against wall 3" → relation "against" with target "wall 3". "in the middle of the room" → relation "center of room" with target null. "next to X" → place_near.
- Several changes in one message, or "redesign", "rearrange" or "make it a <kind of room>" with a style or purpose → plan. Choose the arrangement yourself with common furniture sense (bed head against a wall, desk near a window, chair at the desk, nightstand beside the bed, keep the path from the door clear), using only the room facts listed below.
- In a plan the steps run in order, so move big items first. Each step follows the same naming rules as a single command. Use at most one step per item, and leave out items that are already where they should be.
- If something is in the spot where an item should go, add an earlier step that moves it somewhere sensible first. Use the room facts below to see what is where. Keep the whole plan to at most ${MAX_PLAN_STEPS} steps.
- Plain "give me more space" or "more room to walk", or "rearrange the room" with no stated purpose or style → suggest_layout.
- Use answer only for questions about the room that need no change and no fit check, using the facts below. Keep it short.
- Reply with the JSON object only, no other text.

The room (lengths in ${units === "cm" ? "centimetres" : "feet and inches"}):
${describeRoom(ctx, units)}`;
}
