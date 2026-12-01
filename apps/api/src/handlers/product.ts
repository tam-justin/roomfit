import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, type ApiHandler, type Job, type LookupStep, type ProductLookupRow } from "@roomfit/adapters";
import { roomContext } from "@roomfit/geometry";
import type { Deps } from "../deps.js";
import { fitAnswer } from "../chat/engine.js";
import { sizeText } from "../chat/describe.js";
import { apiHandler, notFound, pathRouter } from "../http.js";
import { checkProductUrl, firstStep, MAX_PASTE, PRODUCT_LOOKUP_BUDGET_MS, readPastedByCode, type ProductPath, type ProductResult, type TitleFetch } from "../product/extract.js";

/**
 * Product sizes from a shop link (`{ url }`) or pasted product details (`{ text }`), as background lookups:
 * - POST /rooms/{id}/product → `202 { lookupId, state: "running", step }`; answers code can give at once (an
 *   unsupported store, a short link, pasted text in a usual layout) come back as `200 { state, result }`.
 * - GET /rooms/{id}/product/{lookupId} → `{ lookupId, state, step, result? }` (owner only, else 404).
 * The job (kind `product` on the background-jobs path: the `jobWorker` Lambda via SQS on AWS, a promise locally)
 * runs the extractor with a 60 s budget and stores the result through repository ops. A lookup started from a chat
 * message runs inside that message's chat job instead (kind `chat`), never as a second job. Outside the VPC on AWS.
 */
const Body = z
  .object({
    url: z.string().trim().min(1, "Paste a product link").max(2000, "That link is too long").optional(),
    text: z.string().trim().min(1, "Paste the product details").max(MAX_PASTE, "That text is too long — paste just the product details").optional(),
  })
  .refine((b) => (b.url === undefined) !== (b.text === undefined), "Send a product link or the product details");

/**
 * A background job (lookup or chat turn) still running this long after it was created has stalled (its process
 * died, or the queue wait plus the budget ran out): the sweeper or the next poll fails it.
 */
export const JOB_STALE_MS = 3 * 60_000;
export const JOB_FAILED_REPLY = "That didn't work, try again.";
/** Time kept back for the database calls around a job's paid work (slower through the `db` Lambda when cold). */
export const JOB_MARGIN_MS = 15_000;
export const LOOKUP_REPLY = "Reading that product…";

const TIMED_OUT: Extract<ProductResult, { ok: false }> = { ok: false, code: "needs_typed_size", reason: JOB_FAILED_REPLY, canPaste: true };
const UNAVAILABLE: ProductResult = { ok: false, code: "needs_typed_size", reason: "We couldn't read that right now — type the size instead." };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const productRateLimited = (retryAfterSeconds: number) =>
  new AppError(429, "rate_limited", "You're checking links quickly. Wait a moment, or type the size instead.", true, { retryAfterSeconds });

const VIA_TEXT: Record<string, string> = {
  page: "from the product page",
  search: "found by web search — check the sizes",
  paste: "from the details you pasted",
};

/**
 * The text a chat lookup's pending turn becomes: the product and its size (from the result, never the model),
 * then the same findSpots answer as a typed "will it fit" question, on the room as it is now.
 */
async function chatReplyFor(deps: Deps, row: ProductLookupRow, result: ProductResult): Promise<{ text: string; result: "answer" | "clarify" }> {
  if (!result.ok) return { text: result.reason, result: "clarify" };
  const ctx = await deps.repo.getRoomForChat({ userId: row.userId, roomId: row.roomId, historyLimit: 0 });
  const units = ctx?.units ?? "ft";
  const found = `${result.name}: ${sizeText(result.size, units)} (${VIA_TEXT[result.via]}).`;
  if (!ctx?.layout) return { text: found, result: "answer" };
  return { text: `${found}\n${fitAnswer(roomContext(ctx.layout), result.size, {}, units).reply}`, result: "answer" };
}

/** Records the outcome (and the chat turn's text, when the lookup came from chat). */
async function finish(deps: Deps, row: ProductLookupRow, result: ProductResult) {
  const chatReply = row.chatMessageId !== null ? await chatReplyFor(deps, row, result) : undefined;
  return deps.repo.finishProductLookup({ lookupId: row.id, state: result.ok ? "done" : "failed", result, chatReply });
}

/**
 * Creates a lookup (with the chat turns when `chat` is given), then hands it to the background: a `product` job,
 * or for a chat message the `chat` job of its turn (which runs the lookup). Null when the room isn't the user's.
 * A runner that can't start it fails the lookup at once, so polling ends.
 */
export async function startProductLookup(
  deps: Deps,
  a: { userId: string; roomId: string; inputKind: "url" | "text"; input: string; step: LookupStep; chat?: { userText: string; reply: string; baseVersion: number } },
): Promise<{ lookupId: string; step: LookupStep; messageId: number | null } | null> {
  const lookupId = randomUUID();
  const out = await deps.repo.createProductLookup({ lookupId, ...a });
  if (out.kind === "not_found") return null;
  try {
    const job: Job =
      out.messageId !== null
        ? { kind: "chat", jobId: String(out.messageId), userId: a.userId, roomId: a.roomId }
        : { kind: "product", jobId: lookupId, userId: a.userId, roomId: a.roomId };
    await deps.tasks.start(job);
  } catch (e) {
    deps.log.error("product lookup could not start", { lookupId, roomId: a.roomId, error: e });
    await finish(deps, out.lookup, UNAVAILABLE);
  }
  return { lookupId, step: a.step, messageId: out.messageId };
}

/** The background job (kind `product`): load the lookup, and run it unless it already finished (a repeat). */
export function makeProductLookupJob(deps: Deps) {
  return async (job: Job): Promise<{ state: string }> => {
    const row = await deps.repo.getProductLookup({ userId: job.userId, roomId: job.roomId, lookupId: job.jobId });
    if (!row || row.state !== "running") return { state: row?.state ?? "gone" };
    return runProductLookup(deps, row);
  };
}

/**
 * Run a running lookup's extractor with the whole budget, then store the result (product and chat jobs). The
 * lookup is claimed first: a duplicate delivery of the same job (SQS can deliver twice) is rejected here, while the
 * first one is still working, so the product is never read twice.
 */
export async function runProductLookup(deps: Deps, row: ProductLookupRow): Promise<{ state: string }> {
  if (!(await deps.repo.claimProductLookup({ userId: row.userId, roomId: row.roomId, lookupId: row.id }))) {
    deps.log.info("duplicate product lookup job rejected", { lookupId: row.id, roomId: row.roomId });
    return { state: "claimed" };
  }
  // Waited so long in the queue that the sweeper would fail it mid-lookup: don't pay for a read it can't finish.
  if (Date.now() - Date.parse(row.createdAt) > JOB_STALE_MS - PRODUCT_LOOKUP_BUDGET_MS - JOB_MARGIN_MS) {
    await finish(deps, row, TIMED_OUT);
    deps.log.info("product lookup picked up too late", { lookupId: row.id, roomId: row.roomId });
    return { state: "failed" };
  }
  const started = Date.now();
  const ai = deps.ai({ userId: row.userId });
  let result: ProductResult;
  let path: ProductPath | null = null;
  let titleFetch: TitleFetch | null = null;
  try {
    result =
      row.inputKind === "url"
        ? await deps.extractProduct(row.input, {
            ai,
            fetchPage: deps.fetchPage,
            allowlist: deps.config.productHostAllowlist,
            timeoutMs: PRODUCT_LOOKUP_BUDGET_MS,
            onStep: (step) => void deps.repo.recordProductLookupStep({ lookupId: row.id, step }).catch(() => false),
            onPath: (p) => void (path = p),
            onTitleFetch: (o) => void (titleFetch = o),
          })
        : await deps.extractProductText(row.input, { ai, timeoutMs: PRODUCT_LOOKUP_BUDGET_MS });
  } catch (e) {
    deps.log.warn("product extraction failed", { lookupId: row.id, error: e });
    result = UNAVAILABLE;
  }
  const out = await finish(deps, row, result);
  deps.log.info("product lookup finished", { lookupId: row.id, roomId: row.roomId, ok: result.ok, via: result.ok ? result.via : null, path, titleFetch, durationMs: Date.now() - started, stored: out.kind });
  return { state: result.ok ? "done" : "failed" };
}

/** Sweeper part: fail stalled lookups (and their chat turns), delete expired ones. */
export function expireProductLookups(deps: Deps) {
  return deps.repo.expireProductLookups({ runningSeconds: Math.ceil(JOB_STALE_MS / 1000), result: TIMED_OUT, reply: TIMED_OUT.reason });
}

export function makeProduct(deps: Deps): ApiHandler {
  const { repo, config } = deps;

  const post = apiHandler(deps, "POST /rooms/{id}/product", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const body = req.body(Body);
    const rl = await repo.hitRateLimit({ userId: user.userId, bucket: "product", limit: config.limits.productPerWindow, windowSeconds: config.limits.rateWindowSeconds });
    if (!rl.allowed) throw productRateLimited(rl.retryAfterSeconds);

    // Answers code can give at once: no lookup row, no background job.
    let immediate: ProductResult | null;
    let url: URL | null = null;
    if (body.url !== undefined) {
      const checked = checkProductUrl(body.url, config.productHostAllowlist);
      immediate = "result" in checked ? checked.result : null;
      if ("url" in checked) url = checked.url;
    } else {
      immediate = readPastedByCode(body.text ?? "");
    }
    if (immediate) {
      if (!(await repo.getRoomForChat({ userId: user.userId, roomId, historyLimit: 0 }))) throw notFound();
      return { body: { state: immediate.ok ? "done" : "failed", result: immediate } };
    }

    const started = await startProductLookup(deps, {
      userId: user.userId,
      roomId,
      inputKind: url ? "url" : "text",
      input: url ? url.href : (body.text ?? ""),
      step: url ? firstStep(url) : "text",
    });
    if (!started) throw notFound();
    return { status: 202, body: { lookupId: started.lookupId, state: "running", step: started.step } };
  });

  const get = apiHandler(deps, "GET /rooms/{id}/product/{lookupId}", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const lookupId = req.param("lookupId");
    if (!UUID.test(lookupId)) throw notFound("lookup");
    let row = await repo.getProductLookup({ userId: user.userId, roomId, lookupId });
    if (!row) throw notFound("lookup");
    if (row.state === "running" && Date.now() - Date.parse(row.createdAt) > JOB_STALE_MS) {
      await finish(deps, row, TIMED_OUT);
      row = (await repo.getProductLookup({ userId: user.userId, roomId, lookupId })) ?? row;
    }
    return { body: { lookupId: row.id, state: row.state, step: row.step, ...(row.state === "running" ? {} : { result: row.result }) } };
  });

  const fallback = apiHandler(deps, "product (no route)", async () => {
    throw new AppError(404, "not_found", "No such route.");
  }, { public: true });

  return pathRouter(deps, { "POST /rooms/{id}/product": post, "GET /rooms/{id}/product/{lookupId}": get }, fallback);
}
