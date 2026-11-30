/** Display units. "ft" shows feet and inches, "cm" shows centimetres. */
export type Units = "ft" | "cm";

const INCH = 0.0254;
const FOOT = 0.3048;

/** Format metres for display: `6′ 2″` / `5″` in "ft", `188 cm` in "cm". */
export function formatLength(m: number, units: Units = "ft"): string {
  if (units === "cm") return `${Math.round(m * 100)} cm`;
  const sign = m < 0 ? "-" : "";
  const inch = Math.abs(m) / INCH;
  let ft = Math.floor(inch / 12);
  let i = Math.round(inch - ft * 12);
  if (i === 12) {
    ft++;
    i = 0;
  }
  return sign + (ft ? `${ft}′ ${i}″` : `${i}″`);
}

/** Format square metres: `52 sq ft` in "ft", `4.8 m²` in "cm". */
export function formatArea(m2: number, units: Units = "ft"): string {
  return units === "cm" ? `${m2.toFixed(1)} m²` : `${Math.round(m2 * 10.7639)} sq ft`;
}

const UNIT_RE = String.raw`(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|m|met(?:er|re)s?|in|inch(?:es)?|"|″|''|ft|feet|foot|'|′)`;

function toMetres(v: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "mm" || u.startsWith("millimet")) return v / 1000;
  if (u === "cm" || u.startsWith("centimet")) return v / 100;
  if (u === "m" || u.startsWith("met")) return v;
  if (u === "in" || u.startsWith("inch") || u === '"' || u === "″" || u === "''") return v * INCH;
  return v * FOOT;
}

/**
 * Parse a typed length into metres: `6' 2"`, `6′2″`, `6 ft 2 in`, `74 in`, `74"`, `188cm`, `1.88 m`, `1,88 m`.
 * A bare number is read in the size field's unit: inches when `defaultUnit` is "ft", centimetres when "cm".
 * A bare number after feet is inches (`6' 2`). Returns null when the text isn't a single positive length.
 */
export function parseLength(text: string, defaultUnit: Units = "cm"): number | null {
  const s = text.trim().replace(/(\d),(\d)/g, "$1.$2").replace(/\s+/g, " ");
  if (!s) return null;
  const bare = /^(\d+(?:\.\d+)?|\.\d+)$/.exec(s);
  if (bare) {
    const v = parseFloat(bare[1]!);
    if (!(v > 0)) return null;
    return defaultUnit === "cm" ? v / 100 : v * INCH;
  }
  const re = new RegExp(String.raw`(\d+(?:\.\d+)?|\.\d+)\s*` + UNIT_RE + String.raw`(?![a-z])`, "giy");
  let total = 0;
  let parts = 0;
  let pos = 0;
  let lastWasFeet = false;
  while (pos < s.length) {
    while (s[pos] === " ") pos++;
    if (pos >= s.length) break;
    re.lastIndex = pos;
    const m = re.exec(s);
    if (m) {
      const v = parseFloat(m[1]!);
      const unit = m[2]!;
      total += toMetres(v, unit);
      lastWasFeet = /^(ft|feet|foot|'|′)$/i.test(unit);
      parts++;
      pos = re.lastIndex;
      continue;
    }
    // A trailing bare number after feet means inches: 6' 2
    const tail = /^(\d+(?:\.\d+)?)$/.exec(s.slice(pos));
    if (tail && lastWasFeet) {
      total += parseFloat(tail[1]!) * INCH;
      parts++;
      break;
    }
    return null;
  }
  if (!parts || !(total > 0)) return null;
  return total;
}

/**
 * Parse a typed size such as `200 x 90 x 75 cm`, `6' 2" × 3'`, or `79in x 35in x 30in` into metres.
 * A unit written only on the last part applies to all bare parts. Returns null if any part fails.
 */
export function parseSize(text: string, defaultUnit: Units = "cm"): number[] | null {
  const parts = text.split(/\s*(?:[x×*]|\bby\b)\s*/i).filter((p) => p.trim() !== "");
  if (!parts.length) return null;
  const lastUnit = /([a-z"″'′]+)\s*$/i.exec(parts[parts.length - 1]!)?.[1];
  const out: number[] = [];
  for (const p of parts) {
    const bareNumber = /^\s*\d+(?:[.,]\d+)?\s*$/.test(p);
    const v = bareNumber && lastUnit ? parseLength(p + lastUnit, defaultUnit) : parseLength(p, defaultUnit);
    if (v === null) return null;
    out.push(v);
  }
  return out;
}
