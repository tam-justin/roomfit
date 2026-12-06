import type { AiClient, AiMessage, AiReply, AiRequest } from "@roomfit/adapters/ai";
import type { Item, Room } from "@roomfit/schema";
import { findSpots, formatArea, formatLength, lowerStart, normalizeAngle, roomContext, walkway, withArticle, type RoomContext, type Units } from "@roomfit/geometry";
import { added, cap, finish, issues, placeItem } from "./checks.js";
import { parseCommand, type ChatCommand, type Relation, type Step } from "./commands.js";
import { itemPlace, nameIds, sizeText, systemPrompt, the } from "./describe.js";
import { relocate } from "./place.js";
import { DEFAULT_HEIGHT, extractSize, listOptions, MAX_SIDE, MIN_SIDE, notFoundText, resolveRef } from "./resolve.js";

export interface ChatInput {
  room: Room;
  message: string;
  history: AiMessage[];
  ai: AiClient;
  units: Units;
  /** Clock for the turn's budget (tests). */
  now?: () => number;
  /** Called after each model reply (the chat job records the provider and bumps its turn's `updated_at`). */
  onReply?: (reply: AiReply) => void;
}

/**
 * Time for one chat turn's model calls, the retry included. Chat turns run as background jobs (the `jobWorker`
 * Lambda on AWS has 150 s), so this is no longer bound by API Gateway's 29 s. The earlier 25 s budget with low
 * thinking made placements worse; with default thinking Gemini 3.8 Flash once took 101–110 s on a move request
 * (Nov 28, 2026).
 */
export const CHAT_BUDGET_MS = 120_000;
/** Gemini thinking level for chat turns (see CHAT_BUDGET_MS). */
export const CHAT_THINKING: NonNullable<AiRequest["thinking"]> = "medium";
/** A retry gets at least this long, or the turn says it didn't understand instead. */
const CHAT_RETRY_MIN_MS = 3_000;

export interface Candidate {
  center: [number, number];
  angle: number;
  size: [number, number, number];
}

export type ChatOutcome =
  // `summary` is the reply without the checks' sentence (a plan lists its steps' summaries).
  | { kind: "applied"; reply: string; command: unknown; room: Room; summary?: string }
  | { kind: "preview"; reply: string; command: unknown; room: Room; summary?: string }
  | { kind: "refused"; reply: string; command: unknown; reasons: string[] }
  | { kind: "clarify"; reply: string }
  | { kind: "answer"; reply: string; candidates?: Candidate[] };

/** Most recent messages sent to the model with each request. */
export const HISTORY_LIMIT = 12;
/** suggest_layout only moves an item when that opens up at least this much floor (m²). */
const MIN_GAIN_M2 = 0.05;
const LAYOUT_SPOTS = 10;

const NOT_UNDERSTOOD =
  'Sorry, I didn\'t catch that. Could you say it another way? For example "move the desk under the window" or "will a 180 x 90 x 85 cm sofa fit?"';

/**
 * One chat turn. The model only picks a command and names things (item IDs; walls, doors and windows by the names
 * users see); code resolves the references,
 * computes positions with the geometry checks, and refuses only what can't physically go there or would block a door
 * (other new problems are named in the reply).
 * Throws AiUnavailableError (from the AI client) when no model is reachable.
 */
export async function runChat(input: ChatInput): Promise<ChatOutcome> {
  const { room, message, ai, units } = input;
  const ctx = roomContext(room);
  const system = systemPrompt(ctx, units);
  const messages: AiMessage[] = [...input.history.slice(-HISTORY_LIMIT), { role: "user", text: message }];
  const now = input.now ?? Date.now;
  const started = now();
  const first = await ai.complete({ system, messages, json: true, thinking: CHAT_THINKING, timeoutMs: CHAT_BUDGET_MS });
  input.onReply?.(first);
  let parsed = parseCommand(first.text);
  if (!parsed.ok) {
    const left = CHAT_BUDGET_MS - (now() - started);
    if (left < CHAT_RETRY_MIN_MS) return { kind: "clarify", reply: NOT_UNDERSTOOD };
    const again = await ai.complete({
      system,
      json: true,
      thinking: CHAT_THINKING,
      timeoutMs: left,
      messages: [
        ...messages,
        { role: "assistant", text: first.text.slice(0, 2000) },
        { role: "user", text: `${parsed.error} Reply again with exactly one JSON object (a command or a plan) in one of the listed shapes, and nothing else.` },
      ],
    });
    input.onReply?.(again);
    parsed = parseCommand(again.text);
    if (!parsed.ok) return { kind: "clarify", reply: NOT_UNDERSTOOD };
  }
  return execute(ctx, parsed.command, message, units);
}

/** Run a validated command against the room (pure; no AI). */
export function execute(ctx: RoomContext, cmd: ChatCommand, message: string, units: Units): ChatOutcome {
  switch (cmd.command) {
    case "clarify":
      return { kind: "clarify", reply: nameIds(ctx.room, cmd.question) };
    case "answer":
      // Fit questions are answered by findSpots only, never by the model's own guess.
      if (extractSize(message, units)) return findSpotTurn(ctx, { command: "find_spot", size: message, name: null }, message, units);
      return { kind: "answer", reply: nameIds(ctx.room, cmd.text) };
    case "find_spot":
      return findSpotTurn(ctx, cmd, message, units);
    case "suggest_layout":
      return suggestLayout(ctx, cmd, units);
    case "plan":
      return runPlan(ctx, cmd, message, units);
    default:
      break;
  }
  const it = resolveItem(ctx.room, cmd.item);
  if ("clarify" in it) return { kind: "clarify", reply: it.clarify };
  const item = it.item;
  switch (cmd.command) {
    case "remove": {
      const after = structuredClone(ctx.room);
      after.items = after.items.filter((i) => i.id !== item.id);
      return finish(ctx, after, { ...cmd, item: item.id }, "preview", `Remove ${the(item)}? This is a preview; confirm to apply it.`, `remove ${the(item)}`, units);
    }
    case "rotate": {
      const step = Math.round(cmd.degrees / 15) * 15;
      if (step % 360 === 0) return { kind: "clarify", reply: `How far should I turn ${the(item)}? For example 90° or 45°.` };
      const after = placeItem(ctx.room, item.id, item.center, normalizeAngle(item.angle + (step * Math.PI) / 180));
      const summary = `Turned ${the(item)} ${Math.abs(step)}° ${step > 0 ? "counter-clockwise" : "clockwise"}.`;
      return finish(ctx, after, { ...cmd, item: item.id, degrees: step }, "applied", summary, `turn ${the(item)}`, units);
    }
    case "move":
      return relocate(ctx, item, "move", cmd.to.relation, cmd.to.target ?? null, null, units);
    case "place_near":
      return relocate(ctx, item, "place_near", "next to" satisfies Relation, cmd.target, cmd.side ?? null, units);
  }
}

function resolveItem(room: Room, text: string): { item: Item } | { clarify: string } {
  const r = resolveRef(room, text, ["item"]);
  if (r.ok) return { item: room.items.find((i) => i.id === r.id)! };
  if (r.reason === "ambiguous") return { clarify: `Which one do you mean: ${listOptions(r.options)}?` };
  return {
    clarify: room.items.length
      ? `I couldn't find ${notFoundText(text)} in this room. The furniture here is: ${listOptions(r.options)}. Which one did you mean?`
      : "There's no furniture in this room yet.",
  };
}

/** find_spot(size): the size is parsed by code from the user's words; spots come from findSpots only. */
function findSpotTurn(ctx: RoomContext, cmd: Extract<ChatCommand, { command: "find_spot" }>, message: string, units: Units): ChatOutcome {
  const example = units === "cm" ? '"180 x 90 x 85 cm"' : `"6' x 3' x 2' 9\\""`;
  const dims = extractSize(message, units) ?? extractSize(cmd.size, units);
  if (!dims) return { kind: "clarify", reply: `What size is it? Please type width × depth × height, e.g. ${example}.` };
  if (dims.some((v) => !(v >= MIN_SIDE && v <= MAX_SIDE))) {
    return {
      kind: "clarify",
      reply: `That size (${sizeText(dims, units)}) doesn't look right: each side should be between ${formatLength(MIN_SIDE, units)} and ${formatLength(MAX_SIDE, units)}. Could you check it?`,
    };
  }
  const [width, depth, height = DEFAULT_HEIGHT] = dims as [number, number, number?];
  return fitAnswer(ctx, [width, depth, height], { name: cmd.name, assumedHeight: dims.length === 2 }, units);
}

/**
 * The "will it fit" answer for a known size (metres): spots from findSpots only, best first. Used by find_spot and
 * by chat product links once their size is known.
 */
export function fitAnswer(
  ctx: RoomContext,
  size: [number, number, number],
  opts: { name?: string | null; assumedHeight?: boolean },
  units: Units,
): Extract<ChatOutcome, { kind: "answer" }> {
  const [width, depth, height] = size;
  const fit = findSpots(ctx, { width, depth, height }, { units });
  const candidates: Candidate[] = fit.spots.map((s) => ({ center: s.center, angle: s.angle, size: s.size }));
  const what = `${opts.name ? withArticle(opts.name) : "it"} (${sizeText(size, units)})`;
  const assumption = opts.assumedHeight ? ` I assumed it's ${formatLength(height, units)} tall.` : "";
  const unsure = fit.uncertain ? ` ${fit.uncertain.replace(/\.$/, "")}.` : "";
  if (!fit.spots.length) {
    // Each reason continues the sentence ("doesn't fit: other furniture is in the way; also, …").
    const why = fit.failed.length ? fit.failed.slice(0, 2).map((f) => lowerStart(f.message)).join("; also, ") : "no place passed the checks";
    return { kind: "answer", candidates, reply: `No, ${what} doesn't fit: ${why}.${unsure}${assumption}` };
  }
  const best = fit.spots[0]!;
  const n = fit.spots.length;
  const where = itemPlace(ctx, { center: best.center, angle: best.angle, size }, units);
  return {
    kind: "answer",
    candidates,
    reply: `Yes, ${what} fits in ${n} spot${n === 1 ? "" : "s"}. The best is ${where} (${lowerStart(best.notes[0]!)}).${unsure}${assumption}`,
  };
}

/**
 * plan(goal, steps): the model decided what goes where; each step runs in order as its own command on the room the
 * steps before it left (code computes and checks every position). A step the checks refused is tried once more, in
 * order, after the others (something in the way may have moved), unless a later step that worked moved or was placed
 * by the same item (redoing it then would leave that step's result behind). Steps still failing are skipped and named.
 * A step that needs nothing done (the item is already there) counts as done without a change; a step on an item an
 * earlier step removed is skipped. If nothing changes, the turn is an answer. Otherwise the whole result is checked once
 * against the original room and is always a preview.
 */
function runPlan(ctx: RoomContext, cmd: Extract<ChatCommand, { command: "plan" }>, message: string, units: Units): ChatOutcome {
  let current = ctx.room;
  const steps: unknown[] = [];
  const done: string[] = [];
  const kept: string[] = [];
  const removedIds = new Set<string>();
  const changed = (o: ChatOutcome) => o.kind === "applied" || o.kind === "preview";
  const run = (step: Step): ChatOutcome => {
    const gone = stepRefs(step)
      .map((text) => resolveRef(ctx.room, text, ["item"]))
      .map((r) => (r.ok && removedIds.has(r.id) ? ctx.room.items.find((i) => i.id === r.id) : undefined))
      .find((i) => i);
    if (gone) return { kind: "clarify", reply: `${cap(the(gone))} was removed in an earlier step.` };
    const out = execute(roomContext(current), step, message, units);
    if (out.kind === "answer") kept.push(keptText(out.reply));
    if (out.kind !== "applied" && out.kind !== "preview") return out;
    if (step.command === "remove") {
      const id = (out.command as { item: string }).item;
      removedIds.add(id);
      done.push(`Removed ${the(current.items.find((i) => i.id === id)!)}.`);
    } else done.push(out.summary ?? out.reply);
    steps.push(out.command);
    current = out.room;
    return out;
  };
  const first = cmd.steps.map((step) => ({ step, out: run(step) }));
  // Second pass: a refused step may have failed only because a later step had not yet moved something out of its way.
  // Unknown items and questions won't change on a second try, so only refusals are retried.
  const skipped: string[] = [];
  first.forEach(({ step, out }, k) => {
    if (changed(out) || out.kind === "answer") return;
    const item = out.kind === "refused" ? itemsOf(out.command)[0] : undefined;
    const usedLater = !!item && first.slice(k + 1).some((l) => changed(l.out) && itemsOf(l.out.command).includes(item));
    const again = item && !usedLater ? run(step) : out;
    // Names from the original room too: an item removed by an earlier step is no longer in `current`.
    if (!changed(again) && again.kind !== "answer") skipped.push(nameIds(ctx.room, nameIds(current, again.reply)));
  });
  // Each skipped step's own reply, whole: it says why (and may ask a question).
  const skips = skipped.length ? ` Skipped: ${skipped.join(" ")}` : "";
  if (!done.length) {
    if (kept.length) return { kind: "answer", reply: `Nothing needed to change: ${kept.join(" ")}${skips}` };
    return { kind: "answer", reply: `I couldn't make any of those changes: ${skipped.join(" ")}` };
  }
  const left = kept.length ? ` ${kept.join(" ")}` : "";
  const summary = `Here's a new layout for your ${nameIds(ctx.room, cmd.goal)}. ${done.join(" ")}${left}${skips} It's a preview; confirm to apply it.`;
  return finish(ctx, current, { command: "plan", goal: cmd.goal, steps }, "preview", summary, "rearrange the room", units);
}

/** The item references a plan step names (its item, and its target if any), as the model wrote them. */
function stepRefs(step: Step): string[] {
  if (step.command === "place_near") return [step.item, step.target];
  if (step.command === "move") return [step.item, step.to.target ?? ""].filter(Boolean);
  return [step.item];
}

/** "The bed is already against wall 2: … I left it where it is." → "Left the bed against wall 2." */
function keptText(reply: string): string {
  const m = /^(.+?) is already against (.+?):/.exec(reply);
  return m ? `Left ${lowerStart(m[1]!)} against ${m[2]}.` : reply;
}

/** Item IDs a resolved step command moves or places by: its item first, then its target (if any). */
function itemsOf(command: unknown): string[] {
  const c = command as { item?: unknown; target?: unknown; to?: { target?: unknown } } | null;
  return [c?.item, c?.target, c?.to?.target].filter((x): x is string => typeof x === "string");
}

/**
 * suggest_layout(goal): greedy re-placement, largest item first, each into the findSpots spot that leaves the most
 * open floor reachable from the door (walkway openArea). An item stays put unless moving it gains floor.
 */
function suggestLayout(ctx: RoomContext, cmd: Extract<ChatCommand, { command: "suggest_layout" }>, units: Units): ChatOutcome {
  const start = walkway(ctx).openArea;
  const before = issues(ctx, units);
  let current = ctx.room;
  let area = start;
  const moved: Item[] = [];
  const order = [...ctx.room.items].sort((p, q) => q.size[0] * q.size[1] - p.size[0] * p.size[1] || p.id.localeCompare(q.id));
  for (const it of order) {
    const fit = findSpots(roomContext(current), { width: it.size[0], depth: it.size[1], height: it.size[2] }, { excludeItemIds: [it.id], maxSpots: LAYOUT_SPOTS, units });
    let best: { room: Room; area: number } | null = null;
    for (const s of fit.spots) {
      const cand = placeItem(current, it.id, s.center, s.angle);
      const candCtx = roomContext(cand);
      const a = walkway(candCtx).openArea;
      if (a <= (best?.area ?? area) + MIN_GAIN_M2) continue;
      if (added(before, issues(candCtx, units), "bad").length) continue;
      best = { room: cand, area: a };
    }
    if (best) {
      current = best.room;
      area = best.area;
      moved.push(it);
    }
  }
  const command = { command: "suggest_layout", goal: cmd.goal, moved: moved.map((m) => m.id) };
  if (!moved.length) {
    return { kind: "answer", reply: `I couldn't find a layout with more open floor than now (${formatArea(start, units)} reachable from the door).` };
  }
  const names = listOptions(moved.map((m) => the(m))).replace(/ or ([^,]*)$/, " and $1");
  const summary = `Here's a layout with ${formatArea(area, units)} of open floor reachable from the door (now ${formatArea(start, units)}), moving ${names}. It's a preview; confirm to apply it.`;
  return finish(ctx, current, command, "preview", summary, "rearrange the room", units);
}
