import { sessionFromIdToken, setSession } from "./session";

/**
 * How the browser signs in. `VITE_AUTH=dev` (the default) uses the API's dev login. `VITE_AUTH=cognito` sends
 * the user to the Cognito hosted UI with the authorization code flow + PKCE, then /auth/callback swaps the code
 * for tokens and keeps the ID token (API Gateway's Cognito authorizer checks ID tokens).
 */
export type AuthMode = "dev" | "cognito";

export function authMode(): AuthMode {
  return import.meta.env.VITE_AUTH === "cognito" ? "cognito" : "dev";
}

/** Leaving the app for Cognito. An object so tests can spy on it (jsdom can't navigate). */
export const browser = {
  go(url: string) {
    window.location.assign(url);
  },
};

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

interface CognitoConfig {
  domain: string;
  clientId: string;
  redirectUri: string;
}

function cognitoConfig(): CognitoConfig {
  const raw = import.meta.env.VITE_COGNITO_DOMAIN?.trim() ?? "";
  const domain = (/^https?:\/\//.test(raw) ? raw : raw && `https://${raw}`).replace(/\/+$/, "");
  const clientId = import.meta.env.VITE_COGNITO_CLIENT_ID?.trim() ?? "";
  const redirectUri = import.meta.env.VITE_COGNITO_REDIRECT_URI?.trim() || `${window.location.origin}/auth/callback`;
  if (!domain || !clientId) throw new AuthError("Sign-in isn't set up on this site (missing the Cognito domain or client ID).");
  return { domain, clientId, redirectUri };
}

const PENDING_KEY = "roomfit.oauth";
const SCOPES = "openid email profile";

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A PKCE code verifier: 32 random bytes as base64url (43 characters, within RFC 7636's 43–128). */
export function randomVerifier(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The S256 code challenge: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function readPending(): { state: string; verifier: string; next: string } | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_KEY);
    window.sessionStorage.removeItem(PENDING_KEY);
    const p = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    return p && typeof p.state === "string" && typeof p.verifier === "string"
      ? { state: p.state, verifier: p.verifier, next: typeof p.next === "string" ? p.next : "/" }
      : null;
  } catch {
    return null;
  }
}

/**
 * Go to the Cognito hosted UI. `provider: "Google"` skips straight to Google; without it the hosted UI shows its
 * email sign-in. `next` is where to land afterwards (checked again on the way back).
 */
export async function startSignIn({ next, provider }: { next: string; provider?: "Google" }): Promise<void> {
  const cfg = cognitoConfig();
  const verifier = randomVerifier();
  const state = randomVerifier();
  try {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, next }));
  } catch {
    throw new AuthError("Your browser is blocking storage this site needs to sign in. Allow site data and try again.");
  }
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: SCOPES,
    state,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  });
  if (provider) q.set("identity_provider", provider);
  browser.go(`${cfg.domain}/oauth2/authorize?${q.toString()}`);
}

/**
 * Finish the hosted-UI round trip on /auth/callback: check `state`, swap the code for tokens (public client,
 * no secret) and store the ID token as the session. Returns the saved return path (unchecked; the caller
 * passes it through `safeNext`).
 */
export async function finishSignIn(params: URLSearchParams): Promise<string> {
  const pending = readPending();
  const err = params.get("error");
  if (err) throw new AuthError(params.get("error_description") || "Sign-in was cancelled or failed. Try again.");
  const code = params.get("code");
  if (!pending || !code || params.get("state") !== pending.state) {
    throw new AuthError("This sign-in link has expired or didn't come from this browser. Start again.");
  }
  const cfg = cognitoConfig();
  let res: Response;
  try {
    res = await fetch(`${cfg.domain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: cfg.clientId,
        code,
        redirect_uri: cfg.redirectUri,
        code_verifier: pending.verifier,
      }).toString(),
    });
  } catch {
    throw new AuthError("Can't reach the sign-in service. Check your connection and try again.");
  }
  const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!res.ok || typeof body?.id_token !== "string") throw new AuthError("Sign-in didn't complete. Start again.");
  setSession(sessionFromIdToken(body.id_token));
  return pending.next;
}

/** Where sign-out goes in cognito mode: the hosted UI's logout, which comes back to this site's home page. */
export function cognitoLogoutUrl(): string {
  const cfg = cognitoConfig();
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: `${window.location.origin}/` });
  return `${cfg.domain}/logout?${q.toString()}`;
}
