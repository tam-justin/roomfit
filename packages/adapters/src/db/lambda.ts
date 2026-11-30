import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DbUnavailableError } from "../errors.js";
import type { Logger } from "../log.js";
import { REPOSITORY_OPS, type Repository } from "./types.js";

/** One synchronous invoke of the internal `db` Lambda. */
export type DbInvoke = (functionName: string, payload: string, opts?: { abortSignal?: AbortSignal }) => Promise<{ payload: string; functionError?: string }>;

export interface LambdaRepositoryOptions {
  functionName: string;
  /** The `dbProbe` Lambda: `ping` goes there instead of `functionName` (keeps probe failures out of `db`'s errors). */
  probeFunctionName?: string;
  /** Tests: replaces the Lambda client. */
  invoke?: DbInvoke;
  log?: Logger;
  /** How long one invoke may take before it counts as "database unavailable" (default 20 s, below callers' 28 s). */
  timeoutMs?: number;
}

/** Invoke errors that mean "couldn't reach the db Lambda right now" (retryable), as opposed to a setup mistake. */
const TRANSIENT_NAMES = new Set([
  "TooManyRequestsException",
  "ThrottlingException",
  "ServiceException",
  "ServiceUnavailableException",
  "EC2ThrottledException",
  "EC2UnexpectedException",
  "ENILimitReachedException",
  "SubnetIPAddressLimitReachedException",
  // A VPC function that is Pending/Inactive becomes ready again by itself.
  "ResourceNotReadyException",
  "ResourceConflictException",
  "TimeoutError",
  "RequestTimeout",
  "AbortError",
]);
/** Network-level failures (no AWS error name), matched on the message. */
const TRANSIENT_MESSAGE = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up)\b/;

/**
 * The repository for outside-VPC Lambdas: every named op is a synchronous invoke of the internal `db` Lambda
 * (inside the VPC) with `{ op, args }`; the result comes back as JSON. Domain outcomes are already tagged results.
 * Errors: the db Lambda's `DbUnavailableError` (by error type) and any failure to reach the db Lambda (throttling,
 * network, cold start timeout) become DbUnavailableError (503, retryable); any other error is a plain Error.
 */
export function createLambdaRepository(opts: LambdaRepositoryOptions): Repository {
  const invoke = opts.invoke ?? defaultInvoke(opts.timeoutMs ?? 20_000);
  const repo: Record<string, unknown> = {
    async close() {},
  };
  for (const op of REPOSITORY_OPS) {
    repo[op] = async (args: unknown = {}) => {
      let out: { payload: string; functionError?: string };
      // `ping({ timeoutMs })`: the caller's own short budget. The request is aborted (not left running into the next
      // invocation of a frozen Lambda) and counts as unavailable without an error line; the caller logs the skip.
      const budget = op === "ping" ? (args as { timeoutMs?: unknown } | null)?.timeoutMs : undefined;
      const abort = typeof budget === "number" && budget > 0 ? new AbortController() : null;
      const timer = abort ? setTimeout(() => abort.abort(), budget as number) : undefined;
      try {
        out = await invoke(op === "ping" && opts.probeFunctionName ? opts.probeFunctionName : opts.functionName, JSON.stringify({ op, args }), abort ? { abortSignal: abort.signal } : undefined);
      } catch (e) {
        if (abort?.signal.aborted) throw new DbUnavailableError();
        const name = (e as { name?: string })?.name ?? "Error";
        const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        // Only the error name: never the payload (it can hold user data).
        opts.log?.error("db Lambda invoke failed", { op, error: name, status });
        if (TRANSIENT_NAMES.has(name) || TRANSIENT_MESSAGE.test(String((e as Error)?.message ?? "")) || (status !== undefined && status >= 500)) throw new DbUnavailableError();
        // ResourceNotFound (wrong DB_FUNCTION_NAME), AccessDenied (LabRole can't invoke): a setup mistake, not an outage.
        throw new Error(`db.${op}: could not invoke the db Lambda (${name})`);
      } finally {
        clearTimeout(timer);
      }
      const body = parse(out.payload);
      if (out.functionError) {
        const err = (body ?? {}) as { errorType?: unknown; errorMessage?: unknown };
        if (err.errorType === "DbUnavailableError") throw new DbUnavailableError(typeof err.errorMessage === "string" ? err.errorMessage : undefined);
        // A db Lambda timeout or crash is the database being unreachable from the caller's point of view.
        if (err.errorType === "Sandbox.Timedout" || /Task timed out/i.test(String(err.errorMessage ?? ""))) throw new DbUnavailableError();
        opts.log?.error("db Lambda op failed", { op, errorType: err.errorType ?? out.functionError });
        // The db Lambda couldn't start (import error, crashed runtime): unavailable, retryable.
        if (typeof err.errorType === "string" && err.errorType.startsWith("Runtime.")) throw new DbUnavailableError();
        throw new Error(`db.${op} failed: ${typeof err.errorType === "string" ? err.errorType : out.functionError}`);
      }
      return body;
    };
  }
  return repo as unknown as Repository;
}

function parse(payload: string): unknown {
  if (!payload) return null;
  try {
    return JSON.parse(payload);
  } catch {
    throw new Error("db Lambda returned a non-JSON payload");
  }
}

export function defaultInvoke(timeoutMs: number, endpoint?: string): DbInvoke {
  let client: LambdaClient | null = null;
  const decoder = new TextDecoder();
  return async (functionName, payload, invokeOpts) => {
    client ??= new LambdaClient({
      ...(endpoint ? { endpoint, region: "us-east-1", credentials: { accessKeyId: "test", secretAccessKey: "test" } } : {}),
      // Below the callers' 28 s Lambda timeout, so a hung db Lambda becomes a clean 503 instead of a gateway 5xx.
      // Without throwOnRequestTimeout the SDK only logs a warning and keeps waiting.
      requestHandler: { requestTimeout: timeoutMs, throwOnRequestTimeout: true },
      // No SDK retries: a retried invoke could run a non-idempotent op twice (rate counters, chat turns).
      // Callers and the workflow retry on DbUnavailableError instead.
      maxAttempts: 1,
    });
    const out = await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: new TextEncoder().encode(payload) }), { abortSignal: invokeOpts?.abortSignal });
    return { payload: out.Payload ? decoder.decode(out.Payload) : "", functionError: out.FunctionError };
  };
}
