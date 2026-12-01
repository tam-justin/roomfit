import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { Door, Item, Room, Vec2, Wall, Window } from "@roomfit/schema";
import type { DismissRef } from "@roomfit/geometry";
import { Maximize, Minus, Plus, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/utils";
import { formatLength, formatSize, gridStep, type Units } from "../../lib/units";
import {
  add,
  dist,
  doorSwing,
  interiorNormal,
  openingSpan,
  roomBounds,
  scale as vscale,
  sub,
  unit,
  wallFor,
  wallOutline,
  type Bounds,
} from "../../lib/roomGeometry";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../components/ui/tooltip";
import { Button } from "../../components/ui/button";
import { ITEM_ICONS } from "./itemIcons";

export interface ItemWarning {
  level: "bad" | "warn";
  message: string;
  /** Set for live checks: what a Dismiss would hide. */
  ref?: DismissRef;
}

/** A ghost placement from "will it fit" (packages/geometry findSpots). */
export interface Candidate {
  center: Vec2;
  angle: number;
  /** [w, d] or [w, d, h] metres; only the footprint is drawn. */
  size: readonly number[];
  label: string;
  /** Drawn stronger, e.g. the spot the user is pointing at in the list. */
  active?: boolean;
}

/** One end of a wall; dragging it moves every wall end at the same corner. */
export interface CornerRef {
  wallId: string;
  end: "a" | "b";
}

/** A break in the wall outline (packages/geometry buildBoundary gaps). */
export interface PlanGap {
  a: Vec2;
  b: Vec2;
}

/** Wall ends closer than this are drawn as one corner handle (geometry CORNER_TOLERANCE). */
const CORNER_JOIN = 0.05;

export interface FloorPlanProps {
  room: Room;
  units: Units;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  /** Called continuously while dragging; all calls of one drag share `gesture`. */
  onMoveItem?: (id: string, center: Vec2, gesture?: string) => void;
  /** Called while dragging the rotate handle (shared `gesture`) or once per R key press. */
  onRotateItem?: (id: string, angle: number, gesture?: string) => void;
  onRemoveItem?: (id: string) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  /** View only: no dragging, rotating or deleting. Selection still works. */
  readOnly?: boolean;
  /** Per-item problems from packages/geometry, drawn as red/amber outlines with a tooltip. */
  warnings?: Record<string, ItemWarning[]>;
  /** Adds a Dismiss button to each warning in the tooltip (not in read-only plans). */
  onDismissWarning?: (ref: DismissRef) => void;
  candidates?: Candidate[];
  showWallLengths?: boolean;
  showItemSizes?: boolean;
  /** "walls" highlights walls and makes them selectable instead of items. */
  mode?: "items" | "walls";
  selectedWallId?: string | null;
  onSelectWall?: (id: string | null) => void;
  /** Walls mode: drag (or arrow-key) a corner handle. All calls of one drag share `gesture`. */
  onMoveCorner?: (corner: CornerRef, to: Vec2, gesture?: string) => void;
  /** Walls mode: breaks in the outline, drawn as dashed red connectors with a "Close gap" button. */
  gaps?: PlanGap[];
  onCloseGap?: (index: number) => void;
  /** Walls mode: the wall end that stays put when a length is typed, drawn as a pin. */
  wallAnchor?: Vec2 | null;
  /** An earlier version of the room, drawn underneath as faint dashed outlines (before/after). */
  compareRoom?: Room | null;
  className?: string;
  label?: string;
  /** Pixels at the top covered by overlays (e.g. the review banner); fit-to-view avoids them. */
  insetTop?: number;
  /** Items to flash briefly, e.g. the ones the assistant just moved. */
  highlightIds?: readonly string[];
  /** The selected door, window or mirror (outlined). Openings are selectable in both modes, also read-only. */
  selectedOpeningId?: string | null;
  onSelectOpening?: (id: string | null) => void;
  /** Delete/Backspace on a selected opening (not in read-only plans). */
  onRemoveOpening?: (id: string) => void;
}

interface View {
  scale: number; // px per metre
  tx: number;
  ty: number;
}

type Drag =
  | { kind: "pan"; startX: number; startY: number; view: View; moved: boolean }
  | { kind: "move"; id: string; startWorld: Vec2; startCenter: Vec2; gesture: string; moved: boolean }
  | { kind: "rotate"; id: string; center: Vec2; gesture: string }
  | { kind: "corner"; corner: CornerRef; startWorld: Vec2; startPoint: Vec2; gesture: string; moved: boolean };

const NUDGE = 0.05;
const NUDGE_BIG = 0.25;
const STEP = Math.PI / 12; // 15°
const MIN_SCALE = 8;
const MAX_SCALE = 1600;
const FIT_PADDING = 64;
let gestureCounter = 0;

function fitView(b: Bounds, w: number, h: number, insetTop: number): View {
  const bw = Math.max(b.maxX - b.minX, 0.5);
  const bh = Math.max(b.maxY - b.minY, 0.5);
  const availH = Math.max(h - insetTop, h * 0.5);
  const top = h - availH;
  const s = Math.max(MIN_SCALE, Math.min((w - FIT_PADDING * 2) / bw, (availH - FIT_PADDING * 2) / bh));
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  return { scale: s, tx: w / 2 - cx * s, ty: top + availH / 2 + cy * s };
}

const snapAngle = (a: number) => Math.round(a / STEP) * STEP;
/** Radians → degrees, rounded to 0.001° so SVG transforms stay short and stable. */
const deg = (rad: number) => Math.round(((rad * 180) / Math.PI) * 1000) / 1000;

/**
 * SVG floor plan. Draws in screen pixels (not a scaled viewBox) so strokes and
 * labels stay the same size at every zoom level. See lib/roomGeometry.ts for
 * the floor ↔ screen convention.
 */
export function FloorPlan({
  room,
  units,
  selectedId = null,
  onSelect,
  onMoveItem,
  onRotateItem,
  onRemoveItem,
  onUndo,
  onRedo,
  readOnly = false,
  warnings,
  onDismissWarning,
  candidates,
  showWallLengths = true,
  showItemSizes = false,
  mode = "items",
  selectedWallId = null,
  onSelectWall,
  onMoveCorner,
  gaps,
  onCloseGap,
  wallAnchor,
  compareRoom,
  className,
  label = "Floor plan",
  insetTop = 0,
  highlightIds,
  selectedOpeningId = null,
  onSelectOpening,
  onRemoveOpening,
}: FloorPlanProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [userView, setUserView] = useState<View | null>(null);
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState<Drag["kind"] | null>(null);

  // Track the container size.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setSize({ w: r.width, h: r.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fit to the walls (plus items) until the user pans or zooms.
  const bounds = useMemo(
    () => roomBounds({ walls: room.walls, items: room.walls.length >= 3 ? [] : room.items }),
    [room.walls, room.items],
  );
  const fitted = useMemo(() => fitView(bounds, size.w, size.h, insetTop), [bounds, size.w, size.h, insetTop]);
  const view = userView ?? fitted;
  const { scale: s, tx, ty } = view;

  const toScreen = useCallback((p: readonly number[]): [number, number] => [p[0]! * s + tx, -p[1]! * s + ty], [s, tx, ty]);
  const toWorld = useCallback((x: number, y: number): Vec2 => [(x - tx) / s, -(y - ty) / s], [s, tx, ty]);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      const v = userView ?? fitted;
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor));
      const k = next / v.scale;
      setUserView({ scale: next, tx: sx - (sx - v.tx) * k, ty: sy - (sy - v.ty) * k });
    },
    [userView, fitted],
  );

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const intensity = e.ctrlKey ? 0.01 : 0.0015; // pinch gestures arrive as ctrl+wheel
      zoomAt(Math.exp(-e.deltaY * intensity), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const outline = useMemo(() => wallOutline(room.walls), [room.walls]);
  const itemsById = useMemo(() => new Map(room.items.map((it) => [it.id, it])), [room.items]);
  const editable = !readOnly && mode === "items";
  const editWalls = !readOnly && mode === "walls";
  const corners = useMemo(() => (editWalls && onMoveCorner ? wallCorners(room.walls) : []), [editWalls, onMoveCorner, room.walls]);

  const localPoint = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = svgRef.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  const capture = (e: ReactPointerEvent) => {
    try {
      svgRef.current?.setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture is unavailable for synthetic events */
    }
  };

  const onBackgroundPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    wrapRef.current?.focus({ preventScroll: true });
    drag.current = { kind: "pan", startX: e.clientX, startY: e.clientY, view, moved: false };
    setDragging("pan");
    capture(e);
  };

  const onItemPointerDown = (e: ReactPointerEvent, it: Item) => {
    if (e.button !== 0 || mode !== "items") return;
    e.stopPropagation();
    wrapRef.current?.focus({ preventScroll: true });
    onSelect?.(it.id);
    if (!editable || !onMoveItem) return;
    const [x, y] = localPoint(e);
    drag.current = {
      kind: "move",
      id: it.id,
      startWorld: toWorld(x, y),
      startCenter: it.center,
      gesture: `move-${++gestureCounter}`,
      moved: false,
    };
    setDragging("move");
    capture(e);
  };

  const onRotatePointerDown = (e: ReactPointerEvent, it: Item) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    drag.current = { kind: "rotate", id: it.id, center: it.center, gesture: `rotate-${++gestureCounter}` };
    setDragging("rotate");
    capture(e);
  };

  const onCornerPointerDown = (e: ReactPointerEvent, corner: CornerRef, point: Vec2) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    wrapRef.current?.focus({ preventScroll: true });
    const [x, y] = localPoint(e);
    drag.current = { kind: "corner", corner, startWorld: toWorld(x, y), startPoint: point, gesture: `corner-${++gestureCounter}`, moved: false };
    setDragging("corner");
    capture(e);
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === "corner") {
      const [x, y] = localPoint(e);
      const delta = sub(toWorld(x, y), d.startWorld);
      if (!d.moved && Math.hypot(delta[0], delta[1]) * s < 2) return;
      d.moved = true;
      const p = add(d.startPoint, delta);
      onMoveCorner?.(d.corner, [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100], d.gesture);
      return;
    }
    if (d.kind === "pan") {
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      setUserView({ scale: d.view.scale, tx: d.view.tx + dx, ty: d.view.ty + dy });
    } else if (d.kind === "move") {
      const [x, y] = localPoint(e);
      const w = toWorld(x, y);
      const delta = sub(w, d.startWorld);
      if (!d.moved && Math.hypot(delta[0], delta[1]) * s < 2) return;
      d.moved = true;
      const c = add(d.startCenter, delta);
      // Snap to whole centimetres so typed values stay tidy.
      onMoveItem?.(d.id, [Math.round(c[0] * 100) / 100, Math.round(c[1] * 100) / 100], d.gesture);
    } else {
      const [x, y] = localPoint(e);
      const v = sub(toWorld(x, y), d.center);
      // The handle sits on the item's front (local +y), which points at angle θ + 90°.
      const raw = Math.atan2(v[1], v[0]) - Math.PI / 2;
      onRotateItem?.(d.id, e.shiftKey ? raw : snapAngle(raw), d.gesture);
    }
  };

  const endDrag = () => {
    const d = drag.current;
    drag.current = null;
    setDragging(null);
    if (d?.kind === "pan" && !d.moved) {
      if (selectedOpeningId) onSelectOpening?.(null);
      else if (mode === "walls") onSelectWall?.(null);
      else onSelect?.(null);
    }
  };

  const onOpeningPointerDown = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    wrapRef.current?.focus({ preventScroll: true });
    onSelectOpening?.(id);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key;
    if (mod && key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) onRedo?.();
      else onUndo?.();
      return;
    }
    if (mod && key.toLowerCase() === "y") {
      e.preventDefault();
      onRedo?.();
      return;
    }
    if (key === "Escape") {
      if (selectedOpeningId) {
        e.preventDefault();
        onSelectOpening?.(null);
      } else if (selectedId) {
        e.preventDefault();
        onSelect?.(null);
      }
      return;
    }
    if (selectedOpeningId && (key === "Delete" || key === "Backspace")) {
      if (!readOnly && onRemoveOpening && !mod) {
        e.preventDefault();
        onRemoveOpening(selectedOpeningId);
      }
      return;
    }
    const it = selectedId ? itemsById.get(selectedId) : undefined;
    if (!it || !editable || mod || e.altKey) return;
    const step = e.shiftKey ? NUDGE_BIG : NUDGE;
    const arrows: Record<string, Vec2> = {
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
    };
    const delta = arrows[key];
    if (delta) {
      e.preventDefault();
      const c = add(it.center, delta);
      onMoveItem?.(it.id, [Math.round(c[0] * 1000) / 1000, Math.round(c[1] * 1000) / 1000]);
      return;
    }
    if (key === "r" || key === "R") {
      // R turns clockwise by 15°, Shift+R counter-clockwise; result snaps to the 15° grid.
      e.preventDefault();
      const dir = e.shiftKey ? 1 : -1;
      onRotateItem?.(it.id, snapAngle(it.angle + dir * STEP));
      return;
    }
    if (key === "Delete" || key === "Backspace") {
      e.preventDefault();
      onRemoveItem?.(it.id);
    }
  };

  const wallPx = Math.max(4, Math.min(14, 0.1 * s));
  const floorPath = outline.length >= 3 ? "M" + outline.map((p) => toScreen(p).join(" ")).join(" L") + " Z" : null;
  const grid = gridStep(units) * s;
  const selected = selectedId ? itemsById.get(selectedId) : undefined;

  return (
    <TooltipProvider delayDuration={150}>
      <div
        ref={wrapRef}
        role="application"
        aria-label={label}
        aria-roledescription="floor plan"
        tabIndex={0}
        onKeyDown={onKeyDown}
        className={cn(
          "relative size-full overflow-hidden bg-[var(--plan-bg)] outline-none select-none",
          "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          className,
        )}
      >
        <svg
          ref={svgRef}
          width={size.w}
          height={size.h}
          className={cn("absolute inset-0 size-full touch-none", dragging === "pan" ? "cursor-grabbing" : "cursor-grab")}
          onPointerDown={onBackgroundPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          data-testid="floor-plan-svg"
        >
          <defs>
            <pattern
              id="plan-grid"
              width={grid}
              height={grid}
              x={tx}
              y={ty}
              patternUnits="userSpaceOnUse"
            >
              <path d={`M ${grid} 0 L 0 0 0 ${grid}`} fill="none" stroke="var(--plan-grid)" strokeWidth={1} />
            </pattern>
            <pattern id="mirror-hatch" width={5} height={5} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={5} stroke="var(--plan-mirror)" strokeWidth={1.5} />
            </pattern>
          </defs>

          {floorPath && (
            <g>
              <path d={floorPath} fill="var(--plan-floor)" />
              {grid >= 8 && <path d={floorPath} fill="url(#plan-grid)" />}
            </g>
          )}

          {compareRoom && <CompareLayer room={compareRoom} toScreen={toScreen} s={s} />}

          {/* Walls */}
          <g data-layer="walls">
            {room.walls.map((w) => (
              <WallShape
                key={w.id}
                wall={w}
                toScreen={toScreen}
                wallPx={wallPx}
                mode={mode}
                selected={mode === "walls" && selectedWallId === w.id}
                onSelect={onSelectWall}
                units={units}
              />
            ))}
          </g>

          {/* Selected opening: a soft band along its span, under the opening drawing. */}
          {selectedOpeningId && (
            <g data-layer="opening-selection" pointerEvents="none">
              {[...room.doors, ...room.windows]
                .filter((o) => o.id === selectedOpeningId)
                .map((o) => {
                  const w = wallFor(o, room.walls);
                  if (!w) return null;
                  const [ax, ay, bx, by] = spanScreen(o, w, toScreen);
                  return (
                    <line
                      key={o.id}
                      data-testid="opening-selected"
                      x1={ax}
                      y1={ay}
                      x2={bx}
                      y2={by}
                      stroke="var(--primary)"
                      strokeOpacity={0.3}
                      strokeWidth={wallPx + 12}
                      strokeLinecap="round"
                    />
                  );
                })}
            </g>
          )}

          {/* Openings */}
          <g data-layer="openings" pointerEvents="none">
            {room.windows.map((win) => {
              const w = wallFor(win, room.walls);
              return w ? <WindowShape key={win.id} win={win} wall={w} outline={outline} toScreen={toScreen} wallPx={wallPx} /> : null;
            })}
            {room.doors.map((door) => {
              const w = wallFor(door, room.walls);
              return w ? <DoorShape key={door.id} door={door} wall={w} outline={outline} toScreen={toScreen} wallPx={wallPx} /> : null;
            })}
          </g>

          {/* Click / keyboard targets for openings, above the walls (and their Fix-walls targets). */}
          {onSelectOpening && (
            <g data-layer="opening-hits">
              {[...room.doors, ...room.windows].map((o) => {
                const w = wallFor(o, room.walls);
                if (!w) return null;
                const [ax, ay, bx, by] = spanScreen(o, w, toScreen);
                const selected = o.id === selectedOpeningId;
                return (
                  <line
                    key={o.id}
                    data-testid="opening-hit"
                    data-opening-id={o.id}
                    x1={ax}
                    y1={ay}
                    x2={bx}
                    y2={by}
                    stroke="transparent"
                    strokeWidth={Math.max(wallPx + 6, 16)}
                    className="cursor-pointer outline-none focus-visible:stroke-ring/40"
                    role="button"
                    tabIndex={0}
                    aria-label={openingName(o, units)}
                    aria-pressed={selected}
                    onPointerDown={(e) => onOpeningPointerDown(e, o.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectOpening(o.id);
                      }
                    }}
                  />
                );
              })}
            </g>
          )}

          {showWallLengths && (
            <g data-layer="wall-labels" pointerEvents="none">
              {room.walls.map((w) => (
                <WallLabel key={w.id} wall={w} outline={outline} toScreen={toScreen} wallPx={wallPx} units={units} />
              ))}
            </g>
          )}

          {/* Will-it-fit ghosts */}
          {candidates && candidates.length > 0 && (
            <g data-layer="candidates" pointerEvents="none">
              {candidates.map((c, i) => {
                const [sx, sy] = toScreen(c.center);
                const w = (c.size[0] ?? 0) * s;
                const d = (c.size[1] ?? 0) * s;
                return (
                  <g key={i} data-testid="candidate" data-active={c.active || undefined}>
                    <g transform={`translate(${sx} ${sy}) rotate(${-deg(c.angle)})`}>
                      <rect
                        x={-w / 2}
                        y={-d / 2}
                        width={w}
                        height={d}
                        rx={3}
                        fill="var(--primary)"
                        fillOpacity={c.active ? 0.2 : 0.06}
                        stroke="var(--primary)"
                        strokeWidth={c.active ? 2 : 1.25}
                        strokeOpacity={c.active ? 1 : 0.7}
                        strokeDasharray={c.active ? undefined : "6 4"}
                      />
                      {/* Back edge, so it's clear which way the piece faces. */}
                      <line x1={-w / 2 + 3} y1={d / 2} x2={w / 2 - 3} y2={d / 2} stroke="var(--primary)" strokeWidth={2.5} strokeOpacity={c.active ? 0.9 : 0.5} />
                    </g>
                    <text x={sx} y={sy + 4} textAnchor="middle" className="plan-label" fontSize={12} fontWeight={700} fill="var(--primary)">
                      {c.label}
                    </text>
                  </g>
                );
              })}
            </g>
          )}

          {/* Items */}
          <g data-layer="items">
            {room.items.map((it) => (
              <ItemShape
                key={it.id}
                item={it}
                toScreen={toScreen}
                s={s}
                selected={it.id === selectedId}
                dimmed={mode === "walls"}
                warnings={warnings?.[it.id]}
                units={units}
                onPointerDown={onItemPointerDown}
                onFocusItem={(id) => onSelect?.(id)}
                interactive={mode === "items"}
                dragging={dragging === "move" && it.id === selectedId}
                highlighted={highlightIds?.includes(it.id) ?? false}
              />
            ))}
          </g>

          {/* Labels sit above every item and never rotate, so they stay readable. */}
          <g data-layer="item-labels" pointerEvents="none">
            {room.items.map((it) => (
              <ItemLabel key={it.id} item={it} toScreen={toScreen} s={s} units={units} showSize={showItemSizes || it.id === selectedId} />
            ))}
          </g>

          {warnings && (
            <g data-layer="warnings">
              {room.items.map((it) => {
                const list = warnings[it.id];
                if (!list || list.length === 0) return null;
                return (
                  <WarningGlyph key={it.id} item={it} list={list} toScreen={toScreen} s={s} onDismiss={readOnly ? undefined : onDismissWarning} />
                );
              })}
            </g>
          )}

          {selected && editable && onRotateItem && (
            <RotateHandle item={selected} toScreen={toScreen} s={s} onPointerDown={onRotatePointerDown} />
          )}

          {mode === "walls" && gaps && gaps.length > 0 && (
            <g data-layer="gaps" pointerEvents="none">
              {gaps.map((g, i) => {
                const [x1, y1] = toScreen(g.a);
                const [x2, y2] = toScreen(g.b);
                return (
                  <g key={i} data-testid="gap">
                    <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--danger)" strokeWidth={2} strokeDasharray="5 4" strokeLinecap="round" />
                    <circle cx={x1} cy={y1} r={3} fill="var(--danger)" />
                    <circle cx={x2} cy={y2} r={3} fill="var(--danger)" />
                  </g>
                );
              })}
            </g>
          )}

          {corners.length > 0 && (
            <g data-layer="corners">
              {corners.map((c) => {
                const [cx, cy] = toScreen(c.point);
                const nudge = (e: ReactKeyboardEvent, dx: number, dy: number) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const step = e.shiftKey ? NUDGE_BIG : NUDGE;
                  onMoveCorner?.(c.corner, [Math.round((c.point[0] + dx * step) * 1000) / 1000, Math.round((c.point[1] + dy * step) * 1000) / 1000]);
                };
                return (
                  <circle
                    key={`${c.corner.wallId}-${c.corner.end}`}
                    data-testid="corner-handle"
                    cx={cx}
                    cy={cy}
                    r={6}
                    fill="var(--surface)"
                    stroke={c.loose ? "var(--danger)" : "var(--primary)"}
                    strokeWidth={2}
                    className="cursor-move outline-none focus-visible:stroke-[3px]"
                    role="button"
                    tabIndex={0}
                    aria-label={`${c.loose ? "Loose wall end" : "Corner"} at ${formatLength(c.point[0], units)}, ${formatLength(c.point[1], units)}. Drag or use arrow keys to move it.`}
                    onPointerDown={(e) => onCornerPointerDown(e, c.corner, c.point)}
                    onKeyDown={(e) => {
                      const dirs: Record<string, [number, number]> = { ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
                      const d = dirs[e.key];
                      if (d) nudge(e, d[0], d[1]);
                    }}
                  />
                );
              })}
            </g>
          )}
          {/* The pin sits on top of its corner handle; pointer events pass through to the handle. */}
          {mode === "walls" && wallAnchor && (
            <g transform={`translate(${toScreen(wallAnchor).join(" ")})`} pointerEvents="none" data-testid="wall-anchor">
              <rect x={-6} y={-6} width={12} height={12} rx={2.5} fill="var(--primary)" stroke="var(--surface)" strokeWidth={2} />
            </g>
          )}
        </svg>

        {mode === "walls" && !readOnly && onCloseGap && gaps?.map((g, i) => {
          const [x, y] = toScreen([(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]);
          return (
            <Button
              key={i}
              size="sm"
              variant="danger"
              className="absolute h-7 -translate-x-1/2 -translate-y-1/2 px-2.5 text-xs shadow-pop"
              style={{ left: x, top: y }}
              onClick={() => onCloseGap(i)}
            >
              Close gap
            </Button>
          );
        })}

        <ScaleBar s={s} units={units} />

        <div className="absolute right-3 bottom-3 flex items-center gap-0.5 rounded-md border border-border bg-surface p-0.5 shadow-pop">
          <Button variant="ghost" size="icon-sm" aria-label="Zoom out" onClick={() => zoomAt(1 / 1.25, size.w / 2, size.h / 2)}>
            <Minus />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Zoom in" onClick={() => zoomAt(1.25, size.w / 2, size.h / 2)}>
            <Plus />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Fit room to view" onClick={() => setUserView(null)} disabled={!userView}>
            <Maximize />
          </Button>
        </div>
      </div>
    </TooltipProvider>
  );
}

type ToScreen = (p: readonly number[]) => [number, number];

/** An opening's span along its wall, in screen pixels: [x0, y0, x1, y1]. */
function spanScreen(o: Door | Window, wall: Wall, toScreen: ToScreen): [number, number, number, number] {
  const [s0, s1] = openingSpan(o, wall);
  const u = unit(sub(wall.b, wall.a));
  const [ax, ay] = toScreen(add(wall.a, vscale(u, s0)));
  const [bx, by] = toScreen(add(wall.a, vscale(u, s1)));
  return [ax, ay, bx, by];
}

/** Accessible name of a door, window or mirror on the plan. */
export function openingName(o: Door | Window, units: Units): string {
  const kind = "kind" in o ? (o.kind === "mirror" ? "Mirror" : "Window") : "Door";
  const sill = "kind" in o ? `, ${formatLength(o.base_z, units)} off the floor` : "";
  return `${kind}, ${formatLength(o.width, units)} wide${sill}`;
}

/** One handle per corner: wall ends within CORNER_JOIN share it. `loose` = only one wall ends there. */
function wallCorners(walls: Wall[]): { corner: CornerRef; point: Vec2; loose: boolean }[] {
  const out: { corner: CornerRef; point: Vec2; count: number }[] = [];
  for (const w of walls) {
    for (const end of ["a", "b"] as const) {
      const p = w[end];
      const hit = out.find((c) => dist(c.point, p) <= CORNER_JOIN);
      if (hit) hit.count++;
      else out.push({ corner: { wallId: w.id, end }, point: [p[0], p[1]], count: 1 });
    }
  }
  return out.map(({ count, ...c }) => ({ ...c, loose: count < 2 }));
}

/** The "before" room: walls and furniture as faint dashed outlines, under the live plan. */
function CompareLayer({ room, toScreen, s }: { room: Room; toScreen: ToScreen; s: number }) {
  return (
    <g data-layer="compare" data-testid="compare-overlay" pointerEvents="none" fill="none" stroke="var(--plan-compare)" strokeWidth={1.5} strokeDasharray="4 3">
      {room.walls.map((w) => {
        const [x1, y1] = toScreen(w.a);
        const [x2, y2] = toScreen(w.b);
        return <line key={w.id} x1={x1} y1={y1} x2={x2} y2={y2} />;
      })}
      {room.items.map((it) => {
        const [sx, sy] = toScreen(it.center);
        const w = it.size[0] * s;
        const d = it.size[1] * s;
        return (
          <g key={it.id} data-testid="compare-item" transform={`translate(${sx} ${sy}) rotate(${-deg(it.angle)})`}>
            <rect x={-w / 2} y={-d / 2} width={w} height={d} rx={Math.min(4, w / 6, d / 6)} />
            <line x1={-w / 2} y1={d / 2} x2={w / 2} y2={d / 2} strokeWidth={2.5} strokeDasharray="none" strokeOpacity={0.6} />
          </g>
        );
      })}
    </g>
  );
}

function WallShape({
  wall,
  toScreen,
  wallPx,
  mode,
  selected,
  onSelect,
  units,
}: {
  wall: Wall;
  toScreen: ToScreen;
  wallPx: number;
  mode: "items" | "walls";
  selected: boolean;
  onSelect?: (id: string | null) => void;
  units: Units;
}) {
  const [x1, y1] = toScreen(wall.a);
  const [x2, y2] = toScreen(wall.b);
  const length = formatLength(dist(wall.a, wall.b), units);
  const name = `${wall.open ? "Open wall" : "Wall"}, ${wall.approximate ? "about " : ""}${length}`;
  const stroke = selected ? "var(--primary)" : wall.open ? "var(--muted-foreground)" : "var(--plan-wall)";
  const walls = mode === "walls";
  return (
    <g data-testid="wall" data-wall-id={wall.id} data-approximate={wall.approximate || undefined} data-open={wall.open || undefined}>
      {wall.open ? (
        // An opening into another space: a gap with a faint boundary line.
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={stroke} strokeWidth={1.25} strokeDasharray="2 5" strokeLinecap="round" />
      ) : (
        <line
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
          stroke={stroke}
          strokeWidth={wallPx}
          strokeLinecap="square"
          strokeDasharray={wall.approximate ? `${wallPx * 1.6} ${wallPx * 1.1}` : undefined}
          strokeOpacity={walls && !selected ? 0.85 : 1}
        />
      )}
      {walls && (
        <line
          x1={x1}
          y1={y1}
          x2={x2}
          y2={y2}
          stroke="transparent"
          strokeWidth={Math.max(wallPx, 16)}
          className="cursor-pointer"
          role="button"
          tabIndex={0}
          aria-label={name}
          aria-pressed={selected}
          onPointerDown={(e) => {
            e.stopPropagation();
            onSelect?.(wall.id);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onSelect?.(wall.id);
            }
          }}
        />
      )}
    </g>
  );
}

function WallLabel({ wall, outline, toScreen, wallPx, units }: { wall: Wall; outline: Vec2[]; toScreen: ToScreen; wallPx: number; units: Units }) {
  const L = dist(wall.a, wall.b);
  const [x1, y1] = toScreen(wall.a);
  const [x2, y2] = toScreen(wall.b);
  if (Math.hypot(x2 - x1, y2 - y1) < 40) return null;
  const n = interiorNormal(wall, outline);
  // Outside the room: floor −n, which on screen is (−n.x, +n.y).
  const off = wallPx / 2 + 12;
  const mx = (x1 + x2) / 2 - n[0] * off;
  const my = (y1 + y2) / 2 + n[1] * off;
  let a = deg(Math.atan2(y2 - y1, x2 - x1));
  if (a > 90) a -= 180;
  if (a < -90) a += 180;
  const text = wall.open ? `Open, ${formatLength(L, units)}` : `${wall.approximate ? "about " : ""}${formatLength(L, units)}`;
  return (
    <text
      data-testid="wall-label"
      transform={`translate(${mx} ${my}) rotate(${a})`}
      textAnchor="middle"
      dominantBaseline="central"
      fontSize={12}
      fontWeight={500}
      fill={wall.approximate ? "var(--warning)" : "var(--muted-foreground)"}
      className="plan-label tabular"
      style={{ stroke: "var(--plan-bg)" }}
    >
      {text}
    </text>
  );
}

function WindowShape({ win, wall, outline, toScreen, wallPx }: { win: Window; wall: Wall; outline: Vec2[]; toScreen: ToScreen; wallPx: number }) {
  const [s0, s1] = openingSpan(win, wall);
  const u = unit(sub(wall.b, wall.a));
  const p0 = add(wall.a, vscale(u, s0));
  const p1 = add(wall.a, vscale(u, s1));
  const [ax, ay] = toScreen(p0);
  const [bx, by] = toScreen(p1);
  if (win.kind === "mirror") {
    // Mirror: a hatched strip on the room side of the wall; the wall stays solid.
    const n = interiorNormal(wall, outline);
    const off = wallPx / 2 + 2.5;
    const nx = n[0] * off;
    const ny = -n[1] * off;
    return (
      <g data-testid="mirror">
        <title>Mirror</title>
        <line x1={ax + nx} y1={ay + ny} x2={bx + nx} y2={by + ny} stroke="url(#mirror-hatch)" strokeWidth={5} />
        <line x1={ax + nx} y1={ay + ny} x2={bx + nx} y2={by + ny} stroke="var(--plan-mirror)" strokeWidth={1} transform={`translate(${n[0] * 2.5} ${-n[1] * 2.5})`} />
      </g>
    );
  }
  // Window: break the wall and draw glazing lines (two frame lines and the pane).
  const half = wallPx / 2;
  const nx = -(by - ay);
  const ny = bx - ax;
  const nl = Math.hypot(nx, ny) || 1;
  const ox = (nx / nl) * half;
  const oy = (ny / nl) * half;
  return (
    <g data-testid="window">
      <title>Window</title>
      <line x1={ax} y1={ay} x2={bx} y2={by} stroke="var(--plan-floor)" strokeWidth={wallPx + 1} />
      <line x1={ax + ox} y1={ay + oy} x2={bx + ox} y2={by + oy} stroke="var(--plan-window)" strokeWidth={1.25} />
      <line x1={ax - ox} y1={ay - oy} x2={bx - ox} y2={by - oy} stroke="var(--plan-window)" strokeWidth={1.25} />
      <line x1={ax} y1={ay} x2={bx} y2={by} stroke="var(--plan-window)" strokeWidth={2} />
      <line x1={ax + ox} y1={ay + oy} x2={ax - ox} y2={ay - oy} stroke="var(--plan-window)" strokeWidth={1.25} />
      <line x1={bx + ox} y1={by + oy} x2={bx - ox} y2={by - oy} stroke="var(--plan-window)" strokeWidth={1.25} />
    </g>
  );
}

function DoorShape({ door, wall, outline, toScreen, wallPx }: { door: Door; wall: Wall; outline: Vec2[]; toScreen: ToScreen; wallPx: number }) {
  const sw = doorSwing(door, wall, outline);
  const [hx, hy] = toScreen(sw.hinge);
  const [cx, cy] = toScreen(sw.closedEnd);
  const [ox, oy] = toScreen(sw.openEnd);
  const r = Math.hypot(cx - hx, cy - hy);
  const gap = <line x1={hx} y1={hy} x2={cx} y2={cy} stroke="var(--plan-floor)" strokeWidth={wallPx + 1} />;
  const jambs = (
    <g stroke="var(--plan-wall)" strokeWidth={2}>
      {[
        [hx, hy],
        [cx, cy],
      ].map(([x, y], i) => {
        const dx = (ox - hx) / (r || 1);
        const dy = (oy - hy) / (r || 1);
        const h = wallPx / 2;
        return <line key={i} x1={x! - dx * h} y1={y! - dy * h} x2={x! + dx * h} y2={y! + dy * h} />;
      })}
    </g>
  );
  if (door.open) {
    // A doorway with no door: the gap and jambs only, no leaf or arc.
    return (
      <g data-testid="door" data-door-id={door.id} data-door-open="true">
        <title>Opening (no door)</title>
        {gap}
        {jambs}
      </g>
    );
  }
  if (door.hinge === "unknown") {
    // Hinge unknown: a neutral dashed half-circle on the room side, no leaf.
    const n = interiorNormal(wall, outline);
    const mx = (hx + cx) / 2;
    const my = (hy + cy) / 2;
    const half = r / 2;
    const tipX = mx + n[0] * half;
    const tipY = my - n[1] * half;
    // SVG sweep=1 runs clockwise on screen, which bulges to the side where the
    // cross product (P→Q) × (P→tip) is negative (y points down). Pick the room side.
    const cross = (cx - hx) * (tipY - hy) - (cy - hy) * (tipX - hx);
    const sweep = cross < 0 ? 1 : 0;
    return (
      <g data-testid="door" data-door-id={door.id} data-door-swing="unknown" data-door-hinge={door.hinge}>
        <title>Door (swing not known)</title>
        {gap}
        {jambs}
        <path
          data-testid="door-arc"
          d={`M ${hx} ${hy} A ${half} ${half} 0 0 ${sweep} ${cx} ${cy}`}
          fill="none"
          stroke="var(--muted-foreground)"
          strokeWidth={1.25}
          strokeDasharray="3 4"
        />
      </g>
    );
  }
  const cross = (cx - hx) * (oy - hy) - (cy - hy) * (ox - hx);
  const sweep = cross > 0 ? 1 : 0;
  return (
    <g data-testid="door" data-door-id={door.id} data-door-swing={door.swing} data-door-hinge={door.hinge}>
      {/* Known hinge, unknown swing: drawn opening into the room (as the checks assume), arc dashed. */}
      <title>{sw.unknown ? "Door (swing not known)" : "Door"}</title>
      {gap}
      {jambs}
      <path
        data-testid="door-arc"
        d={`M ${cx} ${cy} A ${r} ${r} 0 0 ${sweep} ${ox} ${oy}`}
        fill="none"
        stroke="var(--plan-item-stroke)"
        strokeWidth={1}
        strokeDasharray={sw.unknown ? "3 4" : undefined}
      />
      <line x1={hx} y1={hy} x2={ox} y2={oy} stroke="var(--plan-wall)" strokeWidth={2.5} strokeLinecap="round" />
    </g>
  );
}

function ItemShape({
  item,
  toScreen,
  s,
  selected,
  dimmed,
  warnings,
  units,
  onPointerDown,
  onFocusItem,
  interactive,
  dragging,
  highlighted,
}: {
  highlighted: boolean;
  item: Item;
  toScreen: ToScreen;
  s: number;
  selected: boolean;
  dimmed: boolean;
  warnings?: ItemWarning[];
  units: Units;
  onPointerDown: (e: ReactPointerEvent, it: Item) => void;
  onFocusItem: (id: string) => void;
  interactive: boolean;
  dragging: boolean;
}) {
  const [sx, sy] = toScreen(item.center);
  const w = item.size[0] * s;
  const d = item.size[1] * s;
  const level = warnings?.some((x) => x.level === "bad") ? "bad" : warnings?.length ? "warn" : null;
  const stroke = level === "bad" ? "var(--danger)" : level === "warn" ? "var(--warning)" : "var(--plan-item-stroke)";
  const r = Math.min(4, w / 6, d / 6);
  const description = [
    `${item.name}, ${formatSize(item.size[0], item.size[1], units)}`,
    item.check ? "size needs checking" : null,
    ...(warnings ?? []).map((x) => x.message.replace(/\.$/, "")),
  ]
    .filter(Boolean)
    .join(". ");
  return (
    <g
      data-testid="item"
      data-item-id={item.id}
      data-selected={selected || undefined}
      data-warning={level ?? undefined}
      data-highlight={highlighted || undefined}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={description}
      aria-pressed={interactive ? selected : undefined}
      onPointerDown={(e) => onPointerDown(e, item)}
      onFocus={() => interactive && onFocusItem(item.id)}
      opacity={dimmed ? 0.45 : 1}
      className={cn(interactive && (dragging ? "cursor-grabbing" : "cursor-move"), "outline-none")}
      transform={`translate(${sx} ${sy}) rotate(${-deg(item.angle)})`}
    >
      {highlighted && (
        <rect
          className="plan-flash"
          x={-w / 2 - 6}
          y={-d / 2 - 6}
          width={w + 12}
          height={d + 12}
          rx={r + 5}
          fill="var(--primary-soft)"
          stroke="var(--primary)"
          strokeWidth={2}
        />
      )}
      {selected && (
        <rect
          x={-w / 2 - 4}
          y={-d / 2 - 4}
          width={w + 8}
          height={d + 8}
          rx={r + 3}
          fill="none"
          stroke="var(--primary)"
          strokeOpacity={0.25}
          strokeWidth={6}
        />
      )}
      <rect
        x={-w / 2}
        y={-d / 2}
        width={w}
        height={d}
        rx={r}
        fill={selected ? "var(--primary-soft)" : "var(--plan-item)"}
        stroke={selected ? "var(--primary)" : stroke}
        strokeWidth={selected || level ? 2 : 1.25}
        strokeDasharray={item.check && !selected && !level ? "4 3" : undefined}
      />
      {/* Back edge (local −y → screen +y inside this rotated group): the side that faces the wall. */}
      <line
        data-testid="item-back"
        x1={-w / 2 + r}
        y1={d / 2}
        x2={w / 2 - r}
        y2={d / 2}
        stroke={selected ? "var(--primary)" : "var(--plan-wall)"}
        strokeWidth={Math.min(3, Math.max(2, d * 0.05))}
        strokeLinecap="round"
        strokeOpacity={0.7}
      />
    </g>
  );
}

function ItemLabel({ item, toScreen, s, units, showSize }: { item: Item; toScreen: ToScreen; s: number; units: Units; showSize: boolean }) {
  const [sx, sy] = toScreen(item.center);
  const c = Math.abs(Math.cos(item.angle));
  const si = Math.abs(Math.sin(item.angle));
  // Screen-aligned room inside the rotated rectangle (conservative).
  const boxW = (item.size[0] * c + item.size[1] * si) * s;
  const boxH = (item.size[0] * si + item.size[1] * c) * s;
  const inner = Math.min(item.size[0], item.size[1]) * s;
  const Icon = ITEM_ICONS[item.type];
  const nameW = item.name.length * 6.6;
  const sizeText = formatSize(item.size[0], item.size[1], units);
  const showName = inner >= 30 && boxW >= nameW + 10 && boxH >= 36;
  const showSz = showSize && showName && boxH >= 52 && boxW >= sizeText.length * 6 + 10;
  const icon = Math.max(11, Math.min(18, inner * 0.45));
  const lines = (showName ? 1 : 0) + (showSz ? 1 : 0);
  const blockH = icon + lines * 15;
  const top = sy - blockH / 2;
  return (
    <g data-testid="item-label" data-item-id={item.id}>
      <g transform={`translate(${sx - icon / 2} ${top})`} color="var(--plan-label)">
        <Icon width={icon} height={icon} strokeWidth={1.75} aria-hidden />
      </g>
      {showName && (
        <text x={sx} y={top + icon + 12} textAnchor="middle" fontSize={12} fontWeight={600} fill="var(--plan-label)" className="plan-label">
          {item.name}
        </text>
      )}
      {showSz && (
        <text x={sx} y={top + icon + 27} textAnchor="middle" fontSize={11} fill="var(--muted-foreground)" className="plan-label tabular">
          {sizeText}
        </text>
      )}
      {item.check && (
        <g transform={`translate(${sx + Math.min(boxW / 2 - 2, 40)} ${sy - Math.min(boxH / 2 - 2, 40)})`}>
          <circle r={7} fill="var(--warning)" stroke="var(--plan-floor)" strokeWidth={2} />
          <text textAnchor="middle" dominantBaseline="central" fontSize={10} fontWeight={700} fill="var(--plan-floor)">
            ?
          </text>
        </g>
      )}
    </g>
  );
}

function WarningGlyph({
  item,
  list,
  toScreen,
  s,
  onDismiss,
}: {
  item: Item;
  list: ItemWarning[];
  toScreen: ToScreen;
  s: number;
  onDismiss?: (ref: DismissRef) => void;
}) {
  const [sx, sy] = toScreen(item.center);
  const c = Math.abs(Math.cos(item.angle));
  const si = Math.abs(Math.sin(item.angle));
  const boxW = (item.size[0] * c + item.size[1] * si) * s;
  const boxH = (item.size[0] * si + item.size[1] * c) * s;
  const bad = list.some((x) => x.level === "bad");
  const x = sx - boxW / 2;
  const y = sy - boxH / 2;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <g transform={`translate(${x} ${y})`} data-testid="item-warning" className="cursor-help" tabIndex={0} role="img" aria-label={list.map((w) => w.message).join(". ")}>
          <circle r={10} fill={bad ? "var(--danger)" : "var(--warning)"} stroke="var(--plan-floor)" strokeWidth={2} />
          <g transform="translate(-6 -6)" color="var(--plan-floor)">
            <TriangleAlert width={12} height={12} strokeWidth={2.5} aria-hidden />
          </g>
        </g>
      </TooltipTrigger>
      {/* Portalled, but React events still bubble to the plan: keep clicks and keys from panning or nudging. */}
      <TooltipContent
        side="top"
        className="flex-col items-start gap-1"
        data-testid="item-warning-tooltip"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {list.map((w, i) => (
          <span key={w.ref?.key ?? i} className="flex w-full items-baseline justify-between gap-3">
            <span>{w.message}</span>
            {onDismiss && w.ref && (
              <button
                type="button"
                className="shrink-0 rounded-sm text-xs text-background/70 underline underline-offset-2 hover:text-background focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={`Dismiss: ${w.message}`}
                onClick={() => onDismiss(w.ref!)}
              >
                Dismiss
              </button>
            )}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

function RotateHandle({ item, toScreen, s, onPointerDown }: { item: Item; toScreen: ToScreen; s: number; onPointerDown: (e: ReactPointerEvent, it: Item) => void }) {
  const [sx, sy] = toScreen(item.center);
  const d = item.size[1] * s;
  const reach = d / 2 + 22;
  return (
    <g transform={`translate(${sx} ${sy}) rotate(${-deg(item.angle)})`}>
      <line x1={0} y1={-d / 2} x2={0} y2={-reach} stroke="var(--primary)" strokeWidth={1.5} />
      <circle
        data-testid="rotate-handle"
        cx={0}
        cy={-reach}
        r={7}
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth={2}
        className="cursor-grab"
        aria-hidden
        onPointerDown={(e) => onPointerDown(e, item)}
      />
    </g>
  );
}

/** A plain scale reference: the largest round length that fits in ~120 px. */
function ScaleBar({ s, units }: { s: number; units: Units }) {
  const candidates =
    units === "metric" ? [0.1, 0.25, 0.5, 1, 2, 5, 10] : [0.3048 / 2, 0.3048, 0.3048 * 2, 0.3048 * 5, 0.3048 * 10, 0.3048 * 20];
  const len = [...candidates].reverse().find((c) => c * s <= 120) ?? candidates[0]!;
  const px = len * s;
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 flex flex-col gap-1 text-xs text-muted-foreground tabular" aria-hidden>
      <span>{formatLength(len, units)}</span>
      <span className="block h-1.5 border-x border-b border-muted-foreground" style={{ width: px }} />
    </div>
  );
}
