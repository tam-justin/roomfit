import type { ApiEvent, LambdaContext } from "@roomfit/adapters";
import { getApp } from "../lambda.js";

/**
 * LOCAL ONLY: entry points that exist only in the `local` stage of serverless.yml (serverless-offline).
 * They are never part of the AWS deploy.
 */

/** `POST /auth/dev-login`, the `localOnly` row of ROUTES. Refuses to work unless RUNTIME=local. */
export const devLogin = async (e: ApiEvent, c?: LambdaContext) => (await getApp()).handlers.devLogin(e, c);

/** The REQUEST authorizer event API Gateway (and serverless-offline) sends. */
interface AuthorizerEvent {
  methodArn: string;
  headers?: Record<string, string | undefined> | null;
}

/**
 * Stand-in for the Cognito authorizer: serverless-offline can't check Cognito tokens, so this runs the same
 * dev-token check as the `npm run dev` gateway (apps/api/src/local/gateway.ts). A bad or missing token is
 * refused with "Unauthorized" (API Gateway's 401) before any handler runs. On success serverless-offline puts the
 * token's claims at `requestContext.authorizer.claims`, where the handlers read the caller.
 */
export const authorizer = async (event: AuthorizerEvent) => {
  const { deps } = await getApp();
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const auth = headers.authorization;
  const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
  const claims = token && deps.devAuth ? await deps.devAuth.verifyToken(token) : null;
  if (!claims || typeof claims.sub !== "string") throw new Error("Unauthorized");
  return {
    principalId: claims.sub,
    policyDocument: { Version: "2012-10-17", Statement: [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: event.methodArn }] },
  };
};
