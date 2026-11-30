import type { Item, Room, Vec2, Wall } from "@roomfit/schema";
import {
  add,
  dist,
  dot,
  footprint,
  footprintAxes,
  footprintCorners,
  formatLength,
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

/** Walls closer than this to an item count as "against" it. */
export const AGAINST = 0.1;
const CORNER_JOIN = 0.1;

export function sizeText(size: readonly number[], units: Units): string {
  if (units === "cm") return `${size.map((v) => Math.round(v * 100)).join(" × ")} cm`;
  return size.map((v) => formatLength(v, "ft")).join(" × ");
}

/** "the desk chair": item names as the geometry messages use them. */
export const the = (item: Pick<Item, "name">) => `the ${item.name.toLowerCase()}`;

/** Wall position and room-side normal, the same way doors and windows are framed. */
export function wallFrame(ctx: RoomContext, wall: Wall): OpeningFrame {
  return openingFrame(ctx.room, ctx.boundary, { wall_id: wall.id, center: scale(add(wall.a, wall.b), 0.5) });
}

/**
 * A wall as the app shows it: "wall 3" is the third wall in the outline, the same 1-based number the Fix walls panel
 * uses. Internal IDs ("w2") never reach users; the model gets both (see describeRoom).
 */
export function wallName(room: Pick<Room, "walls">, wallId: string): string {
  const i = room.walls.findIndex((w) => w.id === wallId);
  return i >= 0 ? `wall ${i + 1}` : "a wall";
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The model's own words (answer and clarify text) with any wall ID it used anyway ("w5", "wall w5") replaced by the
 * name users see ("wall 6"), so every reply names walls the way the app does.
 */
export function nameWalls(room: Pick<Room, "walls">, text: string): string {
  const ids = room.walls.map((w) => w.id).sort((p, q) => q.length - p.length);
  if (!ids.length) return text;
  const re = new RegExp(String.raw`(?<![\w-])(?:([Ww])all\s+)?(${ids.map(escapeRe).join("|")})(?![\w-])`, "g");
  return text.replace(re, (_m, w: string | undefined, id: string) => {
    const name = wallName(room, id);
    return w === "W" ? `W${name.slice(1)}` : name;
  });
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

/** Where an item is, relative to the walls: "back against wall 1, 160 cm from the wall 4 corner; front faces wall 3". */
export function itemPlace(ctx: RoomContext, item: Pick<Item, "center" | "angle" | "size">, units: Units): string {
  const room = ctx.room;
  const f = footprint(item);
  const near = room.walls
    .map((w) => ({ w, d: rectWallDistance(f, w) }))
    .sort((p, q) => p.d - q.d);
  const parts: string[] = [];
  const touching = near.filter((n) => n.d < AGAINST);
  const back = backWallId(room, f);
  if (touching.length) {
    const first = touching.find((t) => t.w.id === back) ?? touching[0]!;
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

/**
 * Compact room description for the model: stable IDs, names, sizes in the user's units, places relative to walls.
 * Walls are named "wall N" (as the app and the user name them) with their ID alongside, so the model can map what the
 * user says to the ID its command needs, and its own text uses the same names as the replies code writes.
 */
export function describeRoom(ctx: RoomContext, units: Units): string {
  const room = ctx.room;
  const fmt = (m: number) => formatLength(m, units);
  const lines: string[] = [`Ceiling height ${fmt(room.scale.ceiling_m)}.`, "Walls (the outline, in order; the app numbers them wall 1, wall 2, …):"];
  for (const w of room.walls) {
    const ends = [neighbourAt(room, w, w.a), neighbourAt(room, w, w.b)].filter((x): x is Wall => !!x).map((x) => wallName(room, x.id));
    const extra = [w.open ? "open to another space" : "", w.approximate ? "approximate" : ""].filter(Boolean).join(", ");
    lines.push(`- ${wallName(room, w.id)} (ID ${w.id}): ${fmt(dist(w.a, w.b))} long${ends.length ? `, meets ${ends.join(" and ")}` : ""}${extra ? ` (${extra})` : ""}`);
  }
  lines.push("Doors:");
  if (!room.doors.length) lines.push("- none");
  for (const d of room.doors) lines.push(`- ${d.id}: ${d.open ? "doorway with no door" : "door"}, ${fmt(d.width)} wide, ${openingPlace(ctx, d, units)}`);
  lines.push("Windows and mirrors:");
  if (!room.windows.length) lines.push("- none");
  for (const w of room.windows) {
    lines.push(`- ${w.id}: ${w.kind}, ${fmt(w.width)} wide, bottom edge ${fmt(w.base_z)} above the floor, ${openingPlace(ctx, w, units)}`);
  }
  lines.push("Furniture (size is width × depth × height):");
  if (!room.items.length) lines.push("- none");
  for (const it of room.items) {
    lines.push(`- ${it.id}: "${it.name}" (${it.type}), ${sizeText(it.size, units)}, ${itemPlace(ctx, it, units)}`);
  }
  return lines.join("\n");
}

export function systemPrompt(ctx: RoomContext, units: Units): string {
  return `You are Roomfit's room-planning assistant. Turn the user's latest message into exactly ONE command, written as a single JSON object. Program code resolves the references, works out positions and checks the result; you never give coordinates or measurements of your own.

Commands (use exactly these shapes):
{"command":"move","item":"<item id>","to":{"target":"<id of an item, door, window or wall, or null>","relation":"under" | "next to" | "against" | "opposite" | "center of room"}}
{"command":"rotate","item":"<item id>","degrees":<number, positive turns counter-clockwise, relative to now>}
{"command":"place_near","item":"<item id>","target":"<id of an item, door, window or wall>","side":"left" | "right" | "front" | "behind" | null}
{"command":"remove","item":"<item id>"}
{"command":"find_spot","size":"<the size text exactly as the user wrote it, e.g. 180 x 90 x 85 cm>","name":"<what the thing is, or null>"}
{"command":"suggest_layout","goal":"<the user's goal in a few words, e.g. more walking space>"}
{"command":"clarify","question":"<one short question>"}
{"command":"answer","text":"<a short answer>"}

Rules:
- Use only the IDs listed below. Never invent IDs, coordinates or sizes.
- Walls: the app and the user call them "wall 1", "wall 2", … as numbered below; "wall 2" means the wall listed as wall 2, whatever its ID. In commands give that wall's ID from the list. In "question" and "text", call walls "wall N" as listed, never by ID.
- If the user's words could mean more than one item (for example "the chair" when there are two chairs) and nothing earlier in the conversation settles it, put the user's words in "item" (e.g. "chair") instead of picking an ID.
- "Will it fit?", "is there room for ...", "where could I put a ..." with a size → find_spot, copying the size text from the user. Without a size → clarify asking for the size.
- "under the window" → move with relation "under" and the window's ID. "against a wall" → relation "against" with the wall's ID. "in the middle of the room" → relation "center of room" with target null. "next to X" → place_near.
- Rearranging the whole room or "give me more space" → suggest_layout.
- Use answer only for questions about the room that need no change and no fit check, using the facts below. Keep it short.
- Reply with the JSON object only, no other text.

The room (lengths in ${units === "cm" ? "centimetres" : "feet and inches"}):
${describeRoom(ctx, units)}`;
}
