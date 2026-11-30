import { useMemo } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Link2Off, RotateCw } from "lucide-react";
import type { Room } from "@roomfit/schema";
import { api, ApiRequestError } from "../../data/api";
import type { SharedRoom } from "../../data/types";
import { Card } from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { RoomWorkspace } from "../workspace/RoomWorkspace";
import { CenteredPage, WorkspaceSkeleton } from "./RoomPage";

/** The share view carries geometry only; fill the rest of Room JSON so the viewer can draw it. */
export function sharedToRoom(s: SharedRoom["room"]): Room {
  // The share API trims items to id/type/name/center/angle/size; fill the editor-only fields with neutral values.
  const items = s.items.map((it) => ({
    size_source: "measured" as const,
    back_wall_id: null,
    size_note: null,
    check: false,
    check_reason: null,
    origin: "scan" as const,
    rules: [],
    ...it,
  }));
  return { schema_version: 1, units: "m", review: [], ...s, items };
}

/** /s/:code: read-only room behind a share link. No sign-in needed. */
export function SharedPage() {
  const { code = "" } = useParams();
  const q = useQuery({
    queryKey: ["shared", code],
    queryFn: () => api.getShared(code),
    retry: (n, e) => n < 2 && !(e instanceof ApiRequestError && e.status === 404),
  });
  const room = useMemo(() => (q.data ? sharedToRoom(q.data.room) : null), [q.data]);
  if (q.isPending) return <WorkspaceSkeleton />;
  if (q.error || !room) {
    const gone = q.error instanceof ApiRequestError && q.error.status === 404;
    return (
      <CenteredPage>
        <Card className="grid justify-items-start gap-3 p-6">
          {gone && (
            <span className="grid size-10 place-items-center rounded-full bg-surface-2 text-muted-foreground">
              <Link2Off className="size-5" aria-hidden />
            </span>
          )}
          <h1 className="text-lg font-semibold">{gone ? "This link was turned off" : "Couldn't open this room"}</h1>
          <p className="text-base text-muted-foreground">
            {gone ? "The owner stopped sharing this room, or the link is wrong. Ask them for a new link." : q.error?.message}
          </p>
          <div className="flex gap-2">
            {!gone && (
              <Button onClick={() => void q.refetch()}>
                <RotateCw />
                Try again
              </Button>
            )}
            <Button asChild variant="secondary">
              <Link to="/">Go to Roomfit</Link>
            </Button>
          </div>
        </Card>
      </CenteredPage>
    );
  }
  return <RoomWorkspace name={q.data.name} room={room} readOnly tag="Shared, view only" />;
}
