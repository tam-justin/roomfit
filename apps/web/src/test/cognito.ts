import { vi } from "vitest";

/** An unsigned JWT with these claims (the browser only decodes the payload). */
export function fakeIdToken(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(o));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  return `${b64({ alg: "RS256", kid: "k" })}.${b64(claims)}.sig`;
}

/** Turn on cognito mode with a test pool (undo with vi.unstubAllEnvs). */
export function stubCognito() {
  vi.stubEnv("VITE_AUTH", "cognito");
  vi.stubEnv("VITE_COGNITO_DOMAIN", "roomfit.auth.us-east-1.amazoncognito.com/");
  vi.stubEnv("VITE_COGNITO_CLIENT_ID", "client123");
  vi.stubEnv("VITE_COGNITO_REDIRECT_URI", "https://roomfit.example.com/auth/callback");
}
