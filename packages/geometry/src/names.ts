/**
 * How items are named inside sentences (check messages, chat replies), so they read as the furniture list shows
 * them. The casing rule is deliberately small:
 * - an ordinary capitalised first word (one capital, then at least one lower-case letter, any alphabet:
 *   "Desk", "Étagère", "Sofa-bed", "Desk, white") is lowered mid-sentence: "the desk chair", "the étagère";
 * - anything else keeps its case: acronyms, single letters and brands ("TV stand", "U-shaped desk", "IKEA BILLY",
 *   "McKinley", "iPad stand");
 * - a numbered name ("Chair 2", "Nightstand 1") reads as a proper name and gets no "the";
 * - a name that already starts with "the" doesn't get a second one;
 * - a blank name falls back to the item's type ("the floor lamp").
 */
export interface Nameable {
  name: string;
  /** The item type (e.g. "floor_lamp"), used when the name is blank. */
  type?: string;
}

const ORDINARY_FIRST_WORD = /^\p{Lu}\p{Ll}+(?=[\s,\-–—/]|$)/u;

/** Lowers the first letter when the text starts with an ordinary capitalised word ("Other furniture…" → "other furniture…"). */
export function lowerStart(text: string): string {
  return ORDINARY_FIRST_WORD.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/** The first letter upper case (a reference starting a sentence: "The desk chair …"). */
export const capFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The item's own words: its name (spaces tidied, a leading "the" dropped), else its type, else "item". */
function bareName(item: string | Nameable): string {
  const it = typeof item === "string" ? { name: item } : item;
  const name = it.name.trim().replace(/\s+/g, " ").replace(/^the\s+/i, "");
  return name || it.type?.replace(/_/g, " ").trim() || "item";
}

/** "the desk chair", "the TV stand", "Chair 2": an item named mid-sentence. */
export function itemRef(item: string | Nameable): string {
  const n = bareName(item);
  return /\s\d+$/.test(n) ? n : `the ${lowerStart(n)}`;
}

/** Several items, each named once: ["the bed", "Nightstand 1"]. */
export function uniqueItemRefs(items: readonly (string | Nameable)[]): string[] {
  return [...new Set(items.map(itemRef))];
}

/** Several items in a sentence: "the bed, Nightstand 1". */
export function itemRefs(items: readonly (string | Nameable)[]): string {
  return uniqueItemRefs(items).join(", ");
}

/** Starts with a vowel letter but a consonant sound: "USB hub", "U-shaped desk", "unit", "Euro pallet", "one-seater". */
const CONSONANT_SOUND = (n: string) => /^U(?=[A-Z\s-]|$)/.test(n) || /^(?:uni|use|usu|ure|uro|eu|ewe|one\b|once)/i.test(n);
/** Starts with a consonant letter but a vowel sound: "hour", "honest", "heir". */
const VOWEL_SOUND_H = /^(?:hour|honest|heir|honou?r)/i;

/** What someone called a thing, after an article: "a stool", "an armchair", "a USB hub", "a TV stand". */
export function withArticle(name: string): string {
  const n = lowerStart(bareName(name));
  const vowel = (/^[aeiou]/i.test(n) && !CONSONANT_SOUND(n)) || VOWEL_SOUND_H.test(n);
  return `${vowel ? "an" : "a"} ${n}`;
}

/** A possible copy number at the end of a name: 1–3 digits, no leading zero. Longer numbers are part of the name. */
const NUMBERED = /^(.*\S)\s+([1-9]\d{0,2})$/;
const NAME_MAX = 60;

/**
 * The name for a copy of an item, so checks can tell the two apart ("Tall wardrobe overlaps Tall wardrobe 2"):
 * "Tall wardrobe" → "Tall wardrobe 2"; a name already ending in a copy number takes the next number that no other
 * item uses with the same base name (case-insensitive), e.g. "Chair 2" with "Chair 3" present → "Chair 4".
 * A trailing number is a copy number only when it has 1–3 digits and no leading zero, and is a single digit or
 * shared with another item's base name; otherwise it is part of the name: "Desk 2024" → "Desk 2024 2",
 * "IKEA BILLY 80" → "IKEA BILLY 80 2", "Chair 01" → "Chair 01 2". The base is shortened when needed to fit the
 * 60-character name limit, and the shortened name is what's checked against the others, so a long name never
 * yields a duplicate.
 */
export function copyName(name: string, existing: readonly string[]): string {
  const tidy = (s: string) => s.trim().replace(/\s+/g, " ");
  const full = tidy(name);
  const m = NUMBERED.exec(full);
  const baseOf = (n: string) => (NUMBERED.exec(n)?.[1] ?? n).toLowerCase();
  const others = existing.map(tidy).filter((n) => n.toLowerCase() !== full.toLowerCase());
  const own = m && (m[2]!.length === 1 || others.some((n) => baseOf(n) === m[1]!.toLowerCase())) ? m : null;
  const base = own ? own[1]! : full;
  if (!base) return name;
  const used = new Set(existing.map((n) => tidy(n).toLowerCase()));
  for (let n = own ? Number(own[2]) + 1 : 2; ; n++) {
    const suffix = ` ${n}`;
    const candidate = `${base.slice(0, NAME_MAX - suffix.length).trimEnd()}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}
