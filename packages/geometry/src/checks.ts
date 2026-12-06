import type { Item, Room } from "@roomfit/schema";
import type { Boundary } from "./boundary.js";
import { activeDismissal, problemKey, type DismissRef, type DismissTarget } from "./dismissals.js";
import { capFirst, itemRef, itemRefs, uniqueItemRefs } from "./names.js";
import { roomProblems, toContext, type Problem } from "./problems.js";
import { walkway, WALKWAY } from "./reach.js";
import { formatArea, formatLength, type Units } from "./units.js";
import type { RoomContext } from "./zones.js";

export type CheckId = "boundary" | "overlaps" | "doors" | "windows" | "reach" | "walkway";

/** One line of the room summary ("Checked by the planner" in the mockup). */
export interface Check {
  id: CheckId;
  ok: boolean;
  level: "good" | "warn" | "bad";
  message: string;
  /** Items involved (overlapping, blocking, covering, unreachable). */
  itemIds: string[];
  /** With `dismissals: true`: the live warnings behind this line (what a Dismiss would hide). */
  dismissable?: DismissRef[];
  /** With `dismissals: true`: warnings of this kind the user dismissed that still apply. */
  dismissed?: DismissRef[];
}

export interface ChecksOptions {
  units?: Units;
  /**
   * Honour `room.dismissed`: dismissed warnings don't count, and each line lists what it could dismiss and what
   * is dismissed. Off by default, so server-side safety checks (chat, save warnings) stay strict.
   */
  dismissals?: boolean;
}

/** Plain reason the outline is unreliable, or null when it is a closed simple loop. */
export function boundaryIssue(b: Boundary, units: Units = "ft"): string | null {
  if (b.polygon.length < 3) return "There aren't enough walls to make a room";
  if (b.selfIntersecting) return "The walls cross each other";
  if (!b.closed) {
    const widest = b.gaps.reduce((m, g) => Math.max(m, g.length), 0);
    return widest > 0 ? `The walls don't close (${formatLength(widest, units)} gap)` : "The walls don't close";
  }
  return null;
}

type Found = { it: Item; p: Problem };

/** One ref per key (an overlap shows up on both items). */
function refsOf(list: readonly Found[], level: (p: Problem) => "bad" | "warn"): DismissRef[] {
  const out = new Map<string, DismissRef>();
  for (const { it, p } of list) {
    const key = problemKey(it.id, p);
    if (!out.has(key)) out.set(key, { key, itemId: it.id, target: { code: p.code, otherId: p.otherId }, message: `${it.name} ${p.message}.`, level: level(p) });
  }
  return [...out.values()];
}

/**
 * Port of the mockup's `checksFor`: the room-level summary as structured results, in this order:
 * boundary (only when the walls don't form a clean loop), overlaps, doors, windows, reach, walkway.
 */
export function checksFor(room: Room | RoomContext, opts: ChecksOptions = {}): Check[] {
  const units = opts.units ?? "ft";
  const honour = opts.dismissals === true;
  const ctx = toContext(room);
  const items = ctx.room.items;
  const all = roomProblems(ctx);
  const off = (itemId: string | null, t: DismissTarget) => honour && activeDismissal(ctx, itemId, t);
  const probs: Record<string, Problem[]> = {};
  const hidden: Found[] = [];
  for (const it of items) {
    probs[it.id] = [];
    for (const p of all[it.id] ?? []) {
      if (off(it.id, p)) hidden.push({ it, p });
      else probs[it.id]!.push(p);
    }
  }
  const itemOf = (id: string) => items.find((i) => i.id === id) ?? { name: id };
  const out: Check[] = [];
  /** Adds the dismissal lists when honouring dismissals. */
  const push = (c: Check, live: DismissRef[], gone: DismissRef[]) => out.push(honour ? { ...c, dismissable: live, dismissed: gone } : c);
  const sure = (p: Problem) => (p.uncertain ? "warn" : p.level);

  const issue = boundaryIssue(ctx.boundary, units);
  if (issue) push({ id: "boundary", ok: false, level: "warn", message: `${issue}, so these checks are a best guess`, itemIds: [] }, [], []);

  const isOverlap = (p: Problem) => p.code === "overlap" || p.code === "outside_room" || p.code === "too_tall";
  const bad = items.flatMap((it) => (probs[it.id] ?? []).filter(isOverlap).map((p) => ({ it, p })));
  const badOff = refsOf(hidden.filter((h) => isOverlap(h.p)), sure);
  push(
    bad.length
      ? {
          id: "overlaps",
          ok: false,
          level: "bad",
          message: `${bad[0]!.it.name} ${bad[0]!.p.message}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ""}`,
          itemIds: [...new Set(bad.map((b) => b.it.id))],
        }
      : { id: "overlaps", ok: true, level: "good", message: badOff.length ? "Nothing else overlaps" : "Nothing overlaps", itemIds: [] },
    refsOf(bad, sure),
    badOff,
  );

  const doorProbs = items.flatMap((it) => (probs[it.id] ?? []).filter((p) => p.code === "blocks_door").map((p) => ({ it, p })));
  const doorOff = refsOf(hidden.filter((h) => h.p.code === "blocks_door"), sure);
  const sureDoor = doorProbs.filter((d) => !d.p.uncertain);
  const one = ctx.room.doors.length === 1;
  if (!ctx.room.doors.length) push({ id: "doors", ok: true, level: "good", message: "No doors to check", itemIds: [] }, [], doorOff);
  else if (sureDoor.length)
    push(
      {
        id: "doors",
        ok: false,
        level: "bad",
        message: `${one ? "Door" : "A door"} is blocked by ${itemRefs(sureDoor.map((d) => d.it))}`,
        itemIds: [...new Set(sureDoor.map((d) => d.it.id))],
      },
      refsOf(doorProbs, sure),
      doorOff,
    );
  else if (doorProbs.length)
    push(
      {
        id: "doors",
        ok: false,
        level: "warn",
        message: `${one ? "Door" : "A door"} may be blocked by ${itemRefs(doorProbs.map((d) => d.it))} (we don't know which way it swings)`,
        itemIds: [...new Set(doorProbs.map((d) => d.it.id))],
      },
      refsOf(doorProbs, sure),
      doorOff,
    );
  else
    push(
      {
        id: "doors",
        ok: true,
        level: "good",
        message: doorOff.length ? "Nothing else blocks a door" : one ? "Door opens fully" : "Doors open fully",
        itemIds: [],
      },
      [],
      doorOff,
    );

  const winFound = items.flatMap((it) => (probs[it.id] ?? []).filter((p) => p.code === "covers_window").map((p) => ({ it, p })));
  const winOff = refsOf(hidden.filter((h) => h.p.code === "covers_window"), sure);
  const winProbs = items.filter((it) => winFound.some((f) => f.it === it));
  // Named once each, and the verb agrees with the names shown ("the chair covers", "the chair, the desk cover").
  const winRefs = uniqueItemRefs(winProbs);
  if (!ctx.room.windows.length) push({ id: "windows", ok: true, level: "good", message: "No windows to check", itemIds: [] }, [], winOff);
  else if (winProbs.length)
    push(
      {
        id: "windows",
        ok: false,
        level: "warn",
        message: `${capFirst(winRefs.join(", "))} ${winRefs.length > 1 ? "cover" : "covers"} part of a window`,
        itemIds: winProbs.map((i) => i.id),
      },
      refsOf(winFound, sure),
      winOff,
    );
  else push({ id: "windows", ok: true, level: "good", message: winOff.length ? "Nothing else covers a window" : "Windows are clear", itemIds: [] }, [], winOff);

  const walk = walkway(ctx);
  const clearance = formatLength(WALKWAY, units);
  const noWalk: DismissTarget = { code: "no_walkway" };
  const noWalkRef = (message: string): DismissRef => ({ key: problemKey(null, noWalk), itemId: null, target: noWalk, message, level: "bad" });
  if (!walk.entryOk) {
    const message = ctx.entries.length ? `No ${clearance} walkway from the door.` : "No door found, so walkways can't be checked.";
    const ref = noWalkRef(message);
    if (off(null, noWalk)) {
      push({ id: "reach", ok: true, level: "good", message: "Reach isn't checked while the walkway warning is dismissed", itemIds: [] }, [], []);
      push({ id: "walkway", ok: true, level: "good", message: "Walkway warning dismissed", itemIds: [] }, [], [ref]);
    } else {
      push(
        {
          id: "reach",
          ok: false,
          level: "bad",
          message: ctx.entries.length ? "Nothing can be reached: the way in from the door is blocked" : "No door found, so walkways can't be checked",
          itemIds: items.map((i) => i.id),
        },
        [ref],
        [],
      );
      push({ id: "walkway", ok: false, level: "bad", message: `No ${clearance} walkway from the door`, itemIds: [] }, [ref], []);
    }
    return out;
  }

  const reachRef = (id: string): DismissRef => {
    const target: DismissTarget = { code: "unreachable" };
    return { key: problemKey(id, target), itemId: id, target, message: `You can't reach ${itemRef(itemOf(id))} from the door.`, level: "bad" };
  };
  const unreachable = walk.unreachable.filter((id) => !off(id, { code: "unreachable" }));
  const reachOff = walk.unreachable.filter((id) => !unreachable.includes(id)).map(reachRef);
  if (unreachable.length) {
    push(
      {
        id: "reach",
        ok: false,
        level: "bad",
        message: `You can't reach ${itemRefs(unreachable.map(itemOf))} from the door with a ${clearance} walkway`,
        itemIds: unreachable,
      },
      unreachable.map(reachRef),
      reachOff,
    );
  } else {
    push(
      {
        id: "reach",
        ok: true,
        level: "good",
        message: reachOff.length ? "Every other item can be reached from the door" : "Every item can be reached from the door",
        itemIds: [],
      },
      [],
      reachOff,
    );
  }
  const area = formatArea(walk.openArea, units);
  push(
    {
      id: "walkway",
      ok: true,
      level: "good",
      message: walk.unreachable.length ? `${area} of open floor reachable from the door` : `Walkway to everything (${area} open floor)`,
      itemIds: [],
    },
    [],
    [],
  );
  return out;
}
