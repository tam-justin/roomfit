import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { LoaderCircle } from "lucide-react";
import { Button } from "../../components/ui/button";
import { finishSignIn } from "../../lib/auth";
import { safeNext } from "./SignInPage";

/** /auth/callback: the Cognito hosted UI comes back here with `?code&state`. */
export function AuthCallbackPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  // The code is single-use and the saved state is consumed, so run once (StrictMode mounts effects twice).
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    finishSignIn(params).then(
      (next) => navigate(safeNext(next), { replace: true }),
      (e: unknown) => setError(e instanceof Error ? e.message : "Sign-in didn't complete. Start again."),
    );
  }, [navigate, params]);

  if (error) {
    return (
      <div className="mx-auto grid max-w-sm justify-items-start gap-3 pt-6">
        <h1 className="text-2xl font-semibold tracking-tight">Couldn't sign you in</h1>
        <p role="alert" className="text-base text-muted-foreground">
          {error}
        </p>
        <Button asChild variant="primary">
          <Link to="/signin">Try again</Link>
        </Button>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-sm items-center gap-2 pt-6 text-base text-muted-foreground" role="status">
      <LoaderCircle className="size-4 animate-spin" />
      Signing you in…
    </div>
  );
}
