import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, LoaderCircle, RotateCw } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Segmented } from "../../components/ui/segmented";
import { Skeleton } from "../../components/ui/skeleton";
import { toast } from "../../components/ui/sonner";
import { api } from "../../data/api";
import { FAILURE_NAMES, type FailureName, type FailureSwitch } from "../../data/types";
import { useSession } from "../../lib/session";

const DRILL: Record<FailureName, { label: string; what: string }> = {
  modal: { label: "Scan worker", what: "Scans fail as if Modal were down." },
  gemini: { label: "Gemini", what: "Chat says the assistant is unavailable; product links ask for a typed size. Scans are unaffected (their review runs on Modal)." },
  database: { label: "Database", what: "Requests return “try again” (503)." },
  lambda_error: { label: "Handler crash", what: "Handlers return a clean 500 with a request ID." },
};

type ScopeKind = "me" | "all" | "attempt";
const MINUTES = ["5", "10", "30", "60"] as const;

function scopeText(scope: string, myId: string | undefined) {
  if (scope === "all") return "Everyone";
  if (myId && scope === `user:${myId}`) return "Just me";
  if (scope.startsWith("attempt:")) return `Scan attempt ${scope.slice(8, 16)}…`;
  return scope;
}

/** /admin: failure switches for the resilience drills (admin group only). Every switch expires. */
export function AdminPage() {
  const { isAdmin } = useSession();
  const id = useId();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, enabled: isAdmin });
  const list = useQuery({ queryKey: ["failures"], queryFn: api.listFailures, enabled: isAdmin, refetchInterval: 15_000 });
  const [name, setName] = useState<FailureName>("gemini");
  const [scopeKind, setScopeKind] = useState<ScopeKind>("me");
  const [attempt, setAttempt] = useState("");
  const [minutes, setMinutes] = useState<(typeof MINUTES)[number]>("10");
  const [target, setTarget] = useState("");

  const change = useMutation({
    mutationFn: (b: { name: FailureName; scope: string; on: boolean; ttlSeconds?: number; target?: string }) => api.setFailure(b),
    onSuccess: (switches, b) => {
      qc.setQueryData(["failures"], switches);
      toast.success(b.on ? `${DRILL[b.name].label} drill is on` : `${DRILL[b.name].label} drill cleared`);
    },
    onError: (e) => toast.error("Couldn't change the switch", { description: e.message }),
  });

  if (!isAdmin) {
    return (
      <Card className="mx-auto grid max-w-xl gap-2 p-6">
        <h1 className="text-lg font-semibold">Admins only</h1>
        <p className="text-base text-muted-foreground">Failure drills are for the Roomfit admin account.</p>
      </Card>
    );
  }

  const scope = scopeKind === "all" ? "all" : scopeKind === "me" ? (me.data ? `user:${me.data.id}` : "") : attempt.trim() ? `attempt:${attempt.trim()}` : "";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!scope) return;
    // Only the handler-crash check knows its route; the other drills ignore (and the API refuses) a target.
    const routeTarget = name === "lambda_error" ? target.trim() || undefined : undefined;
    change.mutate({ name, scope, on: true, ttlSeconds: Number(minutes) * 60, target: routeTarget });
  };

  return (
    <div className="mx-auto grid max-w-2xl gap-6">
      <div className="grid gap-1">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <FlaskConical className="size-6 text-primary" aria-hidden />
          Failure drills
        </h1>
        <p className="text-base text-muted-foreground">Turn on a failure to check Roomfit explains it and recovers. Switches turn themselves off.</p>
      </div>

      <Card className="p-5">
        <form onSubmit={submit} className="grid gap-4" aria-label="New drill">
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">What fails</span>
            <Segmented label="What fails" value={name} onValueChange={setName} options={FAILURE_NAMES.map((n) => ({ value: n, label: DRILL[n].label }))} />
            <p className="text-sm text-muted-foreground">{DRILL[name].what}</p>
          </div>
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">Who is affected</span>
            <Segmented
              label="Who is affected"
              value={scopeKind}
              onValueChange={setScopeKind}
              options={[
                { value: "me", label: "Just me" },
                { value: "all", label: "Everyone" },
                { value: "attempt", label: "One scan" },
              ]}
            />
            {scopeKind === "attempt" && (
              <Input aria-label="Scan attempt ID" placeholder="Attempt ID" value={attempt} onChange={(e) => setAttempt(e.target.value)} className="max-w-sm" />
            )}
          </div>
          <div className="flex flex-wrap gap-6">
            <div className="grid gap-1.5">
              <span className="text-sm font-medium">Turns off after</span>
              <Segmented label="Turns off after" value={minutes} onValueChange={setMinutes} options={MINUTES.map((m) => ({ value: m, label: `${m} min` }))} />
            </div>
            {name === "lambda_error" && (
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-target`} className="text-sm font-medium">
                  Only this route <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <Input id={`${id}-target`} placeholder="e.g. PUT /rooms/{id}/layout" value={target} onChange={(e) => setTarget(e.target.value)} className="w-64" />
              </div>
            )}
          </div>
          <Button type="submit" variant="primary" className="justify-self-start" disabled={!scope || change.isPending}>
            {change.isPending && <LoaderCircle className="animate-spin" />}
            Turn on
          </Button>
        </form>
      </Card>

      <section aria-labelledby={`${id}-active`} className="grid gap-3">
        <div className="flex items-center justify-between">
          <h2 id={`${id}-active`} className="text-lg font-semibold">
            Active switches
          </h2>
          <Button size="sm" variant="quiet" onClick={() => void list.refetch()} disabled={list.isFetching}>
            <RotateCw />
            Refresh
          </Button>
        </div>
        <Card>
          {list.isPending ? (
            <div className="grid gap-2 p-4">
              <Skeleton className="h-5 w-1/2" />
            </div>
          ) : list.error ? (
            <p className="p-4 text-sm text-danger">{list.error.message}</p>
          ) : list.data.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">Nothing is switched on. Everything runs normally.</p>
          ) : (
            <ul className="divide-y divide-border" aria-label="Active switches">
              {list.data.map((s: FailureSwitch) => (
                <li key={`${s.name}|${s.scope}|${s.target ?? ""}`} className="flex items-center gap-3 px-4 py-3">
                  <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{DRILL[s.name as FailureName]?.label ?? s.name}</p>
                    <p className="text-sm text-muted-foreground">
                      {scopeText(s.scope, me.data?.id)}
                      {s.target ? ` · ${s.target}` : ""}
                      {s.expiresAt ? ` · until ${new Date(s.expiresAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : ""}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => change.mutate({ name: s.name as FailureName, scope: s.scope, on: false, target: s.target ?? undefined })}
                    disabled={change.isPending}
                  >
                    Clear
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>
    </div>
  );
}
