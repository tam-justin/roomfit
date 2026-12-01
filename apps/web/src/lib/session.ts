import { useCallback, useSyncExternalStore } from "react";
import { safeStorage } from "./utils";

/**
 * Who is signed in. Locally the API's dev login returns a token; on AWS the Cognito hosted UI returns an ID
 * token (see lib/auth.ts). Either way every API call sends it as `Authorization: Bearer …`. Kept in
 * localStorage (wrapped so blocked storage never throws); an expired or rejected token signs the user out.
 */
export interface Session {
  token: string;
  email: string;
  isAdmin: boolean;
  /** ISO time the token stops working. */
  expiresAt: string;
}

const KEY = "roomfit.session";

/** A session from the API's POST /auth/dev-login reply. */
export function sessionFromDevLogin(out: { token: string; expiresAt: string; user: { email: string; isAdmin: boolean } }): Session {
  return { token: out.token, email: out.user.email, isAdmin: out.user.isAdmin, expiresAt: out.expiresAt };
}

/**
 * A session from a Cognito ID token. The payload is only decoded, not verified: the API Gateway authorizer
 * checks the signature on every call, and the browser only needs the email, expiry and admin group to draw the UI.
 */
export function sessionFromIdToken(idToken: string): Session {
  const part = idToken.split(".")[1];
  if (!part) throw new Error("The sign-in token is malformed.");
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(bytes)) as { email?: unknown; exp?: unknown; "cognito:groups"?: unknown };
  if (typeof claims.email !== "string" || typeof claims.exp !== "number") throw new Error("The sign-in token is missing the email or expiry.");
  const groups = claims["cognito:groups"];
  return {
    token: idToken,
    email: claims.email,
    isAdmin: Array.isArray(groups) && groups.includes("admin"),
    expiresAt: new Date(claims.exp * 1000).toISOString(),
  };
}
/** Why a session ended: the API refused its token (a 401), or the user signed out (the default). */
export type SessionEnd = "expired" | "signed_out";
export interface SessionChange {
  /** The session before the change. */
  previous: Session | null;
  /** Set when the change signed the tab out. */
  ended?: SessionEnd;
}
const listeners = new Set<(change: SessionChange) => void>();
let cachedRaw: string | null | undefined;
let cached: Session | null = null;

function subscribe(fn: (change: SessionChange) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function parse(raw: string | null): Session | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<Session>;
    if (typeof s.token !== "string" || typeof s.email !== "string") return null;
    if (s.expiresAt && Date.parse(s.expiresAt) <= Date.now()) return null;
    return { token: s.token, email: s.email, isAdmin: Boolean(s.isAdmin), expiresAt: s.expiresAt ?? "" };
  } catch {
    return null;
  }
}

/** The current session, or null. Stable between calls while storage is unchanged. */
export function getSession(): Session | null {
  const raw = safeStorage.get(KEY);
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cached = parse(raw);
  }
  return cached;
}

/** Sign in (`s`) or out (null). `ended` says why a session ends; the API's 401 path passes "expired". */
export function setSession(s: Session | null, opts: { ended?: SessionEnd } = {}) {
  const previous = getSession();
  if (s) safeStorage.set(KEY, JSON.stringify(s));
  else safeStorage.remove(KEY);
  const change: SessionChange = s ? { previous } : { previous, ended: opts.ended ?? "signed_out" };
  listeners.forEach((fn) => fn(change));
}

/** Calls `fn` whenever this tab signs in or out (including a 401 signing it out); returns the unsubscribe. */
export const onSessionChange = (fn: (change: SessionChange) => void) => subscribe(fn);

export function useSession() {
  const session = useSyncExternalStore(subscribe, getSession, () => null);
  const signOut = useCallback(() => setSession(null), []);
  return { session, email: session?.email ?? null, isAdmin: session?.isAdmin ?? false, signOut };
}
