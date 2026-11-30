import { useState } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/utils";

/** "Needs review" notice listing room.review reasons. Collapsible so it never blocks the plan. */
export function ReviewBanner({ reasons }: { reasons: string[] }) {
  const [open, setOpen] = useState(true);
  if (reasons.length === 0) return null;
  return (
    <div role="region" aria-label="Needs review" className="pointer-events-auto max-w-xl rounded-lg border border-warning/30 bg-warning-soft shadow-pop">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-semibold text-warning focus-visible:outline-2 focus-visible:outline-ring"
      >
        <TriangleAlert className="size-4 shrink-0" aria-hidden />
        <span className="flex-1">
          This room needs a look ({reasons.length} {reasons.length === 1 ? "thing" : "things"} to check)
        </span>
        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && (
        <ul className="grid list-disc gap-1 pr-4 pb-3 pl-9 text-sm text-foreground">
          {reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
