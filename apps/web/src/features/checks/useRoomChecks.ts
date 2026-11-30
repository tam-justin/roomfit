import { useDeferredValue, useMemo } from "react";
import type { Room } from "@roomfit/schema";
import {
  activeDismissal,
  boundaryIssue,
  checksFor,
  problemKey,
  roomContext,
  roomProblems,
  type Check,
  type DismissRef,
  type Problem,
  type RoomContext,
} from "@roomfit/geometry";
import { geometryUnits, type Units } from "../../lib/units";
import type { ItemWarning } from "../plan/FloorPlan";

export type WarningLevel = "bad" | "warn";

export interface RoomChecks {
  /** Boundary, door zones and entries for the room these results describe. */
  context: RoomContext;
  /** Per-item problems as plan warnings: `${item.name} ${message}.` Dismissed ones are left out. */
  warnings: Record<string, ItemWarning[]>;
  /** Worst problem level per item, ignoring dismissed problems (items without problems are absent). */
  levels: Record<string, WarningLevel>;
  /**
   * Room summary: overlaps, doors, windows, reach, walkway (plus boundary when the walls aren't clean).
   * Dismissed warnings don't count; each line lists what it could dismiss and what is dismissed.
   */
  checks: Check[];
  /** Every dismissed warning that still applies, one per key, for "Show dismissed". */
  dismissed: DismissRef[];
  /** Why the wall outline isn't a clean closed loop, or null. */
  boundaryIssue: string | null;
}

/** A problem resting on an unknown door swing is a "may", never a confident red. */
export function problemLevel(p: Problem): WarningLevel {
  return p.uncertain ? "warn" : p.level;
}

/** Pure: every live check for one room. */
export function computeRoomChecks(room: Room, units: Units): RoomChecks {
  const context = roomContext(room);
  const gu = geometryUnits(units);
  const problems = roomProblems(context);
  const warnings: Record<string, ItemWarning[]> = {};
  const levels: Record<string, WarningLevel> = {};
  for (const it of room.items) {
    const list = (problems[it.id] ?? []).filter((p) => !activeDismissal(context, it.id, p));
    if (!list.length) continue;
    warnings[it.id] = list.map((p) => {
      const message = `${it.name} ${p.message}.`;
      const level = problemLevel(p);
      return { level, message, ref: { key: problemKey(it.id, p), itemId: it.id, target: { code: p.code, otherId: p.otherId }, message, level } };
    });
    levels[it.id] = list.some((p) => problemLevel(p) === "bad") ? "bad" : "warn";
  }
  const checks = checksFor(context, { units: gu, dismissals: true });
  const dismissed = new Map<string, DismissRef>();
  for (const c of checks) for (const d of c.dismissed ?? []) if (!dismissed.has(d.key)) dismissed.set(d.key, d);
  return {
    context,
    warnings,
    levels,
    checks,
    dismissed: [...dismissed.values()],
    boundaryIssue: boundaryIssue(context.boundary, gu),
  };
}

/**
 * Live checks for the editor. Runs on a deferred copy of the room, so a drag
 * that changes the room 60 times a second stays smooth: React recomputes when
 * it has spare time and skips stale intermediate rooms.
 */
export function useRoomChecks(room: Room, units: Units): RoomChecks {
  const deferred = useDeferredValue(room);
  return useMemo(() => computeRoomChecks(deferred, units), [deferred, units]);
}
