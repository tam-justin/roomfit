import type { Room } from "@roomfit/schema";
import { parseSize, type Units } from "@roomfit/geometry";
import { itemLabel } from "./describe.js";
import { openingNumber, openingOption, wallName } from "./names.js";

export type RefKind = "item" | "door" | "window" | "wall";

export type Resolved =
  | { ok: true; kind: RefKind; id: string }
  | { ok: false; reason: "ambiguous" | "unknown"; options: string[] };

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/^(the|a|an|my)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();

const plural = (s: string) => s.replace(/(es|s)$/, "");

/**
 * Resolve a reference the model picked to a stable ID. Exact IDs win; otherwise names and types are matched,
 * and more than one match is ambiguous. Code never guesses between equally good matches.
 */
export function resolveRef(room: Room, raw: string, kinds: readonly RefKind[]): Resolved {
  const text = raw.trim();
  const t = norm(text);
  const lower = text.toLowerCase();
  const pools: { kind: RefKind; id: string; label: string; names: string[] }[] = [];
  if (kinds.includes("item")) {
    for (const it of room.items) pools.push({ kind: "item", id: it.id, label: itemLabel(room, it), names: [it.name, it.type.replace(/_/g, " ")] });
  }
  // Doors, windows and mirrors by their 1-based number among their own kind ("door 2", "mirror 1"), walls by the
  // number Fix walls shows ("wall 6" is the sixth wall); internal IDs still work (byId below).
  if (kinds.includes("door")) room.doors.forEach((d) => pools.push({ kind: "door", id: d.id, label: openingOption(room, d.id), names: ["door", openingNumber(room, d.id)!] }));
  if (kinds.includes("window")) {
    room.windows.forEach((w) => pools.push({ kind: "window", id: w.id, label: openingOption(room, w.id), names: [w.kind, openingNumber(room, w.id)!] }));
  }
  if (kinds.includes("wall")) room.walls.forEach((w) => pools.push({ kind: "wall", id: w.id, label: wallName(room, w.id), names: ["wall", wallName(room, w.id)] }));

  const byId = pools.filter((p) => p.id.toLowerCase() === lower || `${p.kind} ${p.id}`.toLowerCase() === lower);
  if (byId.length === 1) return { ok: true, kind: byId[0]!.kind, id: byId[0]!.id };

  // An option from a "which one?" question passed back ("Desk chair (by wall 1)", "door 2 (on wall 4)"), with or
  // without the brackets. Only labels that say more than the plain name, so "chair" stays ambiguous below.
  const bare = (s: string) => norm(s.replace(/[()]/g, " "));
  const byLabel = pools.filter((p) => p.label !== p.names[0] && bare(p.label) === bare(text));
  if (byLabel.length === 1) return { ok: true, kind: byLabel[0]!.kind, id: byLabel[0]!.id };

  // A bare type word ("chair") with several items of that type is ambiguous even if one is named just "Chair".
  const sameType = pools.filter((p) => p.kind === "item" && plural(norm(p.names[1]!)) === plural(t));
  if (sameType.length > 1) return { ok: false, reason: "ambiguous", options: sameType.map((p) => p.label) };

  const exact = pools.filter((p) => norm(p.names[0]!) === t);
  if (exact.length === 1) return { ok: true, kind: exact[0]!.kind, id: exact[0]!.id };
  if (exact.length > 1) return { ok: false, reason: "ambiguous", options: exact.map((p) => p.label) };

  // A numbered name ("wall 6", "door 2", "window 1") is exact; the loose match below would also take every
  // "wall" for it (and "wall 1" would match "wall 10"). After the name match, so an item named "Door 1" wins.
  const numbered = pools.filter((p) => p.kind !== "item" && p.names.slice(1).some((n) => norm(n) === t));
  if (numbered.length === 1) return { ok: true, kind: numbered[0]!.kind, id: numbered[0]!.id };
  // "window 2" in a room with one window: a number that doesn't exist is unknown, not the nearest loose match.
  if (/^(wall|door|window|mirror) \d+$/.test(t)) return { ok: false, reason: "unknown", options: pools.filter((p) => p.kind === "item").map((p) => p.label) };

  const loose = pools.filter((p) =>
    p.names.some((n) => {
      const nn = norm(n);
      return nn === t || plural(nn) === plural(t) || nn.includes(t) || (t.includes(nn) && nn.length >= 3);
    }),
  );
  if (loose.length === 1) return { ok: true, kind: loose[0]!.kind, id: loose[0]!.id };
  if (loose.length > 1) return { ok: false, reason: "ambiguous", options: loose.map((p) => p.label) };
  return { ok: false, reason: "unknown", options: pools.filter((p) => p.kind === "item").map((p) => p.label) };
}

/**
 * How to quote a reference that matched nothing: the user's words in quotes, but never something that looks like an
 * internal ID the model made up ("w9", "chair-3"), which users have never seen.
 */
export function notFoundText(text: string): string {
  return /^[a-z]+-?\d+(?:-\d+)*$/i.test(text.trim()) ? "that" : `"${text.trim()}"`;
}

export function listOptions(options: readonly string[]): string {
  if (options.length <= 1) return options.join("");
  return `${options.slice(0, -1).join(", ")} or ${options[options.length - 1]}`;
}

const NUM = String.raw`\d+(?:[.,]\d+)?`;
const UNIT = String.raw`(?:mm|cm|m|in|inch(?:es)?|ft|feet|foot|met(?:er|re)s?|centimet(?:er|re)s?|millimet(?:er|re)s?|"|″|'|′)(?![a-z])`;
const LEN = String.raw`${NUM}\s*(?:${UNIT})?(?:\s*${NUM}\s*(?:in|inch(?:es)?|"|″)(?![a-z]))?`;
const SIZE_RE = new RegExp(String.raw`${LEN}(?:\s*(?:x|×|\*|by)\s*${LEN})+`, "gi");

/** Size spans typed in free text, parsed by code ("a 180 x 90 x 85 cm sofa", "6 ft by 3 ft"). Metres. */
export function extractSize(text: string, units: Units): number[] | null {
  for (const m of text.matchAll(SIZE_RE)) {
    const parsed = parseSize(m[0].trim(), units);
    if (parsed && parsed.length >= 2 && parsed.length <= 3) return parsed;
  }
  const whole = parseSize(text.trim(), units);
  return whole && whole.length >= 2 && whole.length <= 3 ? whole : null;
}

export const MIN_SIDE = 0.1;
export const MAX_SIDE = 4;
/** Height assumed when only a footprint is typed. */
export const DEFAULT_HEIGHT = 0.75;
