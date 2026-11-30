import { describe, expect, it } from "vitest";
import { bedWithMattress, matchMattress, MATTRESS_SIZES, type Item } from "../src/index.js";

const bed = (over: Partial<Item> = {}): Item => ({
  id: "bed-1",
  type: "bed",
  name: "Bed",
  center: [2, 2],
  angle: 0,
  size: [1.52, 2.03, 0.6],
  size_source: "measured",
  back_wall_id: "w1",
  size_note: null,
  check: true,
  check_reason: "odd",
  origin: "scan",
  rules: [],
  ...over,
});

/** Middle of the back edge (local −y). */
const backMid = (it: Item) => [it.center[0] + Math.sin(it.angle) * (it.size[1] / 2), it.center[1] - Math.cos(it.angle) * (it.size[1] / 2)];

describe("mattress sizes", () => {
  it("keeps the scan pipeline's BED_SIZES for twin, full, queen and king", () => {
    const pick = (id: string) => MATTRESS_SIZES.find((m) => m.id === id)!;
    expect([pick("twin").length, pick("twin").width]).toEqual([1.91, 0.99]);
    expect([pick("full").length, pick("full").width]).toEqual([1.91, 1.37]);
    expect([pick("queen").length, pick("queen").width]).toEqual([2.03, 1.52]);
    expect([pick("king").length, pick("king").width]).toEqual([2.03, 1.93]);
    expect(MATTRESS_SIZES.map((m) => m.label)).toEqual(["Twin", "Twin XL", "Full", "Queen", "King", "Cal King"]);
  });

  it("matches within ±3 cm on both sides, else custom", () => {
    expect(matchMattress([1.52, 2.03, 0.6])?.id).toBe("queen");
    expect(matchMattress([1.5, 2.05, 0.6])?.id).toBe("queen");
    expect(matchMattress([0.98, 2.02, 0.5])?.id).toBe("twin_xl");
    expect(matchMattress([0.99, 1.91, 0.5])?.id).toBe("twin");
    expect(matchMattress([1.4, 2.0, 0.55])).toBeNull();
    expect(matchMattress([1.52, 1.95, 0.6])).toBeNull();
  });

  it("resizes around the head end at any angle: back edge fixed, foot moves, height kept", () => {
    for (const angle of [0, Math.PI / 2, Math.PI, 0.4]) {
      const b = bed({ angle });
      const t = bedWithMattress(b, "twin");
      expect(t.size).toEqual([0.99, 1.91, 0.6]);
      const [x0, y0] = backMid(b);
      const [x1, y1] = backMid(t);
      expect(x1).toBeCloseTo(x0!, 12);
      expect(y1).toBeCloseTo(y0!, 12);
      expect(t).toMatchObject({ size_source: "standard", size_note: "standard twin mattress", check: false, check_reason: null, angle, back_wall_id: "w1" });
    }
    expect(bedWithMattress(bed(), "cal_king").size_note).toBe("standard California king mattress");
  });
});
