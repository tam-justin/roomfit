import { ITEM_TYPES, type Item, type ItemType, type SizeSource, type Vec2 } from "@roomfit/schema";

/** Display name and a common real-world size ([w, d, h] metres) per item type. */
export const ITEM_CATALOG: Record<ItemType, { label: string; size: [number, number, number] }> = {
  bed: { label: "Bed", size: [1.4, 2.0, 0.55] },
  headboard: { label: "Headboard", size: [1.6, 0.1, 1.1] },
  sofa: { label: "Sofa", size: [2.0, 0.9, 0.85] },
  desk: { label: "Desk", size: [1.2, 0.6, 0.75] },
  chair: { label: "Chair", size: [0.5, 0.5, 0.9] },
  dresser: { label: "Dresser", size: [0.9, 0.45, 0.8] },
  nightstand: { label: "Nightstand", size: [0.45, 0.4, 0.55] },
  bookshelf: { label: "Bookshelf", size: [0.8, 0.3, 1.8] },
  wardrobe: { label: "Wardrobe", size: [1.0, 0.6, 2.0] },
  tv_stand: { label: "TV stand", size: [1.4, 0.4, 0.5] },
  table: { label: "Table", size: [1.2, 0.8, 0.75] },
  cabinet: { label: "Cabinet", size: [0.8, 0.45, 0.9] },
  other: { label: "Other", size: [0.6, 0.6, 0.6] },
};

export const ITEM_TYPE_OPTIONS = ITEM_TYPES.map((t) => ({ value: t, label: ITEM_CATALOG[t].label }));

export const SIZE_SOURCE_LABEL: Record<SizeSource, string> = {
  measured: "Measured by scan",
  standard: "Standard size",
  inferred: "Estimated",
  user: "Set by you",
  product: "From the product page",
};

/** Smallest id of the form `${prefix}-${n}` not already in use. Pure. */
export function nextId(prefix: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

/** A new user-placed item with the type's standard size. */
export function makeItem(type: ItemType, center: Vec2, takenIds: Iterable<string>): Item {
  const c = ITEM_CATALOG[type];
  return {
    id: nextId(type, takenIds),
    type,
    name: c.label,
    center: [center[0], center[1]],
    angle: 0,
    size: [...c.size],
    size_source: "standard",
    back_wall_id: null,
    size_note: null,
    check: false,
    check_reason: null,
    origin: "user",
    rules: [],
  };
}
