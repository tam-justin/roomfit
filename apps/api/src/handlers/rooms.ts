import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AppError, type ApiHandler } from "@roomfit/adapters";
import { checksFor, findSpots } from "@roomfit/geometry";
import { validateRoomPayload, type Room } from "@roomfit/schema";
import type { Deps } from "../deps.js";
import { apiHandler, notFound, pathRouter } from "../http.js";
import { roomPrefix } from "../keys.js";
import { storeThumbnail } from "../thumbnail.js";
import { roomSummaryView, scanView } from "../views.js";

/**
 * The grouped `rooms` Lambda (inside the VPC on AWS: database + S3 via the gateway endpoint only).
 * Routes by path: rooms list/get/delete, layout save, versions, undo, fit, share on/off, shared view,
 * chat history, and the signed-in user's profile.
 */
const Units = z.enum(["ft", "cm"]);
const SaveBody = z.object({ baseVersion: z.number().int().min(1), layout: z.unknown(), units: Units.optional() });
const UndoBody = z.object({ baseVersion: z.number().int().min(1) });
const FitBody = z.object({
  width: z.number().finite().min(0.05).max(10),
  depth: z.number().finite().min(0.05).max(10),
  height: z.number().finite().min(0.05).max(5),
  units: Units.optional(),
  excludeItemIds: z.array(z.string().max(40)).max(60).optional(),
  ignoreItems: z.boolean().optional(),
  entryId: z.string().max(40).optional(),
});
const UnitsBody = z.object({ units: Units });

export const SHARE_CODE_BYTES = 18; // 144 bits
const SHARE_CODE = /^[A-Za-z0-9_-]{22,64}$/;

const stale = (current: { version: number; layout: Room }) =>
  new AppError(409, "stale_version", "This room was changed somewhere else. Reload to see the latest version.", false, { current });

function warningsFor(room: Room, units: "ft" | "cm" = "ft") {
  try {
    return checksFor(room, { units })
      .filter((c) => !c.ok)
      .map((c) => ({ id: c.id, level: c.level, message: c.message, itemIds: c.itemIds }));
  } catch {
    return [];
  }
}

export function makeRooms(deps: Deps): ApiHandler {
  const { repo, storage, config } = deps;
  const h = (route: string, fn: Parameters<typeof apiHandler>[2], opts?: Parameters<typeof apiHandler>[3]) => apiHandler(deps, route, fn, opts);

  const listRooms = h("GET /rooms", async (req) => {
    const user = req.user();
    const rooms = await repo.listRooms({ userId: user.userId });
    const out = await Promise.all(
      rooms.map(async (r) => roomSummaryView(r, r.thumbnailKey ? await storage.presignGet(r.thumbnailKey, 3600).catch(() => null) : null)),
    );
    return { body: { rooms: out } };
  });

  const getRoom = h("GET /rooms/{id}", async (req) => {
    const user = req.user();
    const detail = await repo.getRoom({ userId: user.userId, roomId: req.param("id") });
    if (!detail) throw notFound();
    const { room, reservation } = detail;
    return {
      body: {
        room: {
          id: room.id,
          name: room.name,
          status: room.status,
          shareEnabled: room.shareEnabled,
          shareCode: room.shareCode,
          shareUrl: room.shareEnabled && room.shareCode ? `${config.webOrigin}/s/${room.shareCode}` : null,
          thumbnailUrl: room.thumbnailKey ? await storage.presignGet(room.thumbnailKey, 3600).catch(() => null) : null,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
        },
        version: detail.version,
        layout: detail.layout,
        scan: scanView(detail),
        upload: room.status === "uploading" && reservation ? { state: reservation.state, expiresAt: reservation.expiresAt, formExpiresAt: reservation.formExpiresAt } : null,
      },
    };
  });

  const deleteRoom = h("DELETE /rooms/{id}", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const out = await repo.deleteRoom({ userId: user.userId, roomId });
    if (!out.deleted) throw notFound();
    // The rows are gone first, so a running scan can no longer publish. Stop its paid worker job right away (best
    // effort; scan-check also cancels it at its next poll), then remove the video, results and thumbnail.
    for (const attemptId of out.attemptIds) {
      try {
        await deps.scanWorker.cancel({ attemptId, userId: user.userId });
      } catch (e) {
        deps.log.warn("scan job cancel on delete failed", { roomId, attemptId, error: e });
      }
    }
    try {
      await storage.deletePrefix(roomPrefix(roomId));
    } catch (e) {
      deps.log.warn("room storage cleanup failed", { roomId, error: e });
    }
    return { status: 204 };
  });

  const saveLayout = h(
    "PUT /rooms/{id}/layout",
    async (req) => {
      const user = req.user();
      const roomId = req.param("id");
      const body = req.body(SaveBody);
      const items = (body.layout as { items?: unknown } | null)?.items;
      if (Array.isArray(items) && items.length > config.limits.maxItems) {
        throw new AppError(422, "too_many_items", `A room can hold up to ${config.limits.maxItems} items. Remove some first.`);
      }
      const v = validateRoomPayload(body.layout);
      if (!v.ok) throw new AppError(400, "invalid_layout", `The layout isn't valid: ${v.errors[0]?.path ? `${v.errors[0].path}: ` : ""}${v.errors[0]?.message ?? "unknown problem"}`, false, { errors: v.errors.slice(0, 20) });
      const out = await repo.saveLayoutVersion({ userId: user.userId, roomId, baseVersion: body.baseVersion, layout: v.room, source: "user" });
      if (out.kind === "not_found") throw notFound();
      if (out.kind === "no_layout") throw new AppError(409, "no_layout", "This room has no floor plan yet.");
      if (out.kind === "stale") throw stale(out.current);
      await storeThumbnail(deps, roomId, out.version, v.room);
      return { body: { version: out.version, warnings: warningsFor(v.room, body.units) } };
    },
    { maxBodyBytes: config.limits.maxLayoutBytes },
  );

  const listVersions = h("GET /rooms/{id}/versions", async (req) => {
    const user = req.user();
    const versions = await repo.listVersions({ userId: user.userId, roomId: req.param("id") });
    if (!versions) throw notFound();
    return { body: { versions } };
  });

  const getVersion = h("GET /rooms/{id}/versions/{version}", async (req) => {
    const user = req.user();
    const n = Number(req.param("version"));
    if (!Number.isInteger(n) || n < 1) throw notFound("version");
    const v = await repo.getVersion({ userId: user.userId, roomId: req.param("id"), version: n });
    if (!v) throw notFound("version");
    return { body: v };
  });

  const undo = h("POST /rooms/{id}/undo", async (req) => {
    const user = req.user();
    const roomId = req.param("id");
    const { baseVersion } = req.body(UndoBody);
    const out = await repo.undo({ userId: user.userId, roomId, baseVersion });
    if (out.kind === "not_found") throw notFound();
    if (out.kind === "nothing_to_undo") throw new AppError(409, "nothing_to_undo", "There's nothing to undo.");
    if (out.kind === "stale") throw stale(out.current);
    await storeThumbnail(deps, roomId, out.version, out.layout);
    return { body: { version: out.version, layout: out.layout, warnings: warningsFor(out.layout) } };
  });

  const fit = h("POST /rooms/{id}/fit", async (req) => {
    const user = req.user();
    const body = req.body(FitBody);
    // findSpots is CPU-heavy: bound it per user like chat and product.
    const rl = await repo.hitRateLimit({ userId: user.userId, bucket: "fit", limit: config.limits.fitPerWindow, windowSeconds: config.limits.rateWindowSeconds });
    if (!rl.allowed) {
      throw new AppError(429, "rate_limited", "You're checking fits quickly. Wait a moment and try again.", true, { retryAfterSeconds: rl.retryAfterSeconds });
    }
    const detail = await repo.getRoom({ userId: user.userId, roomId: req.param("id") });
    if (!detail) throw notFound();
    if (!detail.layout) throw new AppError(409, "no_layout", "This room has no floor plan yet.");
    const result = findSpots(
      detail.layout,
      { width: body.width, depth: body.depth, height: body.height },
      { units: body.units, excludeItemIds: body.excludeItemIds, ignoreItems: body.ignoreItems, entryId: body.entryId },
    );
    return { body: { version: detail.version, ...result } };
  });

  const shareOn = h("POST /rooms/{id}/share", async (req) => {
    const user = req.user();
    const out = await repo.setShare({ userId: user.userId, roomId: req.param("id"), enabled: true, code: randomBytes(SHARE_CODE_BYTES).toString("base64url") });
    if (!out) throw notFound();
    return { body: { shareEnabled: true, shareCode: out.shareCode, shareUrl: `${config.webOrigin}/s/${out.shareCode}` } };
  });

  const shareOff = h("DELETE /rooms/{id}/share", async (req) => {
    const user = req.user();
    const out = await repo.setShare({ userId: user.userId, roomId: req.param("id"), enabled: false, code: null });
    if (!out) throw notFound();
    return { body: { shareEnabled: false, shareCode: null, shareUrl: null } };
  });

  const shared = h(
    "GET /shared/{code}",
    async (req) => {
      const code = req.param("code");
      const out = SHARE_CODE.test(code) ? await repo.getShared({ code }) : null;
      if (!out) throw new AppError(404, "not_found", "This share link is off or doesn't exist.");
      // Geometry only: notes, review reasons, size provenance and rules stay private to the owner. Dismissed
      // warnings are shared (ids and hashes of positions only) so the viewer sees the same checks as the owner.
      const { scale, walls, doors, windows, items, dismissed = [] } = out.layout;
      const shownItems = items.map(({ id, type, name, center, angle, size }) => ({ id, type, name, center, angle, size }));
      const shownDismissed = dismissed.map(({ key, fingerprint }) => ({ key, fingerprint }));
      return { body: { name: out.name, room: { scale, walls, doors, windows, items: shownItems, dismissed: shownDismissed } } };
    },
    { public: true },
  );

  const chatHistory = h("GET /rooms/{id}/chat", async (req) => {
    const user = req.user();
    const messages = await repo.listChat({ userId: user.userId, roomId: req.param("id"), limit: 50 });
    if (!messages) throw notFound();
    return { body: { messages } };
  });

  const me = h("GET /me", async (req) => {
    const user = req.user();
    const row = await repo.upsertUser({ userId: user.userId, email: user.email, isAdmin: user.isAdmin });
    return {
      body: {
        id: row.id,
        email: row.email,
        isAdmin: user.isAdmin,
        units: row.units,
        limits: { dailyScans: user.isAdmin ? config.limits.adminDailyScans : config.limits.userDailyScans, items: config.limits.maxItems },
      },
    };
  });

  const setUnits = h("PUT /me/units", async (req) => {
    const user = req.user();
    const { units } = req.body(UnitsBody);
    await repo.upsertUser({ userId: user.userId, email: user.email, isAdmin: user.isAdmin });
    const row = await repo.setUnits({ userId: user.userId, units });
    return { body: { units: row?.units ?? units } };
  });

  const fallback = h("rooms (no route)", async () => {
    throw new AppError(404, "not_found", "No such route.");
  }, { public: true });

  return pathRouter(
    deps,
    {
      "GET /rooms": listRooms,
      "GET /rooms/{id}": getRoom,
      "DELETE /rooms/{id}": deleteRoom,
      "PUT /rooms/{id}/layout": saveLayout,
      "GET /rooms/{id}/versions": listVersions,
      "GET /rooms/{id}/versions/{version}": getVersion,
      "POST /rooms/{id}/undo": undo,
      "POST /rooms/{id}/fit": fit,
      "POST /rooms/{id}/share": shareOn,
      "DELETE /rooms/{id}/share": shareOff,
      "GET /shared/{code}": shared,
      "GET /rooms/{id}/chat": chatHistory,
      "GET /me": me,
      "PUT /me/units": setUnits,
    },
    fallback,
  );
}
