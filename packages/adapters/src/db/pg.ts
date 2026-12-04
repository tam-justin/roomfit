import pg from "pg";
import { DB_SECRET_UNAVAILABLE_CODE, INVALID_PASSWORD_CODE, markDbPasswordStale, pgConfigFrom, prepareDbPassword, type PgConfigOptions } from "./connection.js";
import { roomStatus, type Room } from "@roomfit/schema";
import { DbUnavailableError } from "../errors.js";
import type { FailureSwitches } from "../failures.js";
import type {
  AttemptRow,
  ChatMessageRow,
  ProductLookupRow,
  QuotaLimits,
  Repository,
  ReservationRow,
  RoomDetail,
  RoomRow,
  UserRow,
  VersionRow,
} from "./types.js";
import { REPOSITORY_OPS } from "./types.js";

/**
 * Local (and inside-VPC on AWS) repository: a `pg` Pool, one connection per process by default.
 * Each operation is one statement or one transaction (`tx`).
 */

type Q = pg.PoolClient | pg.Pool;
type R = Record<string, unknown>;

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  // The database password couldn't be read from Secrets Manager in time (db/connection.ts).
  DB_SECRET_UNAVAILABLE_CODE,
]);
/** Deadlock / serialization failure: the transaction was rolled back and is safe to retry. */
const CONFLICT_CODES = new Set(["40P01", "40001"]);

export function isConnectionError(e: unknown): boolean {
  const err = e as { code?: string; message?: string };
  if (err?.code && UNAVAILABLE_CODES.has(err.code)) return true;
  const msg = err?.message ?? "";
  return /Connection terminated|connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error|the database system is (starting|shutting) up|Query read timeout/i.test(msg);
}

const toRoom = (r: R): RoomRow => ({
  id: String(r.id),
  userId: String(r.user_id),
  name: String(r.name),
  status: r.status as RoomRow["status"],
  shareEnabled: Boolean(r.share_enabled),
  shareCode: (r.share_code as string | null) ?? null,
  thumbnailKey: (r.thumbnail_key as string | null) ?? null,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toUser = (r: R): UserRow => ({
  id: String(r.id),
  email: String(r.email),
  isAdmin: Boolean(r.is_admin),
  units: r.units as UserRow["units"],
  createdAt: iso(r.created_at),
});

const toReservation = (r: R): ReservationRow => ({
  id: String(r.id),
  roomId: String(r.room_id),
  userId: String(r.user_id),
  idempotencyKey: String(r.idempotency_key),
  requestHash: String(r.request_hash),
  videoKey: String(r.video_key),
  contentType: String(r.content_type),
  state: r.state as ReservationRow["state"],
  expiresAt: iso(r.expires_at),
  formExpiresAt: iso(r.form_expires_at),
  createdAt: iso(r.created_at),
});

const toAttempt = (r: R): AttemptRow => ({
  id: String(r.id),
  scanId: String(r.scan_id),
  roomId: String(r.room_id),
  userId: String(r.user_id),
  idempotencyKey: String(r.idempotency_key),
  state: r.state as AttemptRow["state"],
  mode: r.mode as AttemptRow["mode"],
  paid: Boolean(r.paid),
  step: String(r.step),
  resultKey: (r.result_key as string | null) ?? null,
  workerJobId: (r.worker_job_id as string | null) ?? null,
  workflowRef: (r.workflow_ref as string | null) ?? null,
  error: (r.error as AttemptRow["error"]) ?? null,
  reviewSkipped: Boolean(r.review_skipped),
  costUsd: r.cost_usd === null || r.cost_usd === undefined ? null : Number(r.cost_usd),
  videoKey: (r.video_key as string | null) ?? null,
  isCurrent: r.current_attempt_id === r.id,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toLookup = (r: R): ProductLookupRow => ({
  id: String(r.id),
  userId: String(r.user_id),
  roomId: String(r.room_id),
  inputKind: r.input_kind as ProductLookupRow["inputKind"],
  input: String(r.input),
  state: r.state as ProductLookupRow["state"],
  step: (r.step as ProductLookupRow["step"]) ?? null,
  result: r.result ?? null,
  chatMessageId: r.chat_message_id === null || r.chat_message_id === undefined ? null : Number(r.chat_message_id),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const ATTEMPT_SELECT = `
  SELECT a.*, s.room_id, s.current_attempt_id, r.user_id, u.video_key
  FROM scan_attempts a JOIN scans s ON s.id = a.scan_id JOIN rooms r ON r.id = s.room_id
  LEFT JOIN upload_reservations u ON u.room_id = s.room_id AND u.state = 'consumed'`;

const UTC_DAY = `(now() AT TIME ZONE 'utc')::date`;

async function latestVersion(q: Q, roomId: string): Promise<{ version: number; layout: Room; source: string; restoredFrom: number | null } | null> {
  const { rows } = await q.query(
    `SELECT version, layout_json, source, restored_from FROM layout_versions WHERE room_id = $1 ORDER BY version DESC LIMIT 1`,
    [roomId],
  );
  const r = rows[0];
  return r ? { version: r.version, layout: r.layout_json as Room, source: r.source, restoredFrom: r.restored_from } : null;
}

async function insertVersion(q: Q, roomId: string, version: number, layout: Room, source: string, restoredFrom: number | null = null) {
  await q.query(`INSERT INTO layout_versions (room_id, version, layout_json, source, restored_from) VALUES ($1, $2, $3, $4, $5)`, [
    roomId,
    version,
    JSON.stringify(layout),
    source,
    restoredFrom,
  ]);
}

/**
 * After a layout write: ready/needs_review follow the layout (open review reasons or unconfirmed sizes).
 * The thumbnail key is not touched here: `setThumbnail` commits it once the picture is in storage.
 */
async function touchRoomAfterLayout(q: Q, roomId: string, layout: Room) {
  await q.query(
    `UPDATE rooms SET updated_at = now(),
       status = CASE WHEN status IN ('ready', 'needs_review') THEN $2 ELSE status END
     WHERE id = $1`,
    [roomId, roomStatus(layout)],
  );
}

/**
 * Locks the room that owns an attempt (rooms row first, like deleteRoom) and returns its id, or null when the
 * attempt or its room is gone. Callers lock the scan/attempt rows only after this.
 */
async function lockAttemptRoom(q: Q, attemptId: string): Promise<string | null> {
  const { rows } = await q.query(
    `SELECT r.id FROM rooms r WHERE r.id = (SELECT s.room_id FROM scan_attempts a JOIN scans s ON s.id = a.scan_id WHERE a.id = $1) FOR UPDATE OF r`,
    [attemptId],
  );
  return rows[0] ? String(rows[0].id) : null;
}

/** Atomic per-user and global daily quota reservation. Returns null on success, or which cap was hit. */
async function reserveQuota(q: Q, userId: string, limits: QuotaLimits): Promise<"quota_user" | "quota_global" | null> {
  const u = await q.query(
    `INSERT INTO scan_quota (user_id, day, count) VALUES ($1, ${UTC_DAY}, 1)
     ON CONFLICT (user_id, day) DO UPDATE SET count = scan_quota.count + 1 WHERE scan_quota.count < $2
     RETURNING count`,
    [userId, limits.user],
  );
  if (!u.rowCount || u.rows[0].count > limits.user) return "quota_user";
  const g = await q.query(
    `INSERT INTO global_scan_quota (day, count) VALUES (${UTC_DAY}, 1)
     ON CONFLICT (day) DO UPDATE SET count = global_scan_quota.count + 1 WHERE global_scan_quota.count < $1
     RETURNING count`,
    [limits.global],
  );
  if (!g.rowCount || g.rows[0].count > limits.global) return "quota_global";
  return null;
}

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super("rollback");
  }
}

export interface PgRepositoryOptions {
  connectionString: string;
  max?: number;
  failures?: FailureSwitches;
  connectionTimeoutMillis?: number;
  statementTimeoutMillis?: number;
  /** Tests: options for `pgConfigFrom` (secret fetcher, signer, logger). */
  pgConfig?: PgConfigOptions;
}

export function createPgRepository(opts: PgRepositoryOptions): Repository {
  const pgConfig = pgConfigFrom(opts.connectionString, opts.pgConfig);
  const pool = new pg.Pool({
    ...pgConfig,
    max: opts.max ?? 1,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 5000,
    statement_timeout: opts.statementTimeoutMillis ?? 15000,
    idleTimeoutMillis: 60_000,
    // Lambda freezes between requests and VPC networking drops idle TCP connections (~350 s): keepalive, and a
    // client-side cap so a query on a dead pooled connection fails (DbUnavailableError) instead of hanging.
    keepAlive: true,
    query_timeout: (opts.statementTimeoutMillis ?? 15000) + 5000,
  });
  // An idle client losing its connection must not crash the process; the next query reconnects.
  pool.on("error", () => {});

  /** One transaction. Returning `rollback(value)` from fn aborts the transaction and returns value. */
  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      if (e instanceof Rollback) return e.value as T;
      throw e;
    } finally {
      c.release();
    }
  }
  const rollback = (value: unknown): never => {
    throw new Rollback(value);
  };

  const repo: Repository = {
    async ping() {
      await pool.query("SELECT 1");
      return true;
    },

    async upsertUser({ userId, email, isAdmin }) {
      const { rows } = await pool.query(
        `INSERT INTO users (id, email, is_admin) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, is_admin = EXCLUDED.is_admin
         RETURNING *`,
        [userId, email, isAdmin],
      );
      return toUser(rows[0]);
    },

    async getUser({ userId }) {
      const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [userId]);
      return rows[0] ? toUser(rows[0]) : null;
    },

    async setUnits({ userId, units }) {
      const { rows } = await pool.query(`UPDATE users SET units = $2 WHERE id = $1 RETURNING *`, [userId, units]);
      return rows[0] ? toUser(rows[0]) : null;
    },

    createReservation: (a) =>
      tx(async (c) => {
        // Lock the user row: serialises this user's room creation so concurrent requests with the
        // same idempotency key can't both insert.
        const u = await c.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [a.userId]);
        if (!u.rowCount) throw new Error("createReservation: user row missing (upsertUser first)");
        const ex = await c.query(`SELECT * FROM upload_reservations WHERE user_id = $1 AND idempotency_key = $2`, [a.userId, a.idempotencyKey]);
        if (ex.rows[0]) {
          const room = await c.query(`SELECT * FROM rooms WHERE id = $1`, [ex.rows[0].room_id]);
          return { kind: "existing" as const, reservation: toReservation(ex.rows[0]), room: room.rows[0] ? toRoom(room.rows[0]) : null };
        }
        const room = await c.query(`INSERT INTO rooms (id, user_id, name, status) VALUES ($1, $2, $3, 'uploading') RETURNING *`, [a.roomId, a.userId, a.name]);
        const res = await c.query(
          `INSERT INTO upload_reservations
             (id, room_id, user_id, idempotency_key, request_hash, video_key, content_type, state, form_expires_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', now() + make_interval(secs => $8), now() + make_interval(secs => $8 + $9))
           RETURNING *`,
          [a.reservationId, a.roomId, a.userId, a.idempotencyKey, a.requestHash, a.videoKey, a.contentType, a.formSeconds, a.graceSeconds],
        );
        return { kind: "created" as const, reservation: toReservation(res.rows[0]), room: toRoom(room.rows[0]) };
      }),

    async getReservationByKey({ userId, idempotencyKey }) {
      const { rows } = await pool.query(`SELECT * FROM upload_reservations WHERE user_id = $1 AND idempotency_key = $2`, [userId, idempotencyKey]);
      return rows[0] ? toReservation(rows[0]) : null;
    },

    async refreshReservationForm({ userId, reservationId, formSeconds, graceSeconds }) {
      const { rows } = await pool.query(
        `UPDATE upload_reservations
           SET form_expires_at = now() + make_interval(secs => $3),
               expires_at = GREATEST(expires_at, now() + make_interval(secs => $3 + $4))
         WHERE id = $1 AND user_id = $2 AND state = 'open' AND expires_at > now()
         RETURNING *`,
        [reservationId, userId, formSeconds, graceSeconds],
      );
      return rows[0] ? toReservation(rows[0]) : null;
    },

    async getReservationForRoom({ userId, roomId }) {
      const { rows } = await pool.query(
        `SELECT * FROM upload_reservations WHERE room_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [roomId, userId],
      );
      return rows[0] ? toReservation(rows[0]) : null;
    },

    expireReservations: ({ limit = 100 }) =>
      tx(async (c) => {
        const { rows } = await c.query(
          `SELECT u.id, u.room_id FROM upload_reservations u JOIN rooms r ON r.id = u.room_id
           WHERE r.status = 'uploading'
             AND ((u.state = 'open' AND u.expires_at < now()) OR u.state = 'expired')
           ORDER BY (u.state = 'expired'), u.expires_at LIMIT $1 FOR UPDATE OF u, r SKIP LOCKED`,
          [limit],
        );
        // Newly due rows first, so rooms whose storage delete keeps failing can't crowd them out of the batch.
        // Marked, not deleted: the room goes only after its storage folder is gone (`deleteExpiredRooms`), so a failed
        // storage delete leaves the row for the next sweep to retry. An `expired` reservation can't be scanned.
        if (rows.length) await c.query(`UPDATE upload_reservations SET state = 'expired' WHERE id = ANY($1::uuid[]) AND state = 'open'`, [rows.map((r) => r.id)]);
        await c.query(`DELETE FROM rate_counters WHERE window_start < now() - interval '1 day'`);
        return rows.map((r) => ({ roomId: String(r.room_id), reservationId: String(r.id) }));
      }),

    async deleteExpiredRooms({ roomIds }) {
      if (!roomIds.length) return 0;
      // Only rooms still `uploading` with an `expired` reservation: never a room that was scanned meanwhile.
      const { rowCount } = await pool.query(
        `DELETE FROM rooms r WHERE r.id = ANY($1::uuid[]) AND r.status = 'uploading'
           AND EXISTS (SELECT 1 FROM upload_reservations u WHERE u.room_id = r.id AND u.state = 'expired')`,
        [roomIds],
      );
      return rowCount ?? 0;
    },

    async findAttemptByKey({ userId, roomId, idempotencyKey }) {
      const { rows } = await pool.query(`${ATTEMPT_SELECT} WHERE s.room_id = $1 AND r.user_id = $2 AND a.idempotency_key = $3`, [roomId, userId, idempotencyKey]);
      return rows[0] ? toAttempt(rows[0]) : null;
    },

    consumeReservationAndStartAttempt: (a) =>
      tx(async (c) => {
        // Lock order everywhere: rooms row first (deleteRoom locks it, then cascades to the reservation).
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const res = await c.query(`SELECT * FROM upload_reservations WHERE id = $1 AND user_id = $2 AND room_id = $3 FOR UPDATE`, [a.reservationId, a.userId, a.roomId]);
        const r = res.rows[0];
        if (!r) return { kind: "not_found" as const };
        const byKey = await c.query(`${ATTEMPT_SELECT} WHERE s.room_id = $1 AND a.idempotency_key = $2`, [a.roomId, a.idempotencyKey]);
        if (byKey.rows[0]) return { kind: "existing" as const, attempt: toAttempt(byKey.rows[0]) };
        if (r.state === "consumed") {
          const active = await c.query(`${ATTEMPT_SELECT} WHERE s.room_id = $1 AND a.state IN ('queued', 'running', 'saving')`, [a.roomId]);
          if (active.rows[0]) return { kind: "active_exists" as const, attempt: toAttempt(active.rows[0]) };
          return { kind: "not_open" as const };
        }
        // Marked by the sweeper between startScan's read and this transaction: "expired" (410), not "already used".
        if (r.state === "expired") return { kind: "expired" as const };
        if (r.state !== "open") return { kind: "not_open" as const };
        if (new Date(r.expires_at).getTime() < Date.now()) return { kind: "expired" as const };
        const quota = await reserveQuota(c, a.userId, a.quota);
        if (quota) return rollback({ kind: quota });
        await c.query(`INSERT INTO scans (id, room_id) VALUES ($1, $2)`, [a.scanId, a.roomId]);
        await c.query(
          `INSERT INTO scan_attempts (id, scan_id, idempotency_key, paid, state, mode, step, result_key)
           VALUES ($1, $2, $3, true, 'queued', 'rerun', 'frames', $4)`,
          [a.attemptId, a.scanId, a.idempotencyKey, a.resultKey],
        );
        await c.query(`UPDATE scans SET current_attempt_id = $1 WHERE id = $2`, [a.attemptId, a.scanId]);
        await c.query(`UPDATE upload_reservations SET state = 'consumed' WHERE id = $1`, [a.reservationId]);
        await c.query(`UPDATE rooms SET status = 'scanning', updated_at = now() WHERE id = $1`, [a.roomId]);
        const out = await c.query(`${ATTEMPT_SELECT} WHERE a.id = $1`, [a.attemptId]);
        return { kind: "started" as const, attempt: toAttempt(out.rows[0]) };
      }),

    startRetryAttempt: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const scan = await c.query(`SELECT * FROM scans WHERE room_id = $1 FOR UPDATE`, [a.roomId]);
        const s = scan.rows[0];
        if (!s) return { kind: "no_scan" as const };
        const byKey = await c.query(`${ATTEMPT_SELECT} WHERE a.scan_id = $1 AND a.idempotency_key = $2`, [s.id, a.idempotencyKey]);
        if (byKey.rows[0]) return { kind: "existing" as const, attempt: toAttempt(byKey.rows[0]) };
        const active = await c.query(`${ATTEMPT_SELECT} WHERE a.scan_id = $1 AND a.state IN ('queued', 'running', 'saving')`, [s.id]);
        if (active.rows[0]) return { kind: "active_exists" as const, attempt: toAttempt(active.rows[0]) };
        const cur = s.current_attempt_id ? await c.query(`SELECT state FROM scan_attempts WHERE id = $1`, [s.current_attempt_id]) : null;
        if (cur?.rows[0] && cur.rows[0].state !== "failed" && cur.rows[0].state !== "cancelled") return { kind: "not_failed" as const };
        const paid = a.mode === "rerun";
        if (paid) {
          const quota = await reserveQuota(c, a.userId, a.quota);
          if (quota) return rollback({ kind: quota });
        }
        await c.query(
          `INSERT INTO scan_attempts (id, scan_id, idempotency_key, paid, state, mode, step, result_key)
           VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7)`,
          [a.attemptId, s.id, a.idempotencyKey, paid, a.mode, paid ? "frames" : "cleanup", a.resultKey],
        );
        await c.query(`UPDATE scans SET current_attempt_id = $1 WHERE id = $2`, [a.attemptId, s.id]);
        await c.query(`UPDATE rooms SET status = 'scanning', updated_at = now() WHERE id = $1 AND status = 'failed'`, [a.roomId]);
        const out = await c.query(`${ATTEMPT_SELECT} WHERE a.id = $1`, [a.attemptId]);
        return { kind: "started" as const, attempt: toAttempt(out.rows[0]) };
      }),

    async getAttempt({ attemptId }) {
      const { rows } = await pool.query(`${ATTEMPT_SELECT} WHERE a.id = $1`, [attemptId]);
      return rows[0] ? toAttempt(rows[0]) : null;
    },

    async recordAttemptProgress(a) {
      const { rowCount } = await pool.query(
        `UPDATE scan_attempts SET
           state = COALESCE($2, state), step = COALESCE($3, step), worker_job_id = COALESCE($4, worker_job_id),
           workflow_ref = COALESCE($5, workflow_ref), cost_usd = COALESCE($6, cost_usd),
           review_skipped = COALESCE($7, review_skipped), updated_at = now()
         WHERE id = $1 AND state IN ('queued', 'running', 'saving')`,
        [a.attemptId, a.state ?? null, a.step ?? null, a.workerJobId ?? null, a.workflowRef ?? null, a.costUsd ?? null, a.reviewSkipped ?? null],
      );
      return (rowCount ?? 0) > 0;
    },

    saveScanResult: (a) =>
      tx(async (c) => {
        // Lock order everywhere: rooms row first, then scans/attempts (deleteRoom locks the room, then cascades).
        const roomId = await lockAttemptRoom(c, a.attemptId);
        if (!roomId) return { kind: "stale" as const }; // room deleted (cascade) or unknown attempt
        const { rows } = await c.query(
          `SELECT a.id, a.state, s.id AS scan_id, s.room_id, s.current_attempt_id
           FROM scan_attempts a JOIN scans s ON s.id = a.scan_id WHERE a.id = $1 FOR UPDATE OF a, s`,
          [a.attemptId],
        );
        const row = rows[0];
        if (!row) return { kind: "stale" as const };
        if (row.state === "succeeded") {
          // The version this scan wrote (later user edits may sit on top of it).
          const v = await c.query(`SELECT max(version) AS v FROM layout_versions WHERE room_id = $1 AND source = 'scan'`, [roomId]);
          return { kind: "already" as const, version: Number(v.rows[0]?.v ?? 0), roomId };
        }
        if (row.current_attempt_id !== row.id || row.state === "failed" || row.state === "cancelled") {
          if (row.state !== "failed" && row.state !== "cancelled") {
            await c.query(`UPDATE scan_attempts SET state = 'cancelled', updated_at = now() WHERE id = $1`, [a.attemptId]);
          }
          return { kind: "stale" as const };
        }
        const cur = await latestVersion(c, roomId);
        const version = (cur?.version ?? 0) + 1;
        await insertVersion(c, roomId, version, a.layout, "scan");
        await c.query(`UPDATE rooms SET status = $2, updated_at = now() WHERE id = $1`, [roomId, a.status]);
        await c.query(`UPDATE scans SET raw_result_key = $2 WHERE id = $1`, [row.scan_id, a.resultKey]);
        await c.query(
          `UPDATE scan_attempts SET state = 'succeeded', step = 'done', error = NULL, review_skipped = $2, result_key = $3, updated_at = now() WHERE id = $1`,
          [a.attemptId, a.reviewSkipped, a.resultKey],
        );
        return { kind: "saved" as const, version, roomId };
      }),

    failAttempt: ({ attemptId, error, refund }) =>
      tx(async (c) => {
        if (!(await lockAttemptRoom(c, attemptId))) return { kind: "gone" as const };
        const { rows } = await c.query(`${ATTEMPT_SELECT} WHERE a.id = $1 FOR UPDATE OF a`, [attemptId]);
        const row = rows[0];
        if (!row) return { kind: "gone" as const };
        const at = toAttempt(row);
        if (at.state === "failed" || at.state === "succeeded" || at.state === "cancelled") return { kind: "already" as const };
        await c.query(`UPDATE scan_attempts SET state = 'failed', error = $2, updated_at = now() WHERE id = $1`, [attemptId, JSON.stringify(error)]);
        if (at.isCurrent) {
          // A room that already has a layout keeps showing it; only a room with nothing to show becomes failed.
          await c.query(
            `UPDATE rooms SET status = CASE WHEN EXISTS (SELECT 1 FROM layout_versions WHERE room_id = $1) THEN status ELSE 'failed' END,
               updated_at = now() WHERE id = $1`,
            [at.roomId],
          );
        }
        let refunded = false;
        // Never reached the worker (no job id recorded): nothing was spent, so the scan doesn't count.
        if ((refund || !at.workerJobId) && at.paid) {
          await c.query(`UPDATE scan_quota SET count = count - 1 WHERE user_id = $1 AND day = ($2::timestamptz AT TIME ZONE 'utc')::date AND count > 0`, [at.userId, at.createdAt]);
          await c.query(`UPDATE global_scan_quota SET count = count - 1 WHERE day = ($1::timestamptz AT TIME ZONE 'utc')::date AND count > 0`, [at.createdAt]);
          refunded = true;
        }
        return { kind: "failed" as const, roomId: at.roomId, userId: at.userId, refunded, current: at.isCurrent };
      }),

    async listActiveAttempts({ limit = 100, after }) {
      const { rows } = await pool.query(
        // Cursor at millisecond precision (what the ISO createdAt carries), so a page's last row isn't repeated.
        `${ATTEMPT_SELECT} WHERE a.state IN ('queued', 'running', 'saving')
           AND ($2::timestamptz IS NULL OR (date_trunc('milliseconds', a.created_at), a.id) > ($2::timestamptz, $3::uuid))
         ORDER BY date_trunc('milliseconds', a.created_at), a.id LIMIT $1`,
        [limit, after?.createdAt ?? null, after?.id ?? null],
      );
      return rows.map(toAttempt);
    },

    createImportedScan: (a) =>
      tx(async (c) => {
        const u = await c.query(`SELECT id FROM users WHERE id = $1`, [a.userId]);
        if (!u.rowCount) throw new Error("createImportedScan: user row missing (upsertUser first)");
        await c.query(`INSERT INTO rooms (id, user_id, name, status) VALUES ($1, $2, $3, 'scanning')`, [a.roomId, a.userId, a.name]);
        await c.query(`INSERT INTO scans (id, room_id) VALUES ($1, $2)`, [a.scanId, a.roomId]);
        await c.query(
          `INSERT INTO scan_attempts (id, scan_id, idempotency_key, paid, state, mode, step, result_key, workflow_ref)
           VALUES ($1, $2, $3, false, 'saving', 'save_only', 'cleanup', $4, 'import-scan')`,
          [a.attemptId, a.scanId, `import-${a.attemptId}`, a.resultKey],
        );
        await c.query(`UPDATE scans SET current_attempt_id = $1 WHERE id = $2`, [a.attemptId, a.scanId]);
        return { kind: "created" as const };
      }),

    async listRooms({ userId }) {
      const { rows } = await pool.query(
        `SELECT r.*, (SELECT max(version) FROM layout_versions v WHERE v.room_id = r.id) AS version
         FROM rooms r WHERE r.user_id = $1 ORDER BY r.created_at DESC`,
        [userId],
      );
      return rows.map((r) => ({ ...toRoom(r), version: r.version ?? null }));
    },

    async getRoom({ userId, roomId }): Promise<RoomDetail | null> {
      const { rows } = await pool.query(`SELECT * FROM rooms WHERE id = $1 AND user_id = $2`, [roomId, userId]);
      if (!rows[0]) return null;
      const room = toRoom(rows[0]);
      const v = await latestVersion(pool, roomId);
      const s = await pool.query(`SELECT * FROM scans WHERE room_id = $1`, [roomId]);
      let scan: RoomDetail["scan"] = null;
      if (s.rows[0]) {
        const sr = s.rows[0];
        const at = sr.current_attempt_id ? await pool.query(`${ATTEMPT_SELECT} WHERE a.id = $1`, [sr.current_attempt_id]) : null;
        scan = { id: String(sr.id), rawResultKey: sr.raw_result_key ?? null, attempt: at?.rows[0] ? toAttempt(at.rows[0]) : null };
      }
      const res = await pool.query(`SELECT * FROM upload_reservations WHERE room_id = $1 ORDER BY created_at DESC LIMIT 1`, [roomId]);
      return { room, version: v?.version ?? null, layout: v?.layout ?? null, scan, reservation: res.rows[0] ? toReservation(res.rows[0]) : null };
    },

    deleteRoom: ({ userId, roomId }) =>
      tx(async (c) => {
        const { rows } = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [roomId, userId]);
        if (!rows[0]) return { deleted: false, attemptIds: [] };
        // Only attempts that may still have a live worker job need cancelling.
        const at = await c.query(
          `SELECT a.id FROM scan_attempts a JOIN scans s ON s.id = a.scan_id
            WHERE s.room_id = $1 AND a.state IN ('queued', 'running', 'saving')`,
          [roomId],
        );
        // Cascade removes scans, attempts, versions, reservations and chat; a running workflow then finds its
        // attempt gone and cannot publish.
        await c.query(`DELETE FROM rooms WHERE id = $1`, [roomId]);
        return { deleted: true, attemptIds: at.rows.map((r) => String(r.id)) };
      }),

    saveLayoutVersion: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const cur = await latestVersion(c, a.roomId);
        if (!cur) return { kind: "no_layout" as const };
        if (cur.version !== a.baseVersion) return { kind: "stale" as const, current: { version: cur.version, layout: cur.layout } };
        const version = cur.version + 1;
        await insertVersion(c, a.roomId, version, a.layout, a.source);
        await touchRoomAfterLayout(c, a.roomId, a.layout);
        return { kind: "saved" as const, version };
      }),

    undo: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const cur = await latestVersion(c, a.roomId);
        if (!cur) return { kind: "nothing_to_undo" as const };
        if (cur.version !== a.baseVersion) return { kind: "stale" as const, current: { version: cur.version, layout: cur.layout } };
        const target = cur.source === "undo" && cur.restoredFrom !== null ? cur.restoredFrom - 1 : cur.version - 1;
        if (target < 1) return { kind: "nothing_to_undo" as const };
        const t = await c.query(`SELECT layout_json FROM layout_versions WHERE room_id = $1 AND version = $2`, [a.roomId, target]);
        if (!t.rows[0]) return { kind: "nothing_to_undo" as const };
        const layout = t.rows[0].layout_json as Room;
        const version = cur.version + 1;
        await insertVersion(c, a.roomId, version, layout, "undo", target);
        await touchRoomAfterLayout(c, a.roomId, layout);
        return { kind: "saved" as const, version, layout };
      }),

    async listVersions({ userId, roomId, limit = 100 }) {
      const room = await pool.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2`, [roomId, userId]);
      if (!room.rowCount) return null;
      const { rows } = await pool.query(
        `SELECT version, source, restored_from, created_at FROM layout_versions WHERE room_id = $1 ORDER BY version DESC LIMIT $2`,
        [roomId, limit],
      );
      return rows.map((r): VersionRow => ({ version: r.version, source: r.source, restoredFrom: r.restored_from, createdAt: iso(r.created_at) }));
    },

    async getVersion({ userId, roomId, version }) {
      const { rows } = await pool.query(
        `SELECT v.version, v.source, v.restored_from, v.created_at, v.layout_json FROM layout_versions v JOIN rooms r ON r.id = v.room_id
         WHERE v.room_id = $1 AND r.user_id = $2 AND v.version = $3`,
        [roomId, userId, version],
      );
      const r = rows[0];
      return r ? { version: r.version, source: r.source, restoredFrom: r.restored_from, createdAt: iso(r.created_at), layout: r.layout_json as Room } : null;
    },

    async getRoomForChat({ userId, roomId, historyLimit, beforeId }) {
      const { rows } = await pool.query(
        `SELECT r.*, u.units FROM rooms r JOIN users u ON u.id = r.user_id WHERE r.id = $1 AND r.user_id = $2`,
        [roomId, userId],
      );
      if (!rows[0]) return null;
      const v = await latestVersion(pool, roomId);
      const h = await pool.query(
        `SELECT role, text FROM chat_messages
          WHERE room_id = $1 AND result IS DISTINCT FROM 'running' AND ($3::bigint IS NULL OR id < $3)
            AND (result IS NULL OR result NOT IN ('error', 'lookup'))
            AND NOT EXISTS (SELECT 1 FROM chat_messages a WHERE a.reply_to = chat_messages.id AND a.result IN ('running', 'error', 'lookup'))
          ORDER BY id DESC LIMIT $2`,
        [roomId, historyLimit, beforeId ?? null],
      );
      return {
        room: toRoom(rows[0]),
        version: v?.version ?? null,
        layout: v?.layout ?? null,
        units: rows[0].units,
        history: h.rows.reverse().map((m) => ({ role: m.role, text: m.text })),
      };
    },

    saveChatTurn: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        let appliedVersion: number | null = null;
        if (a.appliedLayout) {
          const cur = await latestVersion(c, a.roomId);
          if (!cur || cur.version !== a.baseVersion) {
            return cur ? { kind: "stale" as const, current: { version: cur.version, layout: cur.layout } } : { kind: "not_found" as const };
          }
          appliedVersion = cur.version + 1;
          await insertVersion(c, a.roomId, appliedVersion, a.appliedLayout, "chat");
          await touchRoomAfterLayout(c, a.roomId, a.appliedLayout);
        }
        await c.query(`INSERT INTO chat_messages (room_id, role, text, base_version) VALUES ($1, 'user', $2, $3)`, [a.roomId, a.userText, a.baseVersion]);
        const m = await c.query(
          `INSERT INTO chat_messages (room_id, role, text, command_json, result, provider, base_version, applied_version, proposed_layout)
           VALUES ($1, 'assistant', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [
            a.roomId,
            a.reply,
            a.command === undefined ? null : JSON.stringify(a.command),
            a.result,
            a.provider,
            a.baseVersion,
            appliedVersion,
            a.proposedLayout ? JSON.stringify(a.proposedLayout) : null,
          ],
        );
        return { kind: "saved" as const, messageId: Number(m.rows[0].id), appliedVersion };
      }),

    confirmChatPreview: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const m = await c.query(`SELECT * FROM chat_messages WHERE id = $1 AND room_id = $2 AND result = 'preview' FOR UPDATE`, [a.messageId, a.roomId]);
        const msg = m.rows[0];
        if (!msg || !msg.proposed_layout) return { kind: "not_found" as const };
        if (msg.confirmed) return { kind: "already_confirmed" as const };
        const cur = await latestVersion(c, a.roomId);
        if (!cur) return { kind: "not_found" as const };
        if (cur.version !== msg.base_version) return { kind: "stale" as const, current: { version: cur.version, layout: cur.layout } };
        const version = cur.version + 1;
        const layout = msg.proposed_layout as Room;
        await insertVersion(c, a.roomId, version, layout, "chat");
        await touchRoomAfterLayout(c, a.roomId, layout);
        await c.query(`UPDATE chat_messages SET confirmed = true, applied_version = $2 WHERE id = $1`, [a.messageId, version]);
        return { kind: "applied" as const, version, layout };
      }),

    async setThumbnail({ roomId, version, key }) {
      // Only moves forward: a late write for an older version never replaces a newer picture.
      const { rowCount } = await pool.query(
        `UPDATE rooms SET thumbnail_key = $3
         WHERE id = $1 AND COALESCE(substring(thumbnail_key from 'v([0-9]+)\\.svg$')::int, 0) <= $2`,
        [roomId, version, key],
      );
      return (rowCount ?? 0) > 0;
    },

    async listChat({ userId, roomId, limit }) {
      const room = await pool.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2`, [roomId, userId]);
      if (!room.rowCount) return null;
      const { rows } = await pool.query(`SELECT * FROM chat_messages WHERE room_id = $1 ORDER BY id DESC LIMIT $2`, [roomId, limit]);
      return rows.reverse().map(
        (r): ChatMessageRow => ({
          id: Number(r.id),
          role: r.role,
          text: r.text,
          command: r.command_json ?? null,
          result: r.result ?? null,
          baseVersion: r.base_version ?? null,
          appliedVersion: r.applied_version ?? null,
          proposedLayout: r.proposed_layout ?? null,
          confirmed: r.confirmed ?? null,
          createdAt: iso(r.created_at),
        }),
      );
    },

    createChatTurn: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        const u = await c.query(`INSERT INTO chat_messages (room_id, role, text, base_version) VALUES ($1, 'user', $2, $3) RETURNING id`, [a.roomId, a.userText, a.baseVersion]);
        const m = await c.query(
          `INSERT INTO chat_messages (room_id, role, text, result, base_version, reply_to) VALUES ($1, 'assistant', $2, 'running', $3, $4) RETURNING id`,
          [a.roomId, a.reply, a.baseVersion, u.rows[0].id],
        );
        return { kind: "created" as const, turnId: Number(m.rows[0].id) };
      }),

    async getChatTurn({ userId, roomId, turnId }) {
      const { rows } = await pool.query(
        `SELECT m.*, r.user_id, q.text AS user_text, v.layout_json AS applied_layout
           FROM chat_messages m
           JOIN rooms r ON r.id = m.room_id
           LEFT JOIN chat_messages q ON q.id = m.reply_to
           LEFT JOIN layout_versions v ON v.room_id = m.room_id AND v.version = m.applied_version
          WHERE m.id = $1 AND m.room_id = $2 AND r.user_id = $3 AND m.role = 'assistant'`,
        [turnId, roomId, userId],
      );
      const r = rows[0];
      if (!r) return null;
      const lookupId = r.result === "lookup" ? (r.command_json as { lookupId?: unknown } | null)?.lookupId : undefined;
      return {
        id: Number(r.id),
        userId: String(r.user_id),
        roomId: String(r.room_id),
        state: r.result === "running" ? "running" : r.result === "lookup" ? "lookup" : "done",
        result: r.result ?? null,
        text: r.text,
        command: r.command_json ?? null,
        details: r.details ?? null,
        provider: r.provider ?? null,
        baseVersion: r.base_version ?? null,
        appliedVersion: r.applied_version ?? null,
        appliedLayout: (r.applied_layout as Room | null) ?? null,
        proposedLayout: r.proposed_layout ?? null,
        confirmed: r.confirmed ?? null,
        userMessageId: r.reply_to === null || r.reply_to === undefined ? null : Number(r.reply_to),
        userText: r.user_text ?? null,
        lookupId: typeof lookupId === "string" ? lookupId : null,
        createdAt: iso(r.created_at),
        updatedAt: iso(r.updated_at),
      };
    },

    async touchChatTurn({ userId, roomId, turnId, claim }) {
      // clock_timestamp(): a claim in the same transaction as the insert would otherwise leave updated_at = created_at.
      const { rowCount } = await pool.query(
        `UPDATE chat_messages SET updated_at = clock_timestamp()
          WHERE id = $1 AND room_id = $2 AND result = 'running' AND room_id IN (SELECT id FROM rooms WHERE user_id = $3)
            AND (NOT $4 OR updated_at = created_at)`,
        [turnId, roomId, userId, Boolean(claim)],
      );
      return (rowCount ?? 0) > 0;
    },

    finishChatTurn: (a) =>
      tx(async (c) => {
        // Room first (like every layout write), then the turn.
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2 FOR UPDATE`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "gone" as const };
        const t = await c.query(`SELECT result, base_version FROM chat_messages WHERE id = $1 AND room_id = $2 AND role = 'assistant' FOR UPDATE`, [a.turnId, a.roomId]);
        if (!t.rows[0]) return { kind: "gone" as const };
        if (t.rows[0].result !== "running") return { kind: "already" as const };
        let appliedVersion: number | null = null;
        if (a.appliedLayout) {
          const cur = await latestVersion(c, a.roomId);
          if (!cur) return { kind: "gone" as const };
          if (cur.version !== t.rows[0].base_version) return { kind: "stale" as const, current: { version: cur.version, layout: cur.layout } };
          appliedVersion = cur.version + 1;
          await insertVersion(c, a.roomId, appliedVersion, a.appliedLayout, "chat");
          await touchRoomAfterLayout(c, a.roomId, a.appliedLayout);
        }
        await c.query(
          `UPDATE chat_messages SET text = $2, result = $3, command_json = $4, provider = $5, details = $6, applied_version = $7, proposed_layout = $8, updated_at = now() WHERE id = $1`,
          [
            a.turnId,
            a.reply,
            a.result,
            a.command === undefined || a.command === null ? null : JSON.stringify(a.command),
            a.provider,
            a.details === undefined || a.details === null ? null : JSON.stringify(a.details),
            appliedVersion,
            a.proposedLayout ? JSON.stringify(a.proposedLayout) : null,
          ],
        );
        return { kind: "finished" as const, appliedVersion };
      }),

    async expireChatTurns({ runningSeconds, reply, limit = 100 }) {
      const { rowCount } = await pool.query(
        `UPDATE chat_messages SET text = $2, result = 'error', updated_at = now()
          WHERE id IN (SELECT id FROM chat_messages WHERE result = 'running' AND created_at < now() - make_interval(secs => $1)
                       ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED)`,
        [runningSeconds, reply, limit],
      );
      return { failed: rowCount ?? 0 };
    },

    createProductLookup: (a) =>
      tx(async (c) => {
        const room = await c.query(`SELECT id FROM rooms WHERE id = $1 AND user_id = $2`, [a.roomId, a.userId]);
        if (!room.rowCount) return { kind: "not_found" as const };
        let messageId: number | null = null;
        if (a.chat) {
          const u = await c.query(`INSERT INTO chat_messages (room_id, role, text, base_version) VALUES ($1, 'user', $2, $3) RETURNING id`, [a.roomId, a.chat.userText, a.chat.baseVersion]);
          const m = await c.query(
            `INSERT INTO chat_messages (room_id, role, text, command_json, result, base_version, reply_to) VALUES ($1, 'assistant', $2, $3, 'lookup', $4, $5) RETURNING id`,
            [a.roomId, a.chat.reply, JSON.stringify({ command: "product_lookup", lookupId: a.lookupId }), a.chat.baseVersion, u.rows[0].id],
          );
          messageId = Number(m.rows[0].id);
        }
        const { rows } = await c.query(
          `INSERT INTO product_lookups (id, user_id, room_id, input_kind, input, step, chat_message_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [a.lookupId, a.userId, a.roomId, a.inputKind, a.input, a.step, messageId],
        );
        return { kind: "created" as const, lookup: toLookup(rows[0]), messageId };
      }),

    async getProductLookup({ userId, roomId, lookupId }) {
      const { rows } = await pool.query(`SELECT * FROM product_lookups WHERE id = $1 AND user_id = $2 AND room_id = $3`, [lookupId, userId, roomId]);
      return rows[0] ? toLookup(rows[0]) : null;
    },

    async claimProductLookup({ userId, roomId, lookupId }) {
      // clock_timestamp(): moves updated_at off created_at even within the creating transaction's timestamp.
      const { rowCount } = await pool.query(
        `UPDATE product_lookups SET updated_at = clock_timestamp()
          WHERE id = $1 AND user_id = $2 AND room_id = $3 AND state = 'running' AND updated_at = created_at`,
        [lookupId, userId, roomId],
      );
      return (rowCount ?? 0) > 0;
    },

    async recordProductLookupStep({ lookupId, step }) {
      const { rowCount } = await pool.query(`UPDATE product_lookups SET step = $2, updated_at = now() WHERE id = $1 AND state = 'running'`, [lookupId, step]);
      return (rowCount ?? 0) > 0;
    },

    finishProductLookup: (a) =>
      tx(async (c) => {
        const { rows } = await c.query(`SELECT state, chat_message_id FROM product_lookups WHERE id = $1 FOR UPDATE`, [a.lookupId]);
        if (!rows[0]) return { kind: "gone" as const };
        if (rows[0].state !== "running") return { kind: "already" as const };
        await c.query(`UPDATE product_lookups SET state = $2, result = $3, updated_at = now() WHERE id = $1`, [a.lookupId, a.state, JSON.stringify(a.result)]);
        if (a.chatReply && rows[0].chat_message_id !== null) {
          await c.query(`UPDATE chat_messages SET text = $2, result = $3, updated_at = now() WHERE id = $1 AND result = 'lookup'`, [rows[0].chat_message_id, a.chatReply.text, a.chatReply.result]);
        }
        return { kind: "finished" as const };
      }),

    expireProductLookups: ({ runningSeconds, result, reply, limit = 100 }) =>
      tx(async (c) => {
        const { rows } = await c.query(
          `UPDATE product_lookups SET state = 'failed', result = $2, updated_at = now()
           WHERE id IN (SELECT id FROM product_lookups WHERE state = 'running' AND created_at < now() - make_interval(secs => $1)
                        ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED)
           RETURNING chat_message_id`,
          [runningSeconds, JSON.stringify(result), limit],
        );
        const messageIds = rows.map((r) => r.chat_message_id).filter((v) => v !== null);
        if (messageIds.length) {
          await c.query(`UPDATE chat_messages SET text = $2, result = 'clarify', updated_at = now() WHERE id = ANY($1::bigint[]) AND result = 'lookup'`, [messageIds, reply]);
        }
        const del = await c.query(`DELETE FROM product_lookups WHERE expires_at < now()`);
        return { failed: rows.length, deleted: del.rowCount ?? 0 };
      }),

    async setShare({ userId, roomId, enabled, code }) {
      const { rows } = await pool.query(
        enabled
          ? `UPDATE rooms SET share_enabled = true, share_code = COALESCE(CASE WHEN share_enabled THEN share_code END, $3), updated_at = now()
             WHERE id = $1 AND user_id = $2 RETURNING share_enabled, share_code`
          : `UPDATE rooms SET share_enabled = false, share_code = NULL, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING share_enabled, share_code`,
        enabled ? [roomId, userId, code] : [roomId, userId],
      );
      return rows[0] ? { shareEnabled: rows[0].share_enabled, shareCode: rows[0].share_code } : null;
    },

    async getShared({ code }) {
      const { rows } = await pool.query(
        `SELECT r.name, v.layout_json FROM rooms r
         JOIN LATERAL (SELECT layout_json FROM layout_versions WHERE room_id = r.id ORDER BY version DESC LIMIT 1) v ON true
         WHERE r.share_code = $1 AND r.share_enabled`,
        [code],
      );
      return rows[0] ? { name: rows[0].name, layout: rows[0].layout_json as Room } : null;
    },

    async checkScanQuota({ userId, quota }) {
      const { rows } = await pool.query(
        `SELECT (SELECT count FROM scan_quota WHERE user_id = $1 AND day = ${UTC_DAY}) AS used,
                (SELECT count FROM global_scan_quota WHERE day = ${UTC_DAY}) AS global_used`,
        [userId],
      );
      // Same caps, in the same order, as reserveQuota at scan start.
      if (Number(rows[0]?.used ?? 0) >= quota.user) return { kind: "quota_user" as const };
      if (Number(rows[0]?.global_used ?? 0) >= quota.global) return { kind: "quota_global" as const };
      return { kind: "ok" as const };
    },

    async hitRateLimit({ userId, bucket, limit, windowSeconds }) {
      const { rows } = await pool.query(
        `INSERT INTO rate_counters (user_id, bucket, window_start, count)
         VALUES ($1, $2, to_timestamp(floor(extract(epoch FROM now()) / $3) * $3), 1)
         ON CONFLICT (user_id, bucket, window_start) DO UPDATE SET count = rate_counters.count + 1
         RETURNING count, ceil(extract(epoch FROM (window_start + make_interval(secs => $3) - now())))::int AS retry`,
        [userId, bucket, windowSeconds],
      );
      const r = rows[0];
      return { allowed: r.count <= limit, retryAfterSeconds: Math.max(1, r.retry) };
    },

    async close() {
      await pool.end();
    },
  };

  // Every operation: the `database` failure switch (scoped by the op's userId / attemptId), connection errors and
  // deadlock/serialization rollbacks all surface as DbUnavailableError, which handlers turn into 503 retryable and
  // the workflow retries.
  const failures = opts.failures;
  const wrapped = { ...repo } as Record<string, unknown>;
  for (const op of REPOSITORY_OPS) {
    const fn = repo[op] as (a: Record<string, unknown>) => Promise<unknown>;
    wrapped[op] = async (a: Record<string, unknown> = {}) => {
      if (failures && (await failures.isOn("database", { userId: a.userId as string | undefined, attemptId: a.attemptId as string | undefined }))) {
        throw new DbUnavailableError();
      }
      try {
        // Read a Secrets Manager password before pg opens a socket (cached after the first call), so a failed fetch
        // never leaves a half-open connection to RDS.
        const auth = await prepareDbPassword(pgConfig);
        try {
          return await fn(a);
        } catch (e) {
          // The database refused a password from Secrets Manager: mark it stale so the next operation reads it again.
          if ((e as { code?: string })?.code === INVALID_PASSWORD_CODE && markDbPasswordStale(pgConfig) && !auth.fresh) {
            // It came from the cache, so it may have been changed since: a retryable 503, and the caller's retry reads
            // the new one. No retry here, so the op stays inside the db Lambda's time budget. A password read for this
            // very op and refused is a credentials fault: the 28P01 is thrown as is (500).
            throw new DbUnavailableError("The database refused the stored password; please try again");
          }
          throw e;
        }
      } catch (e) {
        if (isConnectionError(e)) throw new DbUnavailableError();
        if (CONFLICT_CODES.has((e as { code?: string })?.code ?? "")) throw new DbUnavailableError("The database was busy; please try again");
        throw e;
      }
    };
  }
  return wrapped as unknown as Repository;
}
