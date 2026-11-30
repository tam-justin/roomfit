import type { ItemType } from "@roomfit/schema";

/**
 * One shared Kenney Furniture Kit model per item type (CC0, see
 * public/models/kenney/MANIFEST.md). `other` has no model and is drawn as a box.
 *
 * Kenney model frame (measured from the files): width along +X, height +Y,
 * depth along Z, FRONT faces +Z, BACK (headboard, backrest, cabinet back) faces −Z,
 * base at y = 0.
 *
 * Our item frame in three.js (see lib/roomGeometry.ts): local width along +X,
 * local floor +y (front) maps to three −Z, so the item's back (local −y) is
 * three +Z. To line the model's back up with the item's back we turn the model
 * by π about Y before scaling it into the item's [w, d, h] box.
 */
export const MODEL_FILES: Partial<Record<ItemType, string>> = {
  bed: "bedDouble.glb",
  sofa: "loungeSofa.glb",
  desk: "desk.glb",
  chair: "chairDesk.glb",
  dresser: "sideTableDrawers.glb",
  nightstand: "cabinetBedDrawerTable.glb",
  bookshelf: "bookcaseOpen.glb",
  wardrobe: "bookcaseClosedDoors.glb",
  tv_stand: "cabinetTelevision.glb",
  table: "table.glb",
  cabinet: "bookcaseClosed.glb",
};

/** Rotation (about three's Y) that turns a Kenney model's back to our item back. */
export const MODEL_YAW = Math.PI;

export function modelUrl(type: ItemType): string | null {
  const file = MODEL_FILES[type];
  return file ? `${import.meta.env.BASE_URL}models/kenney/${file}` : null;
}
