/**
 * JSON logger: one line per event. Locally stdout/stderr; on AWS the same lines go to CloudWatch Logs,
 * where the Logs Insights queries read them. Never log signed URLs, tokens, images or prompts:
 * `redact` drops values that look like them, whatever the field is called.
 */
export interface RequestLogLine {
  requestId: string;
  userId: string | null;
  roomId: string | null;
  route: string;
  durationMs: number;
  outcome: "ok" | "client_error" | "server_error";
  status: number;
  code?: string;
}

export interface Logger {
  request(line: RequestLogLine): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export type LogSink = (line: string, level: "info" | "warn" | "error") => void;

const SECRET_KEY = /token|authorization|secret|password|signature|credential|cookie|^url$|signedurl|presigned/i;
const SECRET_VALUE = /X-Amz-Signature|X-Amz-Credential|^Bearer\s|^eyJ[A-Za-z0-9_-]{10,}\.|data:image\//i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[deep]";
  if (typeof value === "string") return SECRET_VALUE.test(value) ? "[redacted]" : value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    return out;
  }
  return value;
}

const defaultSink: LogSink = (line, level) => (level === "info" ? process.stdout : process.stderr).write(`${line}\n`);

export function createLogger(sink: LogSink = defaultSink): Logger {
  const emit = (level: "info" | "warn" | "error", fields: Record<string, unknown>) =>
    sink(JSON.stringify({ time: new Date().toISOString(), level, ...(redact(fields) as object) }), level);
  return {
    request: (line) => emit(line.outcome === "server_error" ? "error" : "info", { kind: "request", ...line }),
    info: (msg, f) => emit("info", { msg, ...f }),
    warn: (msg, f) => emit("warn", { msg, ...f }),
    error: (msg, f) => emit("error", { msg, ...f }),
  };
}

/** Collects lines in memory (tests). */
export function createMemoryLogger(): Logger & { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  return Object.assign(logger, { lines });
}
