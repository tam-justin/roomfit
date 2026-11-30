import { describe, expect, it } from "vitest";
import { parseProductSize } from "../src/index.js";

const sizeOf = (text: string) => parseProductSize(text)?.size ?? null;

describe("parseProductSize", () => {
  it("reads labels written after the numbers (Amazon style), in any order", () => {
    expect(parseProductSize(`24"D x 48"W x 29"H`)).toEqual({ size: [1.219, 0.61, 0.737], values: [48, 24, 29], units: "in" });
    expect(sizeOf(`Product Dimensions\t13.23"D x 35.28"W x 43.78"H`)).toEqual([0.896, 0.336, 1.112]);
    expect(sizeOf("48 in W x 24 in D x 29 in H")).toEqual([1.219, 0.61, 0.737]);
    expect(sizeOf("120 cm (W) x 41 cm (D) x 78 cm (H)")).toEqual([1.2, 0.41, 0.78]);
    expect(sizeOf("48 inches wide, 24 inches deep, 29 inches high")).toEqual([1.219, 0.61, 0.737]);
  });

  it("reads labels written before the numbers, including IKEA's detail lines and fractions", () => {
    expect(parseProductSize("W 120 cm x D 41 cm x H 78 cm")).toEqual({ size: [1.2, 0.41, 0.78], values: [120, 41, 78], units: "cm" });
    expect(sizeOf("LACK Side table\nWidth: 55 cm\nDepth: 55 cm\nHeight: 45 cm\nMax. load: 25 kg")).toEqual([0.55, 0.55, 0.45]);
    expect(parseProductSize('Width: 21 5/8 "\nDepth: 21 5/8 "\nHeight: 17 3/4 "\nLeg height: 15 3/4 "')?.values).toEqual([21.625, 21.625, 17.75]);
  });

  it("reads unlabelled triples as width × depth × height, with the unit on the last number or elsewhere", () => {
    expect(parseProductSize("35.28 x 13.23 x 43.78 inches")).toEqual({ size: [0.896, 0.336, 1.112], values: [35.28, 13.23, 43.78], units: "in" });
    expect(sizeOf("200 × 90 × 75 cm")).toEqual([2, 0.9, 0.75]);
    expect(sizeOf("Size (in): 48 x 24 x 29")).toEqual([1.219, 0.61, 0.737]);
    expect(sizeOf("1200 x 410 x 780 mm")).toEqual([1.2, 0.41, 0.78]);
    expect(sizeOf("120,5 x 41 x 78 cm")).toEqual([1.205, 0.41, 0.78]);
  });

  it("follows an order header, mapping L × W × H to width × depth × height", () => {
    expect(sizeOf("Product Dimensions L x W x H: 48 x 24 x 29 inches")).toEqual([1.219, 0.61, 0.737]);
    expect(sizeOf("D x W x H: 24 x 48 x 29 in")).toEqual([1.219, 0.61, 0.737]);
    expect(sizeOf("Width x Depth x Height: 120 x 41 x 78 cm")).toEqual([1.2, 0.41, 0.78]);
  });

  it("ignores package, seat and shelf sizes", () => {
    expect(sizeOf("Package Dimensions: 46 x 16 x 4 inches\nProduct Dimensions: 13.23\"D x 35.28\"W x 43.78\"H")).toEqual([0.896, 0.336, 1.112]);
    expect(sizeOf("Item Package Dimensions L x W x H\t46 x 16 x 4 inches")).toBeNull();
    expect(sizeOf("Seat height: 18 in\nWidth: 30 in\nDepth: 32 in\nHeight: 34 in")).toEqual([0.762, 0.813, 0.864]);
  });

  it("returns null without three sides or without any unit", () => {
    expect(parseProductSize("48 x 24 x 29")).toBeNull();
    expect(parseProductSize("5 x 8 ft rug")).toBeNull();
    expect(parseProductSize("Width: 120 cm, Height: 78 cm")).toBeNull();
    expect(parseProductSize("A lovely oak bookcase with three shelves")).toBeNull();
    expect(parseProductSize("")).toBeNull();
  });
});
