import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ClipboardPaste, Link2, LoaderCircle, TriangleAlert } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Input, inputClass } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { api, ApiRequestError } from "../../data/api";
import type { LookupStep, ProductResult } from "../../data/types";
import { formatLength, formatSize, type Units } from "../../lib/units";
import { cn } from "../../lib/utils";
import { draftFromProduct, draftFromSize, type FitDraft } from "./FitPanel";
import { lookupStepText, pollLookup, productSource } from "./productLookup";

type Source = "link" | "paste";
type Found = Extract<ProductResult, { ok: true }>;

type State =
  | { kind: "idle" }
  | { kind: "reading"; source: Source; step: LookupStep | null }
  | { kind: "found"; product: Found }
  | { kind: "typed"; reason: string }
  | { kind: "error"; source: Source; message: string; retryable: boolean };

/** Opened from elsewhere (the assistant): show this link, then the paste box or the typed size. */
export interface ProductRequest {
  url: string;
  mode: "paste" | "type";
  reason?: string;
}

const MAX_PASTE = 5000;
/** The shop's units as words where the abbreviation reads badly in a sentence ("in in"). */
const UNIT_WORDS: Record<string, string> = { in: "inches", ft: "feet" };

function SourceNote({ product }: { product: Found }) {
  const source = productSource(product);
  if (source.check) {
    return (
      <p className="flex items-start gap-1.5 text-xs text-warning">
        <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
        {source.text}
      </p>
    );
  }
  return (
    <p className="text-xs text-muted-foreground">
      {source.text}, in {UNIT_WORDS[product.sourceUnits] ?? product.sourceUnits}. Check it matches the one you want.
    </p>
  );
}

/**
 * "Will it fit" size source: paste a product link, the API reads the size from an allowlisted shop page (or finds it
 * by web search when the store blocks reading) in a background lookup this polls every 2 s, and the user confirms
 * it before it fills the typed fields. When the page can't be read, a box takes the product details copied from the
 * store instead. Anything doubtful asks for a typed size. Reading can be stopped; polling stops on unmount.
 */
export function ProductLinkField({
  roomId,
  units,
  fill,
  clear,
  request,
  onRequestHandled,
}: {
  roomId: string;
  units: Units;
  fill: (draft: FitDraft) => void;
  /**
   * Empties the size form and its spots. Called when a new product is asked about (a lookup starts, or the assistant
   * hands over a link), so the previous product's name, sizes and spots never look like this one's.
   */
  clear?: () => void;
  request?: ProductRequest | null;
  onRequestHandled?: () => void;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const pasteBox = useRef<HTMLTextAreaElement>(null);
  const [url, setUrl] = useState("");
  const [text, setText] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [state, setState] = useState<State>({ kind: "idle" });
  const reading = state.kind === "reading";
  // The request effect below must not re-run when the parent passes a new `clear` each render.
  const clearRef = useRef(clear);
  clearRef.current = clear;
  /** Stops the running poll; a new run, Stop and unmount call it. */
  const stopPolling = useRef<(() => void) | null>(null);
  /** Bumped by every run and by Stop, so a late reply of an older run is ignored. */
  const runSeq = useRef(0);

  useEffect(
    () => () => {
      runSeq.current += 1;
      stopPolling.current?.();
    },
    [],
  );

  /** Move focus to the typed width field of the fit form. */
  const focusTyped = () => {
    const form = box.current?.closest("aside")?.querySelector('form[aria-label="Size to fit"]');
    const fields = form?.querySelectorAll<HTMLInputElement>("input");
    fields?.[1]?.focus();
  };

  const openPaste = () => {
    setPasteOpen(true);
    window.setTimeout(() => pasteBox.current?.focus(), 0);
  };

  useEffect(() => {
    if (!request) return;
    clearRef.current?.();
    setUrl(request.url);
    setState(request.reason ? { kind: "typed", reason: request.reason } : { kind: "idle" });
    if (request.mode === "paste") openPaste();
    else window.setTimeout(focusTyped, 0);
    onRequestHandled?.();
  }, [request, onRequestHandled]);

  const settle = (source: Source, out: ProductResult) => {
    if (out.ok) {
      setState({ kind: "found", product: out });
      setPasteOpen(false);
    } else {
      setState({ kind: "typed", reason: out.reason });
      if (source === "link" && out.canPaste) openPaste();
      else window.setTimeout(focusTyped, 0);
    }
  };

  const fail = (source: Source, err: unknown) =>
    setState({
      kind: "error",
      source,
      message: err instanceof Error ? err.message : "Couldn't read that.",
      retryable: err instanceof ApiRequestError ? err.retryable : true,
    });

  const stop = () => {
    runSeq.current += 1;
    stopPolling.current?.();
    stopPolling.current = null;
    setState({ kind: "idle" });
  };

  const run = async (source: Source) => {
    const value = source === "link" ? url.trim() : text.trim();
    if (!value) return;
    stopPolling.current?.();
    const mine = ++runSeq.current;
    clear?.();
    setState({ kind: "reading", source, step: source === "paste" ? "text" : null });
    try {
      const out = source === "link" ? await api.product(roomId, value) : await api.productText(roomId, value);
      if (mine !== runSeq.current) return;
      if (out.state !== "running" || !out.lookupId) {
        if (out.result) settle(source, out.result);
        return;
      }
      setState({ kind: "reading", source, step: out.step ?? null });
      stopPolling.current = pollLookup(
        roomId,
        out.lookupId,
        (l) => {
          if (mine !== runSeq.current) return;
          if (l.state === "running") setState({ kind: "reading", source, step: l.step ?? null });
          else {
            stopPolling.current = null;
            if (l.result) settle(source, l.result);
          }
        },
        (err) => {
          if (mine !== runSeq.current) return;
          stopPolling.current = null;
          fail(source, err);
        },
      );
    } catch (err) {
      if (mine === runSeq.current) fail(source, err);
    }
  };

  const submit = (source: Source) => (e: FormEvent) => {
    e.preventDefault();
    void run(source);
  };

  return (
    <div ref={box} className="grid gap-2 rounded-md border border-border p-3" data-testid="product-link">
      <form onSubmit={submit("link")} className="grid gap-1.5" aria-label="Product link">
        <Label htmlFor={id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Link2 className="size-3.5" aria-hidden />
          Paste a product link
        </Label>
        <div className="flex gap-1.5">
          <Input
            id={id}
            type="url"
            inputMode="url"
            value={url}
            placeholder="https://…"
            className="h-8 px-2.5"
            onChange={(e) => {
              setUrl(e.target.value);
              if (!reading) setState({ kind: "idle" });
            }}
          />
          <Button type="submit" size="sm" className="h-8" disabled={!url.trim() || reading}>
            {state.kind === "reading" && state.source === "link" ? <LoaderCircle className="animate-spin" aria-label="Reading" /> : "Read size"}
          </Button>
        </div>
        {!pasteOpen && !reading && (
          <Button type="button" variant="link" size="sm" className="h-auto justify-self-start p-0 text-xs" onClick={openPaste}>
            Paste details instead
          </Button>
        )}
      </form>

      {state.kind === "reading" && (
        <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
          <p role="status" aria-label="Reading the product" className="flex items-center gap-2">
            <LoaderCircle className="size-4 shrink-0 animate-spin" aria-hidden />
            {lookupStepText(state.step)}
          </p>
          <Button type="button" size="sm" variant="quiet" className="h-7" onClick={stop}>
            Stop
          </Button>
        </div>
      )}

      {state.kind === "typed" && (
        <p role="status" className="text-sm text-muted-foreground">
          {state.reason}
        </p>
      )}

      {pasteOpen && (
        <form onSubmit={submit("paste")} className="grid gap-1.5" aria-label="Product details">
          <Label htmlFor={`${id}-paste`} className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ClipboardPaste className="size-3.5" aria-hidden />
            Paste the product details
          </Label>
          <textarea
            id={`${id}-paste`}
            ref={pasteBox}
            rows={3}
            value={text}
            maxLength={MAX_PASTE}
            placeholder={'The title or "Product details" from the store, e.g. 24"D x 48"W x 29"H'}
            className={cn(inputClass, "h-auto resize-y px-2.5 py-1.5")}
            onChange={(e) => {
              setText(e.target.value);
              if (!reading && state.kind === "error") setState({ kind: "idle" });
            }}
          />
          <div className="flex gap-1.5">
            <Button type="submit" size="sm" className="h-7" disabled={!text.trim() || reading}>
              {state.kind === "reading" && state.source === "paste" ? <LoaderCircle className="animate-spin" aria-label="Reading" /> : "Read details"}
            </Button>
            <Button type="button" size="sm" variant="quiet" className="h-7" onClick={() => setPasteOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {state.kind === "found" && (
        <div className="grid gap-2 rounded-md bg-surface-2 p-2.5 text-sm" role="status" aria-label="Product size">
          <div className="grid gap-0.5">
            <p className="font-semibold">{state.product.name}</p>
            <p className="tabular">
              {formatSize(state.product.size[0], state.product.size[1], units)} × {formatLength(state.product.size[2], units)}
              <span className="text-muted-foreground"> (width × depth × height)</span>
            </p>
            {state.product.variant && <p className="text-muted-foreground">Variant: {state.product.variant}</p>}
            <SourceNote product={state.product} />
          </div>
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="primary"
              className="h-7"
              onClick={() => {
                // Only a size read off the shop's own page is labelled as the product page's; a search result or pasted
                // text is the user's call to accept, so it counts as theirs.
                const name = state.product.name.slice(0, 60);
                fill(state.product.via === "page" ? draftFromProduct(state.product.size, units, name) : draftFromSize(state.product.size, units, name));
                setState({ kind: "idle" });
              }}
            >
              Use these sizes
            </Button>
            <Button size="sm" variant="quiet" className="h-7" onClick={() => setState({ kind: "idle" })}>
              Not right
            </Button>
          </div>
        </div>
      )}
      {state.kind === "error" && (
        <div role="alert" className="flex flex-wrap items-center gap-x-2 text-sm text-danger">
          <span>{state.message}</span>
          {state.retryable && (
            <Button variant="link" size="sm" className="h-auto p-0 text-sm" onClick={() => void run(state.source)}>
              Try again
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
