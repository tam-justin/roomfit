# Kenney Furniture Kit models

Source: Kenney "Furniture Kit" 2.0 (https://kenney.nl/assets/furniture-kit), downloaded 2026-11-26.
License: CC0 1.0 (public domain), see `License.txt`. Credit to Kenney (www.kenney.nl) is appreciated but not required.

Only the models below were copied from `Models/GLTF format/`. Each Roomfit item type uses ONE shared model
(`apps/web/src/features/view3d/models.ts`), scaled per item from the model's own bounding box to the item's
measured `[width, depth, height]`.

| Item type    | File                        | Notes |
| ------------ | --------------------------- | ----- |
| `bed`        | `bedDouble.glb`             | Double bed with pillows and cover. Its headboard is part of the frame mesh (no separate node); with a `headboard` item behind the bed, the 3D view flattens the frame's vertices above the mattress top (y 0.225) so only the separate headboard shows |
| `headboard`  | (none)                      | The kit has no headboard: built procedurally (`HeadboardModel` in `Room3D.tsx`), a wooden frame with a top rail and an upholstered front in vertical channels, on short legs; deeper than 12 cm it gets a closed wooden body behind the panel (never open shelves), in the kit's wood colours |
| `sofa`       | `loungeSofa.glb`            | Two-seat lounge sofa |
| `desk`       | `desk.glb`                  | Desk with one drawer |
| `chair`      | `chairDesk.glb`             | Office chair |
| `dresser`    | `sideTableDrawers.glb`      | Two-drawer unit, stretched to dresser height |
| `nightstand` | `cabinetBedDrawerTable.glb` | Bedside table with a drawer |
| `bookshelf`  | `bookcaseOpen.glb`          | Open shelves |
| `wardrobe`   | `bookcaseClosedDoors.glb`   | Tall cabinet with two doors |
| `tv_stand`   | `cabinetTelevision.glb`     | Low TV cabinet |
| `table`      | `table.glb`                 | Four-leg table |
| `cabinet`    | `bookcaseClosed.glb`        | Closed cabinet |
| `other`      | (none)                      | Drawn as a softly textured box |

Doors are not Kenney models. The kit's `doorway*.glb` / `wallDoorway*.glb` are single meshes with a fixed frame,
casing and leaf; stretching them to a scanned opening (any width, height and wall thickness) would also stretch the
trim, and the leaf could not be hinged on the right jamb or animated open/shut. The 3D view builds each door
procedurally instead (`doorParts` in `src/lib/roomGeometry.ts`, `DoorObject` in `src/features/view3d/Room3D.tsx`).

Model frame, measured from the files: width along +X, height +Y, depth along Z, front faces +Z,
back (headboard / backrest) faces -Z, base at y = 0. Roomfit turns each model by 180 degrees about Y so the
model's back lines up with the item's back edge (item local -y). See `models.ts` and `lib/roomGeometry.ts`.
