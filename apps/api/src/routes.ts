/**
 * The API route table: API Gateway resource template → handler (Lambda) name. The local gateway uses it to
 * build REST v1 events; serverless.yml follows the same table to create API Gateway resources and integrations.
 * `public` routes skip the Cognito authorizer (and the local dev-JWT authorizer).
 * `vpc` marks handlers that run inside the VPC on AWS (database only, no internet).
 */
export type HandlerName = "health" | "devLogin" | "createRoom" | "startScan" | "rooms" | "chat" | "product" | "adminFailures";

export interface RouteDef {
  method: "GET" | "POST" | "PUT" | "DELETE";
  resource: string;
  handler: HandlerName;
  public?: boolean;
  localOnly?: boolean;
}

export const HANDLER_PLACEMENT: Record<HandlerName, "vpc" | "outside"> = {
  rooms: "vpc",
  health: "outside",
  devLogin: "outside",
  createRoom: "outside",
  startScan: "outside",
  chat: "outside",
  product: "outside",
  adminFailures: "outside",
};

export const ROUTES: RouteDef[] = [
  { method: "GET", resource: "/health", handler: "health", public: true },
  { method: "GET", resource: "/status", handler: "health", public: true },
  { method: "POST", resource: "/auth/dev-login", handler: "devLogin", public: true, localOnly: true },
  { method: "GET", resource: "/me", handler: "rooms" },
  { method: "PUT", resource: "/me/units", handler: "rooms" },
  { method: "GET", resource: "/rooms", handler: "rooms" },
  { method: "POST", resource: "/rooms", handler: "createRoom" },
  { method: "GET", resource: "/rooms/{id}", handler: "rooms" },
  { method: "DELETE", resource: "/rooms/{id}", handler: "rooms" },
  { method: "POST", resource: "/rooms/{id}/scan", handler: "startScan" },
  { method: "PUT", resource: "/rooms/{id}/layout", handler: "rooms" },
  { method: "GET", resource: "/rooms/{id}/versions", handler: "rooms" },
  { method: "GET", resource: "/rooms/{id}/versions/{version}", handler: "rooms" },
  { method: "POST", resource: "/rooms/{id}/undo", handler: "rooms" },
  { method: "POST", resource: "/rooms/{id}/fit", handler: "rooms" },
  { method: "POST", resource: "/rooms/{id}/share", handler: "rooms" },
  { method: "DELETE", resource: "/rooms/{id}/share", handler: "rooms" },
  { method: "GET", resource: "/rooms/{id}/chat", handler: "rooms" },
  { method: "POST", resource: "/rooms/{id}/chat", handler: "chat" },
  { method: "GET", resource: "/rooms/{id}/chat/{turnId}", handler: "chat" },
  { method: "POST", resource: "/rooms/{id}/chat/confirm", handler: "chat" },
  { method: "POST", resource: "/rooms/{id}/product", handler: "product" },
  { method: "GET", resource: "/rooms/{id}/product/{lookupId}", handler: "product" },
  { method: "GET", resource: "/shared/{code}", handler: "rooms", public: true },
  { method: "GET", resource: "/admin/failures", handler: "adminFailures" },
  { method: "POST", resource: "/admin/failures", handler: "adminFailures" },
];
