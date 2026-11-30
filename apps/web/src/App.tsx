import { lazy, Suspense, type ReactNode } from "react";
import { createBrowserRouter, Link, RouterProvider, type RouteObject } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppShell } from "./components/app-shell";
import { Toaster } from "./components/ui/sonner";
import { TooltipProvider } from "./components/ui/tooltip";
import { Button } from "./components/ui/button";
import { PreferencesProvider } from "./lib/preferences";
import { getSession, onSessionChange } from "./lib/session";
import type { Units } from "./lib/units";
import { api, ApiRequestError, toApiUnits } from "./data/api";
import { RoomsPage } from "./features/rooms/RoomsPage";
import { RoomPage, WorkspaceSkeleton } from "./features/rooms/RoomPage";
import { SharedPage } from "./features/rooms/SharedPage";
import { UploadPage } from "./features/upload/UploadPage";
import { SignInPage } from "./features/auth/SignInPage";
import { AuthCallbackPage } from "./features/auth/AuthCallbackPage";
import { RequireAuth } from "./features/auth/RequireAuth";
import { StatusPage } from "./features/status/StatusPage";
import { AdminPage } from "./features/admin/AdminPage";

function NotFound() {
  return (
    <div className="grid justify-items-start gap-3">
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-base text-muted-foreground">Check the address, or go back to your rooms.</p>
      <Button asChild variant="primary">
        <Link to="/">Your rooms</Link>
      </Button>
    </div>
  );
}

// DEV ONLY: synthetic rooms at /dev/room/:n. Not registered (or bundled) in production builds.
const DevRoomPage = import.meta.env.DEV ? lazy(() => import("./dev/DevRoomPage")) : null;

const signedIn = (el: ReactNode) => <RequireAuth>{el}</RequireAuth>;

export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    children: [
      { path: "/", element: signedIn(<RoomsPage />) },
      { path: "/rooms/new", element: signedIn(<UploadPage />) },
      { path: "/admin", element: signedIn(<AdminPage />) },
      { path: "/signin", element: <SignInPage /> },
      { path: "/auth/callback", element: <AuthCallbackPage /> },
      { path: "/status", element: <StatusPage /> },
      { path: "*", element: <NotFound /> },
    ],
  },
  { path: "/rooms/:id", element: signedIn(<RoomPage />) },
  { path: "/s/:code", element: <SharedPage /> },
  ...(DevRoomPage
    ? [
        {
          path: "/dev/room/:n",
          element: (
            <Suspense fallback={<WorkspaceSkeleton />}>
              <DevRoomPage />
            </Suspense>
          ),
        },
      ]
    : []),
];

const router = createBrowserRouter(routes);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      // Retry only what the API says is worth retrying (and never 4xx).
      retry: (count, e) => count < 2 && (!(e instanceof ApiRequestError) || (e.retryable && e.status !== 401)),
    },
  },
});

// A session the API refused (401) ends without the account menu: drop the cached rooms there too, so the next
// account to sign in on this tab can't see the last one's data.
onSessionChange((c) => {
  if (c.ended === "expired") queryClient.clear();
});

/** A units change is instant locally; the account copy follows in the background. */
function syncUnits(u: Units) {
  if (getSession()) void api.setUnits(toApiUnits(u)).catch(() => undefined);
}

export function App() {
  return (
    <PreferencesProvider onUnitsChange={syncUnits}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delayDuration={300}>
          <RouterProvider router={router} />
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </PreferencesProvider>
  );
}
