import { describe, expect, it } from "vitest";
import { formatArea, formatLength, parseLength, parseSize } from "../src/index.js";

describe("units", () => {
  it("formats lengths like the mockup", () => {
    expect(formatLength(1.88, "ft")).toBe("6′ 2″");
    expect(formatLength(1.88, "cm")).toBe("188 cm");
    expect(formatLength(0.127, "ft")).toBe("5″");
    expect(formatLength(0.3045, "ft")).toBe("1′ 0″");
    expect(formatArea(4.4, "ft")).toBe("47 sq ft");
    expect(formatArea(4.44, "cm")).toBe("4.4 m²");
  });

  it("parses typed lengths", () => {
    const close = (v: number | null, m: number) => {
      expect(v).not.toBeNull();
      expect(v!).toBeCloseTo(m, 4);
    };
    close(parseLength(`6' 2"`), 1.8796);
    close(parseLength("6′2″"), 1.8796);
    close(parseLength("6 ft 2 in"), 1.8796);
    close(parseLength("6' 2"), 1.8796);
    close(parseLength("74 in"), 1.8796);
    close(parseLength('74"'), 1.8796);
    close(parseLength("188cm"), 1.88);
    close(parseLength("1.88 m"), 1.88);
    close(parseLength("1,88 m"), 1.88);
    close(parseLength("1880 mm"), 1.88);
    close(parseLength("6 feet"), 1.8288);
    close(parseLength("188"), 1.88);
    close(parseLength("74", "ft"), 1.8796);
    expect(parseLength("")).toBeNull();
    expect(parseLength("tall")).toBeNull();
    expect(parseLength("6 parsecs")).toBeNull();
    expect(parseLength("0 cm")).toBeNull();
  });

  it("parses typed sizes", () => {
    const s = parseSize("200 x 90 x 75 cm")!;
    expect(s.map((v) => +v.toFixed(3))).toEqual([2, 0.9, 0.75]);
    const f = parseSize(`6' 2" × 3'`)!;
    expect(f[0]).toBeCloseTo(1.8796, 4);
    expect(f[1]).toBeCloseTo(0.9144, 4);
    expect(parseSize("2m by 1m")!.map((v) => +v.toFixed(3))).toEqual([2, 1]);
    expect(parseSize("big x small")).toBeNull();
  });
});
