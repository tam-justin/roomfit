/**
 * An item named in a sentence, written as the furniture list shows it: "the desk chair" (an ordinary capitalised
 * word is lowered after "the"), "the TV stand" (acronyms and brand names keep their case), and "Chair 2" or
 * "Nightstand 1" (a numbered name reads as a proper name, without "the").
 */
export function itemRef(name: string): string {
  const n = name.trim().replace(/\s+/g, " ");
  if (/\s\d+$/.test(n)) return n;
  const casual = /^[A-Z][a-z]*(?=\s|$)/.test(n) ? n.charAt(0).toLowerCase() + n.slice(1) : n;
  return `the ${casual}`;
}

/** Several items: "the bed, Nightstand 1". Duplicate names are listed once. */
export function itemRefs(names: readonly string[]): string {
  return [...new Set(names.map(itemRef))].join(", ");
}

/** The first letter upper case (a reference starting a sentence: "The desk chair …"). */
export const capFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
