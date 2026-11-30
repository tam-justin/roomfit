import { api } from "../../data/api";
import type { LookupStep, ProductLookup, ProductResult } from "../../data/types";

/** How often a running product lookup is polled (2 s; tests shorten it). */
export const lookupPolling = { everyMs: 2000 };

/** The calm progress line for a running lookup. */
export function lookupStepText(step: LookupStep | null | undefined): string {
  if (step === "search") return "Searching the web for the size…";
  if (step === "text") return "Reading the details…";
  return "Reading the product page…";
}

/** The source of a found size, as shown next to it. `check`: found by web search, so the user should check it. */
export function productSource(product: Extract<ProductResult, { ok: true }>): { text: string; check: boolean } {
  if (product.via === "search") return { text: "Found by web search — check the sizes before using them.", check: true };
  return { text: product.via === "paste" ? "From the text you pasted" : "From the product page", check: false };
}

/**
 * Polls a running lookup every `lookupPolling.everyMs` until it is done or failed. `onUpdate` gets every reply
 * (running ones carry the current step); `onError` the first failed request, which also stops polling.
 * Returns a function that stops polling (call it on cancel and on unmount).
 */
export function pollLookup(
  roomId: string,
  lookupId: string,
  onUpdate: (lookup: ProductLookup) => void,
  onError: (e: unknown) => void,
  everyMs = lookupPolling.everyMs,
): () => void {
  let stopped = false;
  let timer: number | undefined;
  const tick = async () => {
    try {
      const out = await api.productLookup(roomId, lookupId);
      if (stopped) return;
      onUpdate(out);
      if (out.state === "running") timer = window.setTimeout(() => void tick(), everyMs);
    } catch (e) {
      if (!stopped) onError(e);
    }
  };
  timer = window.setTimeout(() => void tick(), everyMs);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}
