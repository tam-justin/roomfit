import { useId, useState, type FormEvent } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import { Card } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Button } from "../../components/ui/button";
import { Badge } from "../../components/ui/badge";
import { api, ApiRequestError, fromApiUnits } from "../../data/api";
import { sessionFromDevLogin, setSession, useSession } from "../../lib/session";
import { usePreferences } from "../../lib/preferences";
import { authMode, startSignIn } from "../../lib/auth";

/**
 * Only same-app paths are allowed as the return target. The value is resolved the way the browser would
 * (so `/\evil.com` and `/.//evil.com` show up as another host) and must stay on this origin.
 */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith("/")) return "/";
  let url: URL;
  try {
    url = new URL(next, window.location.origin);
  } catch {
    return "/";
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (url.origin !== window.location.origin || path.startsWith("//") || path.includes("\\")) return "/";
  return path.startsWith("/signin") || path.startsWith("/auth/") ? "/" : path;
}

/**
 * Local dev sign-in. The API's dev login issues the same token shape as Cognito
 * will in production; here the user only types an email.
 */
export function SignInPage() {
  const id = useId();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const { session } = useSession();
  const { setUnits } = usePreferences();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setError("Enter an email address like you@school.edu");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const out = await api.devLogin(value);
      setSession(sessionFromDevLogin(out));
      setUnits(fromApiUnits(out.user.units), { silent: true });
      navigate(next, { replace: true });
    } catch (err) {
      setError(
        err instanceof ApiRequestError && err.status === 400
          ? err.message
          : err instanceof ApiRequestError && err.status === 404
            ? "Development sign-in is off on this server."
            : "The local API isn't answering. Start it with npm run dev and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (session && !busy) return <Navigate to={next} replace />;
  if (authMode() === "cognito") return <HostedSignIn next={next} />;

  return (
    <div className="mx-auto grid max-w-sm gap-6 pt-6">
      <div className="grid gap-2">
        <Badge tone="outline" className="justify-self-start">
          Development sign-in
        </Badge>
        <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
        <p className="text-base text-muted-foreground">Use any email. Rooms are saved to that address on this machine.</p>
      </div>
      <Card className="p-5">
        <form onSubmit={submit} className="grid gap-4" noValidate>
          <div className="grid gap-1.5">
            <Label htmlFor={id}>Email</Label>
            <Input
              id={id}
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-err` : undefined}
            />
            {error && (
              <p id={`${id}-err`} role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
          </div>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy && <LoaderCircle className="animate-spin" />}
            Sign in
          </Button>
        </form>
      </Card>
    </div>
  );
}

/** Cognito sign-in: both buttons leave for the hosted UI; Google skips its chooser. */
function HostedSignIn({ next }: { next: string }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"google" | "email" | null>(null);

  const go = async (which: "google" | "email") => {
    setError(null);
    setBusy(which);
    try {
      await startSignIn({ next, provider: which === "google" ? "Google" : undefined });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start sign-in. Try again.");
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto grid max-w-sm gap-6 pt-6">
      <div className="grid gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
        <p className="text-base text-muted-foreground">Your rooms are saved to your account.</p>
      </div>
      <Card className="grid gap-3 p-5">
        <Button variant="primary" disabled={busy !== null} onClick={() => void go("google")}>
          {busy === "google" && <LoaderCircle className="animate-spin" />}
          Continue with Google
        </Button>
        <Button disabled={busy !== null} onClick={() => void go("email")}>
          {busy === "email" && <LoaderCircle className="animate-spin" />}
          Continue with email
        </Button>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </Card>
    </div>
  );
}
