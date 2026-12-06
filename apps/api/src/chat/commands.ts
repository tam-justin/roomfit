import { z } from "zod";

/**
 * The only commands the chat model may return. The model picks one (or a plan of several edits) and names things (item IDs; walls, doors,
 * windows and mirrors by their listed names, e.g. "wall 2");
 * code resolves the references, computes positions and checks the result.
 */

const RELATION_SYNONYMS: Record<string, string> = {
  under: "under",
  below: "under",
  beneath: "under",
  "in front of": "under",
  "next to": "next to",
  near: "next to",
  beside: "next to",
  by: "next to",
  against: "against",
  along: "against",
  opposite: "opposite",
  "across from": "opposite",
  facing: "opposite",
  "center of room": "center of room",
  "centre of room": "center of room",
  center: "center of room",
  centre: "center of room",
  middle: "center of room",
  "middle of room": "center of room",
};

export const RELATIONS = ["under", "next to", "against", "opposite", "center of room"] as const;
export type Relation = (typeof RELATIONS)[number];

const relation = z.preprocess((v) => {
  if (typeof v !== "string") return v;
  const k = v.toLowerCase().replace(/_/g, " ").replace(/\bthe\b/g, "").replace(/\s+/g, " ").trim();
  return RELATION_SYNONYMS[k] ?? k;
}, z.enum(RELATIONS));

const ref = z.string().trim().min(1).max(80);
const nullableRef = z.preprocess((v) => (v === "" || v === "null" ? null : v), ref.nullable());

export const SIDES = ["left", "right", "front", "behind"] as const;
export type Side = (typeof SIDES)[number];

/** The edits one item at a time: a command on its own, or one step of a plan. */
export const Step = z.discriminatedUnion("command", [
  z.object({ command: z.literal("move"), item: ref, to: z.object({ target: nullableRef.optional(), relation }) }),
  z.object({ command: z.literal("rotate"), item: ref, degrees: z.number().finite() }),
  z.object({
    command: z.literal("place_near"),
    item: ref,
    target: ref,
    side: z.preprocess((v) => (v === "" || v === "null" ? null : v), z.enum(SIDES).nullable().optional()),
  }),
  z.object({ command: z.literal("remove"), item: ref }),
]);
export type Step = z.infer<typeof Step>;

/** Most steps in one plan. */
export const MAX_PLAN_STEPS = 8;

export const ChatCommand = z.discriminatedUnion("command", [
  ...Step.options,
  // A redesign: the model picks what goes where as a list of steps; code places each one and checks the result.
  z.object({ command: z.literal("plan"), goal: z.string().trim().min(1).max(200), steps: z.array(Step).min(1).max(MAX_PLAN_STEPS) }),
  z.object({ command: z.literal("find_spot"), size: z.string().trim().min(1).max(200), name: z.string().max(80).nullable().optional() }),
  z.object({ command: z.literal("suggest_layout"), goal: z.string().trim().min(1).max(200) }),
  z.object({ command: z.literal("clarify"), question: z.string().trim().min(1).max(500) }),
  z.object({ command: z.literal("answer"), text: z.string().trim().min(1).max(1500) }),
]);
export type ChatCommand = z.infer<typeof ChatCommand>;

export type ParseResult = { ok: true; command: ChatCommand } | { ok: false; error: string };

/** Parse the model's reply: one JSON object (code fences tolerated), validated against `ChatCommand`. */
export function parseCommand(text: string): ParseResult {
  const json = extractJson(text);
  if (json === undefined) return { ok: false, error: "The reply was not a JSON object." };
  const r = ChatCommand.safeParse(json);
  if (r.success) return { ok: true, command: r.data };
  const issues = r.error.issues
    .slice(0, 4)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  return { ok: false, error: `The JSON didn't match a command (${issues}).` };
}

/** First JSON object in a model reply, tolerating ```json fences and surrounding prose. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced ? fenced[1]! : text).trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) return undefined;
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}
