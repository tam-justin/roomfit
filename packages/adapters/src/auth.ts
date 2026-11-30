import { createHash } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { devAuthSecretProblem } from "./config.js";
import type { ApiEvent } from "./http.js";

/**
 * Identity. Handlers read the caller ONLY from `requestContext.authorizer.claims`, the place API Gateway's
 * Cognito authorizer puts the verified ID token claims. Locally the Express gateway runs `verifyToken` below as
 * the "authorizer" and fills the same field. Dev tokens are HS256 JWTs shaped like a Cognito ID token.
 * On AWS: `issueToken` is not used (Cognito hosted sign-in issues tokens) and the authorizer is API Gateway's.
 */
export interface Identity {
  userId: string;
  email: string;
  groups: string[];
  isAdmin: boolean;
}

export type Claims = Record<string, unknown>;

export const DEV_TOKEN_HOURS = 12;
const ISSUER = "roomfit-dev";

export function devUserId(email: string): string {
  return `dev-${createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 24)}`;
}

/** `cognito:groups` arrives as an array (JWT) or a string like "admin" / "[admin, users]" (API Gateway claims). */
export function parseGroups(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== "string") return [];
  return v
    .replace(/^\[|\]$/g, "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function identityFromClaims(claims: Claims | null | undefined): Identity | null {
  if (!claims) return null;
  const sub = claims.sub;
  if (typeof sub !== "string" || !sub) return null;
  if (claims.token_use !== undefined && claims.token_use !== "id") return null;
  const groups = parseGroups(claims["cognito:groups"]);
  return { userId: sub, email: typeof claims.email === "string" ? claims.email : "", groups, isAdmin: groups.includes("admin") };
}

export function identityFromEvent(event: ApiEvent): Identity | null {
  return identityFromClaims(event.requestContext.authorizer?.claims as Claims | undefined);
}

export interface DevAuth {
  issueToken(email: string): Promise<{ token: string; expiresAt: string; identity: Identity }>;
  /** The local "authorizer": verifies a bearer token and returns its claims, or null. */
  verifyToken(token: string): Promise<Claims | null>;
}

export function createDevAuth(opts: { secret: string; adminEmails: string[]; hours?: number }): DevAuth {
  // HS256 with a guessable or short key lets anyone mint tokens for any user.
  const problem = devAuthSecretProblem(opts.secret);
  if (problem) throw new Error(`${problem}. Generate one with: openssl rand -base64 48`);
  const key = new TextEncoder().encode(opts.secret);
  const hours = opts.hours ?? DEV_TOKEN_HOURS;
  return {
    async issueToken(email) {
      const clean = email.trim().toLowerCase();
      const sub = devUserId(clean);
      const groups = opts.adminEmails.includes(clean) ? ["admin"] : [];
      const exp = Math.floor(Date.now() / 1000) + hours * 3600;
      const token = await new SignJWT({ email: clean, "cognito:groups": groups, token_use: "id", email_verified: true })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" })
        .setSubject(sub)
        .setIssuer(ISSUER)
        .setAudience("roomfit-web")
        .setIssuedAt()
        .setExpirationTime(exp)
        .sign(key);
      return { token, expiresAt: new Date(exp * 1000).toISOString(), identity: { userId: sub, email: clean, groups, isAdmin: groups.includes("admin") } };
    },
    async verifyToken(token) {
      try {
        const { payload } = await jwtVerify(token, key, { issuer: ISSUER, audience: "roomfit-web", algorithms: ["HS256"] });
        if (payload.token_use !== "id") return null;
        return payload as Claims;
      } catch {
        return null;
      }
    },
  };
}
