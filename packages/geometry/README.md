# @roomfit/geometry

Room checks shared by the editor (`apps/web`) and the API (`apps/api`): overlaps, walls, door swings, windows,
ceiling, the 50 cm walkway, "will it fit" (`findSpots`), and fix-walls edits. Pure TypeScript, no DOM, no deps
besides `@roomfit/schema`. Ported from the mockup (`problems`, `reach`, `findSpots`, `checksFor`) and generalised to
any wall outline and items at any angle.

```ts
import { checksFor, findSpots, itemProblems, roomProblems, walkway, setWallLength } from "@roomfit/geometry";
```

## Conventions

- Metres, room coordinates from the scan. Angles in radians, CCW from +x.
- An item's `size = [width, depth, height]`; width runs along its local x axis (rotated by `angle`), depth along local y.
  **Local +y is the item's front, local −y its back.** `findSpots` turns items so their back faces the wall they stand against.
- Door `hinge: "left" | "right"` is as seen **standing inside the room facing the door**. Swing zone = quarter disc of
  radius = door width centred on the hinge, on the swing side. `swing: "out"` needs no clearance inside. Unknown swing
  is assumed to open inward; unknown hinge uses both quarter discs; either marks the zone `uncertain`.
- Window zone = strip `WINDOW_ZONE_DEPTH` (0.3 m) deep in front of the window; an item covers it when it is taller than both `base_z` and
  `WINDOW_BLOCK_HEIGHT` (1.0 m), so chairs, desks and beds in front of a window are fine (`blocksWindow`).
  Mirrors have the same strip but no height threshold: anything taller than the mirror's bottom edge covers part of
  it ("covers part of the mirror").
- Open walls (`open: true`) are passable (no walkway erosion, they are also entries) but stay edges of the boundary.
- Every function that takes `room: Room | RoomContext` accepts a precomputed `roomContext(room)` to avoid rebuilding
  the boundary on every call (useful while dragging).
- Inputs are never mutated. Fix-walls helpers return a new `Room`.

## Primitives (`vec.ts`)

```ts
interface Footprint { center: Vec2; angle: number; width: number; depth: number }
footprint(item: Pick<Item, "center" | "angle" | "size">): Footprint
footprintCorners(f: Footprint): [Vec2, Vec2, Vec2, Vec2]      // back-left, back-right, front-right, front-left (CCW)
footprintAxes(f: Footprint): [Vec2, Vec2]                      // unit local x, local y (front)
inflate(f: Footprint, amount: number): Footprint
rectsOverlap(a: Footprint, b: Footprint, clearance = 0): boolean
convexOverlap(a: readonly Vec2[], b: readonly Vec2[], clearance = 0): boolean   // SAT, any convex polygons / segments
segmentHitsRect(p: Vec2, q: Vec2, f: Footprint, clearance = 0): boolean
pointInPolygon(pt: Vec2, poly: readonly Vec2[]): boolean
pointSegmentDistance(pt: Vec2, a: Vec2, b: Vec2): number
closestOnSegment(pt: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number }
segmentsIntersect(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2, eps?: number): boolean
segmentDistance(p1: Vec2, p2: Vec2, q1: Vec2, q2: Vec2): number
signedArea(poly): number; polygonArea(poly): number
selfIntersections(poly): [number, number][]; isSelfIntersecting(poly): boolean
add, sub, scale, dot, cross, len, dist, normalize, rotate, perp, bounds, normalizeAngle
```

`clearance` semantics (SAT): `0` = any positive-area overlap (touching is fine), `> 0` = closer than this counts
(required gap, square inflation like the mockup), `< 0` = this much penetration is tolerated (live checks use
`-TOLERANCE` = −5 mm, the mockup's slack). For a segment, touching counts.

## Boundary (`boundary.ts`)

```ts
const CORNER_TOLERANCE = 0.05
buildBoundary(walls: readonly Wall[], tolerance = CORNER_TOLERANCE): Boundary

interface Boundary {
  polygon: Vec2[];             // CCW; gaps closed with straight lines so inside tests still work
  edges: BoundaryEdge[];       // { a, b, wallId: string | null (null = gap), open: boolean }
  closed: boolean;             // one loop, no gaps
  gaps: Gap[];                 // { a, b, length, from: WallEndRef, to: WallEndRef }
  selfIntersecting: boolean;
  branching: boolean;          // a corner where 3+ walls meet
  strayWallIds: string[];      // walls not on the main loop (still block items)
  area: number;
  ok: boolean;                 // closed && !selfIntersecting && ≥ 3 corners
}
type WallEndRef = { wallId: string; end: "a" | "b" }
```

Walls may come in any order and direction; ends within the tolerance join; dangling ends are paired by distance into gaps.

## Context (`zones.ts`)

```ts
roomContext(room: Room): RoomContext   // { room, boundary, doorZones, windowZones, entries, ceiling }
openingFrame(room, boundary, opening: { wall_id; center }): OpeningFrame   // { wall, center, u, n (into room) }
doorZone(door: Door, frame: OpeningFrame): DoorZone      // { doorId, shapes: Vec2[][] (convex), uncertain }
windowZone(win: Window, frame: OpeningFrame): WindowZone // { windowId, kind, rect: Footprint, baseZ }
interface Entry { id; kind: "door" | "open_wall"; center; u; n; width }
const WINDOW_ZONE_DEPTH = 0.3, ENTRY_DEPTH = 0.6
```

An opening with `wall_id: null` (or an unknown id) attaches to the nearest wall.

## Per-item problems (`problems.ts`)

```ts
itemProblems(room: Room | RoomContext, item: Item, items?: readonly Item[]): Problem[]
roomProblems(room: Room | RoomContext): Record<string, Problem[]>   // by item id
toContext(room: Room | RoomContext): RoomContext
const TOLERANCE = 0.005

interface Problem {
  code: "outside_room" | "overlap" | "blocks_door" | "covers_window" | "too_tall";
  level: "bad" | "warn";
  message: string;      // fragment: show as `${item.name} ${message}.` or `This ${message}.`
  otherId?: string;     // other item / door / window
  uncertain?: boolean;  // rests on an unknown door swing or hinge
}
```

| code | level | message |
| --- | --- | --- |
| outside_room | bad | `goes through a wall` · `sticks out of the room` (only through an opening/gap) · `is outside the room` |
| overlap | bad | `overlaps the desk` |
| blocks_door | bad | `blocks the door from opening` |
| blocks_door (uncertain) | warn | `may block the door from opening (we don't know which way it swings)` |
| covers_window | warn | `covers part of the window` / `covers part of the mirror` |
| too_tall | bad | `is taller than the ceiling` (`scale.ceiling_m`) |

**Headboards.** A `headboard` item behind a bed's head end is meant to touch it: `isHeadboardOf(bed, hb)` (and
`isBedHeadboardPair(a, b)`, either order) is true when both face the same way (≤ 20°), the bed's back edge is within
`HEADBOARD_GAP` (0.15 m) of the headboard's front, in front of it or pushed into it, and the headboard covers at least
half the bed's width. Such a pair gets no `overlap` problem; any other overlap involving a headboard still counts. A
headboard never needs a walkway: `walkway` leaves it out of `unreachable`, and `findSpots` may cut it off.

## Walkway (`reach.ts`)

```ts
walkway(room: Room | RoomContext, opts?: WalkwayOptions): WalkwayResult
interface WalkwayOptions { items?: readonly Item[]; entryId?: string; cell?: number; walkway?: number }
interface WalkwayResult {
  grid: WalkGrid;          // { originX, originY, cell, nx, ny, free: Uint8Array, reached: Uint8Array } — for drawing
  unreachable: string[];   // item ids
  openArea: number;        // m² connected to an entry
  entryOk: boolean;        // false: no door/open wall, or every entry blocked
  entryIds: string[];
}
const WALKWAY = 0.5, WALK_CELL = 0.05, REACH_SLACK = 0.13
```

Cell (i, j) has its centre at `(originX + (i + .5)·cell, originY + (j + .5)·cell)`, index `j·nx + i`. A cell is free
when it is inside the outline, ≥ 25 cm from every solid wall and outside every item grown by 25 cm. The flood starts
from free cells up to 60 cm inside each door / open wall. An item is reachable when a reached cell lies within
25 + 13 cm of any of its edges (edges against walls or furniture are naturally unreachable).

## Room summary (`checks.ts`)

```ts
checksFor(room: Room | RoomContext, opts?: { units?: "ft" | "cm" }): Check[]
interface Check { id: CheckId; ok: boolean; level: "good" | "warn" | "bad"; message: string; itemIds: string[] }
type CheckId = "boundary" | "overlaps" | "doors" | "windows" | "reach" | "walkway"
boundaryIssue(b: Boundary, units?): string | null   // "The walls don't close (1′ 8″ gap)" etc.
```

Order: `boundary` (only when the outline isn't ok), `overlaps` (overlap/outside/too tall; first one named, e.g.
"Bed overlaps the desk (and 1 more)" / "Nothing overlaps"), `doors` ("Door opens fully" / "Door is blocked by the
wardrobe" / warn "may be blocked … (we don't know which way it swings)"), `windows`, `reach` ("Every item can be
reached from the door" / "You can't reach the nightstand from the door with a 50 cm walkway" in cm, "1′ 8″" in ft), `walkway`
("Walkway to everything (47 sq ft open floor)").

`checksFor(room, { dismissals: true })` honours `room.dismissed` (see below): dismissed warnings don't count (a line
with only dismissed warnings reads e.g. "Nothing else overlaps" / "Every other item can be reached from the door"), and
each `Check` gains `dismissable: DismissRef[]` (the live warnings behind it) and `dismissed: DismissRef[]`. Without the
option (the default, used by the API's save warnings and the chat's safety checks) dismissals are ignored.

## Dismissed warnings (`dismissals.ts`)

```ts
type DismissCode = ProblemCode | "unreachable" | "no_walkway"
interface DismissTarget { code: DismissCode; otherId?: string }          // a Problem fits
interface DismissRef { key; itemId: string | null; target; message; level }
problemKey(itemId: string | null, t): string             // "blocks_door|nightstand-1|d1"; overlaps use the sorted pair
parseProblemKey(key): { itemId; target } | null
problemFingerprint(room, itemId, t): string             // hash of the involved pieces, rounded to 1 cm / 1°
activeDismissal(room, itemId, t): boolean               // key AND fingerprint match
dismissalFor(room, itemId, t, at?): Dismissal
withDismissals(room, refs, at?): Room                    // add/refresh, prunes stale, cap 200
withoutDismissals(room, keys): Room                      // Restore
pruneDismissals(room): Room                              // drop entries whose fingerprint no longer matches
```

Room JSON carries `dismissed?: { key, fingerprint, at? }[]` (optional; old rooms have none). The fingerprint covers
the item (centre, angle, size) plus the other item, the door (centre, width, hinge, swing), the window (centre, width,
height, sill) or the ceiling (`too_tall`); `unreachable` covers the item only, `no_walkway` every item and door. So a
dismissed warning comes back when an involved piece moves, turns or is resized, and stays hidden when something
unrelated moves. Only share-view fields are used, so shared rooms match.

## Will it fit (`fit.ts`)

```ts
findSpots(room: Room | RoomContext, spec: FitSpec, opts?: FindSpotsOptions): FitResult
interface FitSpec { width: number; depth: number; height: number }
interface FindSpotsOptions {
  grid?: number;            // 0.1
  angleStepDeg?: number;    // 15
  margin?: number;          // 0.05 from walls, items and door swings
  maxSpots?: number;        // 8
  walkway?: number;         // 0.5
  entryId?: string;         // route from this door / open wall only
  ignoreItems?: boolean;    // "start from an empty room"
  excludeItemIds?: readonly string[];  // e.g. the item being moved
  units?: "ft" | "cm";      // for messages
}
interface FitResult { spots: Spot[]; failed: FitFailure[]; uncertain: string | null }
interface Spot {
  center: Vec2; angle: number; size: [w, d, h];
  score: number;            // best first
  notes: string[];          // "Against a wall" | "Against a wall, in a corner" | "In the open middle of the room" (+ uncertainty)
  wallIds: string[];        // walls it stands against
  uncertain: string | null;
}
interface FitFailure { check: FitCheck; count: number; message: string }
type FitCheck = "ceiling" | "room" | "items" | "door" | "window" | "against_wall" | "walkway"
const TALL_HEIGHT = 1.1, NEAR = 0.3, SPOT_SPACING = 0.15
```

Candidates: every wall slid along at 10 cm with the width or the depth against it (incl. the flush far end), plus a
10 cm grid of centres at 15° steps (0–180°, 0–90° for a square; symmetric duplicates dropped). Each candidate is
checked in order — ceiling, inside the walls with the margin, other items, door swings, windows (tall only), tall items
must stand against a wall — then scored (long side against a wall +20, +4 per wall touched, a little for distance from
the door), and best-first candidates get the walkway check (the item must be reachable from an entry with a 50 cm route
and must not cut off anything that was reachable). Spots closer than 15 cm to a chosen spot are skipped.

`failed` (only when `spots` is empty) counts candidates by their first failing check, most common first, e.g.
`{ check: "room", message: "No spot inside the walls is big enough for 16′ 5″ × 2′ 0″ with a 2″ gap" }` (lengths in the `units` option).

`uncertain` is set — show the spots as a best guess, not a confident yes — when the outline isn't closed or crosses
itself; when a returned spot is within 30 cm of an unknown-swing door zone, an `approximate` wall or a `check: true`
item (that spot's `uncertain` says which); when there is no door to route from; or when nothing fits and some
placements were ruled out only by an unknown-swing door.

## Fix walls (`walls.ts`)

```ts
moveCorner(room: Room, corner: WallEndRef, to: Vec2, tolerance = CORNER_TOLERANCE): Room
setWallLength(room: Room, wallId: string, length: number, keep: "a" | "b" = "a"): Room   // far end moves along the wall
splitWall(room: Room, wallId: string, at?: number /* m from end a, default middle */, newId?: string): Room
setWallOpen(room: Room, wallId: string, open: boolean): Room
closeGap(room: Room, gap: Gap /* from buildBoundary(room.walls).gaps */, mode: "auto" | "join" | "wall" = "auto"): Room
uniqueWallId(room: Room, base: string): string
const JOIN_GAP_MAX = 0.3
```

- A moved corner drags every wall end within the tolerance, so the loop stays closed.
- Walls whose ends changed (or that were edited) get `origin: "user"`.
- Doors/windows on a moved wall keep their distance from the wall end that stayed put; items whose `back_wall_id` is a
  moved wall move and turn with it (same rule, keeping their distance off the wall).
- `splitWall` keeps the id on the first part, gives the second `newId ?? "<id>-2"`, moves openings and backed items to
  the part their centre is on, and adds a review reason for an opening that straddles the new corner.
- `closeGap` "auto" joins ends ≤ 30 cm apart at the midpoint, otherwise adds a straight wall (`w-gap-N`, origin user).
- Review reasons are removed only when the edit fixed them: gap-type reasons (`/walls … close|gap/`) once the outline
  becomes closed, crossing-type reasons once it stops self-intersecting.

## Doors, windows and mirrors (`openings.ts`)

```ts
type OpeningKind = "door" | "window" | "mirror"
findOpening(room, id): { kind: OpeningKind; opening: Door | Window } | null
openingWall(room, opening): Wall | null                  // wall_id, else the nearest wall
alongWall(wall, point): number                           // metres from end a
freeStretches(room, wallId, ignoreId?): [number, number][]
clampOpening(room, wallId, s, width, ignoreId?): number  // nearest allowed centre, or throws with a reason
moveOpeningAlongWall(room, id, s): Room                  // centre s metres from end a, clamped
resizeOpening(room, id, { width?, height?, base_z? }): Room
setDoorSwing(room, id, { hinge?, swing? }): Room
removeOpening(room, id): Room
convertOpening(room, id, to: OpeningKind): { room; id }
addOpening(room, wallId, kind): { room; id }
uniqueOpeningId(room, kind): string                      // d0, d1, … / win0, win1, … unused anywhere in the room
const OPENING_MIN_WIDTH = 0.3, DEFAULT_DOOR, DEFAULT_WINDOW
```

- An opening stays between its wall's ends and never overlaps another opening on the same wall: moves and new widths
  land at the nearest free place; when no free stretch is wide enough the helper throws ("…would overlap another
  opening"). Existing overlaps from a scan are left alone until that opening is moved or resized.
- Edited openings get `origin: "user"`, `wall_id` set and their centre on the wall line.
- `convertOpening` keeps the wall, centre and width. Door → window/mirror: sill kept when above 30 cm, else 90 cm; height
  kept with its top under the ceiling. Window/mirror → door: on the floor, 2.03 m tall (or the old height when ≥ 1.9 m),
  hinge and swing unknown. Moving between `doors` and `windows` gives a new id; window ↔ mirror keeps it. Dismissals that
  named the old id simply stop matching.
- `addOpening` uses a door 80 cm wide or a window 1 m wide, 90 cm sill, 1.2 m tall, at the wall's middle when free, else in
  the middle of the largest free stretch, narrowed to fit (down to 30 cm); new doors have unknown hinge and swing.

## Units (`units.ts`)

```ts
type Units = "ft" | "cm"
formatLength(m: number, units: Units = "ft"): string    // "6′ 2″", "5″", "188 cm"
formatArea(m2: number, units: Units = "ft"): string     // "47 sq ft", "4.4 m²"
parseLength(text: string, defaultUnit: Units = "cm"): number | null   // 6' 2", 6′2″, 6 ft 2 in, 74 in, 74", 188cm, 1.88 m, 1,88 m, 1880 mm; bare number = cm (or inches in "ft")
parseSize(text: string, defaultUnit: Units = "cm"): number[] | null   // "200 x 90 x 75 cm", "6' 2\" × 3'", "2m by 1m"
```

## Differences from the mockup

| Mockup | Here | Why |
| --- | --- | --- |
| Rectangle `ROOM.W × ROOM.D`, items at 0/90/180/270° | Any wall polygon, any angle (SAT on rotated rects) | Real scans |
| Door zone = full w×w square | Quarter disc on the hinge side; both discs + "uncertain" when hinge/swing unknown; none for outward | Plan; square over-blocks the far corner |
| Window zone 0.45 m deep, tall = h > 1.1 | 0.3 m deep, tall = h > window `base_z` | Task spec; real sill heights |
| No ceiling check | `too_tall` problem and `ceiling` fit check | Plan |
| Walkway seed = one cell 40 cm inside the door | All free cells up to 60 cm inside any door / open wall | Doors near corners, several doors, openings |
| findSpots: 5 cm grid, 0/90°, 2 cm from items, flush to walls, 3 spots, random tie-break | 10 cm grid + wall slides, 15° steps, 5 cm margin everywhere (walls too), up to 8, deterministic | Plan; repeatable answers for chat/API |
| findSpots rejects a spot if *any* item is unreachable | Rejects only if the new item is unreachable or it cuts off an item that was reachable | One pre-existing unreachable item shouldn't block every answer |
| Returns `[]` when nothing fits | `failed` counts per check and `uncertain` | Plan |

The golden test (`test/golden-mockup.test.ts`) runs the mockup's original code (`test/mockup-original.ts`) on the
sample room and 300 random layouts and checks the conclusions agree (overlaps and walls exactly; door/window warnings a
subset of the mockup's larger zones; reachability exactly).

## Tests

`npx vitest run packages/geometry` · `npx tsc -p packages/geometry --noEmit` (needs `packages/schema` built once by
`tsc -b`, because of the project reference).
