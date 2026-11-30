import { useMemo } from "react";
import type { Room } from "@roomfit/schema";
import { itemCorners, roomBounds, wallOutline } from "../../lib/roomGeometry";
import { cn } from "../../lib/utils";

/** Static, non-interactive mini plan for room cards. Uses a viewBox in metres (y flipped). */
export function PlanThumbnail({ room, className }: { room: Room; className?: string }) {
  const { viewBox, floor, items } = useMemo(() => {
    const b = roomBounds({ walls: room.walls, items: [] });
    const pad = 0.4;
    const viewBox = `${b.minX - pad} ${-b.maxY - pad} ${b.maxX - b.minX + pad * 2} ${b.maxY - b.minY + pad * 2}`;
    const outline = wallOutline(room.walls);
    const floor = outline.map((p) => `${p[0]},${-p[1]}`).join(" ");
    const items = room.items.map((it) => itemCorners(it).map((p) => `${p[0]},${-p[1]}`).join(" "));
    return { viewBox, floor, items };
  }, [room]);
  return (
    <svg viewBox={viewBox} className={cn("block", className)} aria-hidden preserveAspectRatio="xMidYMid meet">
      <polygon points={floor} fill="var(--plan-floor)" />
      {items.map((pts, i) => (
        <polygon key={i} points={pts} fill="var(--plan-item)" stroke="var(--plan-item-stroke)" strokeWidth={0.025} />
      ))}
      {room.walls
        .filter((w) => !w.open)
        .map((w) => (
          <line
            key={w.id}
            x1={w.a[0]}
            y1={-w.a[1]}
            x2={w.b[0]}
            y2={-w.b[1]}
            stroke="var(--plan-wall)"
            strokeWidth={0.1}
            strokeLinecap="square"
            strokeDasharray={w.approximate ? "0.16 0.11" : undefined}
          />
        ))}
    </svg>
  );
}
