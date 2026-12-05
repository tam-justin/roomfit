import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import type { Item, ItemType, Room, Vec2 } from "@roomfit/schema";
import {
  addOpening,
  applyScaleCorrection,
  boundaryIssue,
  buildBoundary,
  closeGap,
  findOpening,
  freeCenter,
  moveCorner,
  removeOpening,
  pruneDismissals,
  resetScaleCorrection,
  withDismissals,
  withoutDismissals,
  type DismissRef,
  type Spot,
  type TypedMeasurement,
} from "@roomfit/geometry";
import {
  ArrowLeft,
  Box,
  Check,
  Frame,
  GitCompareArrows,
  Keyboard,
  LoaderCircle,
  MessagesSquare,
  MousePointer2,
  PackageSearch,
  PencilRuler,
  Plus,
  Redo2,
  Ruler,
  Undo2,
} from "lucide-react";
import { Button } from "../../components/ui/button";
import { Segmented } from "../../components/ui/segmented";
import { Toggle } from "../../components/ui/toggle";
import { Hint, TooltipProvider } from "../../components/ui/tooltip";
import { Kbd } from "../../components/ui/kbd";
import { Separator } from "../../components/ui/separator";
import { Skeleton } from "../../components/ui/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { toast } from "../../components/ui/sonner";
import { isSessionEnded } from "../../data/api";
import { ThemeMenu } from "../../components/theme-menu";
import { useMediaQuery, usePreferences } from "../../lib/preferences";
import { isMac, isTypingTarget, cn } from "../../lib/utils";
import { roomBounds } from "../../lib/roomGeometry";
import { geometryUnits } from "../../lib/units";
import { EditorProvider, useEditor } from "../editor/EditorContext";
import { canRedo, canUndo, selectedItem } from "../editor/store";
import { ITEM_TYPE_OPTIONS, makeItem } from "../editor/catalog";
import { FloorPlan, openingName, type Candidate, type CornerRef, type ItemWarning } from "../plan/FloorPlan";
import { ITEM_ICONS } from "../plan/itemIcons";
import { useRoomChecks } from "../checks/useRoomChecks";
import { EMPTY_FIT_DRAFT, FitPanel, type FitDraft } from "../fit/FitPanel";
import { itemForSpot, useFitSearch, type FitRequest } from "../fit/useFitSearch";
import { Inspector } from "./Inspector";
import { WallInspector, type WallEnd } from "./WallInspector";
import { OpeningInspector, type OpeningEdit } from "./OpeningInspector";
import { ShortcutSheet } from "./ShortcutSheet";
import { ChatPanel } from "./ChatPanel";
import { ReviewBanner } from "./ReviewBanner";
import { CorrectSizeDialog, initialSizeDraft, RoomScaleNote, type SizeDraft } from "./CorrectSize";
import { DoorsToggle, useDoorsOpen } from "../view3d/DoorsToggle";
import { hasWebGL } from "../view3d/webgl";
import { itemKeyCommand } from "../editor/itemKeys";

const Room3D = lazy(() => import("../view3d/Room3D"));

export interface RoomWorkspaceProps {
  /** Room name shown in the top bar. */
  name: string;
  room: Room;
  /** Shared links and phones are view-only. */
  readOnly?: boolean;
  /** Persist the current layout. Omit to hide save controls. */
  /** `room` is what to store (dismissals pruned); `from` is the editor room it was made from, for `markSaved`. */
  onSave?: (room: Room, from: Room) => Promise<void>;
  /** Where the back arrow goes. */
  backTo?: { href: string; label: string };
  /** Per-item warnings. Omit to use the live checks from packages/geometry. */
  warnings?: Record<string, ItemWarning[]>;
  /** Extra ghost placements to draw (e.g. from the assistant). "Will it fit?" adds its own. */
  candidates?: Candidate[];
  /**
   * An earlier version of the room for the before/after overlay. Omit to compare
   * with the last saved layout.
   */
  compareRoom?: Room;
  /** What `compareRoom` is, for the toggle and legend, e.g. "the original scan". */
  compareLabel?: string;
  /** Assistant hook-up; without it the chat panel shows its empty, disabled state. */
  onChat?: (text: string) => void;
  chatUnavailableReason?: string;
  /** Small note under the room name, e.g. "Dev sample". */
  tag?: string;
  /** Extra top-bar controls (history, share). */
  headerActions?: ReactNode;
  /** Replaces the built-in assistant panel (the connected room page feeds messages). */
  renderChat?: (props: { onClose: () => void }) => ReactNode;
  /**
   * "Will it fit" size source (e.g. product link). `fill` puts a size into the typed fields; `clear` empties them.
   * Both drop the spots found for the previous size, which no longer describe what the form shows.
   */
  renderFitSizeSource?: (fill: (draft: FitDraft) => void, clear: () => void) => ReactNode;
  /** Imperative access for the connected page: load a server layout, mark saved, place an item, flash items. */
  handleRef?: Ref<WorkspaceHandle>;
  /** Told whenever unsaved local edits appear or go away. */
  onDirtyChange?: (dirty: boolean) => void;
}

export interface WorkspaceHandle {
  /** The room as currently edited. */
  room(): Room;
  dirty(): boolean;
  /** Replace the room with a server copy (no local undo history, not dirty). */
  load(room: Room): void;
  /** Apply `room` as one undoable, unsaved edit (e.g. restoring edits kept through a re-sign-in). */
  edit(room: Room, label: string): void;
  /** Drop unsaved edits: back to the last saved layout (not dirty). */
  revert(): Promise<void>;
  /** The server now holds `room` (e.g. a conflict re-save); `from` is the editor room it was made from, if pruned. */
  markSaved(room: Room, from?: Room): void;
  /** Add an item as an undoable local edit and select it; `save` saves it as a new version if nothing else is unsaved. */
  addItem(item: Item, opts?: { save?: boolean }): void;
  /** Flash these items on the plan for a moment. */
  highlight(ids: string[]): void;
  /** Run the normal save (same as the Save button). True once the room as it was is on the server. */
  save(): Promise<boolean>;
  /** Open the "Will it fit?" panel. */
  openFit(): void;
}

/** Thrown by `onSave` when the caller already told the user what went wrong (e.g. a conflict dialog). */
export class SaveHandledError extends Error {
  constructor() {
    super("save handled");
    this.name = "SaveHandledError";
  }
}

/** The room editor: top bar, tool rail, plan/3D canvas, inspector and chat. */
export function RoomWorkspace(props: RoomWorkspaceProps) {
  return (
    <EditorProvider room={props.room}>
      <TooltipProvider delayDuration={300}>
        <WorkspaceInner {...props} />
      </TooltipProvider>
    </EditorProvider>
  );
}

type SaveState = "saved" | "dirty" | "saving";
type Tool = "items" | "walls" | "fit";

function WorkspaceInner({
  name,
  readOnly: readOnlyProp,
  onSave,
  backTo,
  warnings: warningsProp,
  candidates: candidatesProp,
  compareRoom,
  compareLabel,
  onChat,
  chatUnavailableReason,
  tag,
  headerActions,
  renderChat,
  renderFitSizeSource,
  handleRef,
  onDirtyChange,
}: RoomWorkspaceProps) {
  const { state, dispatch } = useEditor();
  const { units, setUnits, resolvedTheme } = usePreferences();
  const isPhone = useMediaQuery("(max-width: 767px)");
  const readOnly = Boolean(readOnlyProp) || isPhone;
  const [view, setView] = useState<"plan" | "3d">("plan");
  // False while the 3D scene failed to show (its message replaces it); the 3D-only hint and toggle hide then too.
  const [sceneShown, setSceneShown] = useState(true);
  const show3dControls = view === "3d" && sceneShown && hasWebGL();
  // Which way the 3D camera faces (90° turns from plan north), so the arrow keys move items relative to the screen.
  const [heading3d, setHeading3d] = useState(0);
  // Leaving 3D unmounts the scene, so the next 3D open starts fresh (its boundary reports a new failure itself).
  useEffect(() => {
    if (view !== "3d") {
      setSceneShown(true);
      setHeading3d(0); // the next scene's camera starts facing north again
    }
  }, [view]);
  const [doorsOpen, setDoorsOpen] = useDoorsOpen();
  const [tool, setTool] = useState<Tool>("items");
  const [wallId, setWallId] = useState<string | null>(null);
  // The selected door, window or mirror (separate from the item selection; selecting one clears the other).
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [keepEnd, setKeepEnd] = useState<WallEnd>("a");
  const [showWallLengths, setShowWallLengths] = useState(true);
  const [showItemSizes, setShowItemSizes] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [compareOn, setCompareOn] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fitDraft, setFitDraft] = useState<FitDraft>(EMPTY_FIT_DRAFT);
  const [activeSpot, setActiveSpot] = useState<number | null>(null);
  // Correct the size: the dialog, its draft (kept while the user picks a wall on the plan) and wall picking.
  const [sizeOpen, setSizeOpen] = useState(false);
  const [sizeDraft, setSizeDraft] = useState<SizeDraft | null>(null);
  const [pickingWall, setPickingWall] = useState(false);
  const room = state.room;
  const item = selectedItem(state);
  const saveState: SaveState = saving ? "saving" : state.dirty ? "dirty" : "saved";

  // Live checks (deferred, so dragging stays smooth). A `warnings` prop overrides them.
  const live = useRoomChecks(room, units);
  const warnings = warningsProp ?? live.warnings;
  const levels = useMemo(() => {
    if (!warningsProp) return live.levels;
    const out: Record<string, "bad" | "warn"> = {};
    for (const [id, list] of Object.entries(warningsProp)) if (list.length) out[id] = list.some((w) => w.level === "bad") ? "bad" : "warn";
    return out;
  }, [warningsProp, live.levels]);

  // Fix walls: the outline is rebuilt from the current (not deferred) walls so gaps track every edit.
  const boundary = useMemo(() => buildBoundary(room.walls), [room.walls]);
  const outlineIssue = boundaryIssue(boundary, geometryUnits(units));
  const selectedWall = room.walls.find((w) => w.id === wallId) ?? null;
  // Gone after an undo, delete or conversion: then nothing is selected.
  const opening = openingId ? findOpening(room, openingId) : null;
  const selectedOpeningId = opening ? openingId : null;

  // Will it fit.
  const fit = useFitSearch(room, units);
  const fitCandidates = useMemo<Candidate[]>(() => {
    if (tool !== "fit" || fit.search.status === "idle" || !("result" in fit.search)) return [];
    return fit.search.result.spots.map((sp, i) => ({ center: sp.center, angle: sp.angle, size: sp.size, label: String(i + 1), active: i === activeSpot }));
  }, [tool, fit.search, activeSpot]);
  const candidates = useMemo(() => [...(candidatesProp ?? []), ...fitCandidates], [candidatesProp, fitCandidates]);

  // Before/after.
  const compareTarget = compareRoom ?? state.savedRoom;
  const compareName = compareLabel ?? (compareRoom ? "the earlier layout" : "the last save");
  // Against the last save: whenever the content differs (`dirty`), not just the object; an edit that ends where it
  // started has nothing to compare.
  const canCompare = compareRoom ? compareTarget !== room : state.dirty;
  const showCompare = compareOn && canCompare && view === "plan";

  const edit = useCallback(
    (make: () => Room, label: string, gesture?: string): boolean => {
      try {
        dispatch({ type: "applyRoomEdit", room: make(), label, gesture });
        return true;
      } catch (err) {
        toast.error("Couldn't make that change", { description: err instanceof Error ? err.message : undefined });
        return false;
      }
    },
    [dispatch],
  );

  // Dismissed warnings are saved with the room, so dismissing and restoring are ordinary undoable edits.
  const dismiss = useCallback(
    (refs: DismissRef[]) => edit(() => withDismissals(room, refs, new Date().toISOString()), "Dismiss warning"),
    [edit, room],
  );
  const restore = useCallback((keys: string[]) => edit(() => withoutDismissals(room, keys), "Restore warning"), [edit, room]);

  // A save already in flight: callers wait for it and get its result instead of a silent false.
  const inFlight = useRef<Promise<boolean> | null>(null);
  const save = useCallback(async (): Promise<boolean> => {
    if (!onSave) return false;
    if (inFlight.current) {
      // Wait for the running save; if edits made since are still unsaved, save those too.
      const ok = await inFlight.current;
      if (!ok) return false;
      return latest.current.state.dirty ? latest.current.save() : true;
    }
    if (!state.dirty) return true;
    // Dismissals whose items have since moved no longer hide anything: drop them so the list doesn't grow forever.
    const current = state.room;
    const snapshot = pruneDismissals(current);
    const run = async (): Promise<boolean> => {
      setSaving(true);
      try {
        await onSave(snapshot, current);
        dispatch({ type: "markSaved", room: snapshot, from: current });
        toast.success("Layout saved");
        return true;
      } catch (err) {
        if (err instanceof SaveHandledError) return false;
        toast.error("Couldn't save the layout", {
          description: err instanceof Error ? err.message : "Check your connection and try again.",
          // Signed out: trying again can't work until the user signs in again (the edits are kept for that).
          action: isSessionEnded(err) ? undefined : { label: "Try again", onClick: () => void save() },
        });
        return false;
      } finally {
        setSaving(false);
        inFlight.current = null;
      }
    };
    // Started on the next microtask, so the ref is set before `run` can finish and clear it.
    const p = Promise.resolve().then(run);
    inFlight.current = p;
    return p;
  }, [onSave, state.dirty, state.room, dispatch]);

  // Imperative hooks for the connected room page.
  const [highlightIds, setHighlightIds] = useState<string[]>([]);
  const latest = useRef({ state, save });
  latest.current = { state, save };
  useEffect(() => {
    if (!highlightIds.length) return;
    const t = window.setTimeout(() => setHighlightIds([]), 2600);
    return () => window.clearTimeout(t);
  }, [highlightIds]);
  useImperativeHandle(
    handleRef,
    () => ({
      room: () => latest.current.state.room,
      dirty: () => latest.current.state.dirty,
      load: (r) => dispatch({ type: "replaceRoom", room: r }),
      edit: (r, label) => dispatch({ type: "applyRoomEdit", room: r, label }),
      // Waits for a running save first, so the revert lands on the room the server actually has.
      revert: async () => {
        if (inFlight.current) await inFlight.current;
        dispatch({ type: "replaceRoom", room: latest.current.state.savedRoom });
      },
      markSaved: (r, from) => dispatch({ type: "markSaved", room: r, from }),
      addItem: (it, opts) => {
        // Saved on its own only when nothing else is unsaved; otherwise Save stores it with the rest.
        const clean = !latest.current.state.dirty;
        dispatch({ type: "addItem", item: it });
        if (opts?.save && clean) setSaveSoon(true);
      },
      highlight: (ids) => setHighlightIds([...ids]),
      save: () => latest.current.save(),
      openFit: () => setTool("fit"),
    }),
    [dispatch],
  );

  useEffect(() => onDirtyChange?.(state.dirty), [state.dirty, onDirtyChange]);

  // Accepting a "will it fit" spot (or an assistant candidate) saves it as a new version through the normal save,
  // but only when it is the sole unsaved change: other unsaved edits are never saved behind the user's back.
  const [saveSoon, setSaveSoon] = useState(false);
  useEffect(() => {
    if (!saveSoon || !state.dirty) return;
    setSaveSoon(false);
    void save();
  }, [saveSoon, state.dirty, save]);

  // A newly supplied comparison (a version from History, an assistant preview) turns the overlay on.
  const prevCompare = useRef(compareRoom);
  useEffect(() => {
    if (compareRoom && compareRoom !== prevCompare.current) {
      setCompareOn(true);
      setView("plan");
    }
    prevCompare.current = compareRoom;
  }, [compareRoom]);

  const openTool = (next: Tool) => {
    setTool(next);
    setOpeningId(null);
    if (next === "walls") {
      setView("plan");
      dispatch({ type: "select", id: null });
    }
    if (next !== "fit") {
      fit.reset();
      setActiveSpot(null);
    }
  };

  // Global shortcuts. The plan handles its own keys and marks them handled.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && k === "s") {
        e.preventDefault();
        void save();
      } else if (!readOnly && mod && k === "z") {
        e.preventDefault();
        dispatch({ type: e.shiftKey ? "redo" : "undo" });
      } else if (!readOnly && mod && k === "y") {
        e.preventDefault();
        dispatch({ type: "redo" });
      } else if (!readOnly && mod && k === "d" && state.selectedId) {
        e.preventDefault();
        dispatch({ type: "duplicateItem", id: state.selectedId });
      } else if (!readOnly && e.key === "?" && !mod) {
        e.preventDefault();
        setShortcutsOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dispatch, readOnly, save, state.selectedId]);

  // The plan's furniture keys, for the 3D view. Like the plan, they act only while the 3D view has focus (clicking
  // the scene gives it focus), so dialogs, toggles and panels keep their own keys. Drags in 3D orbit the camera, so
  // keys are the only way to edit there besides the inspector.
  const on3dKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") {
      // As on the plan: clear a selected door/window/mirror first, else the item.
      if (selectedOpeningId) {
        e.preventDefault();
        setOpeningId(null);
      } else if (state.selectedId) {
        e.preventDefault();
        dispatch({ type: "select", id: null });
      }
      return;
    }
    if (selectedOpeningId && (e.key === "Delete" || e.key === "Backspace")) {
      // As on the plan: Delete removes the selected door/window/mirror.
      if (!readOnly && show3dControls) {
        e.preventDefault();
        removeSelectedOpening(selectedOpeningId);
      }
      return;
    }
    // Same rule as the plan's `mode === "items"` (so furniture keys also work in Will it fit?).
    const editable = !readOnly && tool !== "walls" && !pickingWall && show3dControls;
    const it = editable && state.selectedId ? room.items.find((i) => i.id === state.selectedId) : undefined;
    // Arrows follow the camera: ArrowUp moves away from the viewer.
    const cmd = it ? itemKeyCommand(e.key, e.shiftKey, it, heading3d) : null;
    if (!it || !cmd) return;
    e.preventDefault();
    if (cmd.type === "move") dispatch({ type: "moveItem", id: it.id, center: cmd.center });
    else if (cmd.type === "rotate") dispatch({ type: "rotateItem", id: it.id, angle: cmd.angle });
    else dispatch({ type: "removeItem", id: it.id });
  };

  // Warn before leaving with unsaved edits.
  useEffect(() => {
    if (!state.dirty || !onSave) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [state.dirty, onSave]);

  const addItem = (type: ItemType) => {
    const b = roomBounds(room);
    const center: Vec2 = [Math.round(((b.minX + b.maxX) / 2) * 100) / 100, Math.round(((b.minY + b.maxY) / 2) * 100) / 100];
    // The clear spot nearest the middle of the room, so a new item never lands on top of another one.
    const it = makeItem(type, center, room.items.map((i) => i.id));
    dispatch({ type: "addItem", item: { ...it, center: freeCenter(room, it) ?? center } });
    openTool("items");
    setView("plan");
  };

  // A size from elsewhere (a product link) replaces the form; the spots shown were for the previous item.
  const fillFit = (d: FitDraft) => {
    setFitDraft(d);
    fit.reset();
    setActiveSpot(null);
  };

  const placeSpot = (spot: Spot, request: FitRequest) => {
    const newItem = itemForSpot(room, request, spot);
    const clean = !state.dirty;
    dispatch({ type: "addItem", item: newItem });
    openTool("items");
    if (onSave && !readOnly && clean) setSaveSoon(true);
    else toast.success(`${newItem.name} placed`, { action: { label: "Undo", onClick: () => dispatch({ type: "undo" }) } });
  };

  const openSizeDialog = () => {
    setSizeDraft(initialSizeDraft(room, units));
    setPickingWall(false);
    setSizeOpen(true);
  };
  const startPickingWall = () => {
    setSizeOpen(false);
    openTool("items");
    setView("plan");
    setPickingWall(true);
  };
  const pickWall = (id: string | null) => {
    if (!id) return;
    setSizeDraft((d) => (d ? { ...d, type: "wall", wallId: id } : d));
    setPickingWall(false);
    setSizeOpen(true);
  };
  const cancelPicking = () => {
    setPickingWall(false);
    setSizeOpen(true);
  };
  // Ordinary unsaved, undoable edits (the correction is part of the layout): Save stores them with the rest.
  const applySize = (m: TypedMeasurement) => {
    if (edit(() => applyScaleCorrection(room, m), "correct the sizes")) setSizeOpen(false);
  };
  const resetSize = () => void edit(() => resetScaleCorrection(room), "reset the size correction");

  const onMoveCorner = useCallback(
    (corner: CornerRef, to: Vec2, gesture?: string) => edit(() => moveCorner(room, corner, to), "move a corner", gesture),
    [edit, room],
  );

  // Doors, windows and mirrors.
  const selectOpening = useCallback(
    (id: string | null) => {
      setOpeningId(id);
      if (id) dispatch({ type: "select", id: null });
    },
    [dispatch],
  );
  useEffect(() => {
    if (state.selectedId) setOpeningId(null);
  }, [state.selectedId]);
  /** An undoable opening edit; when it returns a new id (convert, add) that opening becomes the selection. */
  const editOpening = useCallback(
    (make: OpeningEdit, label: string) => {
      let nextId: string | null = null;
      edit(() => {
        const out = make();
        if ("id" in out) {
          nextId = out.id;
          return out.room;
        }
        return out;
      }, label);
      if (nextId) selectOpening(nextId);
    },
    [edit, selectOpening],
  );
  const removeSelectedOpening = (id: string) => {
    const f = findOpening(room, id);
    if (f) editOpening(() => removeOpening(room, id), `Delete ${f.kind}`);
  };

  const mod = isMac ? "⌘" : "Ctrl";
  const undoLabel = state.lastLabel ? `Undo: ${state.lastLabel}` : "Undo";

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background">
      {/* Top bar */}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border bg-surface px-2 sm:gap-3 sm:px-3">
        {backTo && (
          <Hint label={backTo.label}>
            <Button asChild variant="quiet" size="icon" aria-label={backTo.label}>
              <Link to={backTo.href}>
                <ArrowLeft />
              </Link>
            </Button>
          </Hint>
        )}
        <div className="min-w-0 flex-1 sm:flex-none">
          <h1 className="truncate text-base font-semibold sm:max-w-64">{name}</h1>
          {tag && <p className="truncate text-xs text-muted-foreground">{tag}</p>}
        </div>

        <div className="hidden flex-1 justify-center sm:flex">
          <Segmented
            label="View"
            value={view}
            onValueChange={setView}
            options={[
              { value: "plan", label: <><Frame />Plan</> },
              { value: "3d", label: <><Box />3D</> },
            ]}
          />
        </div>

        <div className="flex items-center gap-1 sm:gap-2">
          <Segmented
            label="Units"
            size="sm"
            value={units}
            onValueChange={setUnits}
            options={[
              { value: "imperial", label: "ft-in", ariaLabel: "Feet and inches" },
              { value: "metric", label: "cm", ariaLabel: "Centimetres" },
            ]}
          />
          {!isPhone && (
            <Hint label={canCompare ? `Compare with ${compareName}` : `No changes since ${compareName}`}>
              {/* The span keeps the hint working while the toggle is disabled. */}
              <span>
                <Toggle
                  size="icon"
                  aria-label="Compare before and after"
                  pressed={showCompare}
                  disabled={!canCompare || view !== "plan"}
                  onPressedChange={setCompareOn}
                  className="size-9"
                >
                  <GitCompareArrows />
                </Toggle>
              </span>
            </Hint>
          )}
          {!readOnly && (
            <div className="hidden items-center md:flex">
              <Hint label={undoLabel} shortcut={<Kbd>{mod}Z</Kbd>}>
                <Button variant="quiet" size="icon" aria-label="Undo" disabled={!canUndo(state)} onClick={() => dispatch({ type: "undo" })}>
                  <Undo2 />
                </Button>
              </Hint>
              <Hint label="Redo" shortcut={<Kbd>{isMac ? "⇧⌘Z" : "Ctrl Y"}</Kbd>}>
                <Button variant="quiet" size="icon" aria-label="Redo" disabled={!canRedo(state)} onClick={() => dispatch({ type: "redo" })}>
                  <Redo2 />
                </Button>
              </Hint>
            </div>
          )}
          {onSave && !readOnly && (
            <div className="hidden items-center gap-2 md:flex">
              <SaveStatus state={saveState} />
              <Button variant={saveState === "dirty" ? "primary" : "secondary"} size="sm" onClick={() => void save()} disabled={saveState !== "dirty"}>
                Save
              </Button>
            </div>
          )}
          {headerActions}
          {/* A shared (view-only) page has no assistant: it can only change a room its owner is editing. */}
          {!isPhone && !readOnlyProp && (
            <Hint label={chatOpen ? "Hide assistant" : "Assistant"}>
              <Toggle size="icon" pressed={chatOpen} onPressedChange={setChatOpen} aria-label="Assistant" className="size-9">
                <MessagesSquare />
              </Toggle>
            </Hint>
          )}
          <ThemeMenu />
        </div>
      </header>
      {/* Where the sizes come from, right under the room title. */}
      <div className="shrink-0 border-b border-border bg-surface px-3 py-1.5 sm:px-4">
        <RoomScaleNote room={room} readOnly={readOnly} onCorrect={openSizeDialog} onReset={resetSize} />
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Tool rail */}
        {!readOnly && (
          <nav aria-label="Tools" className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-border bg-surface py-2">
            <Hint label="Select and move" shortcut={<Kbd>Esc</Kbd>} side="right">
              <Toggle size="icon" aria-label="Select and move" pressed={tool === "items"} onPressedChange={() => openTool("items")}>
                <MousePointer2 />
              </Toggle>
            </Hint>
            <DropdownMenu>
              <Hint label="Add item" side="right">
                <DropdownMenuTrigger asChild>
                  <Button variant="quiet" size="icon" className="size-10" aria-label="Add item">
                    <Plus className="size-[18px]" />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent side="right" align="start" className="w-52">
                <DropdownMenuLabel>Add to the room</DropdownMenuLabel>
                {ITEM_TYPE_OPTIONS.map((o) => {
                  const I = ITEM_ICONS[o.value];
                  return (
                    <DropdownMenuItem key={o.value} onSelect={() => addItem(o.value)}>
                      <I />
                      {o.label}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            <Hint label="Fix walls" side="right">
              <Toggle size="icon" aria-label="Fix walls" pressed={tool === "walls"} onPressedChange={(p) => openTool(p ? "walls" : "items")}>
                <PencilRuler />
              </Toggle>
            </Hint>
            <Hint label="Will it fit?" side="right">
              <Toggle size="icon" aria-label="Will it fit?" pressed={tool === "fit"} onPressedChange={(p) => openTool(p ? "fit" : "items")}>
                <PackageSearch />
              </Toggle>
            </Hint>
            <Separator className="my-1 w-8" />
            <Hint label="Wall lengths" side="right">
              <Toggle size="icon" aria-label="Show wall lengths" pressed={showWallLengths} onPressedChange={setShowWallLengths}>
                <Ruler />
              </Toggle>
            </Hint>
            <Hint label="Item sizes" side="right">
              {/* Named by its content, so the name contains the visible "W×D" (WCAG 2.5.3, label in name). */}
              <Toggle size="icon" pressed={showItemSizes} onPressedChange={setShowItemSizes}>
                <span className="sr-only">Show item sizes </span>
                <span className="text-xs font-semibold tabular">W×D</span>
              </Toggle>
            </Hint>
            <div className="flex-1" />
            <Hint label="Keyboard shortcuts" shortcut={<Kbd>?</Kbd>} side="right">
              <Button variant="quiet" size="icon" className="size-10" aria-label="Keyboard shortcuts" onClick={() => setShortcutsOpen(true)}>
                <Keyboard className="size-[18px]" />
              </Button>
            </Hint>
          </nav>
        )}

        {/* Canvas */}
        <main className="relative min-w-0 flex-1">
          {view === "plan" ? (
            <FloorPlan
              room={room}
              units={units}
              selectedId={state.selectedId}
              readOnly={readOnly}
              mode={tool === "walls" || pickingWall ? "walls" : "items"}
              selectedWallId={pickingWall ? (sizeDraft?.wallId ?? null) : wallId}
              onSelectWall={
                pickingWall
                  ? pickWall
                  : (id) => {
                      setWallId(id);
                      if (id) setOpeningId(null);
                    }
              }
              onMoveCorner={pickingWall ? undefined : onMoveCorner}
              selectedOpeningId={selectedOpeningId}
              onSelectOpening={tool === "fit" ? undefined : selectOpening}
              onRemoveOpening={removeSelectedOpening}
              gaps={tool === "walls" ? boundary.gaps : undefined}
              onCloseGap={(i) => {
                const gap = boundary.gaps[i];
                if (gap) edit(() => closeGap(room, gap), "close the gap");
              }}
              wallAnchor={tool === "walls" && selectedWall ? selectedWall[keepEnd] : null}
              warnings={warnings}
              onDismissWarning={(ref) => dismiss([ref])}
              candidates={candidates}
              compareRoom={showCompare ? compareTarget : null}
              showWallLengths={showWallLengths}
              showItemSizes={showItemSizes}
              onSelect={(id) => dispatch({ type: "select", id })}
              onMoveItem={(id, center, gesture) => dispatch({ type: "moveItem", id, center, gesture })}
              onRotateItem={(id, angle, gesture) => dispatch({ type: "rotateItem", id, angle, gesture })}
              onRemoveItem={(id) => dispatch({ type: "removeItem", id })}
              onUndo={() => dispatch({ type: "undo" })}
              onRedo={() => dispatch({ type: "redo" })}
              label={`Floor plan of ${name}`}
              insetTop={(room.review.length > 0 ? 56 + room.review.length * 22 : 0) + (pickingWall ? 44 : 0)}
              highlightIds={highlightIds}
            />
          ) : (
            <div
              // Focusable only while the scene shows; its "needs WebGL"/"couldn't show" message has nothing to operate.
              role={show3dControls ? "application" : undefined}
              aria-label={show3dControls ? `3D view of ${name}` : undefined}
              tabIndex={show3dControls ? 0 : undefined}
              onKeyDown={on3dKeyDown}
              onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
              className="size-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <Suspense fallback={<CanvasLoading />}>
                <Room3D
                  room={room}
                  selectedId={state.selectedId}
                  onSelect={(id) => dispatch({ type: "select", id })}
                  theme={resolvedTheme}
                  itemLevels={levels}
                  candidates={candidates}
                  doorsOpen={doorsOpen}
                  onShownChange={setSceneShown}
                  onHeadingChange={setHeading3d}
                  className="size-full"
                />
              </Suspense>
            </div>
          )}

          {show3dControls && room.doors.length > 0 && (
            <div className="absolute right-3 top-3">
              <DoorsToggle open={doorsOpen} onOpenChange={setDoorsOpen} />
            </div>
          )}

          <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-col items-start gap-2">
            <ReviewBanner reasons={room.review} />
            {pickingWall && (
              <div role="status" className="pointer-events-auto flex items-center gap-2 rounded-lg border border-primary/30 bg-primary-soft px-3 py-1.5 text-sm shadow-pop">
                Click the wall you measured
                <Button size="sm" variant="ghost" className="h-7" onClick={cancelPicking}>
                  Cancel
                </Button>
              </div>
            )}
            {/* View switch for phones (the top-bar control is hidden there). */}
            <div className="pointer-events-auto sm:hidden">
              <Segmented
                label="View"
                size="sm"
                value={view}
                onValueChange={setView}
                options={[
                  { value: "plan", label: "Plan" },
                  { value: "3d", label: "3D" },
                ]}
              />
            </div>
          </div>

          {showCompare && (
            <p
              role="status"
              className="pointer-events-none absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-surface/95 px-3 py-1 text-xs text-muted-foreground shadow-pop"
            >
              <svg width="18" height="8" aria-hidden className="shrink-0">
                <line x1="1" y1="4" x2="17" y2="4" stroke="var(--plan-compare)" strokeWidth="1.5" strokeDasharray="4 3" />
              </svg>
              Dashed: {compareName}
            </p>
          )}

          {show3dControls && (
            <p className="pointer-events-none absolute bottom-3 left-3 rounded-md bg-surface/90 px-2 py-1 text-xs text-muted-foreground shadow-pop">
              Drag to orbit, scroll to zoom, click furniture to select it
            </p>
          )}

          {isPhone && item && (
            <div className="absolute inset-x-3 bottom-14 rounded-lg border border-border bg-surface p-3 shadow-pop">
              <p className="font-semibold">{item.name}</p>
              {warnings[item.id]?.map((w, i) => (
                <p key={i} className={w.level === "bad" ? "text-sm text-danger" : "text-sm text-warning"}>
                  {w.message}
                </p>
              ))}
              {!readOnlyProp && <p className="text-sm text-muted-foreground">Open this room on a tablet or laptop to edit it.</p>}
            </div>
          )}
          {isPhone && opening && (
            <div className="absolute inset-x-3 bottom-14 rounded-lg border border-border bg-surface p-3 shadow-pop">
              <p className="font-semibold">{openingName(opening.opening, units)}</p>
              {!readOnlyProp && <p className="text-sm text-muted-foreground">Open this room on a tablet or laptop to edit it.</p>}
            </div>
          )}
        </main>

        {!isPhone && (
          <div className="w-72 shrink-0 lg:w-80">
            {opening && tool !== "fit" ? (
              <OpeningInspector
                key={opening.opening.id}
                room={room}
                found={opening}
                units={units}
                readOnly={readOnly}
                onEdit={editOpening}
                onClose={() => setOpeningId(null)}
              />
            ) : tool === "walls" ? (
              <WallInspector
                room={room}
                boundary={boundary}
                boundaryIssue={outlineIssue}
                wallId={wallId}
                onSelectWall={setWallId}
                keepEnd={keepEnd}
                onKeepEndChange={setKeepEnd}
                units={units}
                onEdit={(make, label) => edit(make, label)}
                onAddOpening={(id, kind) => editOpening(() => addOpening(room, id, kind), kind === "door" ? "Add door" : "Add window")}
                readOnly={readOnly}
              />
            ) : tool === "fit" ? (
              <FitPanel
                units={units}
                search={fit.search}
                onSearch={(req) => {
                  setActiveSpot(null);
                  fit.run(req);
                }}
                onPlace={placeSpot}
                onClose={() => openTool("items")}
                activeSpot={activeSpot}
                onActiveSpotChange={setActiveSpot}
                draft={fitDraft}
                onDraftChange={setFitDraft}
                sizeSource={renderFitSizeSource?.(fillFit, () => fillFit(EMPTY_FIT_DRAFT))}
              />
            ) : (
              <Inspector
                room={room}
                item={item}
                units={units}
                dispatch={dispatch}
                readOnly={readOnly}
                warnings={item ? warnings[item.id] : undefined}
                checks={live.checks}
                dismissed={live.dismissed}
                onDismiss={dismiss}
                onRestore={restore}
              />
            )}
          </div>
        )}

        {chatOpen && !isPhone && !readOnlyProp && (
          <div className="absolute top-14 right-0 bottom-0 z-20 w-80 shadow-pop xl:static xl:z-auto xl:shadow-none">
            {renderChat ? (
              renderChat({ onClose: () => setChatOpen(false) })
            ) : (
              <ChatPanel
                onClose={() => setChatOpen(false)}
                onSend={onChat}
                unavailableReason={chatUnavailableReason ?? "The assistant isn't connected for this room."}
              />
            )}
          </div>
        )}
      </div>

      <ShortcutSheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      {sizeDraft && (
        <CorrectSizeDialog
          open={sizeOpen}
          onOpenChange={setSizeOpen}
          room={room}
          units={units}
          draft={sizeDraft}
          onDraftChange={setSizeDraft}
          onPickWall={startPickingWall}
          onApply={applySize}
        />
      )}
    </div>
  );
}

function SaveStatus({ state }: { state: SaveState }) {
  return (
    <span role="status" aria-live="polite" className={cn("flex items-center gap-1.5 text-sm", state === "dirty" ? "text-foreground" : "text-muted-foreground")}>
      {state === "saving" ? (
        <>
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
          Saving
        </>
      ) : state === "dirty" ? (
        <>
          <span className="size-1.5 rounded-full bg-warning" aria-hidden />
          Unsaved changes
        </>
      ) : (
        <>
          <Check className="size-3.5" aria-hidden />
          Saved
        </>
      )}
    </span>
  );
}

function CanvasLoading() {
  return (
    <div className="grid size-full place-items-center bg-[var(--plan-bg)]" role="status">
      <div className="grid justify-items-center gap-3">
        <Skeleton className="h-28 w-44" />
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          Loading 3D view
        </span>
      </div>
    </div>
  );
}

