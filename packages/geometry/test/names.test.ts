import { describe, expect, it } from "vitest";
import { capFirst, copyName, itemRef, itemRefs, lowerStart, uniqueItemRefs, withArticle } from "../src/index.js";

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

describe("copyName: a duplicated item gets a name of its own", () => {
  it.each([
    ["Tall wardrobe", ["Tall wardrobe"], "Tall wardrobe 2"],
    ["Chair 2", ["Chair 2", "Chair 3"], "Chair 4"],
    ["Chair", ["Chair", "Chair 2"], "Chair 3"],
    ["Chair 2", ["Chair 2", "Chair 5"], "Chair 3"],
    ["Nightstand 1", ["Nightstand 1", "Nightstand 2"], "Nightstand 3"],
    ["chair", ["chair", "Chair 2"], "chair 3"],
    ["Desk", ["Desk", "Desk chair 2"], "Desk 2"],
    ["  Sofa   bed ", ["Sofa bed"], "Sofa bed 2"],
    // Long numbers are part of the name, and leading zeros are kept.
    ["Desk 2024", ["Desk 2024"], "Desk 2024 2"],
    ["IKEA BILLY 80", ["IKEA BILLY 80"], "IKEA BILLY 80 2"],
    ["Shelf 12", ["Shelf 12", "Shelf 13"], "Shelf 14"],
    ["Chair 01", ["Chair 01"], "Chair 01 2"],
    ["Chair 999", ["Chair 999", "Chair"], "Chair 1000"],
    ["Shelf 1000000000000000000000", ["Shelf 1000000000000000000000"], "Shelf 1000000000000000000000 2"],
  ])("%s with %j → %s", (name, existing, out) => {
    expect(copyName(name, existing)).toBe(out);
  });

  it("stays within the 60-character name limit", () => {
    const long = "W".repeat(60);
    const out = copyName(long, [long]);
    expect(out).toHaveLength(60);
    expect(out.endsWith(" 2")).toBe(true);
  });

  it("checks the shortened name against the others, so a long name never gives a duplicate", () => {
    const long = "W".repeat(60);
    const shortened2 = `${"W".repeat(58)} 2`;
    const out = copyName(long, [long, shortened2]);
    expect(out).toBe(`${"W".repeat(58)} 3`);
    expect(copyName(shortened2, [long, shortened2, out])).toBe(`${"W".repeat(58)} 4`);
  });

  it("never writes a number in exponent form", () => {
    expect(copyName(`Chair ${"9".repeat(25)}`, [])).not.toMatch(/e\+/);
  });
});
