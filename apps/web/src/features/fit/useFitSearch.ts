import { useCallback, useEffect, useRef, useState } from "react";
import type { Item, ItemType, Room } from "@roomfit/schema";
import { findSpots, type FitResult, type FitSpec, type Spot } from "@roomfit/geometry";
import { add, distToSegment, itemBackDir, scale } from "../../lib/roomGeometry";
import { geometryUnits, type Units } from "../../lib/units";
import { ITEM_CATALOG, ITEM_TYPE_OPTIONS, makeItem } from "../editor/catalog";

/** What the user asked to fit: a name and a size in metres. */
export interface FitRequest extends FitSpec {
  name: string;
  /** "Start from an empty room": ignore the furniture already placed. */
  ignoreItems?: boolean;
  /** The size was read from a product page (and not changed since), so the placed item says so. */
  fromProduct?: boolean;
}

export type FitSearch =
  | { status: "idle" }
  | { status: "searching"; request: FitRequest }
  | { status: "done"; request: FitRequest; result: FitResult };

/** Run work when the browser is idle (falls back to a macrotask), so typing and dragging stay smooth. */
function schedule(fn: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(fn, { timeout: 200 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(fn, 0);
  return () => window.clearTimeout(id);
}

/**
 * "Will it fit?" search state for one room. `run` starts a client-side
 * `findSpots`; while a request is active, edits to the room re-run it so the
 * spots never describe an older layout. `reset` forgets the request.
 */
export function useFitSearch(room: Room, units: Units) {
  const [search, setSearch] = useState<FitSearch>({ status: "idle" });
  const request = useRef<FitRequest | null>(null);
  request.current = search.status === "idle" ? null : search.request;
  const cancel = useRef<(() => void) | null>(null);

  const start = useCallback(
    (req: FitRequest, target: Room) => {
      cancel.current?.();
      setSearch((s) => (s.status === "done" && s.request === req ? s : { status: "searching", request: req }));
      cancel.current = schedule(() => {
        cancel.current = null;
        const result = findSpots(target, req, { units: geometryUnits(units), ignoreItems: req.ignoreItems });
        setSearch({ status: "done", request: req, result });
      });
    },
    [units],
  );

  // Re-run for the current room (and units, for the messages) whenever they change.
  useEffect(() => {
    if (request.current) start(request.current, room);
  }, [room, start]);

  useEffect(() => () => cancel.current?.(), []);

  const run = useCallback((req: FitRequest) => start(req, room), [start, room]);
  const reset = useCallback(() => {
    cancel.current?.();
    cancel.current = null;
    setSearch({ status: "idle" });
  }, []);

  return { search, run, reset };
}

/** Best guess at the item type from its name ("Standing desk" → desk), else "other". */
export function guessItemType(name: string): ItemType {
  const n = name.toLowerCase();
  for (const o of ITEM_TYPE_OPTIONS) {
    if (o.value === "other") continue;
    const words = [o.value.replace("_", " "), ITEM_CATALOG[o.value].label.toLowerCase()];
    if (words.some((w) => n.includes(w))) return o.value;
  }
  return "other";
}

/** A new user item standing on a spot from `findSpots`, backed onto the wall behind it (if any). */
export function itemForSpot(room: Room, req: FitRequest, spot: Spot): Item {
  const type = guessItemType(req.name);
  const base = makeItem(type, spot.center, room.items.map((i) => i.id));
  const backMid = add(spot.center, scale(itemBackDir(spot.angle), spot.size[1] / 2));
  const backWall = spot.wallIds
    .map((id) => room.walls.find((w) => w.id === id))
    .find((w) => w && distToSegment(backMid, w.a, w.b) < 0.15);
  return {
    ...base,
    name: req.name.trim().slice(0, 60) || ITEM_CATALOG[type].label,
    angle: spot.angle,
    size: [spot.size[0], spot.size[1], spot.size[2]],
    size_source: req.fromProduct ? "product" : "user",
    back_wall_id: backWall?.id ?? null,
  };
}
