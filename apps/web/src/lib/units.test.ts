import { describe, expect, it } from "vitest";
import { formatAngle, formatLength, formatSize, parseLength } from "./units";

const IN = 0.0254;

describe("formatLength", () => {
  it("formats feet and inches, rounding to the nearest inch", () => {
    expect(formatLength(1.88, "imperial")).toBe("6′ 2″");
    expect(formatLength(74 * IN, "imperial")).toBe("6′ 2″");
    expect(formatLength(72 * IN, "imperial")).toBe("6′ 0″");
    expect(formatLength(11.4 * IN, "imperial")).toBe("11″");
    expect(formatLength(11.6 * IN, "imperial")).toBe("1′ 0″");
  });

  it("formats centimetres", () => {
    expect(formatLength(1.88, "metric")).toBe("188 cm");
    expect(formatLength(0.054, "metric")).toBe("5 cm");
  });

  it("handles negatives and non-finite values", () => {
    expect(formatLength(-0.3048, "imperial")).toBe("−1′ 0″");
    expect(formatLength(Number.NaN, "metric")).toBe("–");
  });

  it("formats a footprint", () => {
    expect(formatSize(1.4, 2.0, "metric")).toBe("140 cm × 200 cm");
  });
});

describe("parseLength", () => {
  const close = (v: number | null, expected: number) => {
    expect(v).not.toBeNull();
    expect(v!).toBeCloseTo(expected, 6);
  };

  it("reads feet and inches in many spellings", () => {
    for (const s of [`6' 2"`, "6′2″", "6 ft 2 in", "6ft 2in", "6' 2", "6 feet 2 inches"]) close(parseLength(s, "metric"), 74 * IN);
    close(parseLength("6'", "metric"), 72 * IN);
    close(parseLength("6 ft", "imperial"), 72 * IN);
    close(parseLength(`5' 6.5"`, "imperial"), 66.5 * IN);
  });

  it("reads inches, centimetres, millimetres and metres", () => {
    close(parseLength("74 in", "metric"), 74 * IN);
    close(parseLength(`74"`, "metric"), 74 * IN);
    close(parseLength("188 cm", "imperial"), 1.88);
    close(parseLength("188cm", "imperial"), 1.88);
    close(parseLength("1880 mm", "imperial"), 1.88);
    close(parseLength("1.88 m", "imperial"), 1.88);
    close(parseLength("1,88 m", "imperial"), 1.88);
  });

  it("reads a bare number in the current units (inches or centimetres)", () => {
    close(parseLength("54", "imperial"), 54 * IN);
    close(parseLength("54", "metric"), 0.54);
  });

  it("rejects text that isn't a positive length", () => {
    for (const s of ["", "abc", "0", "-5 cm", "6 ft ft", "cm"]) expect(parseLength(s, "metric")).toBeNull();
  });

  it("round-trips formatted values", () => {
    for (const m of [0.45, 1.2, 2.03, 3.6]) {
      close(parseLength(formatLength(m, "metric"), "imperial"), Math.round(m * 100) / 100);
      const back = parseLength(formatLength(m, "imperial"), "metric")!;
      expect(Math.abs(back - m)).toBeLessThanOrEqual(IN / 2 + 1e-9);
    }
  });
});

describe("formatAngle", () => {
  it("wraps into 0-359 degrees", () => {
    expect(formatAngle(Math.PI / 6)).toBe("30°");
    expect(formatAngle(-Math.PI / 2)).toBe("270°");
    expect(formatAngle(2 * Math.PI)).toBe("0°");
  });
});
