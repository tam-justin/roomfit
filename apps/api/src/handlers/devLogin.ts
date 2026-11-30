import { z } from "zod";
import { AppError } from "@roomfit/adapters";
import type { Deps } from "../deps.js";
import { apiHandler } from "../http.js";

/**
 * POST /auth/dev-login { email } — LOCAL ONLY. Issues a 12 h HS256 token shaped like a Cognito ID token
 * (`sub`, `email`, `cognito:groups` with `admin` for ADMIN_EMAILS, `token_use: "id"`). Not deployed on AWS,
 * where Cognito's hosted sign-in issues the tokens.
 */
const Body = z.object({ email: z.string().trim().toLowerCase().email("Enter an email address").max(200) });

export function makeDevLogin(deps: Deps) {
  return apiHandler(
    deps,
    "POST /auth/dev-login",
    async (req) => {
      if (deps.config.runtime !== "local" || !deps.devAuth) throw new AppError(404, "not_found", "No such route.");
      const { email } = req.body(Body);
      const { token, expiresAt, identity } = await deps.devAuth.issueToken(email);
      const user = await deps.repo.upsertUser({ userId: identity.userId, email: identity.email, isAdmin: identity.isAdmin });
      return { body: { token, expiresAt, user: { id: user.id, email: user.email, isAdmin: identity.isAdmin, units: user.units } } };
    },
    { public: true },
  );
}
