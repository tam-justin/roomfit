import { useId } from "react";
import type { Door, Room } from "@roomfit/schema";
import {
  alongWall,
  convertOpening,
  moveOpeningAlongWall,
  openingWall,
  removeOpening,
  resizeOpening,
  setDoorSwing,
  type FoundOpening,
  type OpeningKind,
} from "@roomfit/geometry";
import { AppWindow, DoorOpen, RectangleVertical, Trash2, X } from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Kbd } from "../../components/ui/kbd";
import { Label } from "../../components/ui/label";
import { ScrollArea } from "../../components/ui/scroll-area";
import { Segmented } from "../../components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { Separator } from "../../components/ui/separator";
import { formatLength, type Units } from "../../lib/units";
import { dist } from "../../lib/roomGeometry";
import { UnitField } from "./UnitField";
import { wallEndNames } from "./WallInspector";

const KIND_LABEL: Record<OpeningKind, string> = { door: "Door", window: "Window", mirror: "Mirror" };
const KIND_ICON = { door: DoorOpen, window: AppWindow, mirror: RectangleVertical } as const;
const HINGE_LABEL: Record<Door["hinge"], string> = { left: "Left", right: "Right", unknown: "Unknown" };
const SWING_LABEL: Record<Door["swing"], string> = { in: "Into the room", out: "Out of the room", unknown: "Unknown" };

/** An opening edit: a new room, or a new room plus the edited opening's (new) id. */
export type OpeningEdit = () => Room | { room: Room; id: string };

/**
 * Right-hand panel for a selected door, window or mirror: kind, size, sill, position along the wall, door hinge and
 * swing, and delete. Every change is built inside `onEdit` with a label so the editor can undo it. Read-only: details only.
 */
export function OpeningInspector({
  room,
  found,
  units,
  readOnly,
  onEdit,
  onClose,
}: {
  room: Room;
  found: FoundOpening;
  units: Units;
  readOnly?: boolean;
  onEdit: (make: OpeningEdit, label: string) => void;
  onClose: () => void;
}) {
  const swingId = useId();
  const { kind, opening } = found;
  const door = kind === "door" ? (opening as Door) : null;
  const name = door?.open ? "Doorway" : KIND_LABEL[kind];
  const lower = name.toLowerCase();
  const Icon = KIND_ICON[kind];
  const wall = openingWall(room, opening);
  const wallIndex = wall ? room.walls.indexOf(wall) : -1;
  const L = wall ? dist(wall.a, wall.b) : 0;
  const s = wall ? alongWall(wall, opening.center) : 0;
  // Position is typed as the gap between the nearest wall end and the opening's near edge.
  const end: "a" | "b" = s <= L / 2 ? "a" : "b";
  const endName = wall ? wallEndNames(wall)[end].toLowerCase() : "";
  const edge = Math.max(0, end === "a" ? s - opening.width / 2 : L - s - opening.width / 2);
  const ceiling = room.scale.ceiling_m;
  const sillLabel = kind === "mirror" ? "Off the floor" : "Sill height";

  return (
    <aside aria-label={`${name} details`} className="flex h-full min-h-0 flex-col border-l border-border bg-surface">
      <ScrollArea className="min-h-0 flex-1">
        <div className="grid gap-5 p-4">
          <header className="flex items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-md bg-surface-2 text-foreground">
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold">{name}</h2>
              <p className="text-sm text-muted-foreground tabular">
                {formatLength(opening.width, units)} wide{wallIndex >= 0 ? ` · Wall ${wallIndex + 1}` : ""}
              </p>
            </div>
            {opening.origin === "user" && <Badge tone="primary">Edited</Badge>}
            <Button variant="quiet" size="icon-sm" aria-label="Close" onClick={onClose}>
              <X />
            </Button>
          </header>

          {readOnly ? (
            <dl className="grid grid-cols-2 gap-y-1.5 text-sm">
              <dt className="text-muted-foreground">Width</dt>
              <dd className="text-right tabular">{formatLength(opening.width, units)}</dd>
              <dt className="text-muted-foreground">Height</dt>
              <dd className="text-right tabular">{formatLength(opening.height, units)}</dd>
              {!door && (
                <>
                  <dt className="text-muted-foreground">{sillLabel}</dt>
                  <dd className="text-right tabular">{formatLength(opening.base_z, units)}</dd>
                </>
              )}
              {wall && (
                <>
                  <dt className="text-muted-foreground">From {endName}</dt>
                  <dd className="text-right tabular">{formatLength(edge, units)}</dd>
                </>
              )}
              {door?.open && (
                <>
                  <dt className="text-muted-foreground">Door</dt>
                  <dd className="text-right">None (open doorway)</dd>
                </>
              )}
              {door && !door.open && (
                <>
                  <dt className="text-muted-foreground">Hinge</dt>
                  <dd className="text-right">{HINGE_LABEL[door.hinge]}</dd>
                  <dt className="text-muted-foreground">Opens</dt>
                  <dd className="text-right">{SWING_LABEL[door.swing]}</dd>
                </>
              )}
            </dl>
          ) : (
            <>
              <div className="grid gap-1.5">
                <span className="text-xs text-muted-foreground">Kind</span>
                <Segmented<OpeningKind>
                  label="Kind of opening"
                  size="sm"
                  value={kind}
                  onValueChange={(to) => onEdit(() => convertOpening(room, opening.id, to), `Change to ${to}`)}
                  className="w-full [&>*]:flex-1"
                  options={[
                    { value: "door", label: "Door" },
                    { value: "window", label: "Window" },
                    { value: "mirror", label: "Mirror" },
                  ]}
                />
              </div>

              <Separator />

              <section className="grid gap-3" aria-label="Size">
                <div className="grid grid-cols-2 gap-2">
                  <UnitField
                    label="Width"
                    value={opening.width}
                    units={units}
                    min={0.3}
                    max={Math.max(0.3, Math.min(6, L))}
                    onCommit={(m) => onEdit(() => resizeOpening(room, opening.id, { width: m }), `Resize ${lower}`)}
                  />
                  <UnitField
                    label="Height"
                    value={opening.height}
                    units={units}
                    min={0.1}
                    max={ceiling}
                    onCommit={(m) => onEdit(() => resizeOpening(room, opening.id, { height: m }), `Resize ${lower}`)}
                  />
                </div>
                {!door && (
                  <UnitField
                    label={sillLabel}
                    value={opening.base_z}
                    units={units}
                    min={0}
                    max={Math.max(0, ceiling - 0.1)}
                    onCommit={(m) => onEdit(() => resizeOpening(room, opening.id, { base_z: m }), kind === "mirror" ? "Move mirror" : "Set sill height")}
                  />
                )}
              </section>

              {wall && (
                <section className="grid gap-1.5" aria-label="Position">
                  <UnitField
                    label={`From ${endName}`}
                    value={edge}
                    units={units}
                    min={0}
                    max={Math.max(0, L - opening.width)}
                    onCommit={(m) =>
                      onEdit(
                        () => moveOpeningAlongWall(room, opening.id, end === "a" ? m + opening.width / 2 : L - m - opening.width / 2),
                        `Move ${lower}`,
                      )
                    }
                  />
                  <p className="text-xs text-muted-foreground">From the corner to the edge of the {lower}, along Wall {wallIndex + 1}.</p>
                </section>
              )}

              {door && (
                <>
                  <Separator />
                  <section className="grid gap-3" aria-label="How it opens">
                    <div className="grid gap-1.5">
                      <span className="text-xs text-muted-foreground">Door leaf</span>
                      <Segmented<"door" | "open">
                        label="Door leaf"
                        size="sm"
                        value={door.open ? "open" : "door"}
                        onValueChange={(v) => onEdit(() => setDoorSwing(room, door.id, { open: v === "open" }), v === "open" ? "Mark as open doorway" : "Mark as door")}
                        className="w-full [&>*]:flex-1"
                        options={[
                          { value: "door", label: "Has a door" },
                          { value: "open", label: "No door" },
                        ]}
                      />
                      {door.open && <p className="text-xs text-muted-foreground">An open doorway: nothing swings, so only the way through is kept clear.</p>}
                    </div>
                    {!door.open && (
                      <>
                        <div className="grid gap-1.5">
                          <span className="text-xs text-muted-foreground">
                            Hinge side
                          </span>
                          <Segmented<Door["hinge"]>
                            label="Hinge side"
                            size="sm"
                            value={door.hinge}
                            onValueChange={(hinge) => onEdit(() => setDoorSwing(room, door.id, { hinge }), "Set door hinge")}
                            className="w-full [&>*]:flex-1"
                            options={[
                              { value: "left", label: "Left" },
                              { value: "right", label: "Right" },
                              { value: "unknown", label: "Unknown" },
                            ]}
                          />
                          <p className="text-xs text-muted-foreground">As seen from inside the room, facing the door.</p>
                        </div>
                        <div className="grid gap-1.5">
                          <Label htmlFor={swingId} className="text-xs text-muted-foreground">
                            Opens
                          </Label>
                          <Select value={door.swing} onValueChange={(v) => onEdit(() => setDoorSwing(room, door.id, { swing: v as Door["swing"] }), "Set door swing")}>
                            <SelectTrigger id={swingId} className="h-8 px-2.5">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(["in", "out", "unknown"] as const).map((v) => (
                                <SelectItem key={v} value={v}>
                                  {SWING_LABEL[v]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {(door.hinge === "unknown" || door.swing === "unknown") && door.swing !== "out" && (
                          <p className="text-xs text-muted-foreground">
                            Until you set it, the checks keep {door.hinge === "unknown" ? "both swing sides" : "the swing into the room"} clear.
                          </p>
                        )}
                      </>
                    )}
                  </section>
                </>
              )}

              <Separator />
              <Button size="sm" variant="danger-ghost" onClick={() => onEdit(() => removeOpening(room, opening.id), `Delete ${lower}`)}>
                <Trash2 />
                Delete {lower}
                <Kbd className="ml-auto">Del</Kbd>
              </Button>
            </>
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}
