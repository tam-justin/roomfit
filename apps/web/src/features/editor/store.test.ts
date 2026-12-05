import { describe, expect, it } from "vitest";
import { sizeProblem, type Room } from "@roomfit/schema";
import { applyScaleCorrection, moveCorner, resetScaleCorrection, roomProblems, setWallLength } from "@roomfit/geometry";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { ITEM_ICONS } from "../plan/itemIcons";
import { add, distToSegment, itemBackDir, scale } from "../../lib/roomGeometry";
import { ITEM_TYPE_OPTIONS, makeItem, nextId } from "./catalog";
import { canRedo, canUndo, createEditorState, editorReducer, HISTORY_LIMIT, normalizeAngle, selectedItem, type EditorAction, type EditorState } from "./store";

const room: Room = SAMPLE_ROOMS[0]!.room;
const run = (s: EditorState, ...actions: EditorAction[]) => actions.reduce(editorReducer, s);
const find = (s: EditorState, id: string) => s.room.items.find((i) => i.id === id);

describe("editorReducer", () => {
  it("starts clean with no history", () => {
    const s = createEditorState(room);
    expect(s.dirty).toBe(false);
    expect(canUndo(s)).toBe(false);
    expect(canRedo(s)).toBe(false);
    expect(s.selectedId).toBeNull();
  });

  it("moveItem moves, records history and marks dirty without mutating the input", () => {
    const s0 = createEditorState(room);
    const s1 = run(s0, { type: "moveItem", id: "bed-1", center: [1, 1] });
    expect(find(s1, "bed-1")!.center).toEqual([1, 1]);
    expect(room.items.find((i) => i.id === "bed-1")!.center).toEqual([1.8, 2.18]);
    expect(s1.dirty).toBe(true);
    expect(s1.past).toHaveLength(1);
  });

  it("ignores no-op and unknown-id moves", () => {
    const s0 = createEditorState(room);
    expect(run(s0, { type: "moveItem", id: "bed-1", center: [1.8, 2.18] })).toBe(s0);
    expect(run(s0, { type: "moveItem", id: "nope", center: [0, 0] })).toBe(s0);
  });

  it("folds actions with the same gesture into one undo step", () => {
    const s = run(
      createEditorState(room),
      { type: "moveItem", id: "bed-1", center: [1, 1], gesture: "g1" },
      { type: "moveItem", id: "bed-1", center: [1.1, 1], gesture: "g1" },
      { type: "moveItem", id: "bed-1", center: [1.2, 1], gesture: "g1" },
      { type: "moveItem", id: "bed-1", center: [2, 2], gesture: "g2" },
    );
    expect(s.past).toHaveLength(2);
    const u1 = run(s, { type: "undo" });
    expect(find(u1, "bed-1")!.center).toEqual([1.2, 1]);
    const u2 = run(u1, { type: "undo" });
    expect(find(u2, "bed-1")!.center).toEqual([1.8, 2.18]);
  });

  it("rotateItem normalises the angle into [0, 2π)", () => {
    const s = run(createEditorState(room), { type: "rotateItem", id: "desk-1", angle: -Math.PI / 2 });
    expect(find(s, "desk-1")!.angle).toBeCloseTo((3 * Math.PI) / 2);
    expect(normalizeAngle(2 * Math.PI)).toBe(0);
    expect(normalizeAngle(5 * Math.PI)).toBeCloseTo(Math.PI);
  });

  it("resizeItem sets the size, marks it as the user's and clears the check flag", () => {
    const office = SAMPLE_ROOMS[1]!.room;
    const s = run(createEditorState(office), { type: "resizeItem", id: "tv_stand-1", size: [1.4, 0.4, 0.5] });
    const it = find(s, "tv_stand-1")!;
    expect(it.size).toEqual([1.4, 0.4, 0.5]);
    expect(it.size_source).toBe("user");
    expect(it.check).toBe(false);
    expect(it.check_reason).toBeNull();
  });

  it("resizeItem rejects non-positive sizes", () => {
    const s0 = createEditorState(room);
    expect(run(s0, { type: "resizeItem", id: "bed-1", size: [0, 2, 0.5] })).toBe(s0);
  });

  it("retypeItem changes the type and swaps a default name", () => {
    const s = run(createEditorState(room), { type: "retypeItem", id: "dresser-1", itemType: "cabinet" });
    expect(find(s, "dresser-1")!.type).toBe("cabinet");
    expect(find(s, "dresser-1")!.name).toBe("Cabinet");
    const s2 = run(createEditorState(room), { type: "retypeItem", id: "chair-1", itemType: "sofa" });
    expect(find(s2, "chair-1")!.name).toBe("Desk chair"); // custom name kept
  });

  it("renameItem trims and ignores empty names", () => {
    const s0 = createEditorState(room);
    const s = run(s0, { type: "renameItem", id: "bed-1", name: "  Queen bed " });
    expect(find(s, "bed-1")!.name).toBe("Queen bed");
    expect(run(s0, { type: "renameItem", id: "bed-1", name: "   " })).toBe(s0);
  });

  it("addItem appends and selects the new item", () => {
    const item = makeItem("bookshelf", [1, 1], room.items.map((i) => i.id));
    const s = run(createEditorState(room), { type: "addItem", item });
    expect(s.room.items).toHaveLength(room.items.length + 1);
    expect(s.selectedId).toBe("bookshelf-1");
    expect(selectedItem(s)!.size_source).toBe("standard");
    expect(run(s, { type: "addItem", item })).toBe(s); // duplicate id ignored
  });

  it("duplicateItem copies with a fresh id beside the original, clear of everything, and selects it", () => {
    const s = run(createEditorState(room), { type: "duplicateItem", id: "nightstand-1" });
    const copy = find(s, "nightstand-3")!;
    expect(copy).toBeDefined();
    expect(copy.origin).toBe("user");
    expect(s.selectedId).toBe("nightstand-3");
    expect(roomProblems(s.room)[copy.id]).toEqual([]);
    // Right next to the original: within one footprint plus one 10 cm grid step.
    const src = find(s, "nightstand-1")!;
    expect(Math.hypot(copy.center[0] - src.center[0], copy.center[1] - src.center[1])).toBeLessThanOrEqual(Math.hypot(src.size[0], src.size[1]) + 0.1);
  });

  it("duplicateItem keeps a copy of furniture against a wall inside the room and off the original", () => {
    const s = run(createEditorState(room), { type: "duplicateItem", id: "desk-1" });
    const copy = s.room.items.find((it) => it.id === s.selectedId)!;
    expect(roomProblems(s.room)[copy.id]!.filter((p) => p.code === "outside_room" || p.code === "overlap")).toEqual([]);
  });

  it("duplicateItem keeps the original's back wall only while the copy's back is against it", () => {
    // The desk backs onto w2 (x = 3.6): a copy beside it along that wall keeps w2; one moved off it doesn't.
    const s = run(createEditorState(room), { type: "duplicateItem", id: "desk-1" });
    const copy = s.room.items.find((it) => it.id === s.selectedId)!;
    const w2 = room.walls.find((w) => w.id === "w2")!;
    const back = add(copy.center, scale(itemBackDir(copy.angle), copy.size[1] / 2));
    expect(copy.back_wall_id).toBe(distToSegment(back, w2.a, w2.b) < 0.15 ? "w2" : null);
    // Moved off the wall by hand: a fresh duplicate of a desk placed mid-room carries no wall.
    const mid = run(createEditorState(room), { type: "moveItem", id: "desk-1", center: [1.8, 1.6] }, { type: "duplicateItem", id: "desk-1" });
    expect(mid.room.items.find((it) => it.id === mid.selectedId)!.back_wall_id).toBeNull();
  });

  it("resizeItem to the same size keeps a product page's size as it is", () => {
    const product: Room = { ...room, items: room.items.map((it) => (it.id === "desk-1" ? { ...it, size_source: "product" as const } : it)) };
    const desk = product.items.find((it) => it.id === "desk-1")!;
    const s = run(createEditorState(product), { type: "resizeItem", id: "desk-1", size: [...desk.size] });
    expect(find(s, "desk-1")!.size_source).toBe("product");
    expect(s.dirty).toBe(false);
  });

  it("dirty follows content, not identity: duplicate then delete, or an edit that puts things back, is clean", () => {
    const dupDel = run(createEditorState(room), { type: "duplicateItem", id: "desk-1" }, { type: "removeItem", id: "desk-2" });
    expect(dupDel.room).not.toBe(room);
    expect(dupDel.dirty).toBe(false);
    const back = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] }, { type: "moveItem", id: "bed-1", center: [1.8, 2.18] });
    expect(back.dirty).toBe(false);
    const restored = run(createEditorState(room), { type: "applyRoomEdit", room: structuredClone(room), label: "reset" });
    expect(restored.dirty).toBe(false);
    expect(run(dupDel, { type: "moveItem", id: "bed-1", center: [1, 1] }).dirty).toBe(true);
  });

  it("duplicateItem names the copy with the next free number", () => {
    const named = (names: string[]): Room => ({ ...room, items: names.map((name, i) => ({ ...room.items[0]!, id: `chair-${i + 1}`, type: "chair", name })) });
    const copyOf = (r: Room, id: string) => {
      const s = run(createEditorState(r), { type: "duplicateItem", id });
      return s.room.items.find((it) => it.id === s.selectedId)!.name;
    };
    expect(copyOf(named(["Tall wardrobe"]), "chair-1")).toBe("Tall wardrobe 2");
    expect(copyOf(named(["Chair 2", "Chair 3"]), "chair-1")).toBe("Chair 4");
    // Undo removes the copy and its name with it.
    const s = run(createEditorState(named(["Desk"])), { type: "duplicateItem", id: "chair-1" }, { type: "undo" });
    expect(s.room.items.map((it) => it.name)).toEqual(["Desk"]);
  });

  it("removeItem deletes and clears the selection if it was selected", () => {
    const s = run(createEditorState(room), { type: "select", id: "bed-1" }, { type: "removeItem", id: "bed-1" });
    expect(find(s, "bed-1")).toBeUndefined();
    expect(s.selectedId).toBeNull();
  });

  it("select ignores unknown ids", () => {
    const s = run(createEditorState(room), { type: "select", id: "ghost" });
    expect(s.selectedId).toBeNull();
  });

  it("replaceRoom resets history by default and can keep it", () => {
    const office = SAMPLE_ROOMS[1]!.room;
    const edited = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] });
    const reset = run(edited, { type: "replaceRoom", room: office });
    expect(reset.room).toBe(office);
    expect(reset.past).toHaveLength(0);
    expect(reset.dirty).toBe(false);
    const kept = run(edited, { type: "replaceRoom", room: office, keepHistory: true });
    expect(kept.past).toHaveLength(2);
    expect(kept.dirty).toBe(true);
  });

  it("undo and redo walk the history and track dirty against the saved room", () => {
    const s1 = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] }, { type: "removeItem", id: "desk-1" });
    const u1 = run(s1, { type: "undo" });
    expect(find(u1, "desk-1")).toBeDefined();
    expect(canRedo(u1)).toBe(true);
    const u2 = run(u1, { type: "undo" });
    expect(u2.room).toBe(room);
    expect(u2.dirty).toBe(false);
    expect(run(u2, { type: "undo" })).toBe(u2);
    const r1 = run(u2, { type: "redo" }, { type: "redo" });
    expect(find(r1, "desk-1")).toBeUndefined();
    expect(r1.dirty).toBe(true);
    expect(run(r1, { type: "redo" })).toBe(r1);
  });

  it("a new edit after undo clears the redo stack", () => {
    const s = run(
      createEditorState(room),
      { type: "moveItem", id: "bed-1", center: [1, 1] },
      { type: "undo" },
      { type: "moveItem", id: "bed-1", center: [2, 2] },
    );
    expect(canRedo(s)).toBe(false);
  });

  it("caps history at 100 steps", () => {
    let s = createEditorState(room);
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) s = run(s, { type: "moveItem", id: "bed-1", center: [i * 0.01, 1] });
    expect(s.past).toHaveLength(HISTORY_LIMIT);
  });

  it("markSaved clears dirty and makes the current room the save point", () => {
    const s = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] }, { type: "markSaved" });
    expect(s.dirty).toBe(false);
    const back = run(s, { type: "undo" });
    expect(back.dirty).toBe(true);
  });

  it("markSaved keeps edits made while the save was in flight", () => {
    const editing = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] });
    const snapshot = editing.room; // sent to the server
    const during = run(editing, { type: "moveItem", id: "desk-1", center: [2, 2] }); // user keeps dragging
    const s = run(during, { type: "markSaved", room: snapshot }); // the PUT resolves
    expect(find(s, "desk-1")!.center).toEqual([2, 2]);
    expect(find(s, "bed-1")!.center).toEqual([1, 1]);
    expect(s.savedRoom).toBe(snapshot);
    expect(s.dirty).toBe(true);
    expect(s.past).toBe(during.past);
    // Undoing the in-flight edit lands on the saved room, which is clean.
    expect(run(s, { type: "undo" }).dirty).toBe(false);
  });

  it("markSaved with `from` swaps in the tidied room the server holds, unless the user kept editing", () => {
    const editing = run(createEditorState(room), { type: "moveItem", id: "bed-1", center: [1, 1] });
    const tidied: Room = { ...editing.room, dismissed: [] };
    const s = run(editing, { type: "markSaved", room: tidied, from: editing.room });
    expect(s.room).toBe(tidied);
    expect(s.dirty).toBe(false);
    expect(s.past).toBe(editing.past);
    const during = run(editing, { type: "moveItem", id: "desk-1", center: [2, 2] });
    const s2 = run(during, { type: "markSaved", room: tidied, from: editing.room });
    expect(s2.room).toBe(during.room);
    expect(s2.dirty).toBe(true);
  });
});

describe("applyRoomEdit", () => {
  const lengthened = (r: Room): Room => setWallLength(r, "w1", 4, "a");

  it("applies a whole-room edit as one undoable step with its label", () => {
    const s0 = createEditorState(room);
    const edited = lengthened(room);
    const s1 = run(s0, { type: "applyRoomEdit", room: edited, label: "set the wall length" });
    expect(s1.room).toBe(edited);
    expect(s1.dirty).toBe(true);
    expect(s1.lastLabel).toBe("set the wall length");
    expect(canUndo(s1)).toBe(true);

    const s2 = run(s1, { type: "undo" });
    expect(s2.room).toBe(room);
    expect(s2.dirty).toBe(false);
    expect(s2.lastLabel).toBeNull();

    const s3 = run(s2, { type: "redo" });
    expect(s3.room).toBe(edited);
  });

  it("folds a corner drag into one undo step and keeps a still-present selection", () => {
    let s = run(createEditorState(room), { type: "select", id: "bed-1" });
    for (const x of [3.7, 3.8, 3.9]) {
      s = run(s, { type: "applyRoomEdit", room: moveCorner(s.room, { wallId: "w1", end: "b" }, [x, 0]), label: "move a corner", gesture: "corner-1" });
    }
    expect(s.past).toHaveLength(1);
    expect(s.selectedId).toBe("bed-1");
    expect(run(s, { type: "undo" }).room).toBe(room);
  });

  it("drops the selection when the edited room no longer has the item, and ignores no-op edits", () => {
    const s0 = run(createEditorState(room), { type: "select", id: "bed-1" });
    const without = { ...room, items: room.items.filter((i) => i.id !== "bed-1") };
    expect(run(s0, { type: "applyRoomEdit", room: without, label: "x" }).selectedId).toBeNull();
    expect(run(s0, { type: "applyRoomEdit", room: s0.room, label: "x" })).toBe(s0);
  });

  it("clears the label after an ordinary change", () => {
    const s = run(
      createEditorState(room),
      { type: "applyRoomEdit", room: lengthened(room), label: "set the wall length" },
      { type: "moveItem", id: "bed-1", center: [1, 1] },
    );
    expect(s.lastLabel).toBeNull();
  });
});

describe("nextId", () => {
  it("returns the first free numbered id", () => {
    expect(nextId("bed", ["bed-1", "bed-2", "bed-4"])).toBe("bed-3");
    expect(nextId("desk", [])).toBe("desk-1");
  });
});

describe("catalog", () => {
  it("offers a headboard with a standard size, an icon and a type option", () => {
    const hb = makeItem("headboard", [1, 2], []);
    expect(hb).toMatchObject({ id: "headboard-1", type: "headboard", name: "Headboard", size: [1.6, 0.1, 1.1], size_source: "standard" });
    expect(ITEM_TYPE_OPTIONS).toContainEqual({ value: "headboard", label: "Headboard" });
    expect(ITEM_ICONS.headboard).toBeTruthy();
    expect(sizeProblem(hb)).toBeNull();
  });

  it("retyping an item to headboard swaps the default name", () => {
    const s = run(createEditorState(room), { type: "retypeItem", id: "bed-1", itemType: "headboard" });
    expect(find(s, "bed-1")).toMatchObject({ type: "headboard", name: "Headboard" });
  });
});

describe("size correction and the user's sizes", () => {
  const AT = "2026-11-28T12:00:00.000Z";
  // Wall w2 (3.2 m) typed as 304 cm: factor 0.95. Desk scanned 1.2 m → 1.14 m.
  const corrected = applyScaleCorrection(room, { type: "wall", id: "w2", typed_value: 304, typed_unit: "cm" }, AT);
  const desk = (r: Room) => r.items.find((i) => i.id === "desk-1")!;

  it("a size confirmed without changing the number survives Reset; untouched items go back exactly", () => {
    const shown = desk(corrected).size;
    const s = run(createEditorState(corrected), { type: "resizeItem", id: "desk-1", size: [...shown] as [number, number, number] });
    expect(desk(s.room)).toMatchObject({ size: shown, size_source: "user" });
    expect(s.room.scale_correction!.originals.items["desk-1"]).toEqual({ center: desk(room).center });
    const reset = resetScaleCorrection(s.room);
    expect(desk(reset).size).toEqual(shown);
    expect(desk(reset).center).toEqual(desk(room).center);
    expect(reset.items.find((i) => i.id === "dresser-1")).toEqual(room.items.find((i) => i.id === "dresser-1"));
    expect(reset.scale_correction).toBeUndefined();
  });

  it("a confirmed size is not rescaled when the correction is changed to another reference", () => {
    const shown = desk(corrected).size;
    const s = run(createEditorState(corrected), { type: "resizeItem", id: "desk-1", size: [...shown] as [number, number, number] });
    const changed = applyScaleCorrection(s.room, { type: "door", id: "d1", typed_value: 84, typed_unit: "cm" }, AT); // 1.05
    expect(desk(changed).size).toEqual(shown);
    expect(changed.scale_correction!.originals.items["desk-1"]).toEqual({ center: desk(room).center });
    expect(changed.items.find((i) => i.id === "dresser-1")!.size[0]).toBeCloseTo(0.9 * 1.05, 9);
  });

  it("resizing with no correction on leaves the room's other data alone", () => {
    const s = run(createEditorState(room), { type: "resizeItem", id: "desk-1", size: [1, 0.5, 0.7] });
    expect(s.room.scale_correction).toBeUndefined();
  });
});
