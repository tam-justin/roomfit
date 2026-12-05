import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { History, LoaderCircle, RotateCw, Undo2 } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { Hint } from "../../components/ui/tooltip";
import { Skeleton } from "../../components/ui/skeleton";
import { api } from "../../data/api";
import type { VersionRow } from "../../data/types";
import { cn } from "../../lib/utils";

export function sourceLabel(v: VersionRow): string {
  switch (v.source) {
    case "scan":
      return "From the scan";
    case "user":
      return "Saved by you";
    case "chat":
      return "Changed by the assistant";
    case "undo":
      return v.restoredFrom ? `Back to version ${v.restoredFrom}` : "Undo";
    default:
      return v.source;
  }
}

function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Saved versions of the room. "Compare" overlays a version on the plan; "Restore" saves that version as the
 * newest one (a new version, so nothing is lost); "Undo last change" is the server undo.
 */
export function HistoryPopover({
  roomId,
  version,
  dirty,
  comparing,
  onCompare,
  onRestore,
  onUndo,
}: {
  roomId: string;
  version: number;
  /** Unsaved local edits: restoring would drop them, so it waits for a save. */
  dirty: boolean;
  comparing: number | null;
  onCompare: (v: number | null) => Promise<void>;
  onRestore: (v: number) => Promise<void>;
  onUndo: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["versions", roomId, version], queryFn: () => api.listVersions(roomId), enabled: open });

  const run = async (key: string, fn: () => Promise<void>, close = false) => {
    setBusy(key);
    try {
      await fn();
      if (close) setOpen(false);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label="History">
        <PopoverTrigger asChild>
          <Button variant="quiet" size="icon" aria-label="History">
            <History />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent aria-label="Version history" className="grid grid-cols-[minmax(0,1fr)] gap-2 p-2">
        <div className="flex items-center justify-between gap-2 px-1.5 pt-1">
          <h2 className="text-base font-semibold">History</h2>
          <Button size="sm" variant="quiet" disabled={dirty || version <= 1 || busy !== null} onClick={() => void run("undo", onUndo, true)}>
            {busy === "undo" ? <LoaderCircle className="animate-spin" /> : <Undo2 />}
            Undo last change
          </Button>
        </div>
        {dirty && <p className="px-1.5 text-xs text-muted-foreground">Save or undo your edits first to go back to an earlier version.</p>}
        {q.isPending ? (
          <div className="grid gap-2 p-1.5" aria-busy>
            <Skeleton className="h-9" />
            <Skeleton className="h-9" />
          </div>
        ) : q.error ? (
          <div className="grid justify-items-start gap-2 p-1.5 text-sm" role="alert">
            <p className="text-danger">{q.error.message}</p>
            <Button size="sm" onClick={() => void q.refetch()}>
              <RotateCw />
              Try again
            </Button>
          </div>
        ) : (
          <ol className="grid max-h-80 grid-cols-[minmax(0,1fr)] gap-0.5 overflow-y-auto" aria-label="Versions">
            {q.data.map((v) => {
              const current = v.version === version;
              return (
                <li
                  key={v.version}
                  data-version={v.version}
                  className={cn("flex items-center gap-2 rounded-md px-1.5 py-1.5", comparing === v.version && "bg-primary-soft")}
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-surface-2 text-xs font-semibold tabular">{v.version}</span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {sourceLabel(v)}
                      {current && <span className="font-normal text-muted-foreground"> · current</span>}
                    </p>
                    <p className="text-xs text-muted-foreground">{when(v.createdAt)}</p>
                  </div>
                  {!current && (
                    <>
                      <Button
                        size="sm"
                        variant={comparing === v.version ? "secondary" : "quiet"}
                        className="h-7 shrink-0 px-2"
                        aria-label={comparing === v.version ? `Stop comparing with version ${v.version}` : `Compare with version ${v.version}`}
                        aria-pressed={comparing === v.version}
                        disabled={busy !== null}
                        onClick={() => void run(`c${v.version}`, () => onCompare(comparing === v.version ? null : v.version))}
                      >
                        {busy === `c${v.version}` && <LoaderCircle className="animate-spin" />}
                        Compare
                      </Button>
                      <Button
                        size="sm"
                        variant="quiet"
                        className="h-7 shrink-0 px-2"
                        aria-label={`Restore version ${v.version}`}
                        disabled={dirty || busy !== null}
                        onClick={() => void run(`r${v.version}`, () => onRestore(v.version), true)}
                      >
                        {busy === `r${v.version}` && <LoaderCircle className="animate-spin" />}
                        Restore
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </PopoverContent>
    </Popover>
  );
}
