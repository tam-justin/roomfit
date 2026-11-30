import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Frame, LoaderCircle, Plus, RotateCw, Trash2, Video } from "lucide-react";
import type { RoomStatus, ScanStep } from "@roomfit/schema";
import { Button } from "../../components/ui/button";
import { Badge } from "../../components/ui/badge";
import { Card } from "../../components/ui/card";
import { Skeleton } from "../../components/ui/skeleton";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { toast } from "../../components/ui/sonner";
import { api } from "../../data/api";
import type { RoomSummary } from "../../data/types";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { STEP_SHORT } from "./ScanProgress";

const STATUS: Record<RoomStatus, { label: string; tone: "neutral" | "primary" | "warning" | "danger" }> = {
  uploading: { label: "Waiting for video", tone: "neutral" },
  scanning: { label: "Scanning", tone: "primary" },
  ready: { label: "Ready", tone: "neutral" },
  needs_review: { label: "Needs review", tone: "warning" },
  failed: { label: "Scan failed", tone: "danger" },
};

const busy = (s: RoomStatus) => s === "scanning" || s === "uploading";

export function RoomsPage() {
  const rooms = useQuery({
    queryKey: ["rooms"],
    queryFn: api.listRooms,
    // Keep chips current while any scan runs.
    refetchInterval: (q) => (q.state.data?.rooms.some((r) => busy(r.status)) ? 5000 : false),
  });
  return (
    <RoomsView
      rooms={rooms.data?.rooms}
      loading={rooms.isPending}
      error={rooms.error ? rooms.error.message : null}
      onRetry={() => void rooms.refetch()}
    />
  );
}

/** Presentational dashboard: list, loading, empty and error states. */
export function RoomsView({
  rooms,
  loading,
  error,
  onRetry,
}: {
  rooms?: RoomSummary[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const count = rooms?.length ?? 0;
  return (
    <div className="grid gap-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="grid gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Your rooms</h1>
          <p className="text-base text-muted-foreground">
            Scan a room once, then plan it as often as you like.
          </p>
        </div>
        <Button asChild variant="primary">
          <Link to="/rooms/new">
            <Plus />
            Scan a room
          </Link>
        </Button>
      </div>

      {loading ? (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Loading rooms" aria-busy>
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <Card className="overflow-hidden">
                <Skeleton className="aspect-[4/3] rounded-none" />
                <div className="grid gap-2 p-4">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              </Card>
            </li>
          ))}
        </ul>
      ) : error ? (
        <Card className="grid justify-items-start gap-3 p-6" role="alert">
          <h2 className="text-lg font-semibold">Couldn't load your rooms</h2>
          <p className="text-base text-muted-foreground">{error}</p>
          <Button onClick={onRetry}>
            <RotateCw />
            Try again
          </Button>
        </Card>
      ) : count === 0 ? (
        <EmptyRooms />
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Rooms">
          {rooms!.map((r) => (
            <li key={r.id}>
              <RoomCard room={r} />
            </li>
          ))}
        </ul>
      )}

      {import.meta.env.DEV && import.meta.env.MODE !== "test" && <DevSamples />}
    </div>
  );
}

function EmptyRooms() {
  return (
    <Card className="grid justify-items-center gap-4 px-6 py-14 text-center">
      <span className="grid size-12 place-items-center rounded-full bg-primary-soft text-primary">
        <Video className="size-6" aria-hidden />
      </span>
      <div className="grid max-w-sm gap-1">
        <h2 className="text-lg font-semibold">Scan your first room</h2>
        <p className="text-base text-muted-foreground">
          Film a slow walk around the room on your phone. Roomfit measures the walls and furniture, then you can rearrange it.
        </p>
      </div>
      <Button asChild variant="primary">
        <Link to="/rooms/new">Upload a video</Link>
      </Button>
    </Card>
  );
}

/** While a room scans, its card asks for the current step. */
function useScanStep(room: RoomSummary): ScanStep | null {
  const q = useQuery({
    queryKey: ["room", room.id],
    queryFn: () => api.getRoom(room.id),
    enabled: room.status === "scanning",
    refetchInterval: 5000,
  });
  const step = q.data?.scan?.attempt?.step;
  return room.status === "scanning" && step ? (step as ScanStep) : null;
}

function Thumbnail({ room }: { room: RoomSummary }) {
  const [broken, setBroken] = useState(false);
  if (room.thumbnailUrl && !broken) {
    return <img src={room.thumbnailUrl} alt="" className="size-full object-contain" onError={() => setBroken(true)} loading="lazy" />;
  }
  return (
    <div className="grid size-full place-items-center text-muted-foreground">
      {busy(room.status) ? <LoaderCircle className="size-6 animate-spin" aria-hidden /> : <Frame className="size-6" aria-hidden />}
    </div>
  );
}

function RoomCard({ room }: { room: RoomSummary }) {
  const status = STATUS[room.status] ?? STATUS.ready;
  const step = useScanStep(room);
  const created = new Date(room.createdAt);
  const label = room.status === "scanning" && step ? `Scanning · ${STEP_SHORT[step]}` : status.label;
  return (
    <Card className="group relative overflow-hidden transition-colors hover:border-input" data-testid="room-card">
      <div className="aspect-[4/3] bg-[var(--plan-bg)] p-3">
        <Thumbnail room={room} />
      </div>
      <div className="flex items-start justify-between gap-3 p-4">
        <div className="min-w-0 flex-1 basis-24">
          <h2 className="truncate text-base font-semibold">
            <Link to={`/rooms/${room.id}`} className="after:absolute after:inset-0 focus-visible:outline-none group-has-[a:focus-visible]:underline">
              {room.name}
            </Link>
          </h2>
          <p className="text-sm text-muted-foreground">
            Added {Number.isNaN(created.getTime()) ? "recently" : created.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
            {room.shareEnabled && " · Shared"}
          </p>
        </div>
        {/* The badge may shrink (a long scan step on a phone): its text truncates rather than pushing the card wider. */}
        <div className="relative z-10 flex min-w-0 shrink items-center gap-1">
          {room.status !== "ready" && (
            <Badge tone={status.tone} data-testid="room-status" title={label} className="min-w-0 max-w-full">
              {busy(room.status) && <LoaderCircle className="size-3 shrink-0 animate-spin" aria-hidden />}
              <span className="truncate">{label}</span>
            </Badge>
          )}
          <DeleteRoomButton room={room} />
        </div>
      </div>
    </Card>
  );
}

function DeleteRoomButton({ room }: { room: RoomSummary }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => api.deleteRoom(room.id),
    onSuccess: () => {
      setOpen(false);
      toast.success(`Deleted ${room.name}`);
      qc.removeQueries({ queryKey: ["room", room.id] });
      void qc.invalidateQueries({ queryKey: ["rooms"] });
    },
    onError: (e) => toast.error("Couldn't delete the room", { description: e.message }),
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="quiet" size="icon-sm" aria-label={`Delete ${room.name}`} onClick={() => setOpen(true)}>
        <Trash2 />
      </Button>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {room.name}?</DialogTitle>
          <DialogDescription>This removes the floor plan, every saved layout and the uploaded video. It can't be undone.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button>Keep room</Button>
          </DialogClose>
          <Button variant="danger" onClick={() => del.mutate()} disabled={del.isPending}>
            {del.isPending && <LoaderCircle className="animate-spin" />}
            Delete room
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Dev-only links to the synthetic rooms, so the editor works without a backend. */
function DevSamples() {
  return (
    <section aria-labelledby="dev-samples" className="grid gap-3 rounded-lg border border-dashed border-border p-4">
      <div className="flex items-center gap-2">
        <h2 id="dev-samples" className="text-base font-semibold">
          Sample rooms
        </h2>
        <Badge tone="outline">Development only</Badge>
      </div>
      <ul className="flex flex-wrap gap-2">
        {SAMPLE_ROOMS.map((s, i) => (
          <li key={s.name}>
            <Button asChild size="sm">
              <Link to={`/dev/room/${i + 1}`}>{s.name}</Link>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
