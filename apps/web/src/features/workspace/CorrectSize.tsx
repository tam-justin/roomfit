import { useId, useState } from "react";
import type { Room } from "@roomfit/schema";
import {
  correctionFactor,
  isUsableFactor,
  latestTypedWall,
  needsFactorWarning,
  referenceName,
  resetScaleCorrection,
  scaleStatus,
  scanLengthOf,
  type TypedMeasurement,
  type TypedUnit,
} from "@roomfit/geometry";
import { MousePointerClick, Ruler, TriangleAlert } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { Input, inputClass } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Segmented } from "../../components/ui/segmented";
import { formatLength, type Units } from "../../lib/units";
import { cn } from "../../lib/utils";

/**
 * "Correct the size": an optional typed measurement of one wall or a door's width rescales the scanned room (see
 * @roomfit/geometry scale). Furniture and the ceiling height are never offered as a reference.
 */

export type ReferenceType = TypedMeasurement["type"];

export interface SizeDraft {
  type: ReferenceType;
  wallId: string | null;
  doorId: string | null;
  value: string;
  unit: TypedUnit;
}

const round1 = (x: number) => String(Math.round(x * 10) / 10);
const fromMetres = (m: number, unit: TypedUnit) => (unit === "in" ? m / 0.0254 : m * 100);

/** Doors whose width is still the scan's: the only doors offered as a reference. */
export function referenceDoors(room: Room) {
  const base = resetScaleCorrection(room);
  return room.doors.filter((d) => scanLengthOf(base, { type: "door", id: d.id }) !== null);
}

/** A fresh draft: the current correction's reference, else the most recently typed wall, else a wall to pick. */
export function initialSizeDraft(room: Room, units: Units): SizeDraft {
  const unit: TypedUnit = units === "metric" ? "cm" : "in";
  const doors = referenceDoors(room);
  const doorId = doors[0]?.id ?? null;
  const ref = room.scale_correction?.reference;
  // A reference door whose width was since typed by hand (or that is gone) can't be offered again: pick a wall instead.
  if (ref && !(ref.type === "door" && !doors.some((d) => d.id === ref.id))) {
    return {
      type: ref.type,
      wallId: ref.type === "wall" ? ref.id : null,
      doorId: ref.type === "door" && doors.some((d) => d.id === ref.id) ? ref.id : doorId,
      value: String(ref.typed_value),
      unit: ref.typed_unit,
    };
  }
  const typed = latestTypedWall(room);
  if (typed) return { type: "wall", wallId: typed.id, doorId, value: round1(fromMetres(typed.typed_length_m!, unit)), unit };
  return { type: "wall", wallId: null, doorId, value: "", unit };
}

function measurementOf(d: SizeDraft): TypedMeasurement {
  return {
    type: d.type,
    id: d.type === "wall" ? d.wallId : d.doorId,
    typed_value: Number(d.value.trim().replace(",", ".")),
    typed_unit: d.unit,
  };
}

export function CorrectSizeDialog({
  open,
  onOpenChange,
  room,
  units,
  draft,
  onDraftChange,
  onPickWall,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  room: Room;
  units: Units;
  draft: SizeDraft;
  onDraftChange: (d: SizeDraft) => void;
  /** Close the dialog and let the user click a wall on the plan (the dialog reopens with it). */
  onPickWall: () => void;
  onApply: (m: TypedMeasurement) => void;
}) {
  const id = useId();
  const [warning, setWarning] = useState<{ m: TypedMeasurement; factor: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<SizeDraft>) => {
    setError(null);
    onDraftChange({ ...draft, ...patch });
  };

  const doors = referenceDoors(room);
  const m = measurementOf(draft);
  // The same base apply uses (it resets a correction first), so the shown length, the warning and the factor agree.
  const scanned = m.id !== null ? scanLengthOf(resetScaleCorrection(room), m) : null;
  const wallIndex = room.walls.findIndex((w) => w.id === draft.wallId);
  const what = m.type === "door" ? "door" : "wall";

  const close = (o: boolean) => {
    if (!o) {
      setWarning(null);
      setError(null);
    }
    onOpenChange(o);
  };

  const submit = () => {
    if (scanned === null) return setError(m.type === "wall" ? "Pick the wall you measured first." : "Pick the door you measured first.");
    if (!(m.typed_value > 0)) return setError("Type the length you measured.");
    const factor = correctionFactor(m.typed_value, m.typed_unit, scanned);
    if (!isUsableFactor(factor)) {
      return setError(`That's ${factor < 1 ? "under half" : "over twice"} the scanned length. Check the number and the ${what} you picked.`);
    }
    if (needsFactorWarning(factor)) return setWarning({ m, factor });
    onApply(m);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent aria-describedby={`${id}-desc`}>
        {warning ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <TriangleAlert className="size-5 text-warning" aria-hidden />
                Is that the right {what}?
              </DialogTitle>
              <DialogDescription id={`${id}-desc`}>
                {warning.m.typed_value} {warning.m.typed_unit} would make every size {Math.round(Math.abs(warning.factor - 1) * 100)}%{" "}
                {warning.factor > 1 ? "bigger" : "smaller"}. A scan is usually within a few percent, so the number probably doesn't
                match the {what} you picked.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={() => setWarning(null)}>Cancel</Button>
              <Button
                variant="primary"
                onClick={() => {
                  setWarning(null);
                  onApply(warning.m);
                }}
              >
                Confirm
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Make sizes more accurate</DialogTitle>
              <DialogDescription id={`${id}-desc`}>
                Measure one thing with a tape and type it here. Every size in the room is scaled to match. Optional: the scan works
                without it.
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-1.5">
              <span className="text-sm font-medium">What did you measure?</span>
              <Segmented
                label="What did you measure?"
                value={draft.type}
                onValueChange={(type) => set({ type })}
                className="w-full [&>*]:flex-1"
                options={[
                  { value: "wall", label: "A wall" },
                  ...(doors.length ? [{ value: "door" as const, label: "Door width" }] : []),
                ]}
              />
            </div>

            {draft.type === "wall" && (
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-wall`}>Wall</Label>
                <div className="flex gap-2">
                  <select
                    id={`${id}-wall`}
                    className={cn(inputClass, "flex-1")}
                    value={draft.wallId ?? ""}
                    onChange={(e) => set({ wallId: e.target.value || null })}
                  >
                    <option value="">Pick a wall…</option>
                    {room.walls.map((w, i) => (
                      <option key={w.id} value={w.id}>
                        Wall {i + 1}
                        {w.typed_length_m !== undefined ? " (typed in Fix walls)" : ""}
                      </option>
                    ))}
                  </select>
                  <Button onClick={onPickWall}>
                    <MousePointerClick />
                    Pick on plan
                  </Button>
                </div>
              </div>
            )}

            {draft.type === "door" && doors.length > 1 && (
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-door`}>Door</Label>
                <select id={`${id}-door`} className={inputClass} value={draft.doorId ?? ""} onChange={(e) => set({ doorId: e.target.value || null })}>
                  {doors.map((d) => (
                    <option key={d.id} value={d.id}>
                      Door {room.doors.indexOf(d) + 1}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-value`}>
                True {m.type === "door" ? "width" : "length"}
              </Label>
              <div className="flex gap-2">
                <Input
                  id={`${id}-value`}
                  inputMode="decimal"
                  autoComplete="off"
                  value={draft.value}
                  aria-invalid={error ? true : undefined}
                  onChange={(e) => set({ value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      submit();
                    }
                  }}
                  className="flex-1"
                />
                <Segmented
                  label="Unit"
                  value={draft.unit}
                  onValueChange={(unit) => set({ unit })}
                  options={[
                    { value: "in", label: "in", ariaLabel: "Inches" },
                    { value: "cm", label: "cm", ariaLabel: "Centimetres" },
                  ]}
                />
              </div>
              <p className="text-sm text-muted-foreground tabular">
                {scanned !== null
                  ? `The scan says ${formatLength(scanned, units)}${m.type === "wall" && wallIndex >= 0 ? ` for wall ${wallIndex + 1}` : ""}.`
                  : "Pick the wall on the plan or from the list."}
              </p>
              {error && (
                <p role="alert" className="text-sm text-danger">
                  {error}
                </p>
              )}
            </div>

            <DialogFooter>
              <Button onClick={() => close(false)}>Cancel</Button>
              <Button variant="primary" onClick={submit}>
                <Ruler />
                Correct sizes
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * One short note per room about where its sizes come from: the scan's own size ("from_video", with a link to the
 * typed measurement) or the user's correction ("user_corrected", with Reset). Read-only views get no buttons.
 */
export function RoomScaleNote({
  room,
  readOnly,
  onCorrect,
  onReset,
}: {
  room: Room;
  readOnly?: boolean;
  onCorrect: () => void;
  onReset: () => void;
}) {
  const link = "font-medium text-foreground underline underline-offset-2 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring";
  const sc = room.scale_correction;
  return (
    <p role="note" aria-label="Room sizes" data-scale-status={scaleStatus(room)} className="text-xs text-muted-foreground">
      {sc ? (
        <>
          Sizes corrected using your measurement of {referenceName(room, sc.reference)}.
          {!readOnly && (
            <>
              {" "}
              <button type="button" className={link} onClick={onReset}>
                Reset
              </button>
            </>
          )}
        </>
      ) : (
        <>
          Sizes are measured from your video and are usually within about 10%.
          {!readOnly && room.walls.length >= 3 && (
            <>
              {" "}
              Know one wall&apos;s length?{" "}
              <button type="button" className={link} onClick={onCorrect}>
                Correct the size
              </button>
              .
            </>
          )}
        </>
      )}
    </p>
  );
}
