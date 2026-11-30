import { randomUUID } from "node:crypto";
import type { ApiEvent, ApiResult, DevAuth } from "@roomfit/adapters";
import type { App } from "../app.js";
import { corsHeaders, errorBody } from "../http.js";
import { ROUTES, type RouteDef } from "../routes.js";

/**
 * A tiny local API Gateway: matches the route table, builds a REST v1 proxy event, runs the dev-JWT verifier
 * as the "authorizer" (filling `requestContext.authorizer.claims`) for non-public routes, and invokes the
 * Lambda-shaped handler. The Express server and the tests both go through here.
 */
export interface GatewayRequest {
  method: string;
  path: string;
  headers?: Record<string, string | undefined>;
  query?: Record<string, string | undefined>;
  body?: string | null;
  sourceIp?: string;
}

const compiled = ROUTES.map((r) => {
  const names: string[] = [];
  const re = new RegExp(
    `^${r.resource.replace(/\{(\w+)\}/g, (_, n: string) => {
      names.push(n);
      return "([^/]+)";
    })}/?$`,
  );
  return { ...r, re, names };
});

function match(method: string, path: string): { route: RouteDef; params: Record<string, string> } | "method" | null {
  let pathMatched = false;
  for (const r of compiled) {
    const m = r.re.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method && method !== "OPTIONS") continue;
    const params: Record<string, string> = {};
    r.names.forEach((n, i) => {
      try {
        params[n] = decodeURIComponent(m[i + 1]!);
      } catch {
        params[n] = m[i + 1]!;
      }
    });
    return { route: r, params };
  }
  return pathMatched ? "method" : null;
}

export function createGateway(app: App, devAuth: DevAuth | null = app.deps.devAuth) {
  return async function invoke(req: GatewayRequest): Promise<ApiResult> {
    const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const requestId = randomUUID();
    const method = req.method.toUpperCase();
    const m = match(method, req.path);
    const baseEvent: ApiEvent = {
      resource: typeof m === "object" && m ? m.route.resource : req.path,
      path: req.path,
      httpMethod: method,
      headers,
      queryStringParameters: req.query && Object.keys(req.query).length ? req.query : null,
      pathParameters: typeof m === "object" && m && Object.keys(m.params).length ? m.params : null,
      body: req.body ?? null,
      isBase64Encoded: false,
      requestContext: {
        requestId,
        resourcePath: typeof m === "object" && m ? m.route.resource : req.path,
        httpMethod: method,
        stage: "local",
        identity: { sourceIp: req.sourceIp ?? "127.0.0.1", userAgent: headers["user-agent"] },
        authorizer: null,
      },
    };
    const reply = (status: number, body: unknown): ApiResult => ({
      statusCode: status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "x-request-id": requestId, ...corsHeaders(app.deps, baseEvent) },
      body: JSON.stringify(body),
    });
    if (!m || m === "method" || (m.route.localOnly && app.deps.config.runtime !== "local")) {
      if (method === "OPTIONS" && m) return { ...reply(204, null), body: "" };
      return m === "method" ? reply(405, errorBody("method_not_allowed", "That method isn't allowed here.")) : reply(404, errorBody("not_found", "No such route."));
    }
    // CORS preflight is never authenticated (API Gateway's OPTIONS mock integration).
    if (method !== "OPTIONS" && !m.route.public) {
      const auth = headers.authorization;
      const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : null;
      const claims = token && devAuth ? await devAuth.verifyToken(token) : null;
      if (!claims) return reply(401, errorBody("unauthorized", "Please sign in to continue."));
      baseEvent.requestContext.authorizer = { claims };
    }
    return app.handlers[m.route.handler](baseEvent, { awsRequestId: requestId });
  };
}

export type Gateway = ReturnType<typeof createGateway>;
