import { describe, expect, it } from "vitest";
import { COPY_OFFSET, copyCenter, itemProblems } from "../src/index.js";
import { item, rectRoom, room } from "./helpers.js";

const d = COPY_OFFSET;
const near = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]!) < 1e-9);

describe("copyCenter: where Duplicate puts the copy", () => {
  it("uses the usual 30 cm offset (+x, −y) when it stays inside the room", () => {
    const desk = item("desk-1", [2, 2], [1.2, 0.6, 0.75]);
    expect(near(copyCenter(rectRoom(4, 4, { items: [desk] }), desk), [2 + d, 2 - d])).toBe(true);
  });

  it.each([
    ["the bottom-right corner", [3.5, 0.3], [3.5 - d, 0.3 + d]],
    ["the bottom wall", [2, 0.3], [2 + d, 0.3 + d]],
    ["the right wall", [3.5, 2], [3.5 - d, 2 - d]],
  ] as const)("against %s turns to a direction that stays inside", (_, center, expected) => {
    const dresser = item("dresser-1", [...center], [0.9, 0.45, 0.8]);
    const r = rectRoom(4, 4, { items: [dresser] });
    const c = copyCenter(r, dresser);
    expect(near(c, expected)).toBe(true);
    const copy = { ...dresser, id: "dresser-2", center: c };
    expect(itemProblems({ ...r, items: [dresser, copy] }, copy).filter((p) => p.code === "outside_room")).toEqual([]);
  });

  it("falls back to the usual offset when no direction fits, or the room has no outline", () => {
    const big = item("w-1", [1, 1], [1.9, 1.9, 2]);
    expect(near(copyCenter(rectRoom(2, 2, { items: [big] }), big), [1 + d, 1 - d])).toBe(true);
    const loose = item("x-1", [0, 0], [1, 1, 1]);
    expect(near(copyCenter(room([], { items: [loose] }), loose), [d, -d])).toBe(true);
  });
});
