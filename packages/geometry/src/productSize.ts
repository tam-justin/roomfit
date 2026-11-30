/** Unit names a product size is reported in. */
export type SourceUnit = "mm" | "cm" | "m" | "in" | "ft";

export interface ProductSize {
  /** [width, depth, height] in metres, rounded to the millimetre. */
  size: [number, number, number];
  /** The numbers as written, in the same order. */
  values: [number, number, number];
  /** Unit of the width (the others are converted separately when they differ). */
  units: SourceUnit;
}

const FACTOR: Record<SourceUnit, number> = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, ft: 0.3048 };

// A number: 120, 35.28, 21 5/8, 5/8.
const N = String.raw`(\d+(?:\.\d+)?(?:[ \t]+\d+/\d+)?|\d+/\d+)`;
// A unit right after a number. Word units must end there ("m" never matches "max").
const U = String.raw`(?:(millimet(?:er|re)s?|mm|centimet(?:er|re)s?|cm|met(?:er|re)s?|m|inch(?:es)?|in|feet|foot|ft)\.?(?![a-z])|(["']))`;
const LABEL = String.raw`(width|wide|depth|deep|height|high|tall|length|long|w|d|h|l)`;
const SEP = String.raw`\s*[x*]\s*`;

const BEFORE = new RegExp(String.raw`\b${LABEL}\b\.?\s*[:=]?\s*${N}\s*${U}?`, "gi");
const AFTER = new RegExp(String.raw`${N}\s*${U}?\s*\(?${LABEL}\b`, "gi");
const ORDERED = new RegExp(String.raw`${N}\s*${U}?${SEP}${N}\s*${U}?${SEP}${N}\s*${U}?`, "i");
const HEADER = new RegExp(String.raw`\b${LABEL}${SEP}${LABEL}${SEP}${LABEL}\b`, "i");
const ANY_UNIT = /\b(millimet(?:er|re)s?|mm|centimet(?:er|re)s?|cm|inch(?:es)?|feet|foot|ft)\b|\((in|m)\)/i;
// Segments about something other than the assembled item's overall size.
const SKIP = /packag|shipping|carton|\bbox\b|seat|\barms?\b|\blegs?\b|shelf|shelves|drawer|interior|inside|clearance|opening/i;

type Axis = "w" | "d" | "h" | "l";
interface Reading {
  value: number;
  unit: SourceUnit | null;
}

function unitOf(word: string | undefined): SourceUnit | null {
  if (!word) return null;
  const u = word.toLowerCase().replace(/\.$/, "");
  if (u === '"' || u.startsWith("in")) return "in";
  if (u === "'" || u === "ft" || u === "feet" || u === "foot") return "ft";
  if (u === "mm" || u.startsWith("millimet")) return "mm";
  if (u === "cm" || u.startsWith("centimet")) return "cm";
  if (u === "m" || u.startsWith("met")) return "m";
  return null;
}

function numberOf(text: string): number {
  const [whole, frac] = text.trim().split(/[ \t]+/);
  const part = (s: string) => {
    const [a, b] = s.split("/");
    return b === undefined ? Number(a) : Number(a) / Number(b);
  };
  return part(whole!) + (frac ? part(frac) : 0);
}

function axisOf(label: string): Axis {
  const l = label.toLowerCase();
  if (l.startsWith("w")) return "w";
  if (l.startsWith("d")) return "d";
  if (l.startsWith("l")) return "l";
  return "h";
}

/** Width, depth and height from labelled readings; length stands in for width (L × W × H lists W as depth). */
function fromAxes(found: Partial<Record<Axis, Reading>>): [Reading, Reading, Reading] | null {
  const { w, d, h, l } = found;
  if (!h) return null;
  if (w && d) return [w, d, h];
  if (l && w) return [l, w, h];
  if (l && d) return [l, d, h];
  return null;
}

function labelled(text: string, re: RegExp, labelFirst: boolean): [Reading, Reading, Reading] | null {
  const found: Partial<Record<Axis, Reading>> = {};
  for (const m of text.matchAll(re)) {
    const [label, num, word, mark] = labelFirst ? [m[1]!, m[2]!, m[3], m[4]] : [m[4]!, m[1]!, m[2], m[3]];
    const axis = axisOf(label);
    found[axis] ??= { value: numberOf(num), unit: unitOf(word ?? mark) };
  }
  return fromAxes(found);
}

function ordered(text: string): [Reading, Reading, Reading] | null {
  const m = ORDERED.exec(text);
  if (!m) return null;
  const r = (i: number): Reading => ({ value: numberOf(m[i]!), unit: unitOf(m[i + 1] ?? m[i + 2]) });
  const parts = [r(1), r(4), r(7)];
  const header = HEADER.exec(text);
  if (header) {
    const found: Partial<Record<Axis, Reading>> = {};
    [header[1]!, header[2]!, header[3]!].forEach((label, i) => (found[axisOf(label)] ??= parts[i]!));
    return fromAxes(found);
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

/**
 * Read a product's overall size from text copied off a shop page: `24"D x 48"W x 29"H`, `35.28 x 13.23 x 43.78 inches`,
 * `W 120 cm x D 41 cm x H 78 cm`, `Width: 55 cm` lines, or an `L x W x H` header followed by numbers.
 * Unlabelled triples are width × depth × height. Package, seat, shelf and similar lines are ignored.
 * Returns null when it can't find all three sides with a unit: it never guesses.
 */
export function parseProductSize(input: string): ProductSize | null {
  const text = input
    .replace(/[″“”]|''/g, '"')
    .replace(/[′‘’]/g, "'")
    .replace(/×/g, "x")
    .replace(/(\d),(\d)/g, "$1.$2")
    .split(/[\n;|]/)
    .filter((seg) => !SKIP.test(seg))
    .join("\n");
  const sides = labelled(text, BEFORE, true) ?? labelled(text, AFTER, false) ?? ordered(text);
  if (!sides) return null;
  const anyUnit = ANY_UNIT.exec(text);
  const fallback = sides.map((s) => s.unit).find((u) => u !== null) ?? unitOf(anyUnit?.[1] ?? anyUnit?.[2]);
  if (!fallback) return null;
  const units = sides[0].unit ?? fallback;
  const size = sides.map((s) => Math.round(s.value * FACTOR[s.unit ?? fallback] * 1000) / 1000) as [number, number, number];
  if (size.some((v) => !(v > 0))) return null;
  return { size, values: sides.map((s) => s.value) as [number, number, number], units };
}
