import { useQuery } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { api } from "../../data/api";
import type { ServiceStatus } from "../../data/types";
import { Card } from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";

type Level = "ok" | "warn" | "bad";
interface Row {
  name: string;
  level: Level;
  text: string;
}

/** Readiness checks from GET /status in plain words. */
export function statusRows(s: ServiceStatus): Row[] {
  const w = s.checks.scanWorker;
  return [
    { name: "Saving rooms", level: s.checks.database ? "ok" : "bad", text: s.checks.database ? "Working" : "The database isn't answering" },
    { name: "Video storage", level: s.checks.storage ? "ok" : "bad", text: s.checks.storage ? "Working" : "Storage isn't answering" },
    {
      name: "Room scanning",
      level: !w.configured ? "warn" : w.reachable ? "ok" : "bad",
      text: !w.configured ? "Not set up on this server" : w.reachable ? "Ready" : "The scan worker isn't answering",
    },
    { name: "Assistant and product links", level: s.checks.ai.configured ? "ok" : "warn", text: s.checks.ai.configured ? "Ready" : "Not set up on this server" },
  ];
}

const DOT: Record<Level, string> = { ok: "bg-success", warn: "bg-warning", bad: "bg-danger" };
const TEXT: Record<Level, string> = { ok: "text-success", warn: "text-warning", bad: "text-danger" };

/** /status: is each part of Roomfit working right now (cached 30 s by the API). */
export function StatusPage() {
  const q = useQuery({ queryKey: ["status"], queryFn: api.status, retry: false, refetchInterval: 30_000 });
  const rows: Row[] = q.data
    ? statusRows(q.data)
    : q.error
      ? [{ name: "Roomfit API", level: "bad", text: q.error.message }]
      : [];
  const overall = q.data ? (q.data.ok ? "Roomfit is working." : "Some parts of Roomfit are down.") : null;
  return (
    <div className="mx-auto grid max-w-xl gap-6">
      <div className="flex items-end justify-between gap-4">
        <div className="grid gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Service status</h1>
          <p className="text-base text-muted-foreground">{overall ?? "Checked every 30 seconds while this page is open."}</p>
        </div>
        <Button size="sm" onClick={() => void q.refetch()} disabled={q.isFetching}>
          <RotateCw className={cn(q.isFetching && "animate-spin")} />
          Check now
        </Button>
      </div>
      <Card>
        {q.isPending ? (
          <div className="grid gap-3 p-5" aria-busy>
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-5 w-1/3" />
          </div>
        ) : (
          <ul className="divide-y divide-border" aria-label="Checks">
            {rows.map((r) => (
              <li key={r.name} className="flex items-center justify-between gap-4 px-5 py-3.5">
                <span className="font-medium">{r.name}</span>
                <span className={cn("flex items-center gap-2 text-right text-sm", TEXT[r.level])}>
                  <span className={cn("size-2 shrink-0 rounded-full", DOT[r.level])} aria-hidden />
                  {r.text}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {q.data && <p className="text-xs text-muted-foreground">Last checked {new Date(q.data.checkedAt).toLocaleTimeString()}.</p>}
    </div>
  );
}
