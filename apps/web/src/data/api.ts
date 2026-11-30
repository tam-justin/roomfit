import type { Room } from "@roomfit/schema";
import { getSession, setSession } from "../lib/session";
import type { Units } from "../lib/units";
import type {
  ApiUnits,
  ChatMessageRow,
  ChatReply,
  ChatStarted,
  ChatTurn,
  CreateRoomReply,
  DevLogin,
  FailureName,
  FailureSwitch,
  FitReply,
  LayoutWarning,
  Me,
  ProductLookup,
  RoomDetail,
  RoomList,
  ServiceStatus,
  ShareState,
  SharedRoom,
  StartScanReply,
  VersionRow,
} from "./types";

/**
 * The one fetch wrapper for the Roomfit API (proxied at /api in development, `VITE_API_URL` when deployed).
 * Sends the session token as `Authorization: Bearer`, turns `{ error: { code, message, retryable } }` into
 * ApiRequestError (keeping extra body fields such as a 409's `current`), and signs out on a rejected token.
 */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    /** The whole error body, e.g. `{ current: { version, layout } }` on a stale save. */
    readonly body: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export const NETWORK_MESSAGE = "Can't reach Roomfit. Check your connection and try again.";
/**
 * A 401 on a signed-in call: the token expired or was refused, and the tab is signed out. Unsaved room edits are
 * kept in this tab for that account (features/rooms/unsavedStash.ts) and offered back after signing in again.
 */
export const SESSION_ENDED_MESSAGE = "Your session ended. Sign in again; unsaved changes to a room are kept in this tab.";

/** Error code of a 401 on a signed-in call (the tab was signed out); an anonymous 401 keeps the API's own code. */
export const SESSION_ENDED_CODE = "session_ended";

/** A signed-in call failed because the session ended: signing in again, not retrying, fixes it. False for anonymous 401s. */
export const isSessionEnded = (e: unknown): boolean => e instanceof ApiRequestError && e.status === 401 && e.code === SESSION_ENDED_CODE;

/** `VITE_API_URL` (e.g. the API Gateway stage URL) in a deployed build; unset locally, where Vite proxies /api. */
export function apiBase(url: string | undefined = import.meta.env.VITE_API_URL): string {
  return (url?.trim() || "/api").replace(/\/+$/, "");
}

const BASE = apiBase();

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
  /** Don't send the token (public routes). */
  anonymous?: boolean;
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const session = opts.anonymous ? null : getSession();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (session) headers.Authorization = `Bearer ${session.token}`;
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiRequestError(NETWORK_MESSAGE, 0, "network", true);
  }
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    const err = obj?.error as { code?: string; message?: string; retryable?: boolean } | undefined;
    if (res.status === 401) {
      // API Gateway's authorizer answers 401 without Roomfit's error shape; either way it is not a server error.
      if (session) setSession(null, { ended: "expired" });
      if (session) throw new ApiRequestError(SESSION_ENDED_MESSAGE, 401, SESSION_ENDED_CODE, false, obj);
      throw new ApiRequestError(err?.message ?? "Please sign in to continue.", 401, err?.code ?? "unauthorized", false, obj);
    }
    throw new ApiRequestError(
      err?.message ??
        (res.status >= 502 && res.status <= 504
          ? "Roomfit's server isn't answering. Try again in a moment."
          : `Something went wrong on the server (${res.status}). Try again in a moment.`),
      res.status,
      err?.code ?? "http_error",
      err?.retryable ?? res.status >= 500,
      obj,
    );
  }
  return body as T;
}

/** A fresh idempotency key (8–100 of A-Z a-z 0-9 _ -). */
export function newKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** The latest layout from a 409 `stale_version` reply, if present. */
export function staleCurrent(e: unknown): { version: number; layout: Room } | null {
  if (!(e instanceof ApiRequestError) || e.status !== 409 || e.code !== "stale_version") return null;
  const cur = e.body?.current as { version?: unknown; layout?: unknown } | undefined;
  return cur && typeof cur.version === "number" && cur.layout ? { version: cur.version, layout: cur.layout as Room } : null;
}

/** The UI says imperial/metric; the API stores ft/cm. */
export const toApiUnits = (u: Units): ApiUnits => (u === "metric" ? "cm" : "ft");
export const fromApiUnits = (u: ApiUnits): Units => (u === "cm" ? "metric" : "imperial");

const r = (id: string) =>`/rooms/${encodeURIComponent(id)}`;

export const api = {
  devLogin: (email: string) => request<DevLogin>("/auth/dev-login", { method: "POST", body: { email }, anonymous: true }),
  me: () => request<Me>("/me"),
  setUnits: (units: ApiUnits) => request<{ units: ApiUnits }>("/me/units", { method: "PUT", body: { units } }),

  listRooms: () => request<RoomList>("/rooms"),
  getRoom: (id: string) => request<RoomDetail>(r(id)),
  deleteRoom: (id: string) => request<void>(r(id), { method: "DELETE" }),
  createRoom: (b: { name: string; turnstileToken: string | null; contentType: string; sizeBytes: number }, key: string) =>
    request<CreateRoomReply>("/rooms", { method: "POST", body: { ...b, turnstileToken: b.turnstileToken ?? undefined, idempotencyKey: key }, idempotencyKey: key }),
  startScan: (id: string, key: string, uploadEtag?: string) =>
    request<StartScanReply>(`${r(id)}/scan`, { method: "POST", body: { idempotencyKey: key, ...(uploadEtag ? { uploadEtag } : {}) }, idempotencyKey: key }),

  saveLayout: (id: string, baseVersion: number, layout: Room, units?: ApiUnits) =>
    request<{ version: number; warnings: LayoutWarning[] }>(`${r(id)}/layout`, { method: "PUT", body: { baseVersion, layout, units } }),
  listVersions: (id: string) => request<{ versions: VersionRow[] }>(`${r(id)}/versions`).then((x) => x.versions),
  getVersion: (id: string, version: number) => request<VersionRow & { layout: Room }>(`${r(id)}/versions/${version}`),
  undo: (id: string, baseVersion: number) =>
    request<{ version: number; layout: Room; warnings: LayoutWarning[] }>(`${r(id)}/undo`, { method: "POST", body: { baseVersion } }),

  shareOn: (id: string) => request<ShareState>(`${r(id)}/share`, { method: "POST" }),
  shareOff: (id: string) => request<ShareState>(`${r(id)}/share`, { method: "DELETE" }),
  getShared: (code: string) => request<SharedRoom>(`/shared/${encodeURIComponent(code)}`, { anonymous: true }),

  chatHistory: (id: string) => request<{ messages: ChatMessageRow[] }>(`${r(id)}/chat`).then((x) => x.messages),
  chat: (id: string, message: string, baseVersion?: number) => request<ChatReply | ChatStarted>(`${r(id)}/chat`, { method: "POST", body: { message, baseVersion } }),
  chatTurn: (id: string, turnId: number) => request<ChatTurn>(`${r(id)}/chat/${turnId}`),
  confirmChat: (id: string, messageId: number) => request<{ version: number; layout: Room }>(`${r(id)}/chat/confirm`, { method: "POST", body: { messageId } }),

  product: (id: string, url: string) => request<ProductLookup>(`${r(id)}/product`, { method: "POST", body: { url } }),
  productText: (id: string, text: string) => request<ProductLookup>(`${r(id)}/product`, { method: "POST", body: { text } }),
  productLookup: (id: string, lookupId: string) => request<ProductLookup>(`${r(id)}/product/${encodeURIComponent(lookupId)}`),
  fit: (id: string, b: { width: number; depth: number; height: number; units?: ApiUnits }) => request<FitReply>(`${r(id)}/fit`, { method: "POST", body: b }),

  status: () => request<ServiceStatus>("/status", { anonymous: true }),
  listFailures: () => request<{ switches: FailureSwitch[] }>("/admin/failures").then((x) => x.switches),
  setFailure: (b: { name: FailureName; scope: string; on: boolean; ttlSeconds?: number; target?: string }) =>
    request<{ switches: FailureSwitch[] }>("/admin/failures", { method: "POST", body: b }).then((x) => x.switches),
};
