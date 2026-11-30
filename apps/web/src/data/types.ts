import type { FitResult } from "@roomfit/geometry";
import type { Room, RoomStatus, ScanStep } from "@roomfit/schema";

/**
 * Response shapes of the Roomfit API (apps/api/src/handlers, apps/api/src/views.ts).
 * The API is the source of truth; keep these in step with it.
 */

export type ApiUnits = "ft" | "cm";

export interface Me {
  id: string;
  email: string;
  isAdmin: boolean;
  units: ApiUnits;
  limits: { dailyScans: number; items: number };
}

/** POST /auth/dev-login */
export interface DevLogin {
  token: string;
  expiresAt: string;
  user: { id: string; email: string; isAdmin: boolean; units: ApiUnits };
}

/** One row on the rooms dashboard (GET /rooms). */
export interface RoomSummary {
  id: string;
  name: string;
  status: RoomStatus;
  version: number | null;
  shareEnabled: boolean;
  /** Pre-signed thumbnail (PNG/SVG) or null before the first layout. */
  thumbnailUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoomList {
  rooms: RoomSummary[];
}

export type AttemptState = "queued" | "running" | "saving" | "succeeded" | "failed" | "cancelled";

export interface ScanAttempt {
  id: string;
  state: AttemptState;
  step: ScanStep | string;
  mode: "rerun" | "save_only";
  paid: boolean;
  error: { code: string; message: string; retryable: boolean; step?: string } | null;
  reviewSkipped: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ScanView {
  id: string;
  steps: ScanStep[];
  attempt: ScanAttempt | null;
  /** Plain "Scan failed at …: …" text, or null. */
  failure: string | null;
  canRetry: boolean;
}

/** GET /rooms/{id} */
export interface RoomDetail {
  room: {
    id: string;
    name: string;
    status: RoomStatus;
      shareEnabled: boolean;
    shareCode: string | null;
    shareUrl: string | null;
    thumbnailUrl: string | null;
    createdAt: string;
    updatedAt: string;
  };
  /** Current committed layout version; saves send it back as `baseVersion`. */
  version: number | null;
  layout: Room | null;
  scan: ScanView | null;
  upload: { state: "open" | "consumed" | "expired"; expiresAt: string; formExpiresAt: string } | null;
}

export interface LayoutWarning {
  id: string;
  level: "bad" | "warn";
  message: string;
  itemIds: string[];
}

export type LayoutSource = "scan" | "user" | "chat" | "undo";

export interface VersionRow {
  version: number;
  source: LayoutSource;
  restoredFrom: number | null;
  createdAt: string;
}

/** POST /rooms */
export interface CreateRoomReply {
  room: { id: string; name: string; status: RoomStatus };
  reservation: { id: string; state: "open" | "consumed" | "expired"; expiresAt: string; formExpiresAt: string };
  /** Pre-signed POST form; null when the reservation was already used. */
  upload: { url: string; fields: Record<string, string>; expiresAt: string; maxBytes: number } | null;
  refreshed?: boolean;
}

/** POST /rooms/{id}/scan */
export interface StartScanReply {
  attempt: ScanAttempt;
  room: { id: string; status: "scanning" };
}

export interface ShareState {
  shareEnabled: boolean;
  shareCode: string | null;
  shareUrl: string | null;
}

/** GET /shared/{code}: shareable geometry only. */
export interface SharedRoom {
  name: string;
  room: Pick<Room, "scale" | "walls" | "doors" | "windows"> & {
    /** Shareable fields only (the API strips scan notes, flags and provenance). */
    items: Pick<Room["items"][number], "id" | "type" | "name" | "center" | "angle" | "size">[];
    /** Warnings the owner dismissed (key + fingerprint). Missing from older API responses. */
    dismissed?: NonNullable<Room["dismissed"]>;
  };
}

export interface ChatCandidate {
  center: [number, number];
  angle: number;
  size: [number, number, number];
}

/**
 * A finished chat turn (GET /rooms/{id}/chat/{turnId} once done; POST /rooms/{id}/chat for answers code gives at
 * once). `error`: the turn failed (the room changed meanwhile, no model reachable, or the job stalled).
 */
export type ChatReply =
  | { kind: "applied"; reply: string; command: unknown; messageId: number; version: number; layout: Room }
  | { kind: "preview"; reply: string; command: unknown; messageId: number; baseVersion: number; proposedLayout: Room }
  | { kind: "refused"; reply: string; reasons: string[]; command: unknown; messageId: number }
  | { kind: "answer"; reply: string; candidates: ChatCandidate[]; messageId: number; version: number }
  | { kind: "clarify"; reply: string; messageId: number }
  /** The message had a product link: a background lookup started (poll it like the Will-it-fit panel does). */
  | { kind: "lookup"; reply: string; lookupId: string; step: LookupStep; url: string; messageId: number }
  | { kind: "error"; reply: string; messageId: number; code: string; retryable: boolean; current?: { version: number; layout: Room } };

/** POST /rooms/{id}/chat → 202: the turn runs in the background. `lookup`: it is reading a product link. */
export interface ChatStarted {
  turnId: number;
  state: "running";
  lookup?: { lookupId: string; step: LookupStep; url: string };
}

/** GET /rooms/{id}/chat/{turnId} */
export type ChatTurn = { turnId: number; state: "running"; lookupId?: string } | { turnId: number; state: "done"; reply: ChatReply };

/** One stored chat message (GET /rooms/{id}/chat). */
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

/** A product's size from a link or pasted details. `via`: the shop page, a web search, or pasted text. */
export type ProductResult =
  | { ok: true; name: string; size: [number, number, number]; sourceUnits: string; variant: string | null; via: "page" | "search" | "paste" }
  /** `canPaste`: the page couldn't be read; offer a box for the product details. */
  | { ok: false; code: "needs_typed_size"; reason: string; canPaste?: boolean };

/** What a running lookup is doing: reading the shop page, searching the web, or reading pasted text. */
export type LookupStep = "page" | "search" | "text";

/**
 * POST /rooms/{id}/product (`{ url }` or `{ text }`) and GET /rooms/{id}/product/{lookupId}. A lookup runs in the
 * background (202, `running`); answers code can give at once come back `done`/`failed` with no `lookupId`.
 */
export interface ProductLookup {
  lookupId?: string;
  state: "running" | "done" | "failed";
  step?: LookupStep | null;
  result?: ProductResult;
}

/** POST /rooms/{id}/fit: findSpots on the saved layout. */
export type FitReply = FitResult & { version: number | null };

/** GET /status */
export interface ServiceStatus {
  ok: boolean;
  checkedAt: string;
  checks: {
    database: boolean;
    storage: boolean;
    scanWorker: { kind: string; configured: boolean; reachable: boolean };
    ai: { configured: boolean };
  };
}

export const FAILURE_NAMES = ["modal", "gemini", "database", "lambda_error"] as const;
export type FailureName = (typeof FAILURE_NAMES)[number];

export interface FailureSwitch {
  name: FailureName | string;
  scope: string;
  target?: string | null;
  expiresAt?: string;
}
