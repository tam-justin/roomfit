import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authMode, browser, cognitoLogoutUrl, finishSignIn, pkceChallenge, randomVerifier, startSignIn } from "./auth";
import { getSession, sessionFromDevLogin, sessionFromIdToken } from "./session";
import { fakeIdToken, stubCognito } from "../test/cognito";

beforeEach(() => window.sessionStorage.clear());
afterEach(() => vi.unstubAllEnvs());

describe("PKCE", () => {
  it("makes a 43-character base64url verifier", () => {
    const v = randomVerifier();
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomVerifier()).not.toBe(v);
  });

  it("the S256 challenge is base64url(SHA-256(verifier)) with no padding", async () => {
    // Expected value from Node: crypto.createHash("sha256").update(verifier).digest("base64url").
    expect(await pkceChallenge("dBjftJeZ4CVP-mJ92K9Kw2ZOpTBTPDJq2dk4hy3h1n3o")).toBe("N1KaJ5n3w2Sc0BLEOav4_cl1SqdEK_7aIeKVZL7QvdA");
  });
});

describe("cognito sign-in", () => {
  it("is off unless VITE_AUTH=cognito", () => {
    expect(authMode()).toBe("dev");
    stubCognito();
    expect(authMode()).toBe("cognito");
  });

  it("sends the user to the hosted UI with the code flow, PKCE and a stored state", async () => {
    stubCognito();
    const go = vi.spyOn(browser, "go").mockImplementation(() => undefined);
    await startSignIn({ next: "/rooms/abc", provider: "Google" });
    const url = new URL(go.mock.calls[0]![0]);
    expect(`${url.origin}${url.pathname}`).toBe("https://roomfit.auth.us-east-1.amazoncognito.com/oauth2/authorize");
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("client123");
    expect(q.get("redirect_uri")).toBe("https://roomfit.example.com/auth/callback");
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("identity_provider")).toBe("Google");
    expect(q.get("code_challenge_method")).toBe("S256");
    const saved = JSON.parse(window.sessionStorage.getItem("roomfit.oauth")!) as { state: string; verifier: string; next: string };
    expect(q.get("state")).toBe(saved.state);
    expect(q.get("code_challenge")).toBe(await pkceChallenge(saved.verifier));
    expect(saved.next).toBe("/rooms/abc");
    go.mockRestore();
  });

  it("the email option leaves the provider choice to the hosted UI", async () => {
    stubCognito();
    const go = vi.spyOn(browser, "go").mockImplementation(() => undefined);
    await startSignIn({ next: "/" });
    expect(new URL(go.mock.calls[0]![0]).searchParams.has("identity_provider")).toBe(false);
    go.mockRestore();
  });

  it("rejects a callback whose state doesn't match, without calling the token endpoint", async () => {
    stubCognito();
    window.sessionStorage.setItem("roomfit.oauth", JSON.stringify({ state: "good", verifier: "v".repeat(43), next: "/" }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(finishSignIn(new URLSearchParams({ code: "c1", state: "evil" }))).rejects.toThrow(/expired|didn't come from this browser/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSession()).toBeNull();
    // The pending state is single-use.
    expect(window.sessionStorage.getItem("roomfit.oauth")).toBeNull();
  });

  it("logs out through the hosted UI back to this site", () => {
    stubCognito();
    const url = new URL(cognitoLogoutUrl());
    expect(`${url.origin}${url.pathname}`).toBe("https://roomfit.auth.us-east-1.amazoncognito.com/logout");
    expect(url.searchParams.get("client_id")).toBe("client123");
    expect(url.searchParams.get("logout_uri")).toBe(`${window.location.origin}/`);
  });
});

describe("session sources", () => {
  it("reads email, expiry and the admin group from an ID token", () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = fakeIdToken({ email: "zoë@example.com", exp, "cognito:groups": ["admin"] });
    expect(sessionFromIdToken(token)).toEqual({ token, email: "zoë@example.com", isAdmin: true, expiresAt: new Date(exp * 1000).toISOString() });
    expect(sessionFromIdToken(fakeIdToken({ email: "a@b.co", exp })).isAdmin).toBe(false);
    expect(() => sessionFromIdToken("not-a-jwt")).toThrow();
  });

  it("reads the dev-login reply", () => {
    expect(sessionFromDevLogin({ token: "t", expiresAt: "2030-01-01T00:00:00.000Z", user: { email: "a@b.co", isAdmin: false } })).toEqual({
      token: "t",
      email: "a@b.co",
      isAdmin: false,
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
  });
});
