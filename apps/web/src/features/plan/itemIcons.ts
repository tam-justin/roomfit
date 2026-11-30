import type { ItemType } from "@roomfit/schema";
import {
  Archive,
  Armchair,
  BedDouble,
  Box,
  Columns2,
  Lamp,
  LampDesk,
  Library,
  RectangleHorizontal,
  Shirt,
  Sofa,
  Table,
  Tv,
  type LucideIcon,
} from "lucide-react";

export const ITEM_ICONS: Record<ItemType, LucideIcon> = {
  bed: BedDouble,
  headboard: RectangleHorizontal,
  sofa: Sofa,
  desk: LampDesk,
  chair: Armchair,
  dresser: Archive,
  nightstand: Lamp,
  bookshelf: Library,
  wardrobe: Shirt,
  tv_stand: Tv,
  table: Table,
  cabinet: Columns2,
  other: Box,
};
