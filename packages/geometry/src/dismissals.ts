import { MAX_DISMISSED, type Dismissal, type Room } from "@roomfit/schema";
import type { ProblemCode } from "./problems.js";
import type { RoomContext } from "./zones.js";

/**
 * Dismissed warnings. A dismissal is `{ key, fingerprint }`: the key names the warning (what kind, which item,
 * which other item / door / window), the fingerprint hashes the positions and sizes of everything involved when it
 * was dismissed (rounded to 1 cm and 1°). A dismissal only hides a warning while both still match, so the warning
 * comes back by itself once an involved piece moves, turns or changes size. Moving an unrelated item keeps it hidden.
 *
 * Besides the per-item problem codes there are two room-level ones: `unreachable` (an item can't be reached from the
 * door, keyed by item) and `no_walkway` (no walkway from the door at all; involves every item and door).
 */
export type DismissCode = ProblemCode | "unreachable" | "no_walkway";

/** The part of a problem that identifies it (a `Problem` fits). */
export interface DismissTarget {
  code: DismissCode;
  otherId?: string;
}

/** One dismissable warning: which item it belongs to (null for `no_walkway`) and what it is. */
export interface DismissRef {
  key: string;
  itemId: string | null;
  target: DismissTarget;
  /** Full sentence, e.g. "Bed overlaps the desk." */
  message: string;
  level: "bad" | "warn";
}

const CODES = new Set<DismissCode>(["outside_room", "overlap", "blocks_door", "covers_window", "too_tall", "unreachable", "no_walkway"]);

const roomOf = (room: Room | RoomContext): Room => ("boundary" in room ? room.room : room);
const cm = (m: number) => Math.round(m * 100);
const degrees = (rad: number) => ((Math.round((rad * 180) / Math.PI) % 360) + 360) % 360;

/**
 * Stable name of a warning. Overlaps are keyed by the sorted pair, so "bed overlaps desk" and "desk overlaps bed"
 * are one warning. Ids are URI-encoded so the `|` separator stays unambiguous.
 */
export function problemKey(itemId: string | null, t: DismissTarget): string {
  if (t.code === "overlap" && itemId !== null && t.otherId !== undefined) {
    const [a, b] = [itemId, t.otherId].sort();
    return `overlap|${encodeURIComponent(a!)}|${encodeURIComponent(b!)}`;
  }
  return `${t.code}|${encodeURIComponent(itemId ?? "")}|${encodeURIComponent(t.otherId ?? "")}`;
}

/** Inverse of `problemKey`, or null for a key this version doesn't know. */
export function parseProblemKey(key: string): { itemId: string | null; target: DismissTarget } | null {
  const parts = key.split("|");
  if (parts.length !== 3) return null;
  const [code, item, other] = parts as [string, string, string];
  if (!CODES.has(code as DismissCode)) return null;
  try {
    const itemId = item ? decodeURIComponent(item) : null;
    const otherId = other ? decodeURIComponent(other) : undefined;
    return { itemId, target: otherId === undefined ? { code: code as DismissCode } : { code: code as DismissCode, otherId } };
  } catch {
    return null;
  }
}

function itemPart(room: Room, id: string): string {
  const it = room.items.find((i) => i.id === id);
  if (!it) return `i${id}:gone`;
  return `i${id}:${cm(it.center[0])},${cm(it.center[1])},${degrees(it.angle)},${it.size.map(cm).join(",")}`;
}

function doorPart(room: Room, id: string): string {
  const d = room.doors.find((x) => x.id === id);
  return d ? `d${id}:${cm(d.center[0])},${cm(d.center[1])},${cm(d.width)},${d.hinge},${d.swing}${d.open ? ",open" : ""}` : `d${id}:gone`;
}

function windowPart(room: Room, id: string): string {
  const w = room.windows.find((x) => x.id === id);
  return w ? `w${id}:${cm(w.center[0])},${cm(w.center[1])},${cm(w.width)},${cm(w.height)},${cm(w.base_z)}` : `w${id}:gone`;
}

/** cyrb53: a small, fast, deterministic 53-bit string hash (not for security). */
function hash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Hash of everything the warning depends on: the item (centre, angle, size) plus the other item, the door
 * (centre, width, hinge, swing), the window (centre, width, height, sill) or the ceiling. `no_walkway` depends on
 * every item and door. Only fields the share view keeps are used, so a shared room matches the owner's.
 */
export function problemFingerprint(room: Room | RoomContext, itemId: string | null, t: DismissTarget): string {
  const r = roomOf(room);
  const parts: string[] = [t.code];
  const self = itemId === null ? null : itemPart(r, itemId);
  switch (t.code) {
    case "overlap":
      parts.push(...[self ?? "", t.otherId === undefined ? "" : itemPart(r, t.otherId)].sort());
      break;
    case "blocks_door":
      parts.push(self ?? "", t.otherId === undefined ? "" : doorPart(r, t.otherId));
      break;
    case "covers_window":
      parts.push(self ?? "", t.otherId === undefined ? "" : windowPart(r, t.otherId));
      break;
    case "too_tall":
      parts.push(self ?? "", `c${cm(r.scale.ceiling_m)}`);
      break;
    case "no_walkway":
      parts.push(...r.items.map((i) => itemPart(r, i.id)), ...r.doors.map((d) => doorPart(r, d.id)));
      break;
    default:
      parts.push(self ?? "");
  }
  return hash(parts.join(";"));
}

/** True when the room holds a dismissal for this warning and nothing involved has moved since. */
export function activeDismissal(room: Room | RoomContext, itemId: string | null, t: DismissTarget): boolean {
  const list = roomOf(room).dismissed;
  if (!list?.length) return false;
  const key = problemKey(itemId, t);
  const hit = list.find((d) => d.key === key);
  return hit !== undefined && hit.fingerprint === problemFingerprint(room, itemId, t);
}

/** The dismissal entry for a warning as the room is now. */
export function dismissalFor(room: Room | RoomContext, itemId: string | null, t: DismissTarget, at?: string): Dismissal {
  const d: Dismissal = { key: problemKey(itemId, t), fingerprint: problemFingerprint(room, itemId, t) };
  return at === undefined ? d : { ...d, at };
}

/**
 * Drops dismissals that no longer match (an involved piece moved, or the key is unknown). Returns the same room
 * object when nothing changes.
 */
export function pruneDismissals(room: Room): Room {
  const list = room.dismissed;
  if (!list?.length) return room;
  const kept = list.filter((d) => {
    const parsed = parseProblemKey(d.key);
    return parsed !== null && problemFingerprint(room, parsed.itemId, parsed.target) === d.fingerprint;
  });
  return kept.length === list.length ? room : { ...room, dismissed: kept };
}

/** Adds (or refreshes) dismissals for these warnings. Stale entries are pruned; the oldest go past the cap. */
export function withDismissals(room: Room, refs: readonly Pick<DismissRef, "itemId" | "target">[], at?: string): Room {
  if (!refs.length) return room;
  const added = refs.map((r) => dismissalFor(room, r.itemId, r.target, at));
  const keys = new Set(added.map((d) => d.key));
  const rest = (pruneDismissals(room).dismissed ?? []).filter((d) => !keys.has(d.key));
  return { ...room, dismissed: [...rest, ...added].slice(-MAX_DISMISSED) };
}

/** Removes the dismissals with these keys (Restore). Returns the same room when none match. */
export function withoutDismissals(room: Room, keys: readonly string[]): Room {
  const list = room.dismissed;
  if (!list?.length) return room;
  const drop = new Set(keys);
  const kept = list.filter((d) => !drop.has(d.key));
  return kept.length === list.length ? room : { ...room, dismissed: kept };
}
