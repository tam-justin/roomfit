import { describe, expect, it } from "vitest";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { headingQuarterTurns, itemKeyCommand } from "./itemKeys";

const desk = SAMPLE_ROOMS[0]!.room.items.find((i) => i.id === "desk-1")!;
const moveOf = (key: string, turns: number) => {
  const cmd = itemKeyCommand(key, false, desk, turns);
  if (cmd?.type !== "move") throw new Error(`no move for ${key}`);
  return [cmd.center[0] - desk.center[0], cmd.center[1] - desk.center[1]].map((v) => Math.round(v * 100) / 100 + 0);
};

describe("headingQuarterTurns", () => {
  it("rounds a plan direction to 90° turns counter-clockwise from north", () => {
    expect(headingQuarterTurns([0, 1])).toBe(0);
    expect(headingQuarterTurns([-1, 0])).toBe(1);
    expect(headingQuarterTurns([0, -1])).toBe(2);
    expect(headingQuarterTurns([1, 0])).toBe(3);
    expect(headingQuarterTurns([0.3, 1])).toBe(0); // ~17° east of north
    expect(headingQuarterTurns([-1, -0.9])).toBe(1); // just west of south-west
    expect(headingQuarterTurns([0, 0])).toBe(0); // no direction: the plan's own
  });
});

describe("itemKeyCommand arrows", () => {
  it("use the plan's directions with no turn", () => {
    expect(moveOf("ArrowUp", 0)).toEqual([0, 0.05]);
    expect(moveOf("ArrowRight", 0)).toEqual([0.05, 0]);
  });

  it("turn with the camera, so ArrowUp always moves away from it", () => {
    expect(moveOf("ArrowUp", 1)).toEqual([-0.05, 0]); // facing west
    expect(moveOf("ArrowUp", 2)).toEqual([0, -0.05]); // facing south
    expect(moveOf("ArrowUp", 3)).toEqual([0.05, 0]); // facing east
    expect(moveOf("ArrowRight", 2)).toEqual([-0.05, 0]);
  });
});
