import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  AppError,
  DbUnavailableError,
  header,
  identityFromEvent,
  InjectedFailureError,
  type ApiEvent,
  type ApiHandler,
  type ApiResult,
  type Identity,
  type LambdaContext,
} from "@roomfit/adapters";
import type { Deps } from "./deps.js";

/**
 * One wrapper per handler: CORS (exact origin allowlist, also on 4xx/5xx), unauthenticated preflight,
 * identity from `requestContext.authorizer.claims`, body size limit, the `lambda_error` failure switch,
 * error mapping to `{ error: { code, message, retryable } }` and exactly one JSON log line per request.
 */
export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Req {
  event: ApiEvent;
  requestId: string;
  identity: Identity | null;
  /** The signed-in caller, or 401. */
  user(): Identity;
  param(name: string): string;
  query(name: string): string | undefined;
  /** Parses the JSON body against a zod schema; 400 with a plain message on failure. */
  body<S extends z.ZodTypeAny>(schema: S): z.infer<S>;
  /** Raw parsed JSON body (or undefined). */
  json(): unknown;
  /** Adds the room id to the request's log line. */
  setRoom(roomId: string): void;
}

export interface HandlerOptions {
  /** No sign-in needed (health, shared view, dev login). */
  public?: boolean;
  maxBodyBytes?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLOW_HEADERS = "authorization,content-type,idempotency-key";
export const ALLOW_METHODS = "GET,POST,PUT,DELETE,OPTIONS";

export function corsHeaders(deps: Pick<Deps, "config">, event: ApiEvent): Record<string, string> {
  const origin = header(event, "origin");
  if (!origin || !deps.config.webOrigins.includes(origin)) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": ALLOW_HEADERS,
    "Access-Control-Allow-Methods": ALLOW_METHODS,
    "Access-Control-Max-Age": "600",
    "Access-Control-Expose-Headers": "x-request-id",
    Vary: "Origin",
  };
}

export const errorBody = (code: string, message: string, retryable = false, extra?: Record<string, unknown>) => ({
  ...extra,
  error: { code, message, retryable },
});

export const badRequest = (message: string, code = "invalid_request") => new AppError(400, code, message);
export const notFound = (what = "room") => new AppError(404, "not_found", `We couldn't find that ${what}.`);

function zodMessage(err: z.ZodError): string {
  const i = err.issues[0];
  if (!i) return "The request is not valid.";
  const path = i.path.join(".");
  return path ? `${path}: ${i.message}` : i.message;
}

export function apiHandler(deps: Deps, route: string, fn: (req: Req) => Promise<Reply>, opts: HandlerOptions = {}): ApiHandler {
  const maxBody = opts.maxBodyBytes ?? deps.config.limits.maxBodyBytes;
  return async (event: ApiEvent, ctx?: LambdaContext): Promise<ApiResult> => {
    const started = Date.now();
    const requestId = event.requestContext?.requestId || ctx?.awsRequestId || randomUUID();
    const cors = corsHeaders(deps, event);
    const identity = identityFromEvent(event);
    let roomId: string | null = event.pathParameters?.id ?? null;

    const finish = (status: number, body: unknown, headers: Record<string, string> = {}, code?: string): ApiResult => {
      deps.log.request({
        requestId,
        userId: identity?.userId ?? null,
        roomId,
        route,
        durationMs: Date.now() - started,
        outcome: status >= 500 ? "server_error" : status >= 400 ? "client_error" : "ok",
        status,
        ...(code ? { code } : {}),
      });
      return {
        statusCode: status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "x-request-id": requestId, ...cors, ...headers },
        body: body === undefined ? "" : JSON.stringify(body),
      };
    };

    if (event.httpMethod === "OPTIONS") return finish(204, undefined);

    let parsed: unknown;
    let parsedOnce = false;
    const rawBody = () => {
      if (event.body == null || event.body === "") return "";
      return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    };
    const req: Req = {
      event,
      requestId,
      identity,
      user() {
        if (!identity) throw new AppError(401, "unauthorized", "Please sign in to continue.");
        return identity;
      },
      param(name) {
        const v = event.pathParameters?.[name];
        if (!v) throw notFound();
        // Room ids are UUIDs; anything else can't exist (and must not reach the database as a bad cast).
        if (name === "id" && !UUID.test(v)) throw notFound();
        return v;
      },
      query: (name) => event.queryStringParameters?.[name] ?? undefined,
      json() {
        if (!parsedOnce) {
          parsedOnce = true;
          const text = rawBody();
          if (!text) parsed = undefined;
          else {
            try {
              parsed = JSON.parse(text);
            } catch {
              throw badRequest("The request body is not valid JSON.", "invalid_json");
            }
          }
        }
        return parsed;
      },
      body(schema) {
        const r = schema.safeParse(req.json() ?? {});
        if (!r.success) throw badRequest(zodMessage(r.error));
        return r.data;
      },
      setRoom(id) {
        roomId = id;
      },
    };

    try {
      if (!opts.public && !identity) throw new AppError(401, "unauthorized", "Please sign in to continue.");
      if (Buffer.byteLength(rawBody(), "utf8") > maxBody) {
        throw new AppError(413, "payload_too_large", `The request is too large (limit ${Math.round(maxBody / 1000)} KB).`);
      }
      if (await deps.failures.isOn("lambda_error", { userId: identity?.userId, target: route })) {
        throw new InjectedFailureError("lambda_error");
      }
      const out = await fn(req);
      return finish(out.status ?? 200, out.body, out.headers);
    } catch (e) {
      if (e instanceof AppError) {
        return finish(e.status, errorBody(e.code, e.message, e.retryable, e.details), e.status === 429 && e.details?.retryAfterSeconds ? { "Retry-After": String(e.details.retryAfterSeconds) } : {}, e.code);
      }
      if (e instanceof DbUnavailableError) {
        return finish(503, errorBody("database_unavailable", "We can't reach the database right now. Nothing was lost; please try again in a moment.", true), { "Retry-After": "5" }, "database_unavailable");
      }
      deps.log.error("handler error", { requestId, route, error: e });
      return finish(
        500,
        errorBody("internal", `Something went wrong on our side and nothing was saved. Please try again (request ID ${requestId}).`, true, { requestId }),
        {},
        e instanceof InjectedFailureError ? "injected_failure" : "internal",
      );
    }
  };
}

/**
 * Routes events to sub-handlers by `METHOD resource` (API Gateway's resource template, e.g. `/rooms/{id}`).
 * A path segment that isn't valid percent-encoding gets a 400 through the normal wrapper (CORS, log line).
 */
export function pathRouter(deps: Deps, routes: Record<string, ApiHandler>, fallback: ApiHandler): ApiHandler {
  const malformed = apiHandler(
    deps,
    "malformed path",
    async () => {
      throw badRequest("The address contains an invalid character sequence.");
    },
    { public: true },
  );
  const compiled = Object.entries(routes).map(([key, h]) => {
    const [method, resource] = key.split(" ") as [string, string];
    const names: string[] = [];
    const re = new RegExp(
      `^${resource.replace(/\{(\w+)\}/g, (_, n: string) => {
        names.push(n);
        return "([^/]+)";
      })}$`,
    );
    return { method, resource, re, names, h };
  });
  return async (event, ctx) => {
    const byResource = compiled.find((r) => r.method === event.httpMethod && r.resource === event.resource);
    if (byResource) return byResource.h(event, ctx);
    for (const r of compiled) {
      if (r.method !== event.httpMethod && !(event.httpMethod === "OPTIONS")) continue;
      const m = r.re.exec(event.path);
      if (!m) continue;
      const pathParameters: Record<string, string> = { ...(event.pathParameters ?? {}) } as Record<string, string>;
      try {
        r.names.forEach((n, i) => (pathParameters[n] = decodeURIComponent(m[i + 1]!)));
      } catch {
        return malformed({ ...event, pathParameters: null }, ctx);
      }
      return r.h({ ...event, resource: r.resource, pathParameters }, ctx);
    }
    return fallback(event, ctx);
  };
}
