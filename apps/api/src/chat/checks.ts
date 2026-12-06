import type { Room, Vec2 } from "@roomfit/schema";
import { checksFor, footprint, formatLength, roomContext, roomProblems, WALKWAY, type RoomContext, type Units } from "@roomfit/geometry";
import { backWallId, the } from "./describe.js";
import type { ChatOutcome } from "./engine.js";

/** One problem in the room, keyed so the same problem before and after an edit compares equal. */
export interface Issue {
  key: string;
  code: string;
  level: "bad" | "warn";
  reason: string;
}

export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Per-item problems (overlap, walls, doors, windows, ceiling) plus items the walkway can't reach. */
export function issues(ctx: RoomContext, units: Units): Map<string, Issue> {
  const out = new Map<string, Issue>();
  const probs = roomProblems(ctx);
  for (const it of ctx.room.items) {
    for (const p of probs[it.id] ?? []) {
      const key = p.code === "overlap" ? `overlap|${[it.id, p.otherId ?? ""].sort().join("|")}` : `${p.code}|${it.id}|${p.otherId ?? ""}`;
      if (!out.has(key)) out.set(key, { key, code: p.code, level: p.level, reason: `${cap(the(it))} ${p.message}` });
    }
  }
  const reach = checksFor(ctx, { units }).find((c) => c.id === "reach");
  if (reach && !reach.ok && reach.level !== "good") {
    for (const id of reach.itemIds) {
      const it = ctx.room.items.find((i) => i.id === id);
      if (!it) continue;
      out.set(`reach|${id}`, { key: `reach|${id}`, code: "reach", level: reach.level, reason: `You couldn't reach ${the(it)} from the door with a ${formatLength(WALKWAY, units)} walkway` });
    }
  }
  return out;
}

/** Issues at `level` that are new or got worse (warn → bad) after the edit. */
export function added(before: Map<string, Issue>, after: Map<string, Issue>, level: "bad" | "warn"): Issue[] {
  return [...after.values()].filter((i) => {
    if (i.level !== level) return false;
    const was = before.get(i.key)?.level;
    return level === "bad" ? was !== "bad" : was === undefined;
  });
}

/**
 * What stops an edit the user asked for: the item can't physically be there (overlapping furniture, through a wall or
 * outside the room, taller than the ceiling) or it would stop a door from opening. Anything else (covering a window,
 * the walkway) is the user's call: the edit goes ahead and the reply names it.
 */
const BLOCKING = new Set(["overlap", "outside_room", "too_tall", "blocks_door"]);

/** Blocking issues that are new or got worse after the edit. */
export function blocking(before: Map<string, Issue>, after: Map<string, Issue>): Issue[] {
  return [...after.values()].filter((i) => {
    const was = before.get(i.key)?.level;
    return BLOCKING.has(i.code) && (was === undefined || (was === "warn" && i.level === "bad"));
  });
}

/** Non-blocking issues that are new or got worse (warn → bad) after the edit. */
export function notable(before: Map<string, Issue>, after: Map<string, Issue>): Issue[] {
  return [...added(before, after, "bad"), ...added(before, after, "warn")].filter((i) => !BLOCKING.has(i.code));
}

/** Copy of the room with one item moved/turned, its back wall recomputed and marked as changed by chat. */
export function placeItem(room: Room, id: string, center: Vec2, angle: number): Room {
  const copy = structuredClone(room);
  const it = copy.items.find((i) => i.id === id);
  if (it) {
    it.center = [center[0], center[1]];
    it.angle = angle;
    it.back_wall_id = backWallId(copy, footprint(it));
    it.origin = "chat";
  }
  return copy;
}

/** Compare problems before and after; refuse only when the change adds a blocking problem, and name the others. */
export function finish(
  ctx: RoomContext,
  after: Room,
  command: unknown,
  kind: "applied" | "preview",
  summary: string,
  verb: string,
  units: Units,
): ChatOutcome {
  const before = issues(ctx, units);
  const now = issues(roomContext(after), units);
  const hard = blocking(before, now);
  if (hard.length) {
    const reasons = hard.map((i) => i.reason);
    return { kind: "refused", command, reasons, reply: `I didn't ${verb}: ${reasons.join("; ")}.` };
  }
  const notes = notable(before, now).map((i) => i.reason);
  const checked = notes.length
    ? `Nothing overlaps and the doors still open. Heads up: ${notes.join("; ")}.`
    : "I checked overlaps, walls, doors, windows and the walkway: nothing new is in the way.";
  return { kind, command, room: after, reply: `${summary} ${checked}`, summary };
}
