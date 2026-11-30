/**
 * Errors shared by adapters and handlers. Handlers map them to `{ error: { code, message, retryable } }`.
 * Messages are plain text meant for the user; they never contain SQL, URLs, tokens or provider bodies.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** The database can't be reached (real outage or the `database` failure switch). Always retryable. */
export class DbUnavailableError extends Error {
  readonly retryable = true;
  constructor(message = "The database is unavailable right now") {
    super(message);
    this.name = "DbUnavailableError";
  }
}

/** A failure injected by a failure switch (`lambda_error`). */
export class InjectedFailureError extends Error {
  constructor(readonly switchName: string) {
    super(`Injected failure (${switchName})`);
    this.name = "InjectedFailureError";
  }
}

/** Scan worker error. `retryable` decides whether the workflow retries (2/8/32 s) or fails at once. */
export class WorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "WorkerError";
  }
}

export function isRetryable(e: unknown): boolean {
  return e instanceof DbUnavailableError || ((e instanceof WorkerError || e instanceof AppError) && e.retryable);
}
