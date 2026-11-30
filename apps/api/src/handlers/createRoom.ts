import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, header, type ReservationRow, type RoomRow } from "@roomfit/adapters";
import type { Deps } from "../deps.js";
import { apiHandler, type Req } from "../http.js";
import { videoExt, videoKey } from "../keys.js";
import { scanQuota, scanQuotaError } from "./startScan.js";

/**
 * POST /rooms — a new key with no scans left today (user cap or global cap) is refused with the scan route's 429
 * before anything is uploaded; then the Turnstile check (hostname + action), then atomically: idempotency key →
 * an `uploading` room + upload reservation + a 30-minute pre-signed POST form (≤ 1.5 GB).
 * Same key + payload returns the same reservation. An expired form is refreshed only for a valid, unconsumed
 * reservation and only with a fresh Turnstile token.
 * AWS: outside the VPC (calls Cloudflare), reaches the db through the db adapter.
 */
const Body = z.object({
  name: z.string().trim().min(1, "Give the room a name").max(80, "Room names can be up to 80 characters"),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/, "idempotencyKey must be 8-100 letters, digits, - or _").optional(),
  turnstileToken: z.string().max(2048).optional(),
  contentType: z
    .string()
    .regex(/^video\/[A-Za-z0-9.+-]+$/, "Only video uploads are accepted")
    .default("video/quicktime"),
  sizeBytes: z.number().int().positive().optional(),
});

function hashRequest(b: { name: string; contentType: string }) {
  return createHash("sha256").update(JSON.stringify([b.name, b.contentType])).digest("hex");
}

export function makeCreateRoom(deps: Deps) {
  const { config, repo, storage, turnstile } = deps;

  const view = async (room: Pick<RoomRow, "id" | "name" | "status">, r: ReservationRow, withForm: boolean) => {
    const formLeft = Math.floor((Date.parse(r.formExpiresAt) - Date.now()) / 1000);
    const upload =
      withForm && r.state === "open" && formLeft > 30
        ? await storage.presignPost(r.videoKey, { contentType: r.contentType, maxBytes: config.limits.uploadMaxBytes, expiresSeconds: Math.min(formLeft, config.limits.uploadFormSeconds) })
        : null;
    return {
      room: { id: room.id, name: room.name, status: room.status },
      reservation: { id: r.id, state: r.state, expiresAt: r.expiresAt, formExpiresAt: r.formExpiresAt },
      upload,
    };
  };

  const checkTurnstile = async (req: Req, token: string | undefined) => {
    if (!token) throw new AppError(403, "turnstile_required", "Please complete the “I'm human” check first.");
    // The caller's address as API Gateway (or the local server's socket) saw it; client headers can be forged.
    const r = await turnstile.verify(token, { remoteIp: req.event.requestContext.identity?.sourceIp });
    if (r.ok) return;
    if (r.reason === "unavailable") throw new AppError(503, "turnstile_unavailable", "We couldn't check the “I'm human” box right now. Please try again.", true);
    throw new AppError(403, "turnstile_failed", "The “I'm human” check didn't pass. Please try it again.");
  };

  const replay = async (req: Req, existing: ReservationRow, room: RoomRow | null, hash: string, token: string | undefined) => {
    if (existing.requestHash !== hash) {
      throw new AppError(409, "idempotency_conflict", "This upload key was already used for a different room. Start a new upload.");
    }
    if (!room) throw new AppError(410, "upload_expired", "That upload expired. Start a new upload.");
    if (existing.state === "consumed") return { status: 200, body: await view(room, existing, false) };
    if (existing.state !== "open" || Date.parse(existing.expiresAt) <= Date.now()) {
      throw new AppError(410, "upload_expired", "That upload expired. Start a new upload.");
    }
    if (Date.parse(existing.formExpiresAt) - Date.now() > 30_000) {
      return { status: 200, body: await view(room, existing, true) };
    }
    // The form expired but the reservation is still valid: a fresh Turnstile token buys a fresh form.
    await checkTurnstile(req, token);
    const refreshed = await repo.refreshReservationForm({
      userId: existing.userId,
      reservationId: existing.id,
      formSeconds: config.limits.uploadFormSeconds,
      graceSeconds: config.limits.reservationGraceSeconds,
    });
    if (!refreshed) throw new AppError(410, "upload_expired", "That upload expired. Start a new upload.");
    return { status: 200, body: { ...(await view(room, refreshed, true)), refreshed: true } };
  };

  return apiHandler(deps, "POST /rooms", async (req) => {
    const user = req.user();
    const body = req.body(Body);
    const key = body.idempotencyKey ?? header(req.event, "idempotency-key");
    if (!key || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw new AppError(400, "invalid_request", "idempotencyKey is required (8-100 letters, digits, - or _).");
    if (body.sizeBytes !== undefined && body.sizeBytes > config.limits.uploadMaxBytes) {
      throw new AppError(413, "video_too_large", "That video is over 1.5 GB. Record a shorter clip (30 seconds to 2 minutes), in 4K at 30 fps or lower.");
    }
    const hash = hashRequest(body);

    const existing = await repo.getReservationByKey({ userId: user.userId, idempotencyKey: key });
    if (existing) {
      const detail = await repo.getRoom({ userId: user.userId, roomId: existing.roomId });
      req.setRoom(existing.roomId);
      return replay(req, existing, detail?.room ?? null, hash, body.turnstileToken);
    }

    // No scans left today: refuse before the browser uploads up to 1.5 GB. Replays above keep their reservation, and
    // scan start still reserves the quota atomically (races, refunds).
    const left = await repo.checkScanQuota({ userId: user.userId, quota: scanQuota(config, user.isAdmin) });
    if (left.kind !== "ok") throw scanQuotaError(config, left.kind, user.isAdmin);

    await checkTurnstile(req, body.turnstileToken);
    await repo.upsertUser({ userId: user.userId, email: user.email, isAdmin: user.isAdmin });
    const roomId = randomUUID();
    const reservationId = randomUUID();
    const out = await repo.createReservation({
      userId: user.userId,
      roomId,
      reservationId,
      name: body.name,
      idempotencyKey: key,
      requestHash: hash,
      videoKey: videoKey(roomId, videoExt(body.contentType)),
      contentType: body.contentType.toLowerCase(),
      formSeconds: config.limits.uploadFormSeconds,
      graceSeconds: config.limits.reservationGraceSeconds,
    });
    if (out.kind === "existing") {
      // A concurrent request with the same key won the race.
      req.setRoom(out.reservation.roomId);
      return replay(req, out.reservation, out.room, hash, undefined);
    }
    req.setRoom(out.room.id);
    return { status: 201, body: await view(out.room, out.reservation, true) };
  });
}
