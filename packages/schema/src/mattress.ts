import type { Item } from "./room.js";

/**
 * Standard US mattress footprints, in metres: `width` across the bed (the item's size[0]) and `length` head to foot
 * (size[1]). Twin, full, queen and king are exactly the scan pipeline's BED_SIZES (scan/pipeline/gemini_review.py),
 * so a bed the scan sized as a standard mattress shows as that size.
 */
export const MATTRESS_SIZES = [
  { id: "twin", label: "Twin", note: "twin", width: 0.99, length: 1.91 },
  { id: "twin_xl", label: "Twin XL", note: "twin XL", width: 0.97, length: 2.03 },
  { id: "full", label: "Full", note: "full", width: 1.37, length: 1.91 },
  { id: "queen", label: "Queen", note: "queen", width: 1.52, length: 2.03 },
  { id: "king", label: "King", note: "king", width: 1.93, length: 2.03 },
  { id: "cal_king", label: "Cal King", note: "California king", width: 1.83, length: 2.13 },
] as const;

export type MattressSize = (typeof MATTRESS_SIZES)[number];
export type MattressId = MattressSize["id"];

/** How far a bed's width and length may be from a mattress size and still count as that size. */
export const MATTRESS_TOLERANCE = 0.03;

/** The standard mattress size this bed footprint matches (both sides within ±3 cm), or null ("Custom"). */
export function matchMattress(size: readonly number[]): MattressSize | null {
  const [w = 0, d = 0] = size;
  return MATTRESS_SIZES.find((m) => Math.abs(w - m.width) <= MATTRESS_TOLERANCE + 1e-9 && Math.abs(d - m.length) <= MATTRESS_TOLERANCE + 1e-9) ?? null;
}

/**
 * The bed resized to a standard mattress, keeping its height and its head end where it is: the back edge (local −y,
 * against the headboard or wall) stays put and the foot moves. Marked as a standard size with a "standard <size>
 * mattress" note, so it no longer needs a size check.
 */
export function bedWithMattress(item: Item, id: MattressId): Item {
  const m = MATTRESS_SIZES.find((x) => x.id === id)!;
  // Front (local +y) is (−sin θ, cos θ); the back edge's middle is centre − front · depth/2.
  const front = [-Math.sin(item.angle), Math.cos(item.angle)] as const;
  const shift = (m.length - item.size[1]) / 2;
  return {
    ...item,
    center: [item.center[0] + front[0] * shift, item.center[1] + front[1] * shift],
    size: [m.width, m.length, item.size[2]],
    size_source: "standard",
    size_note: `standard ${m.note} mattress`,
    check: false,
    check_reason: null,
  };
}
