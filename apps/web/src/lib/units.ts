/**
 * Length formatting and parsing. Geometry is always metres; the UI shows
 * feet-and-inches (default) or centimetres.
 */

export type Units = "imperial" | "metric";

export const UNITS_STORAGE_KEY = "roomfit.units";
const M_PER_INCH = 0.0254;

/** `1.88` → `6′ 2″` (imperial) or `188 cm` (metric). Rounds to the nearest inch / centimetre. */
export function formatLength(m: number, units: Units): string {
  if (!Number.isFinite(m)) return "–";
  const sign = m < 0 ? "−" : "";
  const abs = Math.abs(m);
  if (units === "metric") return `${sign}${Math.round(abs * 100)} cm`;
  const totalIn = Math.round(abs / M_PER_INCH);
  const ft = Math.floor(totalIn / 12);
  const inch = totalIn % 12;
  if (ft === 0) return `${sign}${inch}″`;
  return `${sign}${ft}′ ${inch}″`;
}

/** Short form for tight spaces: `6′2″` or `188`. */
export function formatLengthCompact(m: number, units: Units): string {
  if (units === "metric") return `${Math.round(m * 100)}`;
  return formatLength(m, units).replace(" ", "");
}

/** `W × D` footprint string, e.g. `5′ 0″ × 6′ 8″`. */
export function formatSize(w: number, d: number, units: Units): string {
  return `${formatLength(w, units)} × ${formatLength(d, units)}`;
}

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const FEET_MARK = String.raw`(?:'|′|’|ft|feet|foot)`;
const INCH_MARK = String.raw`(?:"|″|”|''|′′|in|inch|inches)`;

const FEET_INCHES = new RegExp(`^${NUM}\\s*${FEET_MARK}\\s*(?:${NUM}\\s*${INCH_MARK}?)?$`, "i");
const INCHES_ONLY = new RegExp(`^${NUM}\\s*${INCH_MARK}$`, "i");
const CM = new RegExp(`^${NUM}\\s*cm$`, "i");
const MM = new RegExp(`^${NUM}\\s*mm$`, "i");
const METRES = new RegExp(`^${NUM}\\s*(?:m|metres?|meters?)$`, "i");
const BARE = new RegExp(`^${NUM}$`);

/**
 * Parse a length typed by the user. Accepts either unit system regardless of the
 * current preference: `6' 2"`, `6′2″`, `6 ft 2 in`, `6ft`, `74 in`, `74"`,
 * `188 cm`, `1.88 m`, `1880 mm`. A bare number is read in the current units:
 * inches for imperial (furniture is usually listed in inches), centimetres for metric.
 * Returns metres, or null when the text isn't a positive length.
 */
export function parseLength(input: string, units: Units): number | null {
  const s = input.trim().replace(/,/g, ".").replace(/\s+/g, " ");
  if (!s) return null;
  let m: number | null = null;
  let match: RegExpMatchArray | null;
  if ((match = s.match(FEET_INCHES))) {
    const ft = Number(match[1]);
    const inch = match[2] ? Number(match[2]) : 0;
    m = (ft * 12 + inch) * M_PER_INCH;
  } else if ((match = s.match(INCHES_ONLY))) {
    m = Number(match[1]) * M_PER_INCH;
  } else if ((match = s.match(CM))) {
    m = Number(match[1]) / 100;
  } else if ((match = s.match(MM))) {
    m = Number(match[1]) / 1000;
  } else if ((match = s.match(METRES))) {
    m = Number(match[1]);
  } else if ((match = s.match(BARE))) {
    const n = Number(match[1]);
    m = units === "metric" ? n / 100 : n * M_PER_INCH;
  }
  if (m === null || !Number.isFinite(m) || m <= 0) return null;
  return m;
}

/** Example input shown as a hint next to length fields. */
export function lengthHint(units: Units): string {
  return units === "metric" ? "e.g. 188 cm" : "e.g. 6′ 2″ or 74 in";
}

/** The matching unit name for @roomfit/geometry messages ("ft" | "cm"). */
export function geometryUnits(units: Units): "ft" | "cm" {
  return units === "metric" ? "cm" : "ft";
}

/** Grid spacing for the plan: 1 ft for imperial, 50 cm for metric. */
export function gridStep(units: Units): number {
  return units === "metric" ? 0.5 : 12 * M_PER_INCH;
}

export function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Angle in whole degrees, 0–359. */
export function formatAngle(rad: number): string {
  const deg = Math.round(((radToDeg(rad) % 360) + 360) % 360) % 360;
  return `${deg}°`;
}
