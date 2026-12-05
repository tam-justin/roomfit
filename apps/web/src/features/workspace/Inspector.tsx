import { useEffect, useId, useState } from "react";
import { approximateReasons, bedWithMattress, matchMattress, MATTRESS_SIZES, type Item, type ItemType, type Room } from "@roomfit/schema";
import { scaleStatus, type Check, type DismissRef } from "@roomfit/geometry";
import { Copy, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Badge } from "../../components/ui/badge";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { Separator } from "../../components/ui/separator";
import { Slider } from "../../components/ui/slider";
import { Kbd } from "../../components/ui/kbd";
import { ScrollArea } from "../../components/ui/scroll-area";
import { formatLength, formatSize, radToDeg, degToRad, type Units } from "../../lib/units";
import { cn } from "../../lib/utils";
import { ITEM_TYPE_OPTIONS, SIZE_SOURCE_LABEL } from "../editor/catalog";
import type { EditorAction } from "../editor/store";
import { ITEM_ICONS } from "../plan/itemIcons";
import { ChecksSummary } from "../checks/ChecksSummary";
import { UnitField } from "./UnitField";
import type { ItemWarning } from "../plan/FloorPlan";

/** Right-hand panel: edits the selected item, or lists the room's items. */
export function Inspector({
  room,
  item,
  units,
  dispatch,
  readOnly,
  warnings,
  checks,
  dismissed,
  onDismiss,
  onRestore,
}: {
  room: Room;
  item: Item | null;
  units: Units;
  dispatch: (a: EditorAction) => void;
  readOnly?: boolean;
  warnings?: ItemWarning[];
  /** Live room checks, shown when nothing is selected. */
  checks?: Check[];
  /** Dismissed warnings that still apply (live checks). */
  dismissed?: DismissRef[];
  /** Hide these warnings (an undoable edit). Omitted or read-only: no Dismiss buttons. */
  onDismiss?: (refs: DismissRef[]) => void;
  /** Bring dismissed warnings back by key. */
  onRestore?: (keys: string[]) => void;
}) {
  const canDismiss = readOnly ? undefined : onDismiss;
  return (
    <aside aria-label="Inspector" className="flex h-full min-h-0 flex-col border-l border-border bg-surface">
      <ScrollArea className="min-h-0 flex-1">
        {item ? (
          <ItemPanel key={item.id} room={room} item={item} units={units} dispatch={dispatch} readOnly={readOnly} warnings={warnings} onDismiss={canDismiss} />
        ) : (
          <RoomPanel
            room={room}
            units={units}
            dispatch={dispatch}
            readOnly={readOnly}
            checks={checks}
            dismissed={dismissed}
            onDismiss={canDismiss}
            onRestore={readOnly ? undefined : onRestore}
          />
        )}
      </ScrollArea>
    </aside>
  );
}

function ItemPanel({
  room,
  item,
  units,
  dispatch,
  readOnly,
  warnings,
  onDismiss,
}: {
  room: Room;
  item: Item;
  units: Units;
  dispatch: (a: EditorAction) => void;
  readOnly?: boolean;
  warnings?: ItemWarning[];
  onDismiss?: (refs: DismissRef[]) => void;
}) {
  const nameId = useId();
  const typeId = useId();
  const rotId = useId();
  const [name, setName] = useState(item.name);
  useEffect(() => setName(item.name), [item.name]);
  const approx = approximateReasons(item);
  const angleDeg = Math.round(((radToDeg(item.angle) % 360) + 360) % 360) % 360;
  const [angleDraft, setAngleDraft] = useState(String(angleDeg));
  useEffect(() => setAngleDraft(String(angleDeg)), [angleDeg]);
  const Icon = ITEM_ICONS[item.type];

  const resize = (i: 0 | 1 | 2, v: number) => {
    const size: [number, number, number] = [...item.size];
    size[i] = v;
    dispatch({ type: "resizeItem", id: item.id, size });
  };
  const commitAngle = () => {
    const n = Number(angleDraft);
    if (Number.isFinite(n)) dispatch({ type: "rotateItem", id: item.id, angle: degToRad(n) });
    else setAngleDraft(String(angleDeg));
  };

  return (
    <div className="grid gap-5 p-4">
      <header className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-surface-2 text-foreground">
          <Icon className="size-[18px]" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 className="truncate text-lg font-semibold">{item.name}</h2>
          <p className="flex items-center gap-2 text-sm text-muted-foreground tabular">
            {formatSize(item.size[0], item.size[1], units)}
            {approx.length > 0 && <Badge tone="warning">Approximate</Badge>}
          </p>
          {approx.length > 0 && (
            <ul aria-label="Why the size is approximate" className="mt-1 text-xs text-muted-foreground">
              {approx.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
        </div>
      </header>

      {item.check && (
        <div role="status" className="grid gap-2 rounded-md bg-warning-soft p-3 text-sm">
          <p className="flex items-center gap-1.5 font-semibold text-warning">
            <TriangleAlert className="size-4" aria-hidden />
            Check this size
          </p>
          {item.check_reason && <p className="text-foreground">{item.check_reason}</p>}
          {!readOnly && (
            <p className="text-muted-foreground">
              Measure it and type the real size below, or{" "}
              <button
                type="button"
                className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                onClick={() => dispatch({ type: "resizeItem", id: item.id, size: [...item.size] })}
              >
                keep this size
              </button>
              .
            </p>
          )}
        </div>
      )}

      {warnings && warnings.length > 0 && (
        <ul className="grid gap-1.5" aria-label="Problems">
          {warnings.map((w, i) => (
            <li
              key={w.ref?.key ?? i}
              className={cn(
                "flex items-baseline justify-between gap-3 rounded-md px-3 py-2 text-sm",
                w.level === "bad" ? "bg-danger-soft text-danger" : "bg-warning-soft text-warning",
              )}
            >
              <span>{w.message}</span>
              {onDismiss && w.ref && (
                <button
                  type="button"
                  className="shrink-0 rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                  aria-label={`Dismiss: ${w.message}`}
                  onClick={() => onDismiss([w.ref!])}
                >
                  Dismiss
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="grid gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={nameId} className="text-xs text-muted-foreground">
            Name
          </Label>
          <Input
            id={nameId}
            value={name}
            maxLength={60}
            disabled={readOnly}
            className="h-8 px-2.5"
            onChange={(e) => setName(e.target.value)}
            onBlur={() => (name.trim() ? dispatch({ type: "renameItem", id: item.id, name }) : setName(item.name))}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setName(item.name);
              }
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={typeId} className="text-xs text-muted-foreground">
            Type
          </Label>
          <Select value={item.type} disabled={readOnly} onValueChange={(v) => dispatch({ type: "retypeItem", id: item.id, itemType: v as ItemType })}>
            <SelectTrigger id={typeId} className="h-8 px-2.5">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ITEM_TYPE_OPTIONS.map((o) => {
                const I = ITEM_ICONS[o.value];
                return (
                  <SelectItem key={o.value} value={o.value}>
                    <span className="flex items-center gap-2">
                      <I aria-hidden />
                      {o.label}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </section>

      <Separator />

      <section className="grid gap-3" aria-labelledby={`${nameId}-size`}>
        <div className="flex items-center justify-between gap-2">
          <h3 id={`${nameId}-size`} className="text-sm font-semibold">
            Size
          </h3>
          <Badge tone={item.size_source === "measured" || item.size_source === "user" || item.size_source === "product" ? "primary" : "neutral"}>
            {SIZE_SOURCE_LABEL[item.size_source]}
          </Badge>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <UnitField label="Width" value={item.size[0]} units={units} disabled={readOnly} onCommit={(v) => resize(0, v)} />
          <UnitField label="Depth" value={item.size[1]} units={units} disabled={readOnly} onCommit={(v) => resize(1, v)} />
          <UnitField label="Height" value={item.size[2]} units={units} disabled={readOnly} max={3.5} onCommit={(v) => resize(2, v)} />
        </div>
        {item.type === "bed" && <MattressPicker room={room} item={item} disabled={readOnly} dispatch={dispatch} />}
        {item.size_note && (
          <p className="text-xs text-muted-foreground">
            {/^standard .+ mattress$/.test(item.size_note) ? `Standard ${item.size_note.slice("standard ".length)}` : `Scan note: ${item.size_note}`}
          </p>
        )}
      </section>

      <Separator />

      <section className="grid gap-3">
        <div className="flex items-center justify-between">
          <Label htmlFor={rotId} className="text-sm font-semibold">
            Rotation
          </Label>
          <div className="flex items-center gap-1">
            <Input
              id={rotId}
              value={angleDraft}
              inputMode="numeric"
              disabled={readOnly}
              aria-describedby={`${rotId}-unit`}
              className="h-8 w-16 px-2 text-right tabular"
              onChange={(e) => setAngleDraft(e.target.value)}
              onBlur={commitAngle}
              onKeyDown={(e) => e.key === "Enter" && commitAngle()}
            />
            <span id={`${rotId}-unit`} className="text-sm text-muted-foreground">
              degrees
            </span>
          </div>
        </div>
        <Slider
          value={[angleDeg]}
          min={0}
          max={345}
          step={15}
          disabled={readOnly}
          thumbLabel="Rotation in degrees"
          onValueChange={([v]) => v !== undefined && dispatch({ type: "rotateItem", id: item.id, angle: degToRad(v), gesture: `slider-${item.id}` })}
        />
        {!readOnly && (
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <Kbd>R</Kbd> turns 15°. Hold <Kbd>Shift</Kbd> while turning for any angle.
          </p>
        )}
      </section>

      {!readOnly && (
        <>
          <Separator />
          <div className="flex gap-2">
            <Button size="sm" className="flex-1" onClick={() => dispatch({ type: "duplicateItem", id: item.id })}>
              <Copy />
              Duplicate
            </Button>
            <Button size="sm" variant="danger-ghost" className="flex-1" onClick={() => dispatch({ type: "removeItem", id: item.id })}>
              <Trash2 />
              Delete
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

const CUSTOM_MATTRESS = "custom";

/**
 * Standard mattress sizes for a bed. Shows the size the bed matches (±3 cm) or "Custom"; picking one resizes the
 * bed around its head end (the foot moves) as one undoable "Set mattress size" edit.
 */
function MattressPicker({ room, item, disabled, dispatch }: { room: Room; item: Item; disabled?: boolean; dispatch: (a: EditorAction) => void }) {
  const id = useId();
  const match = matchMattress(item.size);
  const pick = (v: string) => {
    const m = MATTRESS_SIZES.find((x) => x.id === v);
    if (!m || m.id === match?.id) return;
    const items = room.items.map((it) => (it.id === item.id ? bedWithMattress(it, m.id) : it));
    dispatch({ type: "applyRoomEdit", room: { ...room, items }, label: "Set mattress size" });
  };
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        Mattress
      </Label>
      <Select value={match?.id ?? CUSTOM_MATTRESS} disabled={disabled} onValueChange={pick}>
        <SelectTrigger id={id} className="h-8 px-2.5" aria-label="Mattress size">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {MATTRESS_SIZES.map((m) => (
            <SelectItem key={m.id} value={m.id}>
              {m.label}
            </SelectItem>
          ))}
          {!match && (
            <SelectItem value={CUSTOM_MATTRESS} disabled>
              Custom
            </SelectItem>
          )}
        </SelectContent>
      </Select>
    </div>
  );
}

function RoomPanel({
  room,
  units,
  dispatch,
  readOnly,
  checks,
  dismissed,
  onDismiss,
  onRestore,
}: {
  room: Room;
  units: Units;
  dispatch: (a: EditorAction) => void;
  readOnly?: boolean;
  checks?: Check[];
  dismissed?: DismissRef[];
  onDismiss?: (refs: DismissRef[]) => void;
  onRestore?: (keys: string[]) => void;
}) {
  return (
    <div className="grid gap-4 p-4">
      {checks && checks.length > 0 && (
        <>
          <ChecksSummary
            checks={checks}
            items={room.items}
            onSelectItem={(id) => dispatch({ type: "select", id })}
            dismissed={dismissed}
            onDismiss={onDismiss}
            onRestore={onRestore}
          />
          <Separator />
        </>
      )}
      <div>
        <h2 className="text-lg font-semibold">Furniture</h2>
        <p className="text-sm text-muted-foreground">
          {readOnly ? "Select an item to see its details." : "Select an item on the plan or in this list to edit it."}
        </p>
      </div>
      {room.items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
          {readOnly ? (
            "No furniture in this room."
          ) : (
            <>
              No furniture yet. Use <span className="font-medium text-foreground">Add item</span> in the left toolbar to place your first piece.
            </>
          )}
        </p>
      ) : (
        <ul className="-mx-2 grid gap-0.5" aria-label="Furniture">
          {room.items.map((it) => {
            const I = ITEM_ICONS[it.type];
            return (
              <li key={it.id}>
                <button
                  type="button"
                  onClick={() => dispatch({ type: "select", id: it.id })}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <I className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-base">{it.name}</span>
                  {it.check && <Badge tone="warning">Check size</Badge>}
                  <span className="text-xs text-muted-foreground tabular">{formatSize(it.size[0], it.size[1], units)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Separator />
      <dl className="grid grid-cols-2 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Ceiling</dt>
        <dd className="text-right tabular">{formatLength(room.scale.ceiling_m, units)}</dd>
        <dt className="text-muted-foreground">Walls</dt>
        <dd className="text-right tabular">{room.walls.length}</dd>
        <dt className="text-muted-foreground">Sizes</dt>
        <dd className="text-right">{scaleStatus(room) === "user_corrected" ? "Corrected by you" : "From your video"}</dd>
      </dl>
    </div>
  );
}
