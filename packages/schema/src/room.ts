import { z } from "zod";

/**
 * Room JSON, schema_version 1. The editable payload for one room.
 * All geometry is in metres in the scan's own floor coordinates (x, y on the floor, Z up).
 * Angles are radians, counter-clockwise from +x.
 */

const finite = z.number().finite();
const positive = finite.positive();
export const Vec2 = z.tuple([finite, finite]);
export type Vec2 = z.infer<typeof Vec2>;

export const Origin = z.enum(["scan", "user", "chat"]);
export type Origin = z.infer<typeof Origin>;

export const Wall = z.object({
  id: z.string().min(1).max(40),
  a: Vec2,
  b: Vec2,
  height: positive,
  /** Barely seen or blurry wall: draw dashed, label "about". */
  approximate: z.boolean(),
  seen: z.boolean(),
  /** An opening into another space: drawn as a gap, treated as passable, still part of the boundary. */
  open: z.boolean(),
  origin: Origin,
  /**
   * Fix walls: the length the user typed for this wall (metres). Cleared when the wall's length changes any other way.
   * Lets "Correct the size" offer the wall as its reference (see @roomfit/geometry scale).
   */
  typed_length_m: positive.optional(),
  /** When `typed_length_m` was typed (ISO time), so the most recently typed wall can be preselected. */
  typed_at: z.string().max(40).optional(),
  /** The wall's scanned length before it was first typed, when known: the factor's denominator for this wall. */
  scanned_length_m: positive.optional(),
});
export type Wall = z.infer<typeof Wall>;

export const Hinge = z.enum(["left", "right", "unknown"]);
export const Swing = z.enum(["in", "out", "unknown"]);

export const Door = z.object({
  id: z.string().min(1).max(40),
  wall_id: z.string().nullable(),
  center: Vec2,
  width: positive,
  height: positive,
  base_z: finite,
  hinge: Hinge,
  swing: Swing,
  /** A doorway with no door leaf (the scan's "opening" verdict): no swing to keep clear, no leaf drawn. */
  open: z.boolean().optional(),
  /**
   * Whether width, height and base_z are still the scan's (a hinge, swing or move edit keeps this; a resize sets
   * false). Absent: origin "scan" means scanned. "Correct the size" scales and offers only scanned sizes.
   */
  size_from_scan: z.boolean().optional(),
  origin: Origin,
});
export type Door = z.infer<typeof Door>;

export const WindowKind = z.enum(["window", "mirror"]);

export const Window = z.object({
  id: z.string().min(1).max(40),
  wall_id: z.string().nullable(),
  kind: WindowKind,
  center: Vec2,
  width: positive,
  height: positive,
  base_z: finite,
  /**
   * Whether width, height and base_z are still the scan's (a hinge, swing or move edit keeps this; a resize sets
   * false). Absent: origin "scan" means scanned. "Correct the size" scales and offers only scanned sizes.
   */
  size_from_scan: z.boolean().optional(),
  origin: Origin,
});
export type Window = z.infer<typeof Window>;

export const SizeSource = z.enum(["measured", "standard", "inferred", "user", "product"]);
export type SizeSource = z.infer<typeof SizeSource>;

export const ITEM_TYPES = [
  "bed",
  "headboard",
  "sofa",
  "desk",
  "chair",
  "dresser",
  "nightstand",
  "bookshelf",
  "wardrobe",
  "tv_stand",
  "table",
  "cabinet",
  "other",
] as const;
export const ItemType = z.enum(ITEM_TYPES);
export type ItemType = z.infer<typeof ItemType>;

export const Item = z.object({
  id: z.string().min(1).max(40),
  type: ItemType,
  /** Display name, e.g. "Bed" or "Tall dresser". */
  name: z.string().min(1).max(60),
  center: Vec2,
  angle: finite,
  /** [width, depth, height] in metres. Width runs along the item's local x axis. */
  size: z.tuple([positive, positive, positive]),
  size_source: SizeSource,
  back_wall_id: z.string().nullable(),
  /** Original free-text size provenance from the scan, kept for review. */
  size_note: z.string().max(200).nullable(),
  /** True when the size looks wrong and the user should confirm it ("check this size"). */
  check: z.boolean(),
  check_reason: z.string().max(200).nullable(),
  /**
   * True when the scan saw the item's top cut off in most frames, so its height is a lower bound (scan box
   * `top_cut_off`). Absent on items added by hand and on rooms converted before Nov 28, 2026.
   */
  height_lower_bound: z.boolean().optional(),
  origin: Origin,
  rules: z.array(z.string().max(300)).max(40),
});
export type Item = z.infer<typeof Item>;

/**
 * How a room's sizes were set: "from_video" (the scan's own size, usually within about 10%) or
 * "user_corrected" (rescaled by one typed measurement, `scale_correction`). Derived, never stored: see
 * `scaleStatus` in @roomfit/geometry.
 */
export type ScaleStatus = "from_video" | "user_corrected";

export const MAX_ITEMS = 60;
export const MAX_WALLS = 200;
export const MAX_DISMISSED = 200;

/**
 * A live warning the user chose to hide. `key` names the warning (check, item and the other item, door or
 * window); `fingerprint` hashes the involved pieces' positions and sizes when it was dismissed, so the
 * warning comes back once any of them moves, turns or changes size (see @roomfit/geometry dismissals).
 */
export const Dismissal = z.object({
  key: z.string().min(1).max(200),
  fingerprint: z.string().min(1).max(64),
  at: z.string().max(40).optional(),
});
export type Dismissal = z.infer<typeof Dismissal>;

/** Hard sanity range for a size-correction factor; the editor also warns outside 0.85–1.15. */
export const SCALE_FACTOR_MIN = 0.5;
export const SCALE_FACTOR_MAX = 2;

const maxKeys = (n: number) => (o: Record<string, unknown>) => Object.keys(o).length <= n;

/**
 * "Correct the size": every scanned length was multiplied by `factor` = typed / scanned length of one reference
 * (a wall or a door's width; never the ceiling height, which scans get wrong by much more than floor lengths).
 * `originals` keeps the values from before, keyed by id, so the correction can be reset and a second reference
 * never compounds (see @roomfit/geometry scale).
 */
export const ScaleCorrection = z.object({
  factor: positive.min(SCALE_FACTOR_MIN).max(SCALE_FACTOR_MAX),
  reference: z.object({
    type: z.enum(["wall", "door"]),
    /** Wall or door id; nullable only so a missing id gets a clear `bad_scale_correction` error. */
    id: z.string().min(1).max(40).nullable(),
    typed_value: positive,
    typed_unit: z.enum(["in", "cm"]),
    scanned_m: positive,
  }),
  originals: z.object({
    ceiling_m: positive,
    walls: z.record(z.string().max(40), z.object({ a: Vec2, b: Vec2, height: positive })).refine(maxKeys(MAX_WALLS), "Too many walls"),
    /** width, height and base_z only for openings whose size was scaled (scanned ones). */
    doors: z
      .record(z.string().max(40), z.object({ center: Vec2, width: positive.optional(), height: positive.optional(), base_z: finite.optional() }))
      .refine(maxKeys(50), "Too many doors"),
    windows: z
      .record(z.string().max(40), z.object({ center: Vec2, width: positive.optional(), height: positive.optional(), base_z: finite.optional() }))
      .refine(maxKeys(50), "Too many windows"),
    /** `size` only for items whose size was scaled (not user-fixed or standard sizes). */
    items: z
      .record(z.string().max(40), z.object({ center: Vec2, size: z.tuple([positive, positive, positive]).optional() }))
      .refine(maxKeys(MAX_ITEMS), "Too many items"),
  }),
  at: z.string().max(40),
});
export type ScaleCorrection = z.infer<typeof ScaleCorrection>;
export type ScaleReferenceType = ScaleCorrection["reference"]["type"];

export const Room = z.object({
  schema_version: z.literal(1),
  units: z.literal("m"),
  /** Rooms saved before Nov 28, 2026 also carry a `label`; parsing drops it. */
  scale: z.object({ ceiling_m: positive }),
  walls: z.array(Wall).max(MAX_WALLS),
  doors: z.array(Door).max(50),
  windows: z.array(Window).max(50),
  items: z.array(Item).max(MAX_ITEMS),
  /** Plain reasons the room needs a look, e.g. "Walls don't close". */
  review: z.array(z.string().max(300)).max(50),
  /** Dismissed live warnings. Optional: rooms saved before dismissals existed have none. */
  dismissed: z.array(Dismissal).max(MAX_DISMISSED).optional(),
  /** Optional typed-measurement size correction; absent on rooms that never used it. */
  scale_correction: ScaleCorrection.optional(),
});
export type Room = z.infer<typeof Room>;

export type RoomStatus = "uploading" | "scanning" | "ready" | "needs_review" | "failed";

export const SCAN_STEPS = ["frames", "3d", "walls", "furniture", "review", "cleanup", "done"] as const;
export type ScanStep = (typeof SCAN_STEPS)[number];

/** Uniform API error body. */
export interface ApiError {
  error: { code: string; message: string; retryable: boolean };
}
