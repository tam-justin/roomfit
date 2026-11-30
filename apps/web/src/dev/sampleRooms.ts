import type { Item, Room, Wall } from "@roomfit/schema";

/**
 * Two hand-written synthetic rooms for building the editor without a backend.
 * Dev-only: served at /dev/room/1, /2 and /3 when `import.meta.env.DEV`.
 *
 * Orientation reminder (see features/plan/coords.ts): an item's back is its
 * local −y side, so `angle` is chosen to point the back at the wall it stands
 * against: back to +y wall → π, back to +x wall → π/2, back to −x wall → 3π/2,
 * back to −y wall → 0.
 */

const PI = Math.PI;

function wall(id: string, a: [number, number], b: [number, number], height: number, extra: Partial<Wall> = {}): Wall {
  return { id, a, b, height, approximate: false, seen: true, open: false, origin: "scan", ...extra };
}

function item(p: Pick<Item, "id" | "type" | "name" | "center" | "angle" | "size"> & Partial<Item>): Item {
  return {
    size_source: "measured",
    back_wall_id: null,
    size_note: null,
    check: false,
    check_reason: null,
    origin: "scan",
    rules: [],
    ...p,
  };
}

/** 3.6 m × 3.2 m bedroom: bed against the window wall, desk on the east wall. */
const bedroom: Room = {
  schema_version: 1,
  units: "m",
  scale: { ceiling_m: 2.5 },
  walls: [
    wall("w1", [0, 0], [3.6, 0], 2.5),
    wall("w2", [3.6, 0], [3.6, 3.2], 2.5),
    wall("w3", [3.6, 3.2], [0, 3.2], 2.5),
    wall("w4", [0, 3.2], [0, 0], 2.5),
  ],
  doors: [
    { id: "d1", wall_id: "w1", center: [0.6, 0], width: 0.8, height: 2.03, base_z: 0, hinge: "left", swing: "in", origin: "scan" },
  ],
  windows: [
    { id: "win1", wall_id: "w3", kind: "window", center: [1.8, 3.2], width: 1.2, height: 1.2, base_z: 0.9, origin: "scan" },
    { id: "m1", wall_id: "w4", kind: "mirror", center: [0, 1.6], width: 0.6, height: 0.8, base_z: 1.0, origin: "scan" },
  ],
  items: [
    item({ id: "bed-1", type: "bed", name: "Bed", center: [1.8, 2.18], angle: PI, size: [1.4, 2.0, 0.55], back_wall_id: "w3" }),
    item({ id: "nightstand-1", type: "nightstand", name: "Nightstand", center: [0.82, 2.98], angle: PI, size: [0.45, 0.4, 0.55], back_wall_id: "w3", size_source: "standard" }),
    item({ id: "nightstand-2", type: "nightstand", name: "Nightstand", center: [2.78, 2.98], angle: PI, size: [0.45, 0.4, 0.55], back_wall_id: "w3", size_source: "standard" }),
    item({ id: "desk-1", type: "desk", name: "Desk", center: [3.3, 1.0], angle: PI / 2, size: [1.2, 0.6, 0.75], back_wall_id: "w2" }),
    item({ id: "chair-1", type: "chair", name: "Desk chair", center: [2.78, 1.0], angle: (3 * PI) / 2, size: [0.5, 0.5, 0.95], size_source: "inferred" }),
    item({ id: "dresser-1", type: "dresser", name: "Dresser", center: [0.24, 1.6], angle: (3 * PI) / 2, size: [0.9, 0.45, 0.8], back_wall_id: "w4" }),
  ],
  review: [],
};

/** L-shaped home office with rotated furniture, one approximate wall and one size to check. */
const office: Room = {
  schema_version: 1,
  units: "m",
  scale: { ceiling_m: 2.6 },
  walls: [
    wall("w1", [0, 0], [5, 0], 2.6),
    wall("w2", [5, 0], [5, 2.5], 2.6),
    wall("w3", [5, 2.5], [2.5, 2.5], 2.6),
    wall("w4", [2.5, 2.5], [2.5, 4.5], 2.6),
    wall("w5", [2.5, 4.5], [0, 4.5], 2.6, { approximate: true, seen: false }),
    wall("w6", [0, 4.5], [0, 0], 2.6),
  ],
  doors: [
    { id: "d1", wall_id: "w1", center: [4.2, 0], width: 0.9, height: 2.03, base_z: 0, hinge: "unknown", swing: "unknown", origin: "scan" },
  ],
  windows: [
    { id: "win1", wall_id: "w2", kind: "window", center: [5, 1.2], width: 1.4, height: 1.3, base_z: 0.85, origin: "scan" },
    { id: "win2", wall_id: "w6", kind: "window", center: [0, 2.3], width: 1.0, height: 1.2, base_z: 0.9, origin: "scan" },
  ],
  items: [
    item({ id: "desk-1", type: "desk", name: "Desk", center: [1.45, 1.15], angle: PI / 6, size: [1.4, 0.7, 0.75] }),
    item({ id: "chair-1", type: "chair", name: "Desk chair", center: [1.08, 1.8], angle: PI / 6 + PI, size: [0.55, 0.55, 1.0], size_source: "inferred" }),
    item({ id: "bookshelf-1", type: "bookshelf", name: "Bookshelf", center: [0.17, 3.5], angle: (3 * PI) / 2, size: [1.0, 0.32, 1.9], back_wall_id: "w6" }),
    item({ id: "sofa-1", type: "sofa", name: "Sofa", center: [3.6, 2.04], angle: PI, size: [2.0, 0.9, 0.85], back_wall_id: "w3" }),
    item({
      id: "tv_stand-1",
      type: "tv_stand",
      name: "TV stand",
      center: [2.75, 0.4],
      angle: 0,
      size: [1.4, 0.75, 0.5],
      back_wall_id: "w1",
      check: true,
      check_reason: "75 cm is deep for a TV stand. The scan may have merged it with something behind it.",
      size_note: "depth from merged point cluster",
    }),
    item({ id: "table-1", type: "table", name: "Side table", center: [1.25, 3.55], angle: PI / 4, size: [0.9, 0.6, 0.72] }),
    item({ id: "cabinet-1", type: "cabinet", name: "Cabinet", center: [2.27, 4.0], angle: PI / 2, size: [0.8, 0.45, 0.9], back_wall_id: "w4" }),
    item({ id: "other-1", type: "other", name: "Floor lamp", center: [4.78, 2.28], angle: 0, size: [0.4, 0.4, 1.6], size_source: "standard" }),
  ],
  review: [
    "The north wall of the reading nook was barely seen, so its length is approximate.",
    "The TV stand's depth looks wrong. Check its size before testing what fits.",
  ],
};

/** The bedroom as a scan whose east wall stopped short: a 45 cm gap for trying Fix walls. */
const gappedBedroom: Room = {
  ...bedroom,
  walls: bedroom.walls.map((w) => (w.id === "w2" ? { ...w, b: [3.6, 2.75] } : w)),
  review: ["The east wall wasn't fully seen, so the walls don't close in the north-east corner."],
};

export interface SampleRoom {
  name: string;
  room: Room;
}

export const SAMPLE_ROOMS: SampleRoom[] = [
  { name: "Sample bedroom", room: bedroom },
  { name: "Sample L-shaped office", room: office },
  { name: "Sample bedroom, walls not closed", room: gappedBedroom },
];
