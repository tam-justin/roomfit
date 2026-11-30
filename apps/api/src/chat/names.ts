import type { Room } from "@roomfit/schema";
import { openingWall } from "@roomfit/geometry";

/**
 * Names users see and say for walls, doors, windows and mirrors (furniture: itemLabel in describe.ts). Internal IDs ("w5", "d0", "win1", "i4")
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
