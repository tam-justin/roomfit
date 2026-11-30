import { useParams } from "react-router-dom";
import type { Room } from "@roomfit/schema";
import { RoomWorkspace } from "../features/workspace/RoomWorkspace";
import { CenteredPage } from "../features/rooms/RoomPage";
import { Card } from "../components/ui/card";
import { SAMPLE_ROOMS } from "./sampleRooms";

/**
 * DEV ONLY (registered only when import.meta.env.DEV): the workspace on a
 * synthetic room, so the editor can be built and tried without the API.
 * Saving keeps the layout in memory for this tab.
 */
const saved = new Map<number, Room>();

export default function DevRoomPage() {
  const raw = useParams().n ?? "";
  const n = Number(raw);
  const sample = SAMPLE_ROOMS[n - 1];
  if (!sample) {
    return (
      <CenteredPage>
        <Card className="p-6">
          <h1 className="text-lg font-semibold">No sample room {raw}</h1>
          <p className="text-base text-muted-foreground">Try /dev/room/1, /dev/room/2 or /dev/room/3.</p>
        </Card>
      </CenteredPage>
    );
  }
  return (
    <RoomWorkspace
      key={n}
      name={sample.name}
      tag="Dev sample, saved in this tab only"
      room={saved.get(n) ?? sample.room}
      compareRoom={sample.room}
      compareLabel="the original sample"
      backTo={{ href: "/", label: "All rooms" }}
      onSave={async (room) => {
        await new Promise((r) => setTimeout(r, 250));
        saved.set(n, room);
      }}
      chatUnavailableReason="The assistant needs the API. It isn't available on sample rooms."
    />
  );
}
