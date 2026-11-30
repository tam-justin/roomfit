import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { apiError, mockApi, renderApp, signIn } from "../../test/api";
import { fakeIdToken, stubCognito } from "../../test/cognito";
import { getSession } from "../../lib/session";
import { browser } from "../../lib/auth";
import { api, ApiRequestError, isSessionEnded, SESSION_ENDED_MESSAGE } from "../../data/api";
import { AccountMenu } from "../../components/app-shell";
import { RequireAuth } from "./RequireAuth";
import { AuthCallbackPage } from "./AuthCallbackPage";
import { safeNext, SignInPage } from "./SignInPage";

describe("auth", () => {
  it("sends signed-out visitors to /signin and back to where they were", async () => {
    mockApi({
      "POST /auth/dev-login": { token: "tok-1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: { id: "u1", email: "dev@roomfit.local", isAdmin: true, units: "cm" } },
    });
    const user = userEvent.setup();
    renderApp(
      <RequireAuth>
        <p>Private room</p>
      </RequireAuth>,
      { path: "/rooms/abc", route: "/rooms/:id", routes: { "/signin": <SignInPage /> } },
    );
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Email"), "dev@roomfit.local");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Private room")).toBeInTheDocument();
    expect(getSession()).toMatchObject({ token: "tok-1", email: "dev@roomfit.local", isAdmin: true });
    // The account's units preference is applied on sign-in.
    expect(window.localStorage.getItem("roomfit.units")).toBe("metric");
  });

  it("sends the token as a Bearer header and signs out when it is rejected", async () => {
    signIn();
    const mock = mockApi({ "GET /me": apiError(401, "unauthorized", "Please sign in to continue.") });
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    expect(mock.calls[0]!.headers.Authorization).toBe("Bearer test-token");
    await waitFor(() => expect(getSession()).toBeNull());
  });

  it("a 401 says the session ended, never a server error, and is not retryable", async () => {
    // API Gateway's authorizer answers 401 with its own body, not Roomfit's error shape.
    for (const reply of [{ status: 401, body: { message: "Unauthorized" } }, apiError(401, "unauthorized", "Please sign in to continue.", true)]) {
      signIn();
      mockApi({ "PUT /rooms/:id/layout": reply });
      const e = await api.saveLayout("r1", 1, {} as never).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ApiRequestError);
      expect(e).toMatchObject({ status: 401, code: "session_ended", retryable: false, message: SESSION_ENDED_MESSAGE });
      expect(isSessionEnded(e)).toBe(true);
      expect((e as Error).message).not.toMatch(/server/i);
      await waitFor(() => expect(getSession()).toBeNull());
    }
  });

  it("an anonymous 401 keeps the API's message and is not a session that ended", async () => {
    mockApi({ "GET /shared/abc": apiError(401, "unauthorized", "Please sign in to continue.") });
    const e = await api.getShared("abc").catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, code: "unauthorized", retryable: false, message: "Please sign in to continue." });
    expect(isSessionEnded(e)).toBe(false);
  });
});

describe("return path after sign-in", () => {
  it.each([
    ["/\\evil.com"],
    ["//evil.com"],
    ["/.//evil.com"],
    ["/\\/evil.com"],
    ["https://evil.com/rooms"],
    ["javascript:alert(1)"],
    ["rooms/abc"],
    ["/signin?next=/x"],
    [null],
  ])("sends %s home", (next) => {
    expect(safeNext(next)).toBe("/");
  });

  it("keeps same-app paths with their query and hash", () => {
    expect(safeNext("/rooms/abc?tab=fit#plan")).toBe("/rooms/abc?tab=fit#plan");
    expect(safeNext("/")).toBe("/");
  });

  it("ignores a hostile next on the dev sign-in page", async () => {
    mockApi({
      "POST /auth/dev-login": { token: "tok-1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: { id: "u1", email: "a@b.co", isAdmin: false, units: "ft" } },
    });
    const user = userEvent.setup();
    renderApp(<SignInPage />, { path: `/signin?next=${encodeURIComponent("/\\evil.com")}`, route: "/signin", routes: { "/": <p>Home</p> } });
    await user.type(screen.getByLabelText("Email"), "a@b.co");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Home")).toBeInTheDocument();
  });
});

describe("cognito mode", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    stubCognito();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("dev mode (the default) still shows the email form", () => {
    vi.unstubAllEnvs();
    renderApp(<SignInPage />, { path: "/signin", route: "/signin" });
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  });

  it("the sign-in page offers Google and email, both via the hosted UI", async () => {
    const go = vi.spyOn(browser, "go").mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderApp(<SignInPage />, { path: "/signin?next=%2Frooms%2Fabc", route: "/signin" });
    expect(screen.queryByLabelText("Email")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1));
    expect(new URL(go.mock.calls[0]![0]).searchParams.get("identity_provider")).toBe("Google");
    expect(JSON.parse(window.sessionStorage.getItem("roomfit.oauth")!).next).toBe("/rooms/abc");
  });

  const callback = (next: string, state = "st-1") => {
    window.sessionStorage.setItem("roomfit.oauth", JSON.stringify({ state: "st-1", verifier: "ver-1".padEnd(43, "x"), next }));
    renderApp(<AuthCallbackPage />, {
      path: `/auth/callback?code=code-1&state=${state}`,
      route: "/auth/callback",
      routes: { "/rooms/:id": <p>Private room</p>, "/": <p>Home</p>, "/signin": <p>Sign-in page</p> },
    });
  };

  it("the callback swaps the code for tokens, stores the ID token and returns to the saved path", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const idToken = fakeIdToken({ email: "pat@example.com", exp, "cognito:groups": ["admin", "beta"] });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id_token: idToken, access_token: "acc", refresh_token: "ref", expires_in: 3600, token_type: "Bearer" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    callback("/rooms/abc");
    expect(await screen.findByText("Private room")).toBeInTheDocument();
    expect(getSession()).toEqual({ token: idToken, email: "pat@example.com", isAdmin: true, expiresAt: new Date(exp * 1000).toISOString() });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://roomfit.auth.us-east-1.amazoncognito.com/oauth2/token");
    const form = new URLSearchParams(String(init.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      client_id: "client123",
      code: "code-1",
      redirect_uri: "https://roomfit.example.com/auth/callback",
      code_verifier: "ver-1".padEnd(43, "x"),
    });
  });

  it("the callback won't return to another site", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id_token: fakeIdToken({ email: "a@b.co", exp: Date.now() / 1000 + 60 }) }))));
    callback("/\\evil.com");
    expect(await screen.findByText("Home")).toBeInTheDocument();
  });

  it("the callback rejects a mismatched state", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    callback("/rooms/abc", "forged");
    expect(await screen.findByRole("alert")).toHaveTextContent(/expired|didn't come from this browser/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSession()).toBeNull();
  });

  it("sign out clears the session and ends the hosted-UI session too", async () => {
    signIn();
    const go = vi.spyOn(browser, "go").mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderApp(<AccountMenu />);
    await user.click(screen.getByRole("button", { name: "Account" }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    expect(getSession()).toBeNull();
    const url = new URL(go.mock.calls[0]![0]);
    expect(`${url.origin}${url.pathname}`).toBe("https://roomfit.auth.us-east-1.amazoncognito.com/logout");
    expect(url.searchParams.get("client_id")).toBe("client123");
  });
});
