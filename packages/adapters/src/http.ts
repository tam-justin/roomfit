/**
 * API Gateway REST (v1) proxy event and result, the subset Roomfit uses. Handlers are written against these
 * shapes; locally the Express gateway builds them, on AWS API Gateway does.
 */
export interface ApiEvent {
  resource: string;
  path: string;
  httpMethod: string;
  headers: Record<string, string | undefined>;
  queryStringParameters: Record<string, string | undefined> | null;
  pathParameters: Record<string, string | undefined> | null;
  body: string | null;
  isBase64Encoded: boolean;
  requestContext: {
    requestId: string;
    resourcePath?: string;
    httpMethod?: string;
    stage?: string;
    identity?: { sourceIp?: string; userAgent?: string };
    authorizer?: { claims?: Record<string, unknown> } | null;
  };
}

export interface ApiResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** Minimal Lambda context; handlers only use the request id fallback and remaining time. */
export interface LambdaContext {
  awsRequestId?: string;
  functionName?: string;
  getRemainingTimeInMillis?: () => number;
}

export type ApiHandler = (event: ApiEvent, ctx?: LambdaContext) => Promise<ApiResult>;

/** Step Functions task handlers take and return small JSON objects (IDs, statuses, storage keys). */
export type StepHandler<I, O> = (input: I, ctx?: LambdaContext) => Promise<O>;

export function header(event: ApiEvent, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(event.headers ?? {})) if (k.toLowerCase() === lower) return v;
  return undefined;
}
