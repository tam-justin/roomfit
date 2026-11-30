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

const NUMBERED = /^(.*\S)\s+(\d+)$/;
const NAME_MAX = 60;

/**
 * The name for a copy of an item, so checks can tell the two apart ("Tall wardrobe overlaps Tall wardrobe 2"):
 * "Tall wardrobe" → "Tall wardrobe 2"; a name already ending in " N" takes the next number not used by another item
 * with the same base name (case-insensitive), e.g. "Chair 2" with "Chair 3" present → "Chair 4". The base is
 * shortened when needed so the result fits the 60-character name limit.
 */
export function copyName(name: string, existing: readonly string[]): string {
  const tidy = (s: string) => s.trim().replace(/\s+/g, " ");
  const own = NUMBERED.exec(tidy(name));
  const base = own ? own[1]! : tidy(name);
  if (!base) return name;
  const key = base.toLowerCase();
  const taken = new Set<number>();
  for (const other of existing) {
    const t = tidy(other);
    const m = NUMBERED.exec(t);
    if (m && m[1]!.toLowerCase() === key) taken.add(Number(m[2]));
    else if (t.toLowerCase() === key) taken.add(1);
  }
  let n = own ? Number(own[2]) + 1 : 2;
  while (taken.has(n)) n++;
  const suffix = ` ${n}`;
  return `${base.slice(0, NAME_MAX - suffix.length).trimEnd()}${suffix}`;
}
