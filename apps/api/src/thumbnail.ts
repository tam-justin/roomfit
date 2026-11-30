import type { Room } from "@roomfit/schema";
import { footprint, footprintCorners } from "@roomfit/geometry";
import type { Deps } from "./deps.js";
import { thumbnailKey } from "./keys.js";

/** A small SVG floor plan (walls, doors, windows, furniture) for the rooms dashboard. Pure; y is flipped. */
export function renderThumbnail(room: Room, size = 240): string {
  const pts: [number, number][] = [...room.walls.flatMap((w) => [w.a, w.b]), ...room.items.flatMap((i) => footprintCorners(footprint(i)))];
  if (!pts.length) pts.push([0, 0], [1, 1]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const pad = 10;
  const s = (size - 2 * pad) / Math.max(maxX - minX, maxY - minY, 0.5);
  const w = Math.round((maxX - minX) * s + 2 * pad);
  const h = Math.round((maxY - minY) * s + 2 * pad);
  const X = (x: number) => (pad + (x - minX) * s).toFixed(1);
  const Y = (y: number) => (pad + (maxY - y) * s).toFixed(1);
  const parts: string[] = [];
  for (const it of room.items) {
    const c = footprintCorners(footprint(it));
    parts.push(`<polygon points="${c.map((p) => `${X(p[0])},${Y(p[1])}`).join(" ")}" fill="${it.check ? "#fde68a" : "#c7d2fe"}" stroke="#6366f1" stroke-width="1"/>`);
  }
  for (const wall of room.walls) {
    parts.push(
      `<line x1="${X(wall.a[0])}" y1="${Y(wall.a[1])}" x2="${X(wall.b[0])}" y2="${Y(wall.b[1])}" stroke="#1f2937" stroke-width="3" stroke-linecap="round"${wall.open ? ' stroke-dasharray="2 4" opacity="0.5"' : wall.approximate ? ' stroke-dasharray="6 3"' : ""}/>`,
    );
  }
  for (const d of room.doors) parts.push(`<circle cx="${X(d.center[0])}" cy="${Y(d.center[1])}" r="${Math.max(2, (d.width * s) / 2).toFixed(1)}" fill="#f59e0b" opacity="0.6"/>`);
  for (const win of room.windows) parts.push(`<circle cx="${X(win.center[0])}" cy="${Y(win.center[1])}" r="3" fill="#38bdf8"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#f8fafc"/>${parts.join("")}</svg>`;
}

/**
 * Writes a committed version's thumbnail under its own key, then points the room at it (only forward). Idempotent.
 * Best effort: a failed write never fails the save, and the room keeps showing its previous, existing picture.
 */
export async function storeThumbnail(deps: Pick<Deps, "storage" | "log" | "repo">, roomId: string, version: number, room: Room): Promise<void> {
  try {
    const key = thumbnailKey(roomId, version);
    await deps.storage.put(key, renderThumbnail(room), "image/svg+xml");
    await deps.repo.setThumbnail({ roomId, version, key });
  } catch (e) {
    deps.log.warn("thumbnail write failed", { roomId, error: e });
  }
}
