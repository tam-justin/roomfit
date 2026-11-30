import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, LoaderCircle, RotateCw } from "lucide-react";
import type { Room } from "@roomfit/schema";
import { api, ApiRequestError, newKey } from "../../data/api";
import type { RoomDetail } from "../../data/types";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import { Skeleton } from "../../components/ui/skeleton";
import { ConnectedWorkspace } from "./ConnectedWorkspace";
import { ScanProgress } from "./ScanProgress";

const scanning = (d: RoomDetail | undefined) => d?.room.status === "scanning" || d?.room.status === "uploading";

/** /rooms/:id: progress while scanning, the workspace once the plan exists. */
export function RoomPage() {
  const { id = "" } = useParams();
  const q = useQuery({
    queryKey: ["room", id],
    queryFn: () => api.getRoom(id),
    // Poll every 5 s while the scan runs (plan: Rooms and upload).
    refetchInterval: (query) => (scanning(query.state.data) ? 5000 : false),
  });
  if (q.isPending) return <WorkspaceSkeleton />;
  if (q.error) return <RoomError error={q.error} onRetry={() => void q.refetch()} />;
  return <RoomPageView detail={q.data} />;
}

export function RoomPageView({ detail }: { detail: RoomDetail }) {
  const { status } = detail.room;
  if ((status === "ready" || status === "needs_review") && detail.layout && detail.version !== null) {
    // Keyed by room only: saves bump the version inside without remounting the editor (keeps local undo).
    return <ConnectedWorkspace key={detail.room.id} detail={detail as RoomDetail & { layout: Room; version: number }} />;
  }
  return <ScanStatus detail={detail} />;
}

function ScanStatus({ detail }: { detail: RoomDetail }) {
  const qc = useQueryClient();
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const { room, scan, upload } = detail;
  const attempt = scan?.attempt ?? null;
  const failed = room.status === "failed";
  const uploading = room.status === "uploading";
  const failedStep = attempt?.error?.step ?? attempt?.step ?? null;

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      // A fresh key: each retry is a new attempt.
      await api.startScan(room.id, newKey());
      await qc.invalidateQueries({ queryKey: ["room", room.id] });
      void qc.invalidateQueries({ queryKey: ["rooms"] });
    } catch (e) {
      setRetryError(e instanceof ApiRequestError ? e.message : "Couldn't start the scan again. Try again in a moment.");
    } finally {
      setRetrying(false);
    }
  };

  return (
    <CenteredPage>
      <Card className="grid gap-6 p-6 sm:p-8">
        <div className="grid gap-1">
          <h1 className="text-xl font-semibold">{room.name}</h1>
          {failed ? (
            <p className="text-base text-danger" role="alert">
              {scan?.failure ?? "The scan stopped before it finished."}
            </p>
          ) : uploading ? (
            <p className="text-base text-muted-foreground">
              {upload?.state === "expired"
                ? "This upload expired before a scan started. Delete this room and upload the video again."
                : "Waiting for the video. Keep the upload page open until it finishes."}
            </p>
          ) : (
            <p className="text-base text-muted-foreground">
              Scans take about 8 minutes. You can close this page; the scan keeps going and the room appears in your list when it's ready.
            </p>
          )}
        </div>
        <ScanProgress step={failed ? failedStep : (attempt?.step ?? null)} uploading={uploading} failed={failed} />
        {retryError && (
          <p className="text-sm text-danger" role="alert">
            {retryError}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {failed && scan?.canRetry && (
            <Button variant="primary" onClick={() => void retry()} disabled={retrying}>
              {retrying ? <LoaderCircle className="animate-spin" /> : <RotateCw />}
              Retry scan
            </Button>
          )}
          <Button asChild variant="secondary">
            <Link to="/">
              <ArrowLeft />
              Back to rooms
            </Link>
          </Button>
        </div>
        {failed && attempt?.mode === "rerun" && scan?.canRetry && (
          <p className="text-xs text-muted-foreground">A retry runs the scan again from your video and counts toward today's scans.</p>
        )}
      </Card>
    </CenteredPage>
  );
}

function RoomError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const notFound = error instanceof ApiRequestError && error.status === 404;
  return (
    <CenteredPage>
      <Card className="grid justify-items-start gap-3 p-6">
        <h1 className="text-lg font-semibold">{notFound ? "This room doesn't exist" : "Couldn't open this room"}</h1>
        <p className="text-base text-muted-foreground">{notFound ? "It may have been deleted." : error.message}</p>
        <div className="flex gap-2">
          {!notFound && (
            <Button onClick={onRetry}>
              <RotateCw />
              Try again
            </Button>
          )}
          <Button asChild variant={notFound ? "primary" : "quiet"}>
            <Link to="/">Back to rooms</Link>
          </Button>
        </div>
      </Card>
    </CenteredPage>
  );
}

export function CenteredPage({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto grid min-h-dvh max-w-lg content-center px-4 py-10">{children}</div>;
}

/** Loading layout that matches the workspace so nothing jumps when it arrives. */
export function WorkspaceSkeleton() {
  return (
    <div className="flex h-dvh flex-col" role="status" aria-label="Loading room">
      <div className="flex h-14 items-center gap-3 border-b border-border bg-surface px-3">
        <Skeleton className="size-9" />
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mx-auto h-8 w-36" />
        <Skeleton className="h-8 w-24" />
      </div>
      <div className="flex flex-1">
        <div className="w-14 border-r border-border bg-surface" />
        <div className="grid flex-1 place-items-center bg-[var(--plan-bg)]">
          <Skeleton className="h-2/3 w-2/3 max-w-2xl" />
        </div>
        <div className="hidden w-80 gap-3 border-l border-border bg-surface p-4 md:grid md:content-start">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
        </div>
      </div>
    </div>
  );
}
