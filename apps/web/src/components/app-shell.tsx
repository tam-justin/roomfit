import { Link, Outlet, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Activity, CircleUserRound, FlaskConical, LogIn, LogOut } from "lucide-react";
import { ThemeMenu } from "./theme-menu";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { cn } from "../lib/utils";
import { useSession } from "../lib/session";
import { authMode, browser, cognitoLogoutUrl } from "../lib/auth";
import { usePreferences } from "../lib/preferences";
import type { Units } from "../lib/units";
import { clearAllStashes } from "../features/rooms/unsavedStash";

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-2 font-semibold", className)}>
      <svg viewBox="0 0 32 32" className="size-7" aria-hidden>
        <rect width="32" height="32" rx="8" fill="var(--primary)" />
        <path d="M8 9h16v14H8z" fill="none" stroke="var(--primary-foreground)" strokeWidth="2.5" strokeLinejoin="round" />
        <path d="M8 17h6v6" fill="none" stroke="var(--primary-foreground)" strokeWidth="2.5" strokeLinejoin="round" />
      </svg>
      <span className="text-lg tracking-tight">Roomfit</span>
    </span>
  );
}

/** Account menu: who is signed in, units preference (synced to the account), status, admin drills, sign out. */
export function AccountMenu() {
  const { email, isAdmin, signOut } = useSession();
  const { units, setUnits } = usePreferences();
  const qc = useQueryClient();
  const navigate = useNavigate();
  if (!email) {
    return (
      <Button asChild variant="secondary" size="sm">
        <Link to="/signin">
          <LogIn />
          Sign in
        </Link>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="quiet" size="icon" aria-label="Account">
          <CircleUserRound />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="truncate text-sm text-foreground">{email}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Units</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={units} onValueChange={(v) => setUnits(v as Units)}>
          <DropdownMenuRadioItem value="imperial">Feet and inches</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="metric">Centimetres</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/status">
            <Activity />
            Service status
          </Link>
        </DropdownMenuItem>
        {isAdmin && (
          <DropdownMenuItem asChild>
            <Link to="/admin">
              <FlaskConical />
              Failure drills
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            // Signing out on purpose drops any edits kept through an expired session, too.
            clearAllStashes();
            signOut();
            qc.clear();
            // Cognito keeps its own login cookie; end that too, or "Sign in" would skip straight back in.
            let logout: string | null = null;
            try {
              logout = authMode() === "cognito" ? cognitoLogoutUrl() : null;
            } catch {
              logout = null;
            }
            if (logout) browser.go(logout);
            else navigate("/signin");
          }}
        >
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Header + centred content column for every page except the room workspace. */
export function AppShell() {
  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">
        Skip to content
      </a>
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-6 px-4">
          <Link to="/" className="rounded-md focus-visible:outline-2 focus-visible:outline-ring" aria-label="Roomfit, your rooms">
            <Logo />
          </Link>
          <div className="ml-auto flex items-center gap-1">
            <ThemeMenu />
            <AccountMenu />
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:py-10">
        <Outlet />
      </main>
    </div>
  );
}
