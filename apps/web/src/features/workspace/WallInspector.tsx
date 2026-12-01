import type { Room, Wall } from "@roomfit/schema";
import { closeGap, setWallLength, setWallOpen, splitWall, type Boundary } from "@roomfit/geometry";
import { AppWindow, CircleCheck, DoorOpen, Scissors, TriangleAlert } from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ScrollArea } from "../../components/ui/scroll-area";
import { Segmented } from "../../components/ui/segmented";
import { Separator } from "../../components/ui/separator";
import { formatLength, type Units } from "../../lib/units";
import { dist } from "../../lib/roomGeometry";
import { cn } from "../../lib/utils";
import { UnitField } from "./UnitField";

export type WallEnd = "a" | "b";

/** Plain names for a wall's two ends as they appear on the plan (north is up). */
export function wallEndNames(wall: Pick<Wall, "a" | "b">): Record<WallEnd, string> {
  const dx = wall.b[0] - wall.a[0];
  const dy = wall.b[1] - wall.a[1];
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? { a: "Left end", b: "Right end" } : { a: "Right end", b: "Left end" };
  return dy >= 0 ? { a: "Bottom end", b: "Top end" } : { a: "Top end", b: "Bottom end" };
}

/**
 * Fix-walls panel: the outline's health (gaps, crossings) with one-click fixes,
 * and the selected wall's length, split and open/solid controls. Every change is
 * a new Room built inside `onEdit` with a short label, so the editor can undo it.
 */
export function WallInspector({
  room,
  boundary,
  boundaryIssue,
  wallId,
  onSelectWall,
  keepEnd,
  onKeepEndChange,
  units,
  onEdit,
  onAddOpening,
  readOnly,
}: {
  room: Room;
  boundary: Boundary;
  boundaryIssue: string | null;
  wallId: string | null;
  onSelectWall: (id: string | null) => void;
  keepEnd: WallEnd;
  onKeepEndChange: (end: WallEnd) => void;
  units: Units;
  /** Apply an edit: `make` builds the new room (it may throw on an impossible edit). */
  onEdit: (make: () => Room, label: string) => void;
  /** Place a default door or window on this wall (then it is selected for editing). */
  onAddOpening?: (wallId: string, kind: "door" | "window") => void;
  readOnly?: boolean;
}) {
  const index = room.walls.findIndex((w) => w.id === wallId);
  const wall = index >= 0 ? room.walls[index]! : undefined;
  const ends = wall ? wallEndNames(wall) : null;

  return (
    <aside aria-label="Wall details" className="flex h-full min-h-0 flex-col border-l border-border bg-surface">
      <ScrollArea className="min-h-0 flex-1">
        <div className="grid gap-5 p-4">
          <div>
            <h2 className="text-lg font-semibold">Fix walls</h2>
            <p className="text-sm text-muted-foreground">
              {readOnly ? "Select a wall to see how it was measured." : "Drag a corner on the plan, or select a wall to type its length."}
            </p>
          </div>

          {boundaryIssue ? (
            <div role="status" className="grid gap-2 rounded-md bg-warning-soft p-3 text-sm">
              <p className="flex items-center gap-1.5 font-semibold text-warning">
                <TriangleAlert className="size-4 shrink-0" aria-hidden />
                {boundaryIssue}
              </p>
              {boundary.gaps.length > 0 ? (
                <>
                  <p className="text-foreground">Until the outline is closed, the checks and “Will it fit?” are a best guess.</p>
                  {!readOnly && (
                    <ul className="grid gap-1.5">
                      {boundary.gaps.map((g, i) => (
                        <li key={i} className="flex items-center justify-between gap-2">
                          <span className="tabular text-foreground">Gap of {formatLength(g.length, units)}</span>
                          <Button size="sm" variant="secondary" className="h-7" onClick={() => onEdit(() => closeGap(room, g), "close the gap")}>
                            Close gap
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <p className="text-foreground">Drag the corners so no two walls cross.</p>
              )}
            </div>
          ) : (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <CircleCheck className="size-4 text-success" aria-hidden />
              The walls make a closed outline.
            </p>
          )}

          {/* Keyed by wall: picking another wall on the plan (selected on pointer-down, before the field's blur) must
              never commit a typed length to the newly selected wall. The old field commits a usable length to its own
              wall as it unmounts (UnitField), and drops anything else. */}
          {wall && ends && (
            <section key={wall.id} aria-label={`Wall ${index + 1}`} className="grid gap-4 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Wall {index + 1}</h3>
                <span className="flex gap-1">
                  {wall.approximate && <Badge tone="warning">About</Badge>}
                  {wall.open && <Badge>Open</Badge>}
                  {wall.origin === "user" && <Badge tone="primary">Edited</Badge>}
                </span>
              </div>

              {readOnly ? (
                <p className="text-sm tabular">{formatLength(dist(wall.a, wall.b), units)}</p>
              ) : (
                <>
                  <UnitField
                    label="Length"
                    value={dist(wall.a, wall.b)}
                    units={units}
                    min={0.1}
                    max={30}
                    onCommit={(m) => onEdit(() => setWallLength(room, wall.id, m, keepEnd), "set the wall length")}
                  />
                  <div className="grid gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      Stays in place (pinned on the plan)
                    </span>
                    <Segmented
                      label="End that stays in place"
                      size="sm"
                      value={keepEnd}
                      onValueChange={onKeepEndChange}
                      className="w-full [&>*]:flex-1"
                      options={[
                        { value: "a", label: ends.a },
                        { value: "b", label: ends.b },
                      ]}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <span className="text-xs text-muted-foreground">Kind</span>
                    <Segmented
                      label="Wall kind"
                      size="sm"
                      value={wall.open ? "open" : "solid"}
                      onValueChange={(v) =>
                        onEdit(() => setWallOpen(room, wall.id, v === "open"), v === "open" ? "mark the wall open" : "mark the wall solid")
                      }
                      className="w-full [&>*]:flex-1"
                      options={[
                        { value: "solid", label: "Solid wall" },
                        { value: "open", label: "Opening" },
                      ]}
                    />
                    {wall.open && <p className="text-xs text-muted-foreground">An opening into another space: you can walk through it.</p>}
                  </div>
                  <Button size="sm" onClick={() => onEdit(() => splitWall(room, wall.id), "split the wall")}>
                    <Scissors />
                    Split in two
                  </Button>
                  {onAddOpening && (
                    <div className="grid grid-cols-2 gap-2">
                      <Button size="sm" onClick={() => onAddOpening(wall.id, "door")}>
                        <DoorOpen />
                        Add door
                      </Button>
                      <Button size="sm" onClick={() => onAddOpening(wall.id, "window")}>
                        <AppWindow />
                        Add window
                      </Button>
                    </div>
                  )}
                </>
              )}

              <dl className="grid grid-cols-2 gap-y-1.5 text-sm">
                <dt className="text-muted-foreground">Height</dt>
                <dd className="text-right tabular">{formatLength(wall.height, units)}</dd>
                <dt className="text-muted-foreground">Measured</dt>
                <dd className="text-right">{wall.origin === "user" ? "Set by you" : wall.approximate ? "Approximate" : "Yes"}</dd>
              </dl>
            </section>
          )}

          <Separator />

          <ul className="-mx-2 grid gap-0.5" aria-label="Walls">
            {room.walls.map((w, i) => (
              <li key={w.id}>
                <button
                  type="button"
                  aria-pressed={w.id === wallId}
                  onClick={() => onSelectWall(w.id === wallId ? null : w.id)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring",
                    w.id === wallId && "bg-primary-soft hover:bg-primary-soft",
                  )}
                >
                  <span>Wall {i + 1}</span>
                  <span className="flex items-center gap-2">
                    {w.approximate && <Badge tone="warning">About</Badge>}
                    {w.open && <Badge>Open</Badge>}
                    <span className="text-muted-foreground tabular">{formatLength(dist(w.a, w.b), units)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </ScrollArea>
    </aside>
  );
}
