import { describe, expect, it } from "vitest";
import { SAMPLE_ROOMS } from "../../dev/sampleRooms";
import { draftFromProduct, draftFromSize, parseFitDraft } from "./FitPanel";
import { itemForSpot } from "./useFitSearch";

const size = [0.396, 0.29, 0.62] as const;
const spot = { center: [1, 1] as [number, number], angle: 0, size: [...size] as [number, number, number], score: 0, notes: [], wallIds: [], uncertain: null };
const request = (d: Parameters<typeof parseFitDraft>[0]) => {
  const out = parseFitDraft(d, "imperial");
  if (!("request" in out)) throw new Error("draft did not parse");
  return out.request;
};

describe("size source of an item placed from the Will-it-fit form", () => {
  const room = SAMPLE_ROOMS[0]!.room;

  it("is the product page's while the fields still hold the product's size", () => {
    const req = request(draftFromProduct(size, "imperial", "Nightstand"));
    expect(req.fromProduct).toBe(true);
    // The exact size, not the rounded text in the fields.
    expect([req.width, req.depth, req.height]).toEqual([...size]);
    expect(itemForSpot(room, req, spot).size_source).toBe("product");
  });

  it("is the user's once a size field is changed, or when typed by hand", () => {
    const edited = { ...draftFromProduct(size, "imperial", "Nightstand"), width: "2 ft" };
    expect(itemForSpot(room, request(edited), spot).size_source).toBe("user");
    expect(itemForSpot(room, request(draftFromSize(size, "imperial", "Nightstand")), spot).size_source).toBe("user");
  });
});
