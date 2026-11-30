import { describe, expect, it } from "vitest";
import { validateRoomPayload, type Item, type Room } from "@roomfit/schema";
import {
  activeDismissal,
  checksFor,
  parseProblemKey,
  problemFingerprint,
  problemKey,
  pruneDismissals,
  roomProblems,
  withDismissals,
  withoutDismissals,
} from "../src/index.js";
import { door, item, rectRoom, windowAt } from "./helpers.js";

// 4 × 4 room, door on the y=0 wall at x=1 (hinge left, swings in), window on the x=0 wall.
const base = (items: Item[]): Room =>
  rectRoom(4, 4, { doors: [door("d1", "w1", [1, 0], 0.8)], windows: [windowAt("win1", "w4", [0, 2], 1, 0.9)], items });

const bed = item("bed", [2.6, 2], [1, 2, 0.5]);
const desk = item("desk", [3.3, 2], [0.8, 0.6, 0.75]);
const chair = item("chair", [0.6, 3.4], [0.45, 0.45, 0.9]);
const overlapRoom = () => base([bed, desk, chair]);

const move = (r: Room, id: string, dx: number, dy: number): Room => ({
  ...r,
  items: r.items.map((i) => (i.id === id ? { ...i, center: [i.center[0] + dx, i.center[1] + dy] } : i)),
});
const patch = (r: Room, id: string, p: Partial<Item>): Room => ({ ...r, items: r.items.map((i) => (i.id === id ? { ...i, ...p } : i)) });
const overlapOf = (r: Room, id: string) => roomProblems(r)[id]!.find((p) => p.code === "overlap")!;
const line = (r: Room, id: string) => checksFor(r, { dismissals: true }).find((c) => c.id === id)!;

describe("dismissals", () => {
  it("dismissing an overlap hides it on both items, in the summary, and nowhere in the strict checks", () => {
    const r0 = overlapRoom();
    const p = overlapOf(r0, "bed");
    expect(p.otherId).toBe("desk");
    const r1 = withDismissals(r0, [{ itemId: "bed", target: p }], "2026-11-26T10:00:00.000Z");
    expect(r1.dismissed).toEqual([{ key: "overlap|bed|desk", fingerprint: problemFingerprint(r0, "bed", p), at: "2026-11-26T10:00:00.000Z" }]);
    expect(activeDismissal(r1, "bed", p)).toBe(true);
    // Same warning seen from the desk.
    expect(activeDismissal(r1, "desk", overlapOf(r1, "desk"))).toBe(true);
    expect(line(r0, "overlaps")).toMatchObject({ level: "bad", dismissed: [] });
    expect(line(r1, "overlaps")).toMatchObject({ level: "good", message: "Nothing else overlaps", dismissable: [] });
    expect(line(r1, "overlaps").dismissed).toEqual([
      { key: "overlap|bed|desk", itemId: "bed", target: { code: "overlap", otherId: "desk" }, message: "Bed overlaps the desk.", level: "bad" },
    ]);
    // Server-side checks ignore dismissals.
    expect(checksFor(r1).find((c) => c.id === "overlaps")).toMatchObject({ level: "bad" });
    expect(checksFor(r1)[0]).not.toHaveProperty("dismissed");
  });

  it("moving an involved item 5 cm brings the warning back; moving an unrelated one keeps it dismissed", () => {
    const r0 = overlapRoom();
    const r1 = withDismissals(r0, [{ itemId: "bed", target: overlapOf(r0, "bed") }]);
    const moved = move(r1, "bed", 0.05, 0);
    expect(activeDismissal(moved, "bed", overlapOf(moved, "bed"))).toBe(false);
    expect(line(moved, "overlaps").level).toBe("bad");
    const movedOther = move(r1, "desk", 0, 0.05);
    expect(activeDismissal(movedOther, "bed", overlapOf(movedOther, "bed"))).toBe(false);
    const unrelated = move(r1, "chair", 0.3, -0.2);
    expect(activeDismissal(unrelated, "bed", overlapOf(unrelated, "bed"))).toBe(true);
    expect(line(unrelated, "overlaps").level).toBe("good");
    // Sub-centimetre noise doesn't count as a move.
    const nudged = move(r1, "bed", 0.001, 0);
    expect(activeDismissal(nudged, "bed", overlapOf(nudged, "bed"))).toBe(true);
  });

  it("resizing or rotating an involved item brings the warning back", () => {
    const r0 = overlapRoom();
    const r1 = withDismissals(r0, [{ itemId: "bed", target: overlapOf(r0, "bed") }]);
    const resized = patch(r1, "desk", { size: [0.9, 0.6, 0.75] });
    expect(activeDismissal(resized, "bed", overlapOf(resized, "bed"))).toBe(false);
    const taller = patch(r1, "desk", { size: [0.8, 0.6, 0.8] });
    expect(activeDismissal(taller, "bed", overlapOf(taller, "bed"))).toBe(false);
    const turned = patch(r1, "bed", { angle: (2 * Math.PI) / 180 });
    expect(activeDismissal(turned, "bed", overlapOf(turned, "bed"))).toBe(false);
  });

  it("door and window warnings follow the item and the opening; too tall follows the ceiling", () => {
    const blocker = item("cab", [1, 0.4], [0.5, 0.4, 0.8]);
    const tallShelf = item("shelf", [0.2, 2], [0.3, 0.8, 2.6], Math.PI / 2);
    const r0 = base([blocker, tallShelf]);
    const doorP = roomProblems(r0).cab!.find((p) => p.code === "blocks_door")!;
    const winP = roomProblems(r0).shelf!.find((p) => p.code === "covers_window")!;
    const tallP = roomProblems(r0).shelf!.find((p) => p.code === "too_tall")!;
    expect([doorP.otherId, winP.otherId]).toEqual(["d1", "win1"]);
    const r1 = withDismissals(r0, [
      { itemId: "cab", target: doorP },
      { itemId: "shelf", target: winP },
      { itemId: "shelf", target: tallP },
    ]);
    expect(line(r1, "doors")).toMatchObject({ level: "good", message: "Nothing else blocks a door" });
    expect(line(r1, "windows")).toMatchObject({ level: "good", message: "Nothing else covers a window" });
    expect(line(r1, "overlaps").dismissed!.map((d) => d.key)).toEqual(["too_tall|shelf|"]);

    const doorMoved = { ...r1, doors: [{ ...r1.doors[0]!, center: [1.1, 0] as [number, number] }] };
    expect(activeDismissal(doorMoved, "cab", doorP)).toBe(false);
    const swing = { ...r1, doors: [{ ...r1.doors[0]!, swing: "unknown" as const }] };
    expect(activeDismissal(swing, "cab", doorP)).toBe(false);
    const winMoved = { ...r1, windows: [{ ...r1.windows[0]!, base_z: 1 }] };
    expect(activeDismissal(winMoved, "shelf", winP)).toBe(false);
    expect(activeDismissal(winMoved, "shelf", tallP)).toBe(true);
    const lower = { ...r1, scale: { ...r1.scale, ceiling_m: 2.4 } };
    expect(activeDismissal(lower, "shelf", tallP)).toBe(false);
  });

  it("can't reach: keyed by item; the walkway warning involves every item", () => {
    // A wall-to-wall divider at y = 2 cuts the box off from the door.
    const divider = item("divider", [2, 2], [4, 0.2, 1]);
    const box = item("box", [2, 3.5], [0.4, 0.4, 0.4]);
    const r0 = base([divider, box]);
    expect(line(r0, "reach")).toMatchObject({ level: "bad", itemIds: ["box"] });
    const ref = line(r0, "reach").dismissable![0]!;
    expect(ref).toMatchObject({ key: "unreachable|box|", itemId: "box", message: "You can't reach the box from the door." });
    const r1 = withDismissals(r0, [ref]);
    expect(line(r1, "reach")).toMatchObject({ level: "good", message: "Every other item can be reached from the door" });
    expect(line(move(r1, "divider", 0.1, 0), "reach").level).toBe("good");
    expect(line(move(r1, "box", 0.1, 0), "reach").level).toBe("bad");

    // Blocking the doorway: no walkway at all.
    const wall = item("wardrobe", [2, 0.35], [3.9, 0.6, 2]);
    const r2 = base([wall, box]);
    const walkLine = line(r2, "walkway");
    expect(walkLine).toMatchObject({ level: "bad", dismissable: [{ key: "no_walkway||", itemId: null }] });
    const r3 = withDismissals(r2, walkLine.dismissable!);
    expect(line(r3, "walkway")).toMatchObject({ level: "good", message: "Walkway warning dismissed" });
    expect(line(r3, "walkway").dismissed).toHaveLength(1);
    expect(line(r3, "reach").level).toBe("good");
    expect(line(move(r3, "box", 0.1, 0), "walkway").level).toBe("bad");
  });

  it("restore removes the dismissal; prune drops only entries that no longer match", () => {
    const r0 = overlapRoom();
    const r1 = withDismissals(r0, [{ itemId: "bed", target: overlapOf(r0, "bed") }]);
    expect(withoutDismissals(r1, ["overlap|bed|desk"]).dismissed).toEqual([]);
    expect(withoutDismissals(r1, ["nope"])).toBe(r1);
    expect(pruneDismissals(r1)).toBe(r1);
    expect(pruneDismissals(move(r1, "chair", 1, 0))).toEqual(move(r1, "chair", 1, 0));
    expect(pruneDismissals(move(r1, "bed", 0.2, 0)).dismissed).toEqual([]);
    const junk = { ...r1, dismissed: [...r1.dismissed!, { key: "mystery|x|", fingerprint: "1" }] };
    expect(pruneDismissals(junk).dismissed).toEqual(r1.dismissed);
    // Dismissing again replaces the entry rather than adding a second one.
    expect(withDismissals(r1, [{ itemId: "desk", target: overlapOf(r1, "desk") }]).dismissed).toHaveLength(1);
  });

  it("an old room without `dismissed` validates and shows every warning", () => {
    const r0 = overlapRoom();
    expect("dismissed" in r0).toBe(false);
    expect(validateRoomPayload(r0)).toEqual({ ok: true, room: r0 });
    expect(activeDismissal(r0, "bed", overlapOf(r0, "bed"))).toBe(false);
    expect(pruneDismissals(r0)).toBe(r0);
    expect(line(r0, "overlaps")).toMatchObject({ level: "bad", dismissed: [] });
    const r1 = withDismissals(r0, [{ itemId: "bed", target: overlapOf(r0, "bed") }], "2026-11-26T10:00:00.000Z");
    expect(validateRoomPayload(r1)).toEqual({ ok: true, room: r1 });
  });

  it("keys round-trip, even for ids with separators", () => {
    expect(problemKey("a|b", { code: "blocks_door", otherId: "d:1" })).toBe("blocks_door|a%7Cb|d%3A1");
    expect(parseProblemKey("blocks_door|a%7Cb|d%3A1")).toEqual({ itemId: "a|b", target: { code: "blocks_door", otherId: "d:1" } });
    expect(parseProblemKey("no_walkway||")).toEqual({ itemId: null, target: { code: "no_walkway" } });
    expect(parseProblemKey("bogus|a|")).toBeNull();
    expect(problemKey("desk", { code: "overlap", otherId: "bed" })).toBe(problemKey("bed", { code: "overlap", otherId: "desk" }));
  });
});
