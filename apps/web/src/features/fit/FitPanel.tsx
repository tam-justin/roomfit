import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { Spot } from "@roomfit/geometry";
import { CircleAlert, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { ScrollArea } from "../../components/ui/scroll-area";
import { Separator } from "../../components/ui/separator";
import { formatLength, formatSize, lengthHint, parseLength, type Units } from "../../lib/units";
import { cn } from "../../lib/utils";
import type { FitRequest, FitSearch } from "./useFitSearch";

/** The form's text, as typed. Anything that knows a size (a product link, the chat) can fill it. */
export interface FitDraft {
  name: string;
  width: string;
  depth: string;
  height: string;
  /**
   * The size fields as a product link filled them, and the exact size in metres behind them: while the fields still
   * match, the request uses the exact size (the fields are rounded for display) and it counts as the product's.
   */
  product?: { width: string; depth: string; height: string; size: readonly [number, number, number] };
}

export const EMPTY_FIT_DRAFT: FitDraft = { name: "", width: "", depth: "", height: "" };

/** Fill the form from a known size in metres, formatted in the user's units. */
export function draftFromSize(size: readonly [number, number, number], units: Units, name = ""): FitDraft {
  return { name, width: formatLength(size[0], units), depth: formatLength(size[1], units), height: formatLength(size[2], units) };
}

/** A draft filled from a product page: like `draftFromSize`, remembering the size so a placed item is labelled as the product's. */
export function draftFromProduct(size: readonly [number, number, number], units: Units, name = ""): FitDraft {
  const d = draftFromSize(size, units, name);
  return { ...d, product: { width: d.width, depth: d.depth, height: d.height, size: [size[0], size[1], size[2]] } };
}

const FIELDS = [
  { key: "width", label: "Width", max: 10 },
  { key: "depth", label: "Depth", max: 10 },
  { key: "height", label: "Height", max: 4 },
] as const;
const MIN = 0.05;

type SizeKey = (typeof FIELDS)[number]["key"];

/** Parse the draft; returns metres or per-field messages. */
export function parseFitDraft(draft: FitDraft, units: Units): { request: FitRequest } | { errors: Partial<Record<SizeKey, string>> } {
  const errors: Partial<Record<SizeKey, string>> = {};
  const size = {} as Record<SizeKey, number>;
  for (const f of FIELDS) {
    const m = parseLength(draft[f.key], units);
    if (m === null) errors[f.key] = draft[f.key].trim() ? `Type a length, ${lengthHint(units)}` : "Required";
    else if (m < MIN || m > f.max) errors[f.key] = `Between ${formatLength(MIN, units)} and ${formatLength(f.max, units)}`;
    else size[f.key] = m;
  }
  if (Object.keys(errors).length) return { errors };
  const p = draft.product;
  const fromProduct = p !== undefined && FIELDS.every((f) => draft[f.key].trim() === p[f.key].trim());
  const name = draft.name.trim() || "New item";
  if (fromProduct) return { request: { name, width: p.size[0], depth: p.size[1], height: p.size[2], fromProduct } };
  return { request: { name, width: size.width, depth: size.depth, height: size.height } };
}

export interface FitPanelProps {
  units: Units;
  search: FitSearch;
  onSearch: (request: FitRequest) => void;
  /** "Place here": add the item at this spot. */
  onPlace: (spot: Spot, request: FitRequest) => void;
  onClose: () => void;
  /** Spot under the pointer or keyboard focus, highlighted on the plan and in 3D. */
  activeSpot: number | null;
  onActiveSpotChange: (index: number | null) => void;
  /** Controlled form text. Omit both to let the panel keep its own. */
  draft?: FitDraft;
  onDraftChange?: (draft: FitDraft) => void;
  /**
   * Rendered above the size fields: another way to get a size (e.g. a product
   * link field) that calls `onDraftChange` with `draftFromSize(...)`.
   */
  sizeSource?: ReactNode;
}

/** "Will it fit?": type a size, see the spots that work (best first), place one. */
export function FitPanel({
  units,
  search,
  onSearch,
  onPlace,
  onClose,
  activeSpot,
  onActiveSpotChange,
  draft: draftProp,
  onDraftChange,
  sizeSource,
}: FitPanelProps) {
  const id = useId();
  const [ownDraft, setOwnDraft] = useState<FitDraft>(EMPTY_FIT_DRAFT);
  const draft = draftProp ?? ownDraft;
  const setDraft = (d: FitDraft) => (onDraftChange ?? setOwnDraft)(d);
  const [errors, setErrors] = useState<Partial<Record<SizeKey, string>>>({});

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseFitDraft(draft, units);
    if ("errors" in parsed) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    onSearch(parsed.request);
  };

  return (
    <aside aria-label="Will it fit" className="flex h-full min-h-0 flex-col border-l border-border bg-surface">
      <header className="flex items-start justify-between gap-2 px-4 pt-4">
        <div>
          <h2 className="text-lg font-semibold">Will it fit?</h2>
          <p className="text-sm text-muted-foreground">Type a size to see where it can go.</p>
        </div>
        <Button variant="quiet" size="icon-sm" aria-label="Close will it fit" onClick={onClose} className="-mt-1 -mr-1">
          <X />
        </Button>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="grid gap-5 p-4">
          {sizeSource}
          <form onSubmit={submit} className="grid gap-3" noValidate aria-label="Size to fit">
            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-name`} className="text-xs text-muted-foreground">
                Name
              </Label>
              <Input
                id={`${id}-name`}
                value={draft.name}
                maxLength={60}
                placeholder="e.g. Desk"
                className="h-8 px-2.5"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              {FIELDS.map((f) => {
                const fid = `${id}-${f.key}`;
                const err = errors[f.key];
                return (
                  <div key={f.key} className="grid content-start gap-1.5">
                    <Label htmlFor={fid} className="text-xs text-muted-foreground">
                      {f.label}
                    </Label>
                    <Input
                      id={fid}
                      value={draft[f.key]}
                      inputMode="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={units === "metric" ? "cm" : "ft in"}
                      aria-invalid={err ? true : undefined}
                      aria-describedby={err ? `${fid}-err` : undefined}
                      className="tabular h-8 px-2.5"
                      onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                    />
                    {err && (
                      <p id={`${fid}-err`} role="alert" className="text-xs text-danger">
                        {err}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              {units === "metric" ? "Plain numbers are centimetres" : "Plain numbers are inches"}; either unit works.
            </p>
            <Button type="submit" variant="primary" size="sm" disabled={search.status === "searching"}>
              Find spots
            </Button>
          </form>

          {search.status !== "idle" && <Separator />}
          {search.status !== "idle" && (
            <Results
              search={search}
              units={units}
              onSearch={onSearch}
              onPlace={onPlace}
              activeSpot={activeSpot}
              onActiveSpotChange={onActiveSpotChange}
            />
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}

function Results({
  search,
  units,
  onSearch,
  onPlace,
  activeSpot,
  onActiveSpotChange,
}: {
  search: Exclude<FitSearch, { status: "idle" }>;
  units: Units;
  onSearch: (r: FitRequest) => void;
  onPlace: (spot: Spot, request: FitRequest) => void;
  activeSpot: number | null;
  onActiveSpotChange: (i: number | null) => void;
}) {
  const { request } = search;
  const size = `${formatSize(request.width, request.depth, units)} × ${formatLength(request.height, units)}`;
  if (search.status === "searching") {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Looking for spots for {size}
      </p>
    );
  }
  const { result } = search;
  const emptyRoom = request.ignoreItems ? (
    <p className="flex flex-wrap items-center gap-x-1 text-sm text-muted-foreground">
      Ignoring the furniture already in the room.
      <Button variant="link" size="sm" className="h-auto text-sm" onClick={() => onSearch({ ...request, ignoreItems: false })}>
        Use the real room
      </Button>
    </p>
  ) : null;

  if (result.spots.length === 0) {
    const blockedByItems = !request.ignoreItems && result.failed.some((f) => f.check === "items" || f.check === "walkway");
    // "No spot inside the walls is big enough" only counts placements that poke through a wall. When other
    // checks failed too, some placements did fit the walls, so that line would mislead: show the real reasons.
    const reasons = result.failed.length > 1 ? result.failed.filter((f) => f.check !== "room") : result.failed;
    return (
      <section role="status" aria-label="Fit results" className="grid gap-3">
        {emptyRoom}
        <div className="grid gap-2 rounded-md bg-danger-soft p-3 text-sm">
          <p className="flex items-center gap-1.5 font-semibold text-danger">
            <CircleAlert className="size-4 shrink-0" aria-hidden />
            {request.name} ({size}) doesn’t fit
          </p>
          <ul className="grid list-disc gap-1 pl-5 text-foreground" aria-label="Why it doesn't fit">
            {reasons.slice(0, 4).map((f) => (
              <li key={f.check} data-check={f.check}>
                {f.message}.
              </li>
            ))}
          </ul>
        </div>
        {result.uncertain && <Uncertain text={result.uncertain} />}
        {blockedByItems && (
          <Button size="sm" onClick={() => onSearch({ ...request, ignoreItems: true })}>
            Try it in an empty room
          </Button>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Fit results" className="grid gap-3">
      <div role="status" className="grid gap-0.5">
        <h3 className="text-sm font-semibold">
          {result.spots.length === 1 ? "1 spot fits" : `${result.spots.length} spots fit`}, best first
        </h3>
        <p className="text-xs text-muted-foreground tabular">
          {request.name}, {size}
        </p>
      </div>
      {emptyRoom}
      {result.uncertain && <Uncertain text={result.uncertain} />}
      <ol className="grid gap-1.5" onMouseLeave={() => onActiveSpotChange(null)}>
        {result.spots.map((spot, i) => {
          const [where, ...more] = spot.notes;
          return (
            <li
              key={i}
              data-testid="fit-spot"
              onMouseEnter={() => onActiveSpotChange(i)}
              onFocus={() => onActiveSpotChange(i)}
              className={cn(
                "flex items-center gap-3 rounded-md border px-2.5 py-2 transition-colors",
                activeSpot === i ? "border-primary bg-primary-soft" : "border-border",
              )}
            >
              <span
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular",
                  activeSpot === i ? "bg-primary text-primary-foreground" : "bg-surface-2 text-foreground",
                )}
                aria-hidden
              >
                {i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm">{where}</p>
                {more.map((m) => (
                  <p key={m} className="text-xs text-warning">
                    {m}
                  </p>
                ))}
              </div>
              <Button size="sm" className="h-7 px-2.5" aria-label={`Place here: spot ${i + 1}, ${where}`} onClick={() => onPlace(spot, request)}>
                Place here
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Uncertain({ text }: { text: string }) {
  return (
    <p role="note" className="flex gap-1.5 rounded-md bg-warning-soft p-3 text-sm text-foreground">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
      <span>
        <span className="font-semibold text-warning">Best guess. </span>
        {text}.
      </span>
    </p>
  );
}
