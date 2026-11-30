import { readFileSync } from "node:fs";

/**
 * Synthetic scan results (results.json shape, invented numbers) for tests and the stub worker.
 * Node only: import from "@roomfit/schema/fixtures", not the package root.
 */
export const FIXTURE_NAMES = [
  "rect-bedroom",
  "l-shape-office",
  "open-wall",
  "broken-two-walls",
  "shallow-dresser",
  "item-outside",
  "review-skipped",
] as const;
export type FixtureName = (typeof FIXTURE_NAMES)[number];

/** Parsed raw results.json for a fixture. Returns a fresh object on every call. */
export function loadFixture(name: FixtureName): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));
}
