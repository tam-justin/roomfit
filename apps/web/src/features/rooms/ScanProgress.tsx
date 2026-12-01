import { SCAN_STEPS, type ScanStep } from "@roomfit/schema";
import { Check, LoaderCircle, X } from "lucide-react";
import { cn } from "../../lib/utils";

const STEP_TEXT: Record<ScanStep, string> = {
  frames: "Picking sharp frames from your video",
  "3d": "Building a 3D model of the room",
  walls: "Finding the walls and openings",
  furniture: "Measuring the furniture",
  review: "Double-checking the sizes",
  cleanup: "Tidying up the floor plan",
  done: "Saving your floor plan",
};

/** Short step names for status chips: the progress screen's wording (STEP_TEXT), shortened. */
export const STEP_SHORT: Record<ScanStep, string> = {
  frames: "Picking sharp frames",
  "3d": "Building a 3D model",
  walls: "Finding the walls",
  furniture: "Measuring the furniture",
  review: "Double-checking the sizes",
  cleanup: "Tidying up the plan",
  done: "Saving the floor plan",
};

type RowState = "done" | "current" | "upcoming" | "failed";

/**
 * Step timeline for a scan. `step` is the step in progress (or where it failed when `failed` is set).
 * `uploading` shows the upload row as the current one.
 */
export function ScanProgress({ step, uploading, failed }: { step: string | null; uploading?: boolean; failed?: boolean }) {
  const current = step && (SCAN_STEPS as readonly string[]).includes(step) ? SCAN_STEPS.indexOf(step as ScanStep) : -1;
  return (
    <ol className="grid gap-0" aria-label="Scan progress">
      <StepRow label="Uploading your video" state={uploading ? "current" : "done"} last={false} />
      {SCAN_STEPS.map((s, i) => {
        const state: RowState = uploading
          ? "upcoming"
          : i < current
            ? "done"
            : i === current
              ? failed
                ? "failed"
                : "current"
              : current === -1 && !failed && i === 0
                ? "current"
                : "upcoming";
        return <StepRow key={s} step={s} label={STEP_TEXT[s]} state={state} last={i === SCAN_STEPS.length - 1} />;
      })}
    </ol>
  );
}

function StepRow({ label, state, last, step }: { label: string; state: RowState; last: boolean; step?: string }) {
  return (
    <li className="relative flex gap-3 pb-5 last:pb-0" aria-current={state === "current" ? "step" : undefined} data-step={step} data-state={state}>
      {!last && <span aria-hidden className={cn("absolute top-6 bottom-0 left-[11px] w-px", state === "done" ? "bg-primary" : "bg-border")} />}
      <span
        aria-hidden
        className={cn(
          "relative grid size-6 shrink-0 place-items-center rounded-full border",
          state === "done" && "border-primary bg-primary text-primary-foreground",
          state === "current" && "border-primary bg-surface text-primary",
          state === "failed" && "border-danger bg-danger text-white",
          state === "upcoming" && "border-border bg-surface",
        )}
      >
        {state === "done" ? (
          <Check className="size-3.5" strokeWidth={3} />
        ) : state === "current" ? (
          <LoaderCircle className="size-3.5 animate-spin" />
        ) : state === "failed" ? (
          <X className="size-3.5" strokeWidth={3} />
        ) : null}
      </span>
      <span
        className={cn(
          "pt-0.5 text-base",
          state === "upcoming" ? "text-muted-foreground" : "text-foreground",
          state === "current" && "font-medium",
          state === "failed" && "font-medium text-danger",
        )}
      >
        {label}
        <span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (in progress)" : state === "failed" ? " (failed here)" : ""}</span>
      </span>
    </li>
  );
}
