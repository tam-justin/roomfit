import { onTestFinished, vi } from "vitest";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import type { ReactNode } from "react";
import { PreferencesProvider } from "../lib/preferences";
import { setSession } from "../lib/session";
import { TooltipProvider } from "../components/ui/tooltip";
import { Toaster } from "../components/ui/sonner";

/**
 * A tiny fetch mock for API tests (no MSW). Routes are "METHOD /path" with `:param` segments, matched against
 * the URL after the /api prefix. A handler returns `{ status, body }` (status defaults to 200) or a plain body.
 */
export interface MockCall {
  method: string;
  path: string;
  /** Parsed JSON request body (loosely typed so tests can poke at it). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Record<string, string>;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: { params: Record<string, string>; body: any; call: MockCall }) => unknown;

export function mockApi(routes: Record<string, Handler | object>) {
  const calls: MockCall[] = [];
  const table = Object.entries(routes).map(([key, h]) => {
    const [method, pattern] = key.split(" ") as [string, string];
    const names: string[] = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, n: string) => (names.push(n), "([^/]+)"))}$`);
    return { method, re, names, h, key };
  });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname.replace(/^\/api/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call: MockCall = { method, path, body, headers: { ...(init?.headers as Record<string, string>) } };
    calls.push(call);
    const route = table.find((r) => r.method === method && r.re.test(path));
    if (!route) return json(404, { error: { code: "not_found", message: `No mock for ${method} ${path}`, retryable: false } });
    const m = route.re.exec(path)!;
    const params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
    const raw = typeof route.h === "function" ? await (route.h as Handler)({ params, body, call }) : route.h;
    const reply = (raw && typeof raw === "object" && ("status" in raw || "body" in raw) ? raw : { body: raw }) as { status?: number; body?: unknown };
    return json(reply.status ?? 200, reply.body);
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    fetch: fetchMock,
    /** Calls matching "METHOD /path" exactly. */
    called: (key: string) => calls.filter((c) => `${c.method} ${c.path}` === key),
  };
}

export const apiError = (status: number, code: string, message: string, retryable = false, extra: Record<string, unknown> = {}) => ({
  status,
  body: { ...extra, error: { code, message, retryable } },
});

function json(status: number, body: unknown): Response {
  return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function signIn(opts: { isAdmin?: boolean; email?: string } = {}) {
  setSession({ token: "test-token", email: opts.email ?? "dev@roomfit.local", isAdmin: opts.isAdmin ?? false, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
}

/** Renders `ui` at `path` with the app's providers; `routes` adds sibling routes to land on after navigation. */
export function renderApp(ui: ReactNode, { path = "/", route = "/", routes = {} as Record<string, ReactNode> } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  // A data router, like the app's, so pages can use data-router hooks (useBlocker). Disposed after the test
  // (its history listener and any pending navigation), after testing-library's cleanup has unmounted the tree.
  const router = createMemoryRouter([{ path: route, element: ui }, ...Object.entries(routes).map(([p, el]) => ({ path: p, element: el }))], {
    initialEntries: [path],
  });
  onTestFinished(() => router.dispose());
  return render(
    <PreferencesProvider>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RouterProvider router={router} />
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </PreferencesProvider>,
  );
}
