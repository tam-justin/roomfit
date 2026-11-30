import type { Room } from "@roomfit/schema";

/**
 * The database as a repository of NAMED OPERATIONS. Handlers never see SQL.
 * Every operation takes one JSON-serialisable object and returns JSON-serialisable data, so on AWS the outside-VPC
 * adapter can invoke the internal `db` Lambda as `{ op: "saveLayoutVersion", args }` with no handler changes.
 * Domain outcomes (stale write, quota) are returned as tagged results, not thrown, for the same reason.
 * Only DbUnavailableError is thrown (retryable, 503).
 */

export type RoomStatus = "uploading" | "scanning" | "ready" | "needs_review" | "failed";
export type AttemptState = "queued" | "running" | "saving" | "succeeded" | "failed" | "cancelled";
export type LayoutSource = "scan" | "user" | "chat" | "undo";

export interface UserRow {
  id: string;
  email: string;
  isAdmin: boolean;
  units: "ft" | "cm";
  createdAt: string;
}

export interface RoomRow {
  id: string;
  userId: string;
  name: string;
  status: RoomStatus;
  shareEnabled: boolean;
  shareCode: string | null;
  thumbnailKey: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoomSummary extends RoomRow {
  version: number | null;
}

export interface AttemptError {
  code: string;
  message: string;
  retryable: boolean;
  step?: string;
}

export interface AttemptRow {
  id: string;
  scanId: string;
  roomId: string;
  userId: string;
  idempotencyKey: string;
  state: AttemptState;
  mode: "rerun" | "save_only";
  paid: boolean;
  step: string;
  resultKey: string | null;
  workerJobId: string | null;
  workflowRef: string | null;
  error: AttemptError | null;
  reviewSkipped: boolean;
  costUsd: number | null;
  /** The consumed upload's video (`upload_reservations.video_key`); null for an imported scan, which has no video. */
  videoKey: string | null;
  isCurrent: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReservationRow {
  id: string;
  roomId: string;
  userId: string;
  idempotencyKey: string;
  requestHash: string;
  /** Where the browser uploads the video (`rooms/{roomId}/video.<ext>`); the scan reads it from there. */
  videoKey: string;
  contentType: string;
  state: "open" | "consumed" | "expired";
  expiresAt: string;
  formExpiresAt: string;
  createdAt: string;
}

export interface VersionRow {
  version: number;
  source: LayoutSource;
  restoredFrom: number | null;
  createdAt: string;
}

export interface RoomDetail {
  room: RoomRow;
  version: number | null;
  layout: Room | null;
  scan: { id: string; rawResultKey: string | null; attempt: AttemptRow | null } | null;
  reservation: ReservationRow | null;
}

export interface ChatMessageRow {
  id: number;
  role: "user" | "assistant";
  text: string;
  command: unknown;
  result: string | null;
  baseVersion: number | null;
  appliedVersion: number | null;
  proposedLayout: Room | null;
  confirmed: boolean | null;
  createdAt: string;
}

/** Results a chat job can fill a running turn with. */
export type ChatTurnResult = "applied" | "preview" | "refused" | "clarify" | "answer" | "error";

/**
 * One assistant turn, as the chat job and the turn poll see it. `state`: `running` until the chat job fills it in,
 * `lookup` while it waits for its product lookup, `done` after.
 */
export interface ChatTurnRow {
  id: number;
  userId: string;
  roomId: string;
  state: "running" | "lookup" | "done";
  updatedAt: string;
  result: string | null;
  text: string;
  command: unknown;
  /** Extra reply parts (fit candidates, refusal reasons, `{ code: "stale_version" }`). */
  details: unknown;
  provider: string | null;
  baseVersion: number | null;
  appliedVersion: number | null;
  /** The layout saved by an applied turn (the version `appliedVersion`). */
  appliedLayout: Room | null;
  proposedLayout: Room | null;
  confirmed: boolean | null;
  /** The user message this turn answers. */
  userMessageId: number | null;
  userText: string | null;
  /** A turn started from a product link: its lookup. */
  lookupId: string | null;
  createdAt: string;
}

export interface QuotaLimits {
  user: number;
  global: number;
}

export type LookupState = "running" | "done" | "failed";
/** What a product lookup is doing: reading the shop page, searching the web, or reading pasted text. */
export type LookupStep = "page" | "search" | "text";

export interface ProductLookupRow {
  id: string;
  userId: string;
  roomId: string;
  inputKind: "url" | "text";
  input: string;
  state: LookupState;
  step: LookupStep | null;
  /** The extractor's result (JSON) once done or failed. */
  result: unknown;
  /** The pending assistant turn of a lookup started from chat. */
  chatMessageId: number | null;
  createdAt: string;
  updatedAt: string;
}

export type Stale = { kind: "stale"; current: { version: number; layout: Room } };
export type NotFound = { kind: "not_found" };

export interface Repository {
  /**
   * `timeoutMs` (the database check, `checkDb`: scheduled jobs and GET /status): the db Lambda repository abandons the
   * invoke after that long and throws
   * DbUnavailableError without logging; the pg repository relies on its connect timeout instead.
   */
  ping(a?: { timeoutMs?: number }): Promise<boolean>;

  // users
  upsertUser(a: { userId: string; email: string; isAdmin: boolean }): Promise<UserRow>;
  getUser(a: { userId: string }): Promise<UserRow | null>;
  setUnits(a: { userId: string; units: "ft" | "cm" }): Promise<UserRow | null>;

  // upload reservations
  createReservation(a: {
    userId: string;
    roomId: string;
    reservationId: string;
    name: string;
    idempotencyKey: string;
    requestHash: string;
    videoKey: string;
    contentType: string;
    formSeconds: number;
    graceSeconds: number;
  }): Promise<{ kind: "created"; reservation: ReservationRow; room: RoomRow } | { kind: "existing"; reservation: ReservationRow; room: RoomRow | null }>;
  getReservationByKey(a: { userId: string; idempotencyKey: string }): Promise<ReservationRow | null>;
  refreshReservationForm(a: { userId: string; reservationId: string; formSeconds: number; graceSeconds: number }): Promise<ReservationRow | null>;
  getReservationForRoom(a: { userId: string; roomId: string }): Promise<ReservationRow | null>;
  /**
   * Sweeper, step 1: marks every timed-out, unconsumed reservation of an `uploading` room `expired` and returns those
   * rooms, plus rooms marked earlier whose cleanup hasn't finished. The caller deletes each room's storage folder,
   * then passes the ones it deleted to `deleteExpiredRooms`.
   */
  expireReservations(a: { limit?: number }): Promise<{ roomId: string; reservationId: string }[]>;
  /** Sweeper, step 2: deletes `uploading` rooms with an `expired` reservation (their storage folder is already gone). */
  deleteExpiredRooms(a: { roomIds: string[] }): Promise<number>;

  // scans and attempts
  findAttemptByKey(a: { userId: string; roomId: string; idempotencyKey: string }): Promise<AttemptRow | null>;
  consumeReservationAndStartAttempt(a: {
    userId: string;
    roomId: string;
    reservationId: string;
    idempotencyKey: string;
    scanId: string;
    attemptId: string;
    resultKey: string;
    quota: QuotaLimits;
  }): Promise<
    | { kind: "started" | "existing"; attempt: AttemptRow }
    | { kind: "active_exists"; attempt: AttemptRow }
    | { kind: "expired" | "not_open" | "quota_user" | "quota_global" | "not_found" }
  >;
  startRetryAttempt(a: {
    userId: string;
    roomId: string;
    idempotencyKey: string;
    attemptId: string;
    mode: "rerun" | "save_only";
    resultKey: string;
    quota: QuotaLimits;
  }): Promise<
    | { kind: "started" | "existing"; attempt: AttemptRow }
    | { kind: "active_exists"; attempt: AttemptRow }
    | { kind: "not_found" | "no_scan" | "not_failed" | "quota_user" | "quota_global" }
  >;
  getAttempt(a: { attemptId: string }): Promise<AttemptRow | null>;
  recordAttemptProgress(a: {
    attemptId: string;
    state?: "running" | "saving";
    step?: string;
    workerJobId?: string;
    workflowRef?: string;
    costUsd?: number;
    reviewSkipped?: boolean;
  }): Promise<boolean>;
  /** Idempotent publish of a converted scan result: checks the attempt is still current and the room exists. */
  saveScanResult(a: {
    attemptId: string;
    layout: Room;
    status: "ready" | "needs_review";
    resultKey: string;
    reviewSkipped: boolean;
  }): Promise<{ kind: "saved" | "already"; version: number; roomId: string } | { kind: "stale" }>;
  /**
   * Fails an active attempt. A paid attempt's quota is refunded when `refund` is set, and also when the worker was
   * never called (no `worker_job_id`: scan-start records it in its own write before calling the worker).
   */
  failAttempt(a: { attemptId: string; error: AttemptError; refund: boolean }): Promise<
    { kind: "failed"; roomId: string; userId: string; refunded: boolean; current: boolean } | { kind: "already" | "gone" }
  >;
  /** Active attempts oldest first; pass the last row of a page as `after` for the next page. */
  listActiveAttempts(a: { limit?: number; after?: { createdAt: string; id: string } }): Promise<AttemptRow[]>;
  createImportedScan(a: {
    userId: string;
    roomId: string;
    scanId: string;
    attemptId: string;
    name: string;
    resultKey: string;
  }): Promise<{ kind: "created" }>;

  // rooms and layouts
  listRooms(a: { userId: string }): Promise<RoomSummary[]>;
  getRoom(a: { userId: string; roomId: string }): Promise<RoomDetail | null>;
  deleteRoom(a: { userId: string; roomId: string }): Promise<{ deleted: boolean; attemptIds: string[] }>;
  saveLayoutVersion(a: {
    userId: string;
    roomId: string;
    baseVersion: number;
    layout: Room;
    source: "user" | "chat";
  }): Promise<{ kind: "saved"; version: number } | Stale | NotFound | { kind: "no_layout" }>;
  undo(a: { userId: string; roomId: string; baseVersion: number }): Promise<
    { kind: "saved"; version: number; layout: Room } | Stale | NotFound | { kind: "nothing_to_undo" }
  >;
  listVersions(a: { userId: string; roomId: string; limit?: number }): Promise<VersionRow[] | null>;
  getVersion(a: { userId: string; roomId: string; version: number }): Promise<(VersionRow & { layout: Room }) | null>;
  /**
   * Points the room at a version's thumbnail once that file is in storage. Only moves forward (never to an older
   * version's key), so a failed or late write leaves the previous, existing picture. True if the key changed.
   */
  setThumbnail(a: { roomId: string; version: number; key: string }): Promise<boolean>;

  // chat
  /**
   * The room, its latest layout and the most recent messages for the model. Pending turns are left out of the
   * history; `beforeId` keeps only messages older than that one (a chat job passes its user message).
   */
  getRoomForChat(a: { userId: string; roomId: string; historyLimit: number; beforeId?: number }): Promise<{
    room: RoomRow;
    version: number | null;
    layout: Room | null;
    units: "ft" | "cm";
    history: { role: "user" | "assistant"; text: string }[];
  } | null>;
  saveChatTurn(a: {
    userId: string;
    roomId: string;
    baseVersion: number;
    userText: string;
    reply: string;
    result: "applied" | "preview" | "refused" | "clarify" | "answer" | "error";
    command: unknown;
    provider: string | null;
    appliedLayout?: Room;
    proposedLayout?: Room;
  }): Promise<{ kind: "saved"; messageId: number; appliedVersion: number | null } | Stale | NotFound>;
  confirmChatPreview(a: { userId: string; roomId: string; messageId: number }): Promise<
    { kind: "applied"; version: number; layout: Room } | Stale | NotFound | { kind: "already_confirmed" }
  >;
  listChat(a: { userId: string; roomId: string; limit: number }): Promise<ChatMessageRow[] | null>;
  /**
   * Stores the user's message and a running assistant turn (result `running`, `reply` as its text) planned against
   * `baseVersion`, for a chat job to fill in.
   */
  createChatTurn(a: { userId: string; roomId: string; userText: string; baseVersion: number; reply: string }): Promise<{ kind: "created"; turnId: number } | NotFound>;
  /** Owner-scoped: null for another user's turn, another room's, a user message, or a deleted one. */
  getChatTurn(a: { userId: string; roomId: string; turnId: number }): Promise<ChatTurnRow | null>;
  /**
   * Progress: bumps a running turn's `updated_at` (a model call returned). False once finished. With `claim`, it
   * only succeeds for a turn no worker has touched yet (`updated_at = created_at`), so of two deliveries of the
   * same job only one goes on to call the model.
   */
  touchChatTurn(a: { userId: string; roomId: string; turnId: number; claim?: boolean }): Promise<boolean>;
  /**
   * Fills in a running turn once (`already` when it is no longer running). With `appliedLayout`, the same
   * transaction saves it as a new chat version on top of the turn's base version, or returns `stale` and changes
   * nothing when the room has moved on.
   */
  finishChatTurn(a: {
    userId: string;
    roomId: string;
    turnId: number;
    reply: string;
    result: ChatTurnResult;
    command: unknown;
    provider: string | null;
    details?: unknown;
    appliedLayout?: Room;
    proposedLayout?: Room;
  }): Promise<{ kind: "finished"; appliedVersion: number | null } | Stale | { kind: "already" | "gone" }>;
  /** Sweeper: fails turns still running after `runningSeconds` with `reply` (result `error`). */
  expireChatTurns(a: { runningSeconds: number; reply: string; limit?: number }): Promise<{ failed: number }>;

  // product lookups (background jobs; see apps/api/src/handlers/product.ts)
  /**
   * Checks the room belongs to the user and records a running lookup. With `chat`, the same transaction stores
   * the user's message and a pending assistant turn (result `lookup`) that `finishProductLookup` rewrites.
   */
  createProductLookup(a: {
    lookupId: string;
    userId: string;
    roomId: string;
    inputKind: "url" | "text";
    input: string;
    step: LookupStep;
    chat?: { userText: string; reply: string; baseVersion: number };
  }): Promise<{ kind: "created"; lookup: ProductLookupRow; messageId: number | null } | NotFound>;
  /** Owner-scoped: null for another user's lookup, another room's, or a deleted one. */
  getProductLookup(a: { userId: string; roomId: string; lookupId: string }): Promise<ProductLookupRow | null>;
  /**
   * Claims a running lookup for one worker: succeeds only while no worker has touched it yet
   * (`updated_at = created_at`), so a duplicate delivery of the same job is rejected before it does any work.
   */
  claimProductLookup(a: { userId: string; roomId: string; lookupId: string }): Promise<boolean>;
  /** Progress while running (e.g. the page read failed, now searching). False once finished. */
  recordProductLookupStep(a: { lookupId: string; step: LookupStep }): Promise<boolean>;
  /**
   * Stores the outcome once (only while running). `chatReply` rewrites the linked pending chat turn in the same
   * transaction, so the chat history shows the outcome even if nobody is watching.
   */
  finishProductLookup(a: {
    lookupId: string;
    state: "done" | "failed";
    result: unknown;
    chatReply?: { text: string; result: "answer" | "clarify" };
  }): Promise<{ kind: "finished" } | { kind: "already" | "gone" }>;
  /**
   * Sweeper: fails lookups still running after `runningSeconds` (their process died or stalled) with `result`,
   * rewriting linked chat turns to `reply`, and deletes lookups past their expiry (1 day).
   */
  expireProductLookups(a: { runningSeconds: number; result: unknown; reply: string; limit?: number }): Promise<{ failed: number; deleted: number }>;

  // sharing
  setShare(a: { userId: string; roomId: string; enabled: boolean; code: string | null }): Promise<{ shareEnabled: boolean; shareCode: string | null } | null>;
  getShared(a: { code: string }): Promise<{ name: string; layout: Room } | null>;

  // limits
  /**
   * Read-only look at today's (UTC) paid-scan counts, the same counters scan start reserves and failed scans refund:
   * which cap is already reached, user first. Lets POST /rooms refuse before the upload; scan start stays authoritative.
   */
  checkScanQuota(a: { userId: string; quota: QuotaLimits }): Promise<{ kind: "ok" | "quota_user" | "quota_global" }>;
  hitRateLimit(a: { userId: string; bucket: "chat" | "product" | "fit"; limit: number; windowSeconds: number }): Promise<{ allowed: boolean; retryAfterSeconds: number }>;

  close(): Promise<void>;
}

export const REPOSITORY_OPS = [
  "ping",
  "upsertUser",
  "getUser",
  "setUnits",
  "createReservation",
  "getReservationByKey",
  "refreshReservationForm",
  "getReservationForRoom",
  "expireReservations",
  "deleteExpiredRooms",
  "findAttemptByKey",
  "consumeReservationAndStartAttempt",
  "startRetryAttempt",
  "getAttempt",
  "recordAttemptProgress",
  "saveScanResult",
  "failAttempt",
  "listActiveAttempts",
  "createImportedScan",
  "listRooms",
  "getRoom",
  "deleteRoom",
  "saveLayoutVersion",
  "undo",
  "listVersions",
  "getVersion",
  "setThumbnail",
  "getRoomForChat",
  "saveChatTurn",
  "confirmChatPreview",
  "listChat",
  "createChatTurn",
  "getChatTurn",
  "touchChatTurn",
  "finishChatTurn",
  "expireChatTurns",
  "createProductLookup",
  "getProductLookup",
  "claimProductLookup",
  "recordProductLookupStep",
  "finishProductLookup",
  "expireProductLookups",
  "setShare",
  "getShared",
  "checkScanQuota",
  "hitRateLimit",
] as const satisfies readonly (keyof Repository)[];
