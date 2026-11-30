import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, header, type AttemptRow } from "@roomfit/adapters";
import type { Deps } from "../deps.js";
import { apiHandler, notFound } from "../http.js";
import { attemptResultKey } from "../keys.js";
import { attemptView } from "../views.js";

/**
 * POST /rooms/{id}/scan — owner only.
 * First scan: check the upload at the room's video key (HEAD: present, same ETag as the browser got, size, video
 * type), then in ONE transaction consume the reservation, enforce one active attempt and reserve user + global
 * quota. The scan reads the video from that key; it is kept until the room is deleted.
 * Retry of a failed scan: a fresh attempt ID; save-only (free) when the failed attempt's result already exists,
 * otherwise a paid rerun from the room's video. Same idempotency key returns the same attempt.
 * AWS: outside the VPC (starts Step Functions), db through the db adapter.
 */
const Body = z.object({
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/, "idempotencyKey must be 8-100 letters, digits, - or _").optional(),
  /** ETag the browser got back from the upload POST; a different object at the video key is refused. */
  uploadEtag: z.string().max(200).optional(),
});

const unquote = (e: string | undefined) => (e ?? "").replace(/^W\//, "").replace(/"/g, "");

/** Today's paid-scan caps for this user: the admin allowance or the per-user limit, and the global cap. */
export const scanQuota = (config: Deps["config"], isAdmin: boolean) => ({
  user: isAdmin ? config.limits.adminDailyScans : config.limits.userDailyScans,
  global: config.limits.globalDailyScans,
});

/** The limit refusal, shared by scan start and the upload reservation (POST /rooms checks it before the upload). */
export const scanQuotaError = (config: Deps["config"], kind: "quota_user" | "quota_global", isAdmin: boolean) =>
  kind === "quota_user"
    ? new AppError(429, "scan_quota", `You've used today's ${scanQuota(config, isAdmin).user} scans. Try again tomorrow (UTC).`)
    : new AppError(429, "global_scan_quota", "Roomfit has reached today's scan limit. Try again tomorrow (UTC).");

export function makeStartScan(deps: Deps) {
  const { repo, storage, config } = deps;

  const quotaError = (kind: "quota_user" | "quota_global", isAdmin: boolean) => scanQuotaError(config, kind, isAdmin);

  const launch = async (a: AttemptRow) => {
    const state = { attemptId: a.id, roomId: a.roomId, userId: a.userId, resultKey: a.resultKey ?? attemptResultKey(a.roomId, a.id), createdAt: a.createdAt };
    try {
      const { ref } = await deps.workflow.start(state, a.mode === "save_only" ? "save" : "start");
      await repo.recordAttemptProgress({ attemptId: a.id, workflowRef: ref }).catch(() => false);
    } catch (e) {
      // The attempt row is the durable launch record; the reconciler starts it if this launch was lost.
      deps.log.warn("workflow start failed; reconcile will relaunch", { attemptId: a.id, error: e });
    }
  };

  const accepted = (a: AttemptRow, status = 202) => ({ status, body: { attempt: attemptView(a), room: { id: a.roomId, status: "scanning" } } });

  return apiHandler(deps, "POST /rooms/{id}/scan", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const body = req.body(Body);
    const key = body.idempotencyKey ?? header(req.event, "idempotency-key");
    if (!key || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw new AppError(400, "invalid_request", "idempotencyKey is required (8-100 letters, digits, - or _).");
    const quota = scanQuota(config, user.isAdmin);

    const prior = await repo.findAttemptByKey({ userId: user.userId, roomId, idempotencyKey: key });
    if (prior) return accepted(prior, 200);

    const detail = await repo.getRoom({ userId: user.userId, roomId });
    if (!detail) throw notFound();

    if (!detail.scan) {
      const r = detail.reservation;
      if (!r) throw new AppError(409, "no_upload", "This room has no upload to scan.");
      // A concurrent request consumed it between our reads.
      if (r.state === "consumed") throw new AppError(409, "scan_running", "This room's upload is already being scanned.");
      if (r.state !== "open" || Date.parse(r.expiresAt) <= Date.now()) {
        throw new AppError(410, "upload_expired", "That upload expired. Start a new upload.");
      }
      const head = await storage.head(r.videoKey);
      if (!head) throw new AppError(409, "upload_missing", "We haven't received the video yet. Finish the upload, then start the scan.", true);
      if (body.uploadEtag && unquote(body.uploadEtag) !== unquote(head.etag)) {
        throw new AppError(409, "upload_changed", "The uploaded video changed after it was sent. Upload it again.");
      }
      if (head.size <= 0 || head.size > config.limits.uploadMaxBytes) throw new AppError(422, "invalid_upload", "The video must be between 1 byte and 1.5 GB.");
      if (!head.contentType?.toLowerCase().startsWith("video/")) throw new AppError(422, "invalid_upload", "Only video files can be scanned.");

      const scanId = randomUUID();
      const attemptId = randomUUID();
      const out = await repo.consumeReservationAndStartAttempt({
        userId: user.userId,
        roomId,
        reservationId: r.id,
        idempotencyKey: key,
        scanId,
        attemptId,
        resultKey: attemptResultKey(roomId, attemptId),
        quota,
      });
      switch (out.kind) {
        case "started":
          await launch(out.attempt);
          return accepted(out.attempt);
        case "existing":
          return accepted(out.attempt, 200);
        case "active_exists":
          throw new AppError(409, "scan_running", "This room is already being scanned.", false, { attempt: attemptView(out.attempt) });
        case "expired":
          throw new AppError(410, "upload_expired", "That upload expired. Start a new upload.");
        case "not_open":
          throw new AppError(409, "upload_used", "This upload was already used.");
        case "quota_user":
        case "quota_global":
          throw quotaError(out.kind, user.isAdmin);
        default:
          throw notFound();
      }
    }

    // Retry a failed scan with a fresh attempt.
    const current = detail.scan.attempt;
    if (current && (current.state === "queued" || current.state === "running" || current.state === "saving")) {
      throw new AppError(409, "scan_running", "This room is already being scanned.", false, { attempt: attemptView(current) });
    }
    if (current?.state === "succeeded") throw new AppError(409, "already_scanned", "This room's scan already finished.");
    const attemptId = randomUUID();
    let mode: "rerun" | "save_only" = "rerun";
    let resultKey = attemptResultKey(roomId, attemptId);
    // An unusable result would fail the same way again, so only a usable one is reused.
    if (current?.resultKey && current.error?.code !== "unusable_result" && (await storage.head(current.resultKey))) {
      mode = "save_only";
      resultKey = current.resultKey;
    } else if (!current?.videoKey || !(await storage.head(current.videoKey))) {
      throw new AppError(410, "video_missing", "This room's video isn't available. Delete this room and upload the video again.");
    }
    const out = await repo.startRetryAttempt({ userId: user.userId, roomId, idempotencyKey: key, attemptId, mode, resultKey, quota });
    switch (out.kind) {
      case "started":
        await launch(out.attempt);
        return accepted(out.attempt);
      case "existing":
        return accepted(out.attempt, 200);
      case "active_exists":
        throw new AppError(409, "scan_running", "This room is already being scanned.", false, { attempt: attemptView(out.attempt) });
      case "not_failed":
        throw new AppError(409, "already_scanned", "This room's scan already finished.");
      case "quota_user":
      case "quota_global":
        throw quotaError(out.kind, user.isAdmin);
      default:
        throw notFound();
    }
  });
}
