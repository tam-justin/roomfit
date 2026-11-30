import { describe, expect, it } from "vitest";
import { checkRoom, validateRoomPayload, type Room } from "@roomfit/schema";
import {
  applyScaleCorrection,
  buildBoundary,
  correctionFactor,
  dist,
  latestTypedWall,
  moveCorner,
  needsFactorWarning,
  resetScaleCorrection,
  scaleStatus,
  scanLengthOf,
  setWallLength,
  setWallOpen,
  closeGap,
  splitWall,
  setDoorSwing,
  moveOpeningAlongWall,
  resizeOpening,
  convertOpening,
} from "../src/index.js";
import { door, item, rectRoom, windowAt } from "./helpers.js";

const AT = "2026-11-28T12:00:00.000Z";
const IN = 0.0254;
const close = (x: number, y: number, digits = 9) => expect(x).toBeCloseTo(y, digits);

/** 4 m × 3 m room, ceiling 2.5 m, door 0.8 m on w1, window on w4, and one item of each kind. */
function sample(): Room {
  const r = rectRoom(4, 3, {
    doors: [door("d1", "w1", [1, 0], 0.8)],
    windows: [windowAt("win1", "w4", [0, 1.5], 1)],
    items: [
      item("dresser", [3, 2.7], [1.2, 0.5, 0.9], 0, { type: "dresser", back_wall_id: "w3" }),
      item("wardrobe", [3.9, 1.5], [1, 0.08, 2], Math.PI / 2, { type: "wardrobe", check: true, check_reason: "Depth 8 cm looks too shallow" }),
      item("bed", [1.5, 1.8], [1.52, 2.03, 0.6], 0, { type: "bed", size_source: "standard" }),
      item("desk", [0.5, 2.5], [1.1, 0.6, 0.75], 0, { type: "desk", size_source: "user" }),
      item("chair", [2, 1.5], [0.5, 0.5, 0.9], 0, { type: "chair", origin: "user", size_source: "user" }),
      item("sofa", [2.5, 0.6], [2, 0.9, 0.8], 0, { type: "sofa", origin: "chat" }),
    ],
    review: ["Furniture wasn't double-checked by AI"],
  });
  r.walls[1] = { ...r.walls[1]!, approximate: true };
  return r;
}
const it_ = (r: Room, id: string) => r.items.find((i) => i.id === id)!;

describe("correction factor", () => {
  it("wall and door in inches and centimetres, always from the scanned values", () => {
    const r = sample();
    expect(scanLengthOf(r, { type: "wall", id: "w1" })).toBe(4);
    expect(scanLengthOf(r, { type: "door", id: "d1" })).toBe(0.8);
    expect(scanLengthOf(r, { type: "door", id: "nope" })).toBeNull();
    expect(scanLengthOf(r, { type: "wall", id: null })).toBeNull();
    close(correctionFactor(420, "cm", 4), 1.05);
    close(correctionFactor(160, "in", 4), (160 * IN) / 4);
    close(correctionFactor(30, "in", 0.8), (30 * IN) / 0.8);
    close(correctionFactor(76, "cm", 0.8), 0.95);
    close(correctionFactor(95.5, "in", 2.5), (95.5 * IN) / 2.5);
    close(correctionFactor(240, "cm", 2.5), 0.96);
    expect(correctionFactor(0, "cm", 2.5)).toBeNaN();
    expect(correctionFactor(240, "cm", 0)).toBeNaN();
    expect(correctionFactor(Number.NaN, "cm", 2.5)).toBeNaN();
  });

  it("warns outside 0.85–1.15; the limits themselves don't warn", () => {
    expect(needsFactorWarning(0.85)).toBe(false);
    expect(needsFactorWarning(1.15)).toBe(false);
    expect(needsFactorWarning(1)).toBe(false);
    expect(needsFactorWarning(0.849)).toBe(true);
    expect(needsFactorWarning(1.151)).toBe(true);
    expect(needsFactorWarning(Number.NaN)).toBe(true);
    // A typed value that lands exactly on a limit (through float division) still doesn't warn.
    expect(needsFactorWarning(correctionFactor(212.5, "cm", 2.5))).toBe(false); // 0.85
    expect(needsFactorWarning(correctionFactor(287.5, "cm", 2.5))).toBe(false); // 1.15
  });
});

describe("applyScaleCorrection", () => {
  it("scales walls, ceiling, openings and scanned items about the origin; skips user-added, hand-fixed and standard sizes", () => {
    const r0 = sample();
    const r = applyScaleCorrection(r0, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    const f = 1.05;
    close(r.scale_correction!.factor, f);
    close(r.scale.ceiling_m, 2.625);
    close(r.walls[1]!.a[0], 4 * f);
    close(r.walls[1]!.b[1], 3 * f);
    close(r.walls[0]!.height, 2.5 * f);
    expect(buildBoundary(r.walls).closed).toBe(true);
    const d = r.doors[0]!;
    close(d.center[0], f);
    close(d.width, 0.8 * f);
    close(d.height, 2.03 * f);
    close(r.windows[0]!.base_z, 0.9 * f);
    // Scanned, measured: centre and size.
    close(it_(r, "dresser").center[1], 2.7 * f);
    close(it_(r, "dresser").size[0], 1.2 * f);
    close(it_(r, "dresser").size[2], 0.9 * f);
    // Standard and hand-fixed sizes keep their size but move with the room.
    expect(it_(r, "bed").size).toEqual([1.52, 2.03, 0.6]);
    close(it_(r, "bed").center[0], 1.5 * f);
    expect(it_(r, "desk").size).toEqual([1.1, 0.6, 0.75]);
    close(it_(r, "desk").center[1], 2.5 * f);
    // User- and chat-added items keep both.
    expect(it_(r, "chair")).toEqual(it_(r0, "chair"));
    expect(it_(r, "sofa")).toEqual(it_(r0, "sofa"));
    expect(r.scale_correction).toMatchObject({
      reference: { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm", scanned_m: 4 },
      at: AT,
    });
    expect(Object.keys(r.scale_correction!.originals.items).sort()).toEqual(["bed", "desk", "dresser", "wardrobe"]);
    expect(r.scale_correction!.originals.items.bed).toEqual({ center: [1.5, 1.8] });
    expect(r0.scale_correction).toBeUndefined(); // input untouched
  });

  it("keeps check flags, wall `approximate` and the review list", () => {
    const r0 = sample();
    const r = applyScaleCorrection(r0, { type: "wall", id: "w1", typed_value: 160, typed_unit: "in" }, AT);
    expect(it_(r, "wardrobe")).toMatchObject({ check: true, check_reason: "Depth 8 cm looks too shallow" });
    close(it_(r, "wardrobe").size[1], 0.08 * ((160 * IN) / 4));
    expect(r.walls.map((w) => w.approximate)).toEqual(r0.walls.map((w) => w.approximate));
    expect(r.review).toEqual(r0.review);
    close(dist(r.walls[0]!.a, r.walls[0]!.b), 160 * IN);
  });

  it("the picked door ends up at its typed width", () => {
    const r = applyScaleCorrection(sample(), { type: "door", id: "d1", typed_value: 32, typed_unit: "in" }, AT);
    close(r.doors[0]!.width, 32 * IN);
  });

  it("refuses an unknown reference or a factor outside 0.5–2.0", () => {
    const r = sample();
    expect(() => applyScaleCorrection(r, { type: "door", id: "x", typed_value: 80, typed_unit: "cm" })).toThrow(/No door/);
    expect(() => applyScaleCorrection(r, { type: "wall", id: null, typed_value: 400, typed_unit: "cm" })).toThrow(/No wall/);
    expect(() => applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 190, typed_unit: "cm" })).toThrow(/range/);
    expect(() => applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 900, typed_unit: "cm" })).toThrow(/range/);
    expect(() => applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 0, typed_unit: "cm" })).toThrow();
  });

  it("a second reference is computed from the originals and never compounds", () => {
    const r0 = sample();
    const r1 = applyScaleCorrection(r0, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    expect(scanLengthOf(r1, { type: "wall", id: "w1" })).toBeCloseTo(4, 12);
    expect(scanLengthOf(r1, { type: "door", id: "d1" })).toBe(0.8);
    const r2 = applyScaleCorrection(r1, { type: "door", id: "d1", typed_value: 76, typed_unit: "cm" }, AT);
    close(r2.scale_correction!.factor, 0.95);
    expect(r2.scale_correction!.reference.scanned_m).toBe(0.8);
    close(r2.scale.ceiling_m, 2.5 * 0.95);
    close(r2.walls[1]!.a[0], 4 * 0.95);
    expect(r2.scale_correction!.originals).toEqual(r1.scale_correction!.originals);
  });
});

describe("scaleStatus", () => {
  it("is from_video until a typed measurement corrects the room, and again after Reset", () => {
    const r0 = sample();
    expect(scaleStatus(r0)).toBe("from_video");
    const r1 = applyScaleCorrection(r0, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    expect(scaleStatus(r1)).toBe("user_corrected");
    expect(scaleStatus(resetScaleCorrection(r1))).toBe("from_video");
  });
});

describe("resetScaleCorrection", () => {
  const apply = (r: Room) => applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 152.8, typed_unit: "in" }, AT);

  it("restores the originals exactly", () => {
    const r0 = sample();
    expect(resetScaleCorrection(apply(r0))).toEqual(r0);
    expect(resetScaleCorrection(r0)).toBe(r0);
  });

  it("a position moved since is divided by the factor; a size fixed by hand since is left alone; added items stay", () => {
    const r0 = sample();
    const r1 = apply(r0);
    const f = r1.scale_correction!.factor;
    const moved: Room = {
      ...r1,
      items: [
        ...r1.items.map((i) =>
          i.id === "dresser" ? { ...i, center: [2, 2] as [number, number] } : i.id === "wardrobe" ? { ...i, size: [1, 0.6, 2] as [number, number, number], size_source: "user" as const } : i,
        ),
        item("lamp", [1, 1], [0.3, 0.3, 1.5], 0, { origin: "user", size_source: "user" }),
      ],
    };
    const r = resetScaleCorrection(moved);
    close(it_(r, "dresser").center[0], 2 / f);
    expect(it_(r, "dresser").size).toEqual([1.2, 0.5, 0.9]);
    expect(it_(r, "wardrobe").size).toEqual([1, 0.6, 2]);
    expect(it_(r, "wardrobe").center).toEqual([3.9, 1.5]);
    expect(it_(r, "lamp").center).toEqual([1, 1]);
    expect(r.scale_correction).toBeUndefined();
    expect(r.walls).toEqual(r0.walls);
  });

  it("a corner dragged since stays in place relative to the room and the outline stays closed", () => {
    const r0 = sample();
    const r1 = apply(r0);
    const f = r1.scale_correction!.factor;
    const dragged = moveCorner(r1, { wallId: "w2", end: "b" }, [4.5, 3.4]);
    const r = resetScaleCorrection(dragged);
    close(r.walls[1]!.b[0], 4.5 / f);
    close(r.walls[2]!.a[1], 3.4 / f);
    expect(r.walls[0]).toEqual({ ...r0.walls[0] });
    expect(buildBoundary(r.walls).closed).toBe(true);
  });
});

describe("edits made while a correction is on", () => {
  it("a door only moved since keeps its original size on reset, and Change doesn't compound", () => {
    const r1 = applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 440, typed_unit: "cm" }, AT); // 1.1
    // Moving an opening marks it origin "user" (openings.ts); its size is still the scaled one.
    const movedDoor = moveOpeningAlongWall(r1, "d1", 1.5);
    const r = resetScaleCorrection(movedDoor);
    expect(r.doors[0]!.width).toBe(0.8);
    expect(r.doors[0]!.height).toBe(2.03);
    close(r.doors[0]!.center[0], movedDoor.doors[0]!.center[0] / 1.1);
    const r2 = applyScaleCorrection(movedDoor, { type: "door", id: "d1", typed_value: 84, typed_unit: "cm" }, AT);
    expect(r2.scale_correction!.reference.scanned_m).toBe(0.8);
    close(r2.scale_correction!.factor, 1.05);
  });

  it("a wall dragged under a correction: the reset room's length is the denominator, and the picked wall ends at its typed length", () => {
    const r1 = applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 440, typed_unit: "cm" }, AT);
    const dragged = moveCorner(r1, { wallId: "w1", end: "b" }, [3.85, 0]);
    const shown = scanLengthOf(resetScaleCorrection(dragged), { type: "wall", id: "w1" })!;
    close(shown, 3.85 / 1.1);
    const r2 = applyScaleCorrection(dragged, { type: "wall", id: "w1", typed_value: 360, typed_unit: "cm" }, AT);
    close(r2.scale_correction!.reference.scanned_m, shown);
    close(dist(r2.walls[0]!.a, r2.walls[0]!.b), 3.6);
  });

  it("a wall moved by closing a gap (not typed) gives factor 1 for its current length", () => {
    const r0 = sample();
    const gapped: Room = { ...r0, walls: r0.walls.map((w) => (w.id === "w2" ? { ...w, b: [4, 2.7] as [number, number] } : w)) };
    const joined = closeGap(gapped, buildBoundary(gapped.walls).gaps[0]!, "join");
    const w2 = joined.walls.find((w) => w.id === "w2")!;
    expect(w2.scanned_length_m).toBeCloseTo(2.7, 9);
    const len = dist(w2.a, w2.b);
    expect(scanLengthOf(joined, { type: "wall", id: "w2" })).toBeCloseTo(len, 9);
    close(correctionFactor(len * 100, "cm", scanLengthOf(joined, { type: "wall", id: "w2" })!), 1);
  });

  it("reset divides the height of a wall added since (split) so it matches its neighbours", () => {
    const r1 = applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 440, typed_unit: "cm" }, AT);
    const split = resetScaleCorrection(splitWall(r1, "w3"));
    for (const w of split.walls) close(w.height, 2.5);
    expect(buildBoundary(split.walls).closed).toBe(true);
  });
});

describe("doors edited in the editor", () => {
  it("a scanned door whose hinge or position was set still scales and is the right reference", () => {
    let r = setDoorSwing(sample(), "d1", { hinge: "right" });
    r = moveOpeningAlongWall(r, "d1", 1.2);
    expect(r.doors[0]).toMatchObject({ origin: "user", size_from_scan: true });
    expect(scanLengthOf(r, { type: "door", id: "d1" })).toBe(0.8);
    const out = applyScaleCorrection(r, { type: "door", id: "d1", typed_value: 32, typed_unit: "in" }, AT);
    close(out.doors[0]!.width, 32 * IN);
    // Change to a wall: the door is rescaled from its original, not left at the scan width.
    const changed = applyScaleCorrection(out, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    close(changed.doors[0]!.width, 0.8 * 1.05);
  });

  it("a resized or user-added door is never the reference and keeps its size", () => {
    const resized = resizeOpening(sample(), "d1", { width: 0.81 });
    expect(resized.doors[0]!.size_from_scan).toBe(false);
    expect(scanLengthOf(resized, { type: "door", id: "d1" })).toBeNull();
    expect(() => applyScaleCorrection(resized, { type: "door", id: "d1", typed_value: 32, typed_unit: "in" })).toThrow();
    const out = applyScaleCorrection(resized, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    expect(out.doors[0]!.width).toBe(0.81);
  });

  it("a door width typed or confirmed under a correction survives Reset and Change", () => {
    const r1 = applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 440, typed_unit: "cm" }, AT); // 1.1
    const shown = r1.doors[0]!.width;
    const confirmed = resizeOpening(r1, "d1", { width: shown });
    expect(confirmed.scale_correction!.originals.doors.d1).toEqual({ center: [1, 0], height: 2.03, base_z: 0 });
    const reset = resetScaleCorrection(confirmed);
    expect(reset.doors[0]!.width).toBe(shown);
    const changed = applyScaleCorrection(confirmed, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    expect(changed.doors[0]!.width).toBe(shown);
  });
});

describe("converted and sill-edited openings", () => {
  it("a scanned door turned into a window still scales, before and during a correction", () => {
    const lowWindow = { ...sample(), doors: [door("d1", "w1", [1, 0], 0.8, { base_z: 0.51, height: 1.2 })] };
    const { room: conv, id } = convertOpening(lowWindow, "d1", "window");
    const out = applyScaleCorrection(conv, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    const win = out.windows.find((w) => w.id === id)!;
    close(win.width, 0.8 * 1.05);
    close(win.base_z, 0.51 * 1.05);

    const r1 = applyScaleCorrection(lowWindow, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    const { room: conv2, id: id2 } = convertOpening(r1, "d1", "window");
    expect(conv2.scale_correction!.originals.doors.d1).toBeUndefined();
    const reset = resetScaleCorrection(conv2);
    const w2 = reset.windows.find((w) => w.id === id2)!;
    expect(w2.width).toBe(0.8);
    expect(w2.base_z).toBe(0.51);
  });

  it("typing one dimension under a correction keeps the others' originals for Reset", () => {
    const r1 = applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 440, typed_unit: "cm" }, AT); // 1.1
    const typed = resizeOpening(r1, "win1", { width: 1.05 });
    const reset = resetScaleCorrection(typed);
    expect(reset.windows[0]).toMatchObject({ width: 1.05, height: 1.2, base_z: 0.9 });
  });

  it("changing only a sill keeps width and height scanned", () => {
    const r = resizeOpening(sample(), "win1", { base_z: 1 });
    expect(r.windows[0]!.size_from_scan).toBe(true);
    const out = applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    close(out.windows[0]!.width, 1.05);
    close(out.windows[0]!.height, 1.2 * 1.05);
  });
});

describe("hand-fixed walls", () => {
  it("a wall marked open before its length is typed still records its scanned length", () => {
    let r = setWallOpen(sample(), "w1", true);
    expect(r.walls[0]!.scanned_length_m).toBe(4);
    r = setWallLength(r, "w1", 4.2, "a", AT);
    expect(latestTypedWall(r)?.id).toBe("w1");
    close(scanLengthOf(r, { type: "wall", id: "w1" })!, 4);
  });

  it("setWallLength records the typed and scanned lengths; another edit of the wall clears the typed length", () => {
    const r = setWallLength(sample(), "w1", 4.2, "a", AT);
    expect(r.walls[0]).toMatchObject({ typed_length_m: 4.2, typed_at: AT, scanned_length_m: 4 });
    const again = setWallLength(r, "w1", 4.3, "a", "2026-11-28T12:05:00.000Z");
    expect(again.walls[0]).toMatchObject({ typed_length_m: 4.3, scanned_length_m: 4 });
    const dragged = moveCorner(r, { wallId: "w1", end: "b" }, [4.4, 0]);
    expect(dragged.walls[0]!.typed_length_m).toBeUndefined();
    expect(dragged.walls[0]!.scanned_length_m).toBe(4);
  });

  it("the most recently typed wall is the reference: factor = typed / scanned, every corner scales, and the wall matches its typed length", () => {
    let r = setWallLength(sample(), "w4", 3.1, "a", "2026-11-28T11:00:00.000Z");
    r = setWallLength(r, "w1", 4.2, "a", AT);
    const w = latestTypedWall(r)!;
    expect(w.id).toBe("w1");
    expect(scanLengthOf(r, { type: "wall", id: "w1" })).toBe(4);
    const out = applyScaleCorrection(r, { type: "wall", id: "w1", typed_value: 420, typed_unit: "cm" }, AT);
    close(out.scale_correction!.factor, 1.05);
    close(dist(out.walls[0]!.a, out.walls[0]!.b), 4.2);
    expect(buildBoundary(out.walls).closed).toBe(true);
    expect(out.walls[0]).toMatchObject({ typed_length_m: 4.2, typed_at: AT });
    // Every corner scaled: the far wall (w3, scanned 4 m) is now 4.2 m too.
    close(dist(out.walls[2]!.a, out.walls[2]!.b), 4 * 1.05);
    // Reset brings back the hand-fixed room exactly.
    expect(resetScaleCorrection(out)).toEqual(r);
  });
});

describe("schema", () => {
  const valid = () => applyScaleCorrection(sample(), { type: "wall", id: "w1", typed_value: 152.8, typed_unit: "in" }, AT);

  it("accepts a correction, and rooms without one", () => {
    expect(validateRoomPayload(valid())).toMatchObject({ ok: true });
    expect(validateRoomPayload(sample())).toMatchObject({ ok: true });
    expect(validateRoomPayload(JSON.stringify(valid()))).toMatchObject({ ok: true });
  });

  it("rejects a non-finite, non-positive or out-of-range factor, and one that doesn't match the lengths", () => {
    const withFactor = (factor: number) => ({ ...valid(), scale_correction: { ...valid().scale_correction!, factor } });
    for (const f of [0, -1, 0.49, 2.01, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(validateRoomPayload(withFactor(f)), `factor ${f}`).toMatchObject({ ok: false });
    }
    expect(validateRoomPayload(withFactor(1.2))).toMatchObject({ ok: false, errors: [{ code: "bad_scale_correction", path: "scale_correction.factor" }] });
    const r = valid();
    const noId = { ...r, scale_correction: { ...r.scale_correction!, reference: { ...r.scale_correction!.reference, type: "door", id: null } } };
    expect(validateRoomPayload(noId)).toMatchObject({ ok: false, errors: [{ code: "bad_scale_correction" }] });
    // The ceiling height is not a reference (scans get it wrong by much more than floor lengths).
    const ceiling = { ...r, scale_correction: { ...r.scale_correction!, reference: { ...r.scale_correction!.reference, type: "ceiling", id: null } } };
    expect(validateRoomPayload(ceiling)).toMatchObject({ ok: false, errors: [{ code: "invalid_schema" }] });
    const badUnit = { ...r, scale_correction: { ...r.scale_correction!, reference: { ...r.scale_correction!.reference, typed_unit: "ft" } } };
    expect(validateRoomPayload(badUnit)).toMatchObject({ ok: false, errors: [{ code: "invalid_schema" }] });
  });

  it("checkRoom keeps the correction and flags behave as before", () => {
    const r = valid();
    const checked = checkRoom(r).room;
    expect(checked.scale_correction).toEqual(r.scale_correction);
    expect(it_(checked, "wardrobe").check).toBe(true);
  });
});
