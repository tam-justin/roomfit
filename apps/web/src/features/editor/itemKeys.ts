import type { Item, Vec2 } from "@roomfit/schema";

export const NUDGE = 0.05;
export const NUDGE_BIG = 0.25;
export const STEP = Math.PI / 12; // 15°

export const snapAngle = (a: number) => Math.round(a / STEP) * STEP;

export type ItemKeyCommand =
  | { type: "move"; center: Vec2 }
  | { type: "rotate"; angle: number }
  | { type: "remove" };

const ARROWS: Record<string, Vec2> = {
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

/** A plan direction as 90° turns counter-clockwise from north (+y), rounded to the nearest: 0 north, 1 west, 2 south, 3 east. */
export function headingQuarterTurns(dir: Vec2): number {
  if (Math.hypot(dir[0], dir[1]) < 1e-9) return 0; // no direction: keep the plan's own
  const turns = Math.round((Math.atan2(dir[1], dir[0]) - Math.PI / 2) / (Math.PI / 2));
  return ((turns % 4) + 4) % 4;
}

const round3 =(v: number) => Math.round(v * 1000) / 1000;

/**
 * The furniture keys shared by the plan and the 3D view: arrows nudge 5 cm (Shift 25 cm),
 * R turns 15° clockwise (Shift+R counter-clockwise, snapped to the 15° grid), Delete/Backspace removes.
 * Returns null for any other key; callers check modifiers and edit rights first.
 *
 * `quarterTurns` turns the arrows counter-clockwise by that many 90° steps, so in 3D ArrowUp moves away from the
 * camera (0 = facing plan north, the plan's own directions; 1 = facing west; …).
 */
export function itemKeyCommand(key: string, shiftKey: boolean, item: Item, quarterTurns = 0): ItemKeyCommand | null {
  let dir = ARROWS[key];
  if (dir) {
    for (let i = 0; i < (((quarterTurns % 4) + 4) % 4); i++) dir = [-dir[1], dir[0]];
    const step = shiftKey ? NUDGE_BIG : NUDGE;
    return { type: "move", center: [round3(item.center[0] + dir[0] * step), round3(item.center[1] + dir[1] * step)] };
  }
  if (key === "r" || key === "R") return { type: "rotate", angle: snapAngle(item.angle + (shiftKey ? 1 : -1) * STEP) };
  if (key === "Delete" || key === "Backspace") return { type: "remove" };
  return null;
}
