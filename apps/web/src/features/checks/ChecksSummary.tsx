import { useState } from "react";
import type { Item } from "@roomfit/schema";
import type { Check, DismissRef } from "@roomfit/geometry";
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/utils";

const ICON = { good: CircleCheck, warn: TriangleAlert, bad: CircleAlert } as const;
const TONE = { good: "text-success", warn: "text-warning", bad: "text-danger" } as const;
const LEVEL_NAME = { good: "OK", warn: "Check", bad: "Problem" } as const;

const quietButton =
  "shrink-0 rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring";

/**
 * The room summary from `checksFor`: one line per check (overlaps, doors,
 * windows, reach, walkway), coloured good / warn / bad, with the items involved
 * as links that select them. With `onDismiss`, each problem line can be
 * dismissed; dismissed warnings sit behind "Show dismissed" with Restore.
 */
export function ChecksSummary({
  checks,
  items,
  onSelectItem,
  dismissed = [],
  onDismiss,
  onRestore,
  className,
}: {
  checks: Check[];
  items: readonly Item[];
  onSelectItem?: (id: string) => void;
  /** Dismissed warnings that still apply. */
  dismissed?: readonly DismissRef[];
  /** Dismiss every warning behind a line. Omit for read-only views. */
  onDismiss?: (refs: DismissRef[]) => void;
  /** Bring dismissed warnings back by key. Omit for read-only views. */
  onRestore?: (keys: string[]) => void;
  className?: string;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  const names = new Map(items.map((i) => [i.id, i.name]));
  const problems = checks.filter((c) => c.level !== "good").length;
  return (
    <section aria-labelledby="checks-heading" className={cn("grid gap-2", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="checks-heading" className="text-sm font-semibold">
          Checks
        </h2>
        <span className="text-xs text-muted-foreground">{problems === 0 ? "All clear" : `${problems} to look at`}</span>
      </div>
      <ul className="grid gap-px overflow-hidden rounded-md border border-border bg-border" aria-label="Room checks">
        {checks.map((c) => {
          const Icon = ICON[c.level];
          // Link at most four items; the message already names the first one.
          const links = c.level === "good" ? [] : c.itemIds.filter((id) => names.has(id)).slice(0, 4);
          const refs = c.level === "good" ? [] : (c.dismissable ?? []);
          return (
            <li key={c.id} data-check={c.id} data-level={c.level} className="flex gap-2.5 bg-surface px-3 py-2">
              <Icon className={cn("mt-0.5 size-4 shrink-0", TONE[c.level])} aria-label={LEVEL_NAME[c.level]} />
              <div className="grid min-w-0 flex-1 gap-1">
                <p className="text-sm text-foreground">{c.message}</p>
                {links.length > 0 && onSelectItem && (
                  <div className="flex flex-wrap gap-1">
                    {links.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => onSelectItem(id)}
                        className={cn(
                          "rounded-sm px-1.5 py-px text-xs font-medium underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring",
                          c.level === "bad" ? "bg-danger-soft text-danger" : "bg-warning-soft text-warning",
                        )}
                      >
                        {names.get(id)}
                      </button>
                    ))}
                    {c.itemIds.length > links.length && (
                      <span className="px-1 text-xs text-muted-foreground">+{c.itemIds.length - links.length} more</span>
                    )}
                  </div>
                )}
              </div>
              {onDismiss && refs.length > 0 && (
                <button type="button" className={cn(quietButton, "self-start pt-0.5")} aria-label={`Dismiss: ${c.message}`} onClick={() => onDismiss(refs)}>
                  Dismiss
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {dismissed.length > 0 && (
        <div className="grid gap-1.5">
          <button type="button" className={cn(quietButton, "justify-self-start")} aria-expanded={showDismissed} onClick={() => setShowDismissed((v) => !v)}>
            {showDismissed ? "Hide dismissed" : `Show dismissed (${dismissed.length})`}
          </button>
          {showDismissed && (
            <ul className="grid gap-1" aria-label="Dismissed warnings">
              {dismissed.map((d) => (
                <li key={d.key} data-dismissed={d.key} className="flex items-baseline justify-between gap-3 rounded-md bg-surface-2 px-3 py-1.5 text-sm text-muted-foreground">
                  <span className="min-w-0">{d.message}</span>
                  {onRestore && (
                    <button type="button" className={quietButton} aria-label={`Restore: ${d.message}`} onClick={() => onRestore([d.key])}>
                      Restore
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
