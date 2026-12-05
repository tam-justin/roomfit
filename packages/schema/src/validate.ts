import { distToSegment, largestWallGap, pointInPolygon, wallOutline } from "./geom.js";
import { Room, type Item, type ItemType, type RoomStatus } from "./room.js";

/**
 * Validation splits unusable input (rejected) from measurements that need a look (flagged).
 * Rejecting happens in convert.ts (scan results) and validateRoomPayload (editor saves).
 * Flagging never changes a measurement: it only sets item.check / check_reason and room.review.
 */

/** A wall shorter than this does not count towards the 3 usable walls a room needs. */
export const MIN_WALL_LENGTH = 0.2;
/** Endpoint gap above which the outline counts as open. */
export const WALL_GAP_TOLERANCE = 0.15;
/** Below this, a side of a floor-standing piece of large furniture is implausible. */
export const MIN_FURNITURE_SIDE = 0.15;
/** No household item side should exceed this. */
export const MAX_ITEM_SIDE = 4;
/** How far outside the outline an item's center may sit before it counts as outside (edge noise). */
const OUTSIDE_TOLERANCE = 0.05;

/** Display noun for each type, used for names and check messages. */
export const TYPE_NAMES: Record<ItemType, string> = {
  bed: "bed",
  headboard: "headboard",
  sofa: "sofa",
  desk: "desk",
  chair: "chair",
  dresser: "dresser",
  nightstand: "nightstand",
  bookshelf: "bookshelf",
  wardrobe: "wardrobe",
  tv_stand: "TV stand",
  table: "table",
  cabinet: "cabinet",
  other: "item",
};

const THIN_CHECK_TYPES = new Set<ItemType>(["dresser", "wardrobe", "bookshelf", "bed", "sofa", "desk"]);

/** Smallest plausible short-side / long-side ratio of the footprint, per type. */
const MIN_FOOTPRINT_RATIO: Partial<Record<ItemType, number>> = {
  bed: 0.3,
  sofa: 0.2,
  desk: 0.2,
  chair: 0.4,
  dresser: 0.15,
  nightstand: 0.35,
  wardrobe: 0.15,
  bookshelf: 0.1,
  tv_stand: 0.1,
  table: 0.2,
  cabinet: 0.15,
};

/**
 * Plausible [min, max] per dimension (width, depth, height) for types with a known shape. A headboard is long and
 * low-ish and may be a thin panel, so it skips the thin-side and footprint-ratio checks and uses this instead.
 */
const SIZE_RANGES: Partial<Record<ItemType, [[number, number], [number, number], [number, number]]>> = {
  headboard: [
    [0.6, 3],
    [0.03, 0.6],
    [0.3, 1.6],
  ],
};

const fmt = (m: number) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(2)} m`);
const withArticle = (noun: string) => (/^[aeiou]/i.test(noun) ? `an ${noun}` : `a ${noun}`);

/** Plain reason an item's size looks wrong, or null. Sizes are [width, depth, height]. */
export function sizeProblem(item: Pick<Item, "type" | "size">): string | null {
  const noun = withArticle(TYPE_NAMES[item.type]);
  const dims: [string, number, string, string][] = [
    ["Width", item.size[0], "too narrow", "too long"],
    ["Depth", item.size[1], "too shallow", "too deep"],
    ["Height", item.size[2], "too low", "too tall"],
  ];
  const ranges = SIZE_RANGES[item.type];
  if (ranges) {
    const i = dims.findIndex((d, k) => d[1] < ranges[k]![0] || d[1] > ranges[k]![1]);
    if (i < 0) return null;
    const [label, v, low, high] = dims[i]!;
    return `${label} ${fmt(v)} looks ${v < ranges[i]![0] ? low : high} for ${noun} — check this size`;
  }
  if (THIN_CHECK_TYPES.has(item.type)) {
    const thin = dims.filter((d) => d[1] < MIN_FURNITURE_SIDE).sort((p, q) => p[1] - q[1])[0];
    if (thin) return `${thin[0]} ${fmt(thin[1])} looks ${thin[2]} for ${noun} — check this size`;
  }
  const big = dims.filter((d) => d[1] > MAX_ITEM_SIDE).sort((p, q) => q[1] - p[1])[0];
  if (big) return `${big[0]} ${fmt(big[1])} looks ${big[3]} for ${noun} — check this size`;
  const minRatio = MIN_FOOTPRINT_RATIO[item.type];
  const [w, d] = item.size;
  if (minRatio !== undefined && Math.min(w, d) / Math.max(w, d) < minRatio) {
    return `${fmt(w)} × ${fmt(d)} is an odd shape for ${noun} — check this size`;
  }
  return null;
}

/**
 * Why a scanned item's size is only approximate, from what the scan itself measured: its top was cut off in the
 * video, or its measured shape fails the size check (e.g. a 3 in deep wardrobe or a sliver of a sofa). Empty for
 * items the user sized or added. Room scale is never a reason (see `scaleStatus` in @roomfit/geometry).
 */
export function approximateReasons(item: Item): string[] {
  if (item.origin !== "scan" || item.size_source === "user" || item.size_source === "product") return [];
  const out: string[] = [];
  if (item.height_lower_bound) out.push("Its top was cut off in the video, so it may be taller");
  if (item.check && sizeProblem(item)) out.push("Its measured shape looks off");
  return out;
}

export interface CheckedRoom {
  room: Room;
  status: Extract<RoomStatus, "ready" | "needs_review">;
  warnings: string[];
}

export function roomStatus(room: Pick<Room, "review" | "items">): "ready" | "needs_review" {
  return room.review.length === 0 && !room.items.some((i) => i.check) ? "ready" : "needs_review";
}

/**
 * Flags suspicious sizes, items outside the walls, an open outline and missing doors.
 * Returns a new room; `review` is rebuilt from the geometry plus `extraReasons`
 * (e.g. "Furniture wasn't double-checked by AI"). Items sized by the user skip the size check.
 */
export function checkRoom(room: Room, extraReasons: string[] = []): CheckedRoom {
  const warnings: string[] = [];
  const review: string[] = [];

  const gap = largestWallGap(room.walls);
  if (gap > WALL_GAP_TOLERANCE) {
    review.push(`Walls don't close — there's a gap of ${Number.isFinite(gap) ? fmt(gap) : "unknown size"} in the outline; check the walls`);
  }
  if (room.doors.length === 0) review.push("No door was found — add the door so walkway checks work");
  for (const r of extraReasons) if (!review.includes(r)) review.push(r);

  const outline = wallOutline(room.walls);
  const items = room.items.map((item) => {
    const reasons: string[] = [];
    const size = item.size_source === "user" || item.size_source === "product" ? null : sizeProblem(item);
    if (size) reasons.push(size);
    if (
      outline.length >= 3 &&
      !pointInPolygon(item.center, outline) &&
      Math.min(...room.walls.map((w) => distToSegment(item.center, w))) > OUTSIDE_TOLERANCE
    ) {
      reasons.push("It sits outside the room — check where it is");
    }
    if (reasons.length) warnings.push(`${item.id} ${item.name}: ${reasons.join("; ")}`);
    return { ...item, check: reasons.length > 0, check_reason: reasons.length ? reasons.join("; ").slice(0, 200) : null };
  });

  const out: Room = { ...room, items, review: review.map((r) => r.slice(0, 300)).slice(0, 50) };
  return { room: out, status: roomStatus(out), warnings };
}

export type PayloadErrorCode = "invalid_json" | "invalid_schema" | "duplicate_id" | "bad_reference" | "too_few_walls" | "bad_scale_correction";

export interface PayloadError {
  code: PayloadErrorCode;
  /** Dotted path into the payload, e.g. "doors.0.wall_id". */
  path: string;
  message: string;
}

export type PayloadResult = { ok: true; room: Room } | { ok: false; errors: PayloadError[] };

/**
 * API boundary check for a Room JSON save from the editor: shape and limits (zod, which also
 * enforces finite coordinates and positive sizes), unique IDs, valid wall references and
 * at least 3 usable walls.
 */
export function validateRoomPayload(input: unknown): PayloadResult {
  let data = input;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return { ok: false, errors: [{ code: "invalid_json", path: "", message: "Payload is not valid JSON" }] };
    }
  }
  const parsed = Room.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({ code: "invalid_schema", path: i.path.join("."), message: i.message })),
    };
  }
  const room = parsed.data;
  const errors: PayloadError[] = [];

  const seen = new Map<string, string>();
  const lists = [
    ["walls", room.walls],
    ["doors", room.doors],
    ["windows", room.windows],
    ["items", room.items],
  ] as const;
  for (const [name, arr] of lists) {
    arr.forEach((x, i) => {
      const path = `${name}.${i}.id`;
      const prev = seen.get(x.id);
      if (prev) errors.push({ code: "duplicate_id", path, message: `ID "${x.id}" is also used at ${prev}` });
      else seen.set(x.id, path);
    });
  }

  const wallIds = new Set(room.walls.map((w) => w.id));
  const ref = (id: string | null, path: string) => {
    if (id !== null && !wallIds.has(id)) errors.push({ code: "bad_reference", path, message: `No wall with ID "${id}"` });
  };
  room.doors.forEach((d, i) => ref(d.wall_id, `doors.${i}.wall_id`));
  room.windows.forEach((w, i) => ref(w.wall_id, `windows.${i}.wall_id`));
  room.items.forEach((it, i) => ref(it.back_wall_id, `items.${i}.back_wall_id`));

  const sc = room.scale_correction;
  if (sc) {
    const r = sc.reference;
    if (r.id === null) {
      errors.push({ code: "bad_scale_correction", path: "scale_correction.reference.id", message: "A wall or door reference needs an id" });
    }
    // The factor must be the typed length over the scanned one (zod already bounds it to 0.5–2.0).
    const typedM = r.typed_unit === "in" ? r.typed_value * 0.0254 : r.typed_value / 100;
    if (Math.abs(typedM / r.scanned_m - sc.factor) > 1e-6 * sc.factor) {
      errors.push({ code: "bad_scale_correction", path: "scale_correction.factor", message: "The factor doesn't match the typed and scanned lengths" });
    }
  }

  const usable = room.walls.filter((w) => Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) >= MIN_WALL_LENGTH).length;
  if (usable < 3) errors.push({ code: "too_few_walls", path: "walls", message: `Only ${usable} usable walls; a room needs at least 3` });

  return errors.length ? { ok: false, errors } : { ok: true, room };
}
