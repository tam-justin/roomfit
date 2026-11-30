import type { Item, Room } from "@roomfit/schema";
import { footprint, footprintCorners, openingWall, segmentDistance } from "@roomfit/geometry";

/**
 * Names users see and say for walls, doors, windows, mirrors and furniture. Internal IDs ("w5", "d0", "win1", "i4")
 * never reach users: the app numbers walls "Wall 1…N" (Fix walls) and doors "Door 1…N" (Correct the size), in the
 * room's order, so chat does the same, and numbers windows and mirrors the same way, each kind on its own.
 */

/** "wall 6": the sixth wall in the outline, the 1-based number the Fix walls panel shows. */
export function wallName(room: Pick<Room, "walls">, wallId: string): string {
  const i = room.walls.findIndex((w) => w.id === wallId);
  return i >= 0 ? `wall ${i + 1}` : "a wall";
}

export type OpeningKind = "door" | "window" | "mirror";

function openingsOf(room: Pick<Room, "doors" | "windows">, kind: OpeningKind): { id: string }[] {
  return kind === "door" ? room.doors : room.windows.filter((w) => w.kind === kind);
}

export function openingKind(room: Pick<Room, "doors" | "windows">, id: string): OpeningKind | null {
  if (room.doors.some((d) => d.id === id)) return "door";
  return room.windows.find((w) => w.id === id)?.kind ?? null;
}

/** "door 2", "window 1", "mirror 1": 1-based among openings of that kind, in the room's order. */
export function openingNumber(room: Pick<Room, "doors" | "windows">, id: string): string | null {
  const kind = openingKind(room, id);
  if (!kind) return null;
  return `${kind} ${openingsOf(room, kind).findIndex((o) => o.id === id) + 1}`;
}

/** For replies: "the door" when the room has one door, else "door 2" (same for windows and mirrors). */
export function openingName(room: Pick<Room, "doors" | "windows">, id: string): string {
  const kind = openingKind(room, id);
  if (!kind) return "an opening";
  return openingsOf(room, kind).length === 1 ? `the ${kind}` : openingNumber(room, id)!;
}

/** "door 2 (on wall 4)": an opening in a "which one?" question. */
export function openingOption(room: Room, id: string): string {
  const o = [...room.doors, ...room.windows].find((x) => x.id === id);
  const wall = o ? openingWall(room, o) : null;
  return `${openingNumber(room, id)}${wall ? ` (on ${wallName(room, wall.id)})` : ""}`;
}

const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${s}`;
};

function nearestWall(room: Room, it: Item): string | null {
  const c = footprintCorners(footprint(it));
  let best: { id: string; d: number } | null = null;
  for (const w of room.walls) {
    let d = Infinity;
    for (let i = 0; i < 4; i++) d = Math.min(d, segmentDistance(c[i]!, c[(i + 1) % 4]!, w.a, w.b));
    if (!best || d < best.d) best = { id: w.id, d };
  }
  return best ? wallName(room, best.id) : null;
}

/**
 * An item as a user can tell it apart: its name, or for items sharing a name, the name with where it is
 * ("Chair (by wall 2)"); when that still repeats, its place in the Furniture list ("Chair (2nd in the furniture list)").
 */
export function itemLabel(room: Room, it: Item): string {
  const same = room.items.filter((o) => o.name.toLowerCase() === it.name.toLowerCase());
  if (same.length <= 1) return it.name;
  const hint = (o: Item) => nearestWall(room, o);
  const mine = hint(it);
  if (mine && same.filter((o) => hint(o) === mine).length === 1) return `${it.name} (by ${mine})`;
  return `${it.name} (${ordinal(room.items.indexOf(it) + 1)} in the furniture list)`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The model's own words (answer and clarify text) with any internal ID it used anyway replaced by the name users see:
 * "w5" / "wall w5" → "wall 6", "d0" / "the door d0" → "the door" (or "door 1"), "win1" → "mirror 1", "i3" → "Desk".
 */
export function nameIds(room: Room, text: string): string {
  const names = new Map<string, { kind: "wall" | "opening" | "item"; name: string }>();
  for (const w of room.walls) names.set(w.id, { kind: "wall", name: wallName(room, w.id) });
  for (const o of [...room.doors, ...room.windows]) names.set(o.id, { kind: "opening", name: openingName(room, o.id) });
  for (const it of room.items) names.set(it.id, { kind: "item", name: itemLabel(room, it) });
  if (!names.size) return text;
  const ids = [...names.keys()].sort((p, q) => q.length - p.length).map(escapeRe);
  const re = new RegExp(String.raw`(?<![\w-])(?:(the)\s+)?(?:(wall|door|window|mirror)\s+)?(${ids.join("|")})(?![\w-])`, "gi");
  return text.replace(re, (m: string, article: string | undefined, _kind: string | undefined, id: string) => {
    const hit = names.get(id) ?? [...names.entries()].find(([k]) => k.toLowerCase() === id.toLowerCase())?.[1];
    if (!hit) return m;
    // "the w7 corner" keeps its article; "the d0" with a one-door name ("the door") doesn't double it.
    let out = article && !hit.name.startsWith("the ") ? `${article} ${hit.name}` : hit.name;
    if (/^[A-Z]/.test(m)) out = out.charAt(0).toUpperCase() + out.slice(1);
    return out;
  });
}
