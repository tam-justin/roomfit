import { z } from "zod";
import { AppError, type ApiHandler, type ChatTurnResult, type ChatTurnRow, type Job } from "@roomfit/adapters";
import { validateRoomPayload, type Room } from "@roomfit/schema";
import type { Deps } from "../deps.js";
import { apiHandler, notFound, pathRouter } from "../http.js";
import { checkProductUrl, findProductLink, firstStep } from "../product/extract.js";
import { storeThumbnail } from "../thumbnail.js";
import { CHAT_BUDGET_MS } from "../chat/engine.js";
import { JOB_FAILED_REPLY, JOB_MARGIN_MS, JOB_STALE_MS, LOOKUP_REPLY, productRateLimited, runProductLookup, startProductLookup } from "./product.js";

/**
 * Chat (outside the VPC on AWS: the job calls Gemini/Groq). Each turn runs as a background job (kind `chat`, the
 * same path as product lookups):
 * - POST /rooms/{id}/chat `{ message, baseVersion? }` stores the user's message and a running assistant turn
 *   (planned against the version the user saw), starts the job and returns `202 { turnId, state: "running" }`.
 *   A message with a product link (found by code) never reaches the command model: its turn waits for a product
 *   lookup that runs inside the same chat job, and the reply also carries `lookup: { lookupId, step, url }` (the
 *   web follows the lookup's steps). Answers code can give at once (a short link) come back `200` with no job.
 * - GET /rooms/{id}/chat/{turnId} → `{ turnId, state: "running" }` until the job fills the turn in, then
 *   `{ turnId, state: "done", reply }` (`reply` as the synchronous route used to return it, or `kind: "error"`).
 *   A turn still running 3 minutes after it was created is failed by this poll (and by the sweeper).
 * - POST /rooms/{id}/chat/confirm applies a preview, 409 if the room changed since it was planned.
 * The job saves an applied change against the turn's recorded version, in one transaction with the turn; if the
 * room changed meanwhile nothing is applied and the turn says so.
 */
const ChatBody = z.object({
  message: z.string().trim().min(1, "Type a message").max(500, "Messages can be up to 500 characters"),
  baseVersion: z.number().int().min(1).optional(),
});
const ConfirmBody = z.object({ messageId: z.number().int().positive() });

export const CHAT_HISTORY = 12;
export const THINKING_REPLY = "Thinking…";
export const STALE_REPLY = "The room changed while I was thinking, so I didn't change anything. Please try again.";
export const AI_UNAVAILABLE_REPLY = "The assistant is unavailable right now. Your room wasn't changed; please try again in a minute.";

const stale = (current: { version: number; layout: Room }) =>
  new AppError(409, "stale_version", "The room changed while the assistant was thinking. Reload and ask again.", false, { current });

const isAiUnavailable = (e: unknown) => (e as { name?: string })?.name === "AiUnavailableError";
const TURN_ID = /^[1-9]\d{0,14}$/;

/** The reply body for a finished turn, as the web's ChatReply. */
async function turnReply(deps: Deps, t: ChatTurnRow): Promise<Record<string, unknown>> {
  const details = (t.details ?? {}) as { reasons?: string[]; candidates?: unknown[]; code?: string };
  const base = { reply: t.text, messageId: t.id };
  switch (t.result) {
    case "applied":
      return { kind: "applied", ...base, command: t.command, version: t.appliedVersion, layout: t.appliedLayout };
    case "preview":
      return { kind: "preview", ...base, command: t.command, baseVersion: t.baseVersion, proposedLayout: t.proposedLayout };
    case "refused":
      return { kind: "refused", ...base, command: t.command, reasons: details.reasons ?? [] };
    case "answer":
      return { kind: "answer", ...base, candidates: details.candidates ?? [], version: t.baseVersion };
    case "clarify":
      return { kind: "clarify", ...base };
    default: {
      const code = details.code ?? "failed";
      if (code === "stale_version") {
        const ctx = await deps.repo.getRoomForChat({ userId: t.userId, roomId: t.roomId, historyLimit: 0 });
        if (ctx?.layout && ctx.version !== null) return { kind: "error", ...base, code, retryable: true, current: { version: ctx.version, layout: ctx.layout } };
      }
      return { kind: "error", ...base, code, retryable: true };
    }
  }
}

/**
 * The background job (kind `chat`). Reads the turn first and does nothing unless it is still running (SQS can
 * deliver a message twice). A product-link turn runs its lookup here.
 */
export function makeChatTurnJob(deps: Deps) {
  const { repo } = deps;
  return async (job: Job): Promise<{ state: string }> => {
    if (!TURN_ID.test(job.jobId)) return { state: "gone" };
    const turnId = Number(job.jobId);
    const ids = { userId: job.userId, roomId: job.roomId, turnId };
    const turn = await repo.getChatTurn(ids);
    if (!turn) return { state: "gone" };
    if (turn.state === "lookup") {
      const row = turn.lookupId ? await repo.getProductLookup({ userId: job.userId, roomId: job.roomId, lookupId: turn.lookupId }) : null;
      if (!row || row.state !== "running") return { state: row?.state ?? "gone" };
      return runProductLookup(deps, row);
    }
    if (turn.state !== "running") return { state: "done" };

    const started = Date.now();
    const finish = async (a: { reply: string; result: ChatTurnResult; command?: unknown; provider?: string | null; details?: unknown; appliedLayout?: Room; proposedLayout?: Room }) => {
      const out = await repo.finishChatTurn({ ...ids, command: null, provider: null, ...a });
      deps.log.info("chat turn finished", { turnId, roomId: job.roomId, userId: job.userId, result: a.result, provider: a.provider ?? null, durationMs: Date.now() - started, stored: out.kind });
      return out;
    };
    const staleTurn = () => finish({ reply: STALE_REPLY, result: "error", details: { code: "stale_version" } });

    // Claim it first: a second delivery stops here, whenever it arrives, and never touches a turn another
    // delivery is working on.
    if (!(await repo.touchChatTurn({ ...ids, claim: true }))) {
      deps.log.info("duplicate chat job rejected", { turnId, roomId: job.roomId });
      return { state: "claimed" };
    }
    // Waited so long in the queue that the sweeper would fail it mid-call: don't pay for a model call it can't finish.
    if (Date.now() - Date.parse(turn.createdAt) > JOB_STALE_MS - CHAT_BUDGET_MS - JOB_MARGIN_MS) {
      await finish({ reply: JOB_FAILED_REPLY, result: "error", details: { code: "failed" } });
      return { state: "error" };
    }
    const ctx = await repo.getRoomForChat({ userId: job.userId, roomId: job.roomId, historyLimit: CHAT_HISTORY, beforeId: turn.userMessageId ?? undefined });
    if (!ctx) return { state: "gone" };
    // Planned on the version the user saw; if the room has moved on already, don't pay for a model call.
    if (!ctx.layout || ctx.version !== turn.baseVersion) {
      await staleTurn();
      return { state: "stale" };
    }

    let outcome: Awaited<ReturnType<Deps["runChat"]>>;
    let provider: string | null = null;
    try {
      outcome = await deps.runChat({
        room: ctx.layout,
        message: turn.userText ?? "",
        history: ctx.history,
        ai: deps.ai({ userId: job.userId }),
        units: ctx.units,
        onReply: (r) => {
          provider = r.provider;
          void repo.touchChatTurn(ids).catch(() => false);
        },
      });
    } catch (e) {
      if (isAiUnavailable(e)) {
        deps.log.warn("chat AI unavailable", { turnId, error: e });
        await finish({ reply: AI_UNAVAILABLE_REPLY, result: "error", details: { code: "ai_unavailable" } });
        return { state: "error" };
      }
      deps.log.error("chat turn failed", { turnId, roomId: job.roomId, error: e });
      await finish({ reply: JOB_FAILED_REPLY, result: "error", details: { code: "failed" } });
      return { state: "error" };
    }

    if (outcome.kind === "applied" || outcome.kind === "preview") {
      // Code checks every AI-derived layout before it can be saved.
      const v = validateRoomPayload(outcome.room);
      if (!v.ok) {
        await finish({ reply: "I couldn't make that change safely, so I left the room as it was.", result: "refused", command: outcome.command, provider, details: { reasons: ["The change produced an invalid layout"] } });
        return { state: "refused" };
      }
      if (outcome.kind === "applied") {
        const saved = await finish({ reply: outcome.reply, result: "applied", command: outcome.command, provider, appliedLayout: v.room });
        if (saved.kind === "stale") {
          await staleTurn();
          return { state: "stale" };
        }
        if (saved.kind === "finished" && saved.appliedVersion !== null) await storeThumbnail(deps, job.roomId, saved.appliedVersion, v.room);
        return { state: "applied" };
      }
      await finish({ reply: outcome.reply, result: "preview", command: outcome.command, provider, proposedLayout: v.room });
      return { state: "preview" };
    }
    if (outcome.kind === "refused") await finish({ reply: outcome.reply, result: "refused", command: outcome.command, provider, details: { reasons: outcome.reasons } });
    else if (outcome.kind === "answer") await finish({ reply: outcome.reply, result: "answer", provider, details: { candidates: outcome.candidates ?? [] } });
    else await finish({ reply: outcome.reply, result: "clarify", provider });
    return { state: outcome.kind };
  };
}

/** Sweeper part: fail chat turns still running 3 minutes after they were created. */
export function expireChatTurns(deps: Deps) {
  return deps.repo.expireChatTurns({ runningSeconds: Math.ceil(JOB_STALE_MS / 1000), reply: JOB_FAILED_REPLY });
}

export function makeChat(deps: Deps): ApiHandler {
  const { repo, config } = deps;

  const chat = apiHandler(deps, "POST /rooms/{id}/chat", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const body = req.body(ChatBody);
    const rl = await repo.hitRateLimit({ userId: user.userId, bucket: "chat", limit: config.limits.chatPerWindow, windowSeconds: config.limits.rateWindowSeconds });
    if (!rl.allowed) {
      throw new AppError(429, "rate_limited", "You're sending messages quickly. Wait a moment and try again.", true, { retryAfterSeconds: rl.retryAfterSeconds });
    }
    const ctx = await repo.getRoomForChat({ userId: user.userId, roomId, historyLimit: 0 });
    if (!ctx) throw notFound();
    if (!ctx.layout || ctx.version === null) throw new AppError(409, "no_layout", "This room has no floor plan yet.");
    if (body.baseVersion !== undefined && body.baseVersion !== ctx.version) throw stale({ version: ctx.version, layout: ctx.layout });

    const link = findProductLink(body.message, config.productHostAllowlist);
    if (link?.kind === "short") {
      const saved = await repo.saveChatTurn({ userId: user.userId, roomId, baseVersion: ctx.version, userText: body.message, provider: null, reply: link.reply, result: "clarify", command: null });
      if (saved.kind !== "saved") throw notFound();
      return { body: { kind: "clarify", reply: link.reply, messageId: saved.messageId } };
    }
    if (link?.kind === "url") {
      const checked = checkProductUrl(link.url, config.productHostAllowlist);
      if ("url" in checked) {
        const prl = await repo.hitRateLimit({ userId: user.userId, bucket: "product", limit: config.limits.productPerWindow, windowSeconds: config.limits.rateWindowSeconds });
        if (!prl.allowed) throw productRateLimited(prl.retryAfterSeconds);
        const started = await startProductLookup(deps, {
          userId: user.userId,
          roomId,
          inputKind: "url",
          input: checked.url.href,
          step: firstStep(checked.url),
          chat: { userText: body.message, reply: LOOKUP_REPLY, baseVersion: ctx.version },
        });
        if (!started || started.messageId === null) throw notFound();
        return { status: 202, body: { turnId: started.messageId, state: "running", lookup: { lookupId: started.lookupId, step: started.step, url: checked.url.href } } };
      }
    }

    // The row first, then the job: job state lives only in the row.
    const created = await repo.createChatTurn({ userId: user.userId, roomId, userText: body.message, baseVersion: ctx.version, reply: THINKING_REPLY });
    if (created.kind !== "created") throw notFound();
    try {
      await deps.tasks.start({ kind: "chat", jobId: String(created.turnId), userId: user.userId, roomId });
    } catch (e) {
      deps.log.error("chat job could not start", { requestId: req.requestId, turnId: created.turnId, error: e });
      await repo.finishChatTurn({ userId: user.userId, roomId, turnId: created.turnId, reply: JOB_FAILED_REPLY, result: "error", command: null, provider: null, details: { code: "failed" } });
    }
    return { status: 202, body: { turnId: created.turnId, state: "running" } };
  });

  const poll = apiHandler(deps, "GET /rooms/{id}/chat/{turnId}", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const raw = req.param("turnId");
    if (!TURN_ID.test(raw)) throw notFound("message");
    const ids = { userId: user.userId, roomId, turnId: Number(raw) };
    let turn = await repo.getChatTurn(ids);
    if (!turn) throw notFound("message");
    if (turn.state === "running" && Date.now() - Date.parse(turn.createdAt) > JOB_STALE_MS) {
      await repo.finishChatTurn({ ...ids, reply: JOB_FAILED_REPLY, result: "error", command: null, provider: null, details: { code: "failed" } });
      turn = (await repo.getChatTurn(ids)) ?? turn;
    }
    if (turn.state !== "done") return { body: { turnId: turn.id, state: "running", ...(turn.lookupId ? { lookupId: turn.lookupId } : {}) } };
    return { body: { turnId: turn.id, state: "done", reply: await turnReply(deps, turn) } };
  });

  const confirm = apiHandler(deps, "POST /rooms/{id}/chat/confirm", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const { messageId } = req.body(ConfirmBody);
    const out = await repo.confirmChatPreview({ userId: user.userId, roomId, messageId });
    if (out.kind === "not_found") throw notFound("suggestion");
    if (out.kind === "already_confirmed") throw new AppError(409, "already_confirmed", "That change was already applied.");
    if (out.kind === "stale") throw stale(out.current);
    await storeThumbnail(deps, roomId, out.version, out.layout);
    return { body: { version: out.version, layout: out.layout } };
  });

  const fallback = apiHandler(deps, "chat (no route)", async () => {
    throw new AppError(404, "not_found", "No such route.");
  }, { public: true });

  return pathRouter(deps, { "POST /rooms/{id}/chat": chat, "GET /rooms/{id}/chat/{turnId}": poll, "POST /rooms/{id}/chat/confirm": confirm }, fallback);
}
