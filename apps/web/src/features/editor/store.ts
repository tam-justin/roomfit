import type { Item, ItemType, Room, Vec2 } from "@roomfit/schema";
import { copyCenter, copyName } from "@roomfit/geometry";
import { add, distToSegment, itemBackDir, scale } from "../../lib/roomGeometry";
import { ITEM_CATALOG, nextId } from "./catalog";

/**
 * Editor state for one room. Pure reducer: every action returns a new state and
 * never mutates the old one, so undo is just a stack of earlier Room objects.
 *
 * History: each room-changing action pushes the previous room onto `past`
 * (capped at HISTORY_LIMIT) and clears `future`. Actions that carry the same
 * `gesture` key as the previous change are folded into one undo step, so a drag
 * that fires 60 moveItem actions undoes in one go.
 *
 * Dirty: `dirty` is true when `room` differs in content from the last room that was
 * saved or loaded, so undoing back to the saved state, or an edit that ends where it
 * started (duplicate then delete, Reset), clears it.
 */

export const HISTORY_LIMIT = 100;
const TAU = Math.PI * 2;

export interface EditorState {
  room: Room;
  selectedId: string | null;
  past: Room[];
  future: Room[];
  /** Room as last loaded or saved. */
  savedRoom: Room;
  dirty: boolean;
  /** Gesture key of the most recent change, for coalescing drags into one undo step. */
  lastGesture: string | null;
  /**
   * Label of the change that produced `room` when it came from `applyRoomEdit`
   * (e.g. "close the gap"), so the undo button can say what it undoes. Null after
   * any other change, undo or redo.
   */
  lastLabel: string | null;
}

/** Optional gesture key: consecutive actions with the same key make one undo step. */
interface Gesture {
  gesture?: string;
}

export type EditorAction =
  | ({ type: "moveItem"; id: string; center: Vec2 } & Gesture)
  | ({ type: "rotateItem"; id: string; angle: number } & Gesture)
  | ({ type: "resizeItem"; id: string; size: [number, number, number] } & Gesture)
  | { type: "retypeItem"; id: string; itemType: ItemType }
  | { type: "renameItem"; id: string; name: string }
  | { type: "addItem"; item: Item }
  | { type: "duplicateItem"; id: string }
  | { type: "removeItem"; id: string }
  | { type: "replaceRoom"; room: Room; keepHistory?: boolean }
  /** An undoable whole-room edit (fix walls, will-it-fit). `label` names it, e.g. "move a corner". */
  | ({ type: "applyRoomEdit"; room: Room; label: string } & Gesture)
  | { type: "select"; id: string | null }
  | { type: "undo" }
  | { type: "redo" }
  /**
   * `room` is what the server now holds. `from` is the editor room it was made from when the save tidied it
   * (stale dismissals pruned): if the editor still shows `from`, it switches to `room` without an undo step.
   */
  | { type: "markSaved"; room?: Room; from?: Room };

export function createEditorState(room: Room): EditorState {
  return { room, selectedId: null, past: [], future: [], savedRoom: room, dirty: false, lastGesture: null, lastLabel: null };
}

/** Wrap an angle into [0, 2π). */
export function normalizeAngle(a: number): number {
  const r = a % TAU;
  const out = r < 0 ? r + TAU : r;
  // Values within float noise of 2π become 0.
  return Math.abs(out - TAU) < 1e-9 ? 0 : out;
}

function updateItem(room: Room, id: string, fn: (it: Item) => Item): Room {
  let changed = false;
  const items = room.items.map((it) => {
    if (it.id !== id) return it;
    const next = fn(it);
    if (next !== it) changed = true;
    return next;
  });
  return changed ? { ...room, items } : room;
}

/** Push a new room onto history, honouring gesture coalescing and the cap. */
function commit(
  state: EditorState,
  room: Room,
  gesture: string | undefined,
  selectedId = state.selectedId,
  label: string | null = null,
): EditorState {
  if (room === state.room) return selectedId === state.selectedId ? state : { ...state, selectedId };
  const coalesce = gesture !== undefined && gesture === state.lastGesture && state.past.length > 0;
  const past = coalesce ? state.past : [...state.past, state.room].slice(-HISTORY_LIMIT);
  return {
    ...state,
    room,
    past,
    future: [],
    selectedId,
    dirty: !sameRoom(room, state.savedRoom),
    lastGesture: gesture ?? null,
    lastLabel: label,
  };
}

/**
 * Same content as JSON would see it (a key set to undefined counts as missing). Edits copy only the parts they
 * change, so the reference check skips every untouched wall and item and this stays cheap during a drag.
 */
export function sameRoom(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameRoom(v, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
  const ak = keys(ao);
  return ak.length === keys(bo).length && ak.every((k) => Object.hasOwn(bo, k) && sameRoom(ao[k], bo[k]));
}

function sameVec(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case "moveItem": {
      const room = updateItem(state.room, action.id, (it) =>
        sameVec(it.center, action.center) ? it : { ...it, center: [action.center[0], action.center[1]] },
      );
      return commit(state, room, action.gesture);
    }
    case "rotateItem": {
      const angle = normalizeAngle(action.angle);
      const room = updateItem(state.room, action.id, (it) => (it.angle === angle ? it : { ...it, angle }));
      return commit(state, room, action.gesture);
    }
    case "resizeItem": {
      if (!action.size.every((v) => Number.isFinite(v) && v > 0)) return state;
      // A size typed or confirmed by the user is the user's size: it no longer needs checking.
      let room = updateItem(state.room, action.id, (it) =>
        sameVec(it.size, action.size) && (it.size_source === "user" || it.size_source === "product") && !it.check
          ? it
          : { ...it, size: [action.size[0], action.size[1], action.size[2]], size_source: "user", check: false, check_reason: null },
      );
      room = forgetCorrectedSize(room, action.id);
      return commit(state, room, action.gesture);
    }
    case "retypeItem": {
      const room = updateItem(state.room, action.id, (it) => {
        if (it.type === action.itemType) return it;
        // Keep custom names; replace names that were just the old type's label.
        const name = it.name === ITEM_CATALOG[it.type].label ? ITEM_CATALOG[action.itemType].label : it.name;
        return { ...it, type: action.itemType, name };
      });
      return commit(state, room, undefined);
    }
    case "renameItem": {
      const name = action.name.trim().slice(0, 60);
      if (!name) return state;
      const room = updateItem(state.room, action.id, (it) => (it.name === name ? it : { ...it, name }));
      return commit(state, room, undefined);
    }
    case "addItem": {
      if (state.room.items.some((it) => it.id === action.item.id)) return state;
      const room = { ...state.room, items: [...state.room.items, action.item] };
      return commit(state, room, undefined, action.item.id);
    }
    case "duplicateItem": {
      const src = state.room.items.find((it) => it.id === action.id);
      if (!src) return state;
      const id = nextId(src.type, state.room.items.map((it) => it.id));
      // Beside the original at the nearest clear spot (see copyCenter), so the copy doesn't start out overlapping it.
      // A name of its own ("Tall wardrobe 2"), so checks don't read "Tall wardrobe overlaps the tall wardrobe".
      const center = copyCenter(state.room, src);
      const copy: Item = {
        ...src,
        id,
        name: copyName(src.name, state.room.items.map((it) => it.name)),
        center,
        // The copy moves with the original's wall (Fix walls) only if it still stands with its back against it.
        back_wall_id: backAgainst(state.room, src.back_wall_id, center, src) ? src.back_wall_id : null,
        origin: "user",
        rules: [...src.rules],
        size: [...src.size],
      };
      const room = { ...state.room, items: [...state.room.items, copy] };
      return commit(state, room, undefined, id);
    }
    case "removeItem": {
      if (!state.room.items.some((it) => it.id === action.id)) return state;
      const room = { ...state.room, items: state.room.items.filter((it) => it.id !== action.id) };
      return commit(state, room, undefined, state.selectedId === action.id ? null : state.selectedId);
    }
    case "replaceRoom": {
      if (action.keepHistory) {
        const next = commit(state, action.room, undefined);
        return { ...next, selectedId: selectionIn(action.room, state.selectedId) };
      }
      return { ...createEditorState(action.room), selectedId: selectionIn(action.room, state.selectedId) };
    }
    case "applyRoomEdit": {
      return commit(state, action.room, action.gesture, selectionIn(action.room, state.selectedId), action.label);
    }
    case "select": {
      const id = action.id === null ? null : selectionIn(state.room, action.id);
      return id === state.selectedId ? state : { ...state, selectedId: id };
    }
    case "undo": {
      const prev = state.past[state.past.length - 1];
      if (!prev) return state;
      return {
        ...state,
        room: prev,
        past: state.past.slice(0, -1),
        future: [state.room, ...state.future].slice(0, HISTORY_LIMIT),
        selectedId: selectionIn(prev, state.selectedId),
        dirty: !sameRoom(prev, state.savedRoom),
        lastGesture: null,
        lastLabel: null,
      };
    }
    case "redo": {
      const next = state.future[0];
      if (!next) return state;
      return {
        ...state,
        room: next,
        past: [...state.past, state.room].slice(-HISTORY_LIMIT),
        future: state.future.slice(1),
        selectedId: selectionIn(next, state.selectedId),
        dirty: !sameRoom(next, state.savedRoom),
        lastGesture: null,
        lastLabel: null,
      };
    }
    case "markSaved": {
      // `room` is what was sent; edits made while the save was in flight stay (and stay dirty).
      const saved = action.room ?? state.room;
      const room = action.from !== undefined && state.room === action.from ? saved : state.room;
      return { ...state, room, savedRoom: saved, dirty: !sameRoom(room, saved), lastGesture: null };
    }
  }
}

/**
 * A size typed or confirmed while a size correction is on is the user's: drop it from the correction's originals so
 * Reset leaves it alone even when the number didn't change (the position's original stays).
 */
function forgetCorrectedSize(room: Room, id: string): Room {
  const sc = room.scale_correction;
  const orig = sc?.originals.items[id];
  if (!sc || !orig?.size) return room;
  const items = { ...sc.originals.items, [id]: { center: orig.center } };
  return { ...room, scale_correction: { ...sc, originals: { ...sc.originals, items } } };
}

/** Is the back of `it`, standing at `center`, within 15 cm of wall `wallId` (as Will-it-fit decides it)? */
function backAgainst(room: Room, wallId: string | null, center: Vec2, it: Item): boolean {
  const wall = wallId ? room.walls.find((w) => w.id === wallId) : undefined;
  if (!wall) return false;
  const backMid = add(center, scale(itemBackDir(it.angle), it.size[1] / 2));
  return distToSegment(backMid, wall.a, wall.b) < 0.15;
}

function selectionIn(room: Room, id: string | null): string | null {
  return id !== null && room.items.some((it) => it.id === id) ? id : null;
}

export function selectedItem(state: EditorState): Item | null {
  return state.selectedId ? (state.room.items.find((it) => it.id === state.selectedId) ?? null) : null;
}

export const canUndo = (s: EditorState) => s.past.length > 0;
export const canRedo = (s: EditorState) => s.future.length > 0;
