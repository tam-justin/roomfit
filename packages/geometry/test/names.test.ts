import { describe, expect, it } from "vitest";
import { capFirst, itemRef, itemRefs, lowerStart, uniqueItemRefs, withArticle } from "../src/index.js";

describe("itemRef: items named mid-sentence as the furniture list shows them", () => {
  it.each([
    ["Desk chair", "the desk chair"],
    ["Bed", "the bed"],
    ["TV stand", "the TV stand"],
    ["IKEA BILLY", "the IKEA BILLY"],
    ["McKinley sofa", "the McKinley sofa"],
    ["iPad stand", "the iPad stand"],
    ["U-shaped desk", "the U-shaped desk"],
    ["Chair 2", "Chair 2"],
    ["Nightstand 1", "Nightstand 1"],
    ["The bed", "the bed"],
    ["the Lamp", "the lamp"],
    ["The Chair 2", "Chair 2"],
    ["Étagère", "the étagère"],
    ["Sofa-bed", "the sofa-bed"],
    ["Desk, white", "the desk, white"],
    ["  Desk   chair ", "the desk chair"],
  ])("%s → %s", (name, ref) => expect(itemRef(name)).toBe(ref));

  it("a blank name falls back to the item's type, then to 'item'", () => {
    expect(itemRef({ name: "   ", type: "floor_lamp" })).toBe("the floor lamp");
    expect(itemRef("")).toBe("the item");
  });

  it("lists name each item once", () => {
    expect(itemRefs(["Bed", "Nightstand 1", "Bed"])).toBe("the bed, Nightstand 1");
    expect(uniqueItemRefs([{ name: "Chair" }, { name: "Chair" }])).toEqual(["the chair"]);
  });

  it("lowerStart and capFirst", () => {
    expect(lowerStart("Other furniture is in the way")).toBe("other furniture is in the way");
    expect(lowerStart("No spot inside the walls")).toBe("no spot inside the walls");
    expect(lowerStart("TV is in the way")).toBe("TV is in the way");
    expect(capFirst("the bed overlaps")).toBe("The bed overlaps");
  });
});

describe("withArticle", () => {
  it.each([
    ["stool", "a stool"],
    ["Armchair", "an armchair"],
    ["USB hub", "a USB hub"],
    ["U-shaped desk", "a U-shaped desk"],
    ["unit shelf", "a unit shelf"],
    ["Euro pallet", "a euro pallet"],
    ["one-seater", "a one-seater"],
    ["ottoman", "an ottoman"],
    ["hour glass", "an hour glass"],
    ["TV stand", "a TV stand"],
    ["IKEA BILLY", "an IKEA BILLY"],
  ])("%s → %s", (name, out) => expect(withArticle(name)).toBe(out));
});
