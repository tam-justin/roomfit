import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { Signer } from "@aws-sdk/rds-signer";
import type pg from "pg";
import { createLogger, type Logger } from "../log.js";

/**
 * Query parameter that picks how an AWS `DATABASE_URL` signs in:
 * - `?auth=secret&secret=<secret id>` (used): the password comes from a Secrets Manager secret.
 * - `?auth=rds-iam` (kept, unused): an IAM auth token. The Learner Lab blocks it (LabRole has no `rds-db:connect`).
 */
export const AUTH_PARAM = "auth";
export const SECRET_AUTH_VALUE = "secret";
export const SECRET_ID_PARAM = "secret";
export const RDS_IAM_VALUE = "rds-iam";

export type TokenSigner = (opts: { hostname: string; port: number; username: string; region: string }) => Promise<string>;
/** Returns a secret's `SecretString` (default: Secrets Manager `GetSecretValue`). */
export type SecretFetcher = (secretId: string) => Promise<string | undefined>;

export interface PgConfigOptions {
  /** Tests: replaces `@aws-sdk/rds-signer`. */
  signer?: TokenSigner;
  /** Tests: replaces Secrets Manager `GetSecretValue`. */
  getSecretString?: SecretFetcher;
  /** For the IAM signer and the Secrets Manager client. Defaults to `AWS_REGION` (set by Lambda), then us-east-1. */
  region?: string;
  /**
   * How long one secret fetch may take before the operation fails as "database unavailable".
   * The repository and `runMigrations` fetch before opening the socket (`prepareDbPassword`), so this is not inside
   * pg's connect timer; it is inside the callers' waits (dbCheck's 10 s, the Lambda timeouts).
   */
  secretTimeoutMs?: number;
  /** Where the ALERT line for an unreachable Secrets Manager goes (default: the JSON logger on stderr). */
  log?: Logger;
}

/**
 * Kept small: on a cold start it comes before the connect (1.5 s on the db Lambda) and the 15 s statement, all inside
 * the db Lambda's 18 s timeout (serverless.yml). A guard above the SDK's own limit below.
 */
export const DEFAULT_SECRET_TIMEOUT_MS = 1200;
/**
 * One SDK attempt: at most 300 ms to open the socket and 1 s in all (TLS and the answer included; an in-VPC endpoint
 * answers in well under that). `throwOnRequestTimeout` makes the 1 s a hard limit: without it the handler only logs
 * a warning. No SDK retry: a failed read is a retryable 503, and the caller (or the workflow) retries the operation.
 */
export const SDK_ATTEMPT = { connectionTimeout: 300, requestTimeout: 1000, maxAttempts: 1 } as const;

/**
 * Secrets Manager didn't answer (timeout, throttling, network, 5xx). Its code is in pg.ts's UNAVAILABLE_CODES, so the
 * repository reports it as DbUnavailableError (503, retryable). Access denied, a missing secret or a malformed one
 * are thrown as they are.
 */
export const DB_SECRET_UNAVAILABLE_CODE = "ROOMFIT_DB_SECRET_UNAVAILABLE";
export class DbSecretUnavailableError extends Error {
  readonly code = DB_SECRET_UNAVAILABLE_CODE;
  constructor(secretId: string, cause?: unknown) {
    super(`Secrets Manager didn't answer for ${secretId}`, { cause });
    this.name = "DbSecretUnavailableError";
  }
}

/**
 * Turns `DATABASE_URL` into a `pg` config. A plain URL (local, tests) is passed through unchanged.
 *
 * With `?auth=secret&secret=<id>` (inside-VPC Lambdas on AWS) the URL holds no password: the password function reads
 * the secret (JSON with a `password` key, as an RDS-credentials secret stores it) through the Secrets Manager interface
 * endpoint in the private subnets. `pg` calls the password function for every new connection; the secret is fetched
 * once per cold start and cached. Callers run `prepareDbPassword` first, so the fetch happens before a socket to RDS
 * is opened: a failed fetch never leaves a half-open connection, and it doesn't eat into pg's connect timer. A failed
 * or timed-out fetch is not cached, so the next operation tries again, and the repository marks the password stale
 * when the database refuses it (`markDbPasswordStale`), so a changed password is picked up without a new container.
 * The password is never logged or put in an error message.
 *
 * With `?auth=rds-iam` (unused) the password is an IAM auth token from `@aws-sdk/rds-signer`, fresh per connection.
 *
 * Either way TLS is required and verified; the RDS CA comes from the Lambda runtime's bundle
 * (`NODE_EXTRA_CA_CERTS=/var/runtime/ca-cert.pem`, set in serverless.yml).
 */
export function pgConfigFrom(connectionString: string, opts: PgConfigOptions = {}): pg.ClientConfig {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // An AWS sign-in URL that doesn't parse (e.g. a host stored with its port, giving `host:5432:5432`) must not go to
    // pg as a plain URL with no TLS and no password. The URL itself isn't echoed.
    if (/[?&](auth|secret)=/.test(connectionString)) throw new Error("DATABASE_URL with auth= or secret= is not a valid URL");
    return { connectionString };
  }
  const auth = url.searchParams.get(AUTH_PARAM);
  // A typo here must not quietly become a plain URL (no TLS, no password): refuse anything but the two modes.
  if (auth !== null && auth !== SECRET_AUTH_VALUE && auth !== RDS_IAM_VALUE) {
    throw new Error(`DATABASE_URL auth=${auth} is not ${SECRET_AUTH_VALUE} or ${RDS_IAM_VALUE}`);
  }
  if (auth !== SECRET_AUTH_VALUE && url.searchParams.has(SECRET_ID_PARAM)) {
    throw new Error(`DATABASE_URL with secret= needs auth=${SECRET_AUTH_VALUE}`);
  }
  if (auth === null) return { connectionString };

  const hostname = url.hostname;
  const port = url.port ? Number(url.port) : 5432;
  const username = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!hostname || !username || !database) throw new Error(`DATABASE_URL with auth=${auth} needs a user, host and database name`);
  if (url.password) throw new Error(`DATABASE_URL with auth=${auth} must not contain a password`);
  const base = { host: hostname, port, user: username, database, ssl: { rejectUnauthorized: true } };
  const region = opts.region ?? process.env.AWS_REGION ?? "us-east-1";

  if (auth === SECRET_AUTH_VALUE) {
    const secretId = url.searchParams.get(SECRET_ID_PARAM);
    if (!secretId) throw new Error("DATABASE_URL with auth=secret needs secret=<secret id>");
    const fetch = opts.getSecretString ?? defaultFetcherFor(region);
    const timeoutMs = opts.secretTimeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS;
    const log = opts.log ?? defaultLog();
    const slot = slotFor(fetch, secretId, username);
    const read = () => {
      if (!slot.inflight) {
        const inflight = fetchWithTimeout(fetch, secretId, timeoutMs).then((raw) => passwordFromSecret(raw, secretId, username));
        slot.inflight = inflight;
        inflight.then(
          (pw) => {
            slot.lastGood = pw;
            slot.stale = false;
          },
          (e: unknown) => {
            if (e instanceof DbSecretUnavailableError) alertSecretUnavailable(log, secretId, e);
          },
        );
        // A failed read isn't kept: the next operation tries again.
        void inflight.finally(() => {
          if (slot.inflight === inflight) slot.inflight = undefined;
        }).catch(() => {});
      }
      return slot.inflight;
    };
    // pg's call during the handshake: the last good password, even if marked stale since this connection's
    // prepareDbPassword, so it never waits on a read with a socket open. It reads only if nothing was ever read.
    const password = () => (slot.lastGood !== undefined ? Promise.resolve(slot.lastGood) : read());
    secretPasswordFns.set(password, {
      prepare: async () => {
        if (slot.lastGood !== undefined && !slot.stale) return { fresh: false };
        await read();
        return { fresh: true };
      },
      markStale: () => {
        slot.stale = true;
      },
    });
    return { ...base, password };
  }

  const sign = opts.signer ?? defaultSigner;
  return { ...base, password: () => sign({ hostname, port, username, region }) };
}

/** Password functions made for `auth=secret`, with the read prepareDbPassword runs and "this password was refused". */
const secretPasswordFns = new WeakMap<() => Promise<string>, { prepare: () => Promise<{ fresh: boolean }>; markStale: () => void }>();

/** What `prepareDbPassword` did: whether `config` signs in with a secret, and whether it read the secret for this op. */
export interface PreparedDbPassword {
  secret: boolean;
  /** Read from Secrets Manager for this operation (false: an earlier operation's password, from the cache). */
  fresh: boolean;
}

/**
 * Reads the database password now, before pg opens a socket, when `config` signs in with a Secrets Manager secret
 * (a no-op otherwise): the cached one, or a fresh read when none is cached or it was marked stale. Throws what the
 * read throws (DbSecretUnavailableError when Secrets Manager didn't answer). pg's own call during the handshake then
 * gets the password read here, without another read.
 */
export async function prepareDbPassword(config: pg.ClientConfig): Promise<PreparedDbPassword> {
  const secret = secretFns(config);
  if (!secret) return { secret: false, fresh: false };
  return { secret: true, ...(await secret.prepare()) };
}

/**
 * The database refused this config's password (28P01): mark only that secret's cached password stale, so the next
 * operation reads it again. Returns false (and does nothing) for a config that doesn't sign in with a secret.
 */
export function markDbPasswordStale(config: pg.ClientConfig): boolean {
  const secret = secretFns(config);
  secret?.markStale();
  return !!secret;
}

function secretFns(config: pg.ClientConfig) {
  const password = config.password as (() => Promise<string>) | string | undefined;
  return typeof password === "function" ? secretPasswordFns.get(password as () => Promise<string>) : undefined;
}

/**
 * An unreachable Secrets Manager inside the VPC is usually a setup fault (the interface endpoint is missing, has
 * private DNS off, or its security group doesn't allow 443 from the Lambdas), not a database outage, so say so loudly.
 * At most one ALERT line a minute per secret, so a broken endpoint doesn't log one per request.
 */
const ALERT_EVERY_MS = 60_000;
const lastAlertAt = new Map<string, number>();
function alertSecretUnavailable(log: Logger, secretId: string, e: DbSecretUnavailableError): void {
  const now = Date.now();
  if (now - (lastAlertAt.get(secretId) ?? -Infinity) < ALERT_EVERY_MS) return;
  lastAlertAt.set(secretId, now);
  const cause = e.cause as { name?: string; code?: string } | undefined;
  log.error("ALERT", {
    kind: "alert",
    subject: "Database password unavailable",
    message: `Secrets Manager didn't answer for ${secretId}; check the Secrets Manager interface endpoint (private DNS on, 443 allowed from the Lambdas)`,
    code: "db_secret_unavailable",
    // Node network errors are all named "Error"; the code (ECONNREFUSED, EHOSTUNREACH…) is the useful part.
    cause: cause?.code ?? cause?.name ?? "timeout",
  });
}

/** Tests: forget when the last ALERT line was written. */
export function resetDbSecretAlerts(): void {
  lastAlertAt.clear();
}

let fallbackLog: Logger | null = null;
const defaultLog = () => (fallbackLog ??= createLogger());

/**
 * Per cold start, one slot per (fetcher, secret id, user): the last good password, at most one read in flight, and
 * whether the database has refused the cached password. Keyed by fetcher so tests with their own fetcher don't share
 * slots, and by user so the username check runs for every user that reads a secret.
 */
interface PasswordSlot {
  lastGood?: string;
  inflight?: Promise<string>;
  /** Set when the database refused `lastGood` (28P01): the next prepareDbPassword reads again. */
  stale: boolean;
}
const passwordSlots = new Map<SecretFetcher, Map<string, PasswordSlot>>();

function slotFor(fetch: SecretFetcher, secretId: string, username: string): PasswordSlot {
  let slots = passwordSlots.get(fetch);
  if (!slots) passwordSlots.set(fetch, (slots = new Map()));
  const key = `${secretId}\u0000${username}`;
  let slot = slots.get(key);
  if (!slot) slots.set(key, (slot = { stale: false }));
  return slot;
}

/** Postgres `invalid_password`: the database refused the password we sent. */
export const INVALID_PASSWORD_CODE = "28P01";

function fetchWithTimeout(fetch: SecretFetcher, secretId: string, timeoutMs: number): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DbSecretUnavailableError(secretId)), timeoutMs);
    timer.unref?.();
  });
  // Through a promise, so a fetcher that throws synchronously still goes through the race and clears the timer.
  const fetched = Promise.resolve()
    .then(() => fetch(secretId))
    .catch((e: unknown) => {
    throw isTransientAwsError(e) ? new DbSecretUnavailableError(secretId, e) : e;
  });
  return Promise.race([fetched, timeout]).finally(() => clearTimeout(timer));
}

const TRANSIENT_NAMES = new Set([
  "TimeoutError",
  "RequestTimeout",
  "RequestTimeoutException",
  "ThrottlingException",
  "Throttling",
  "TooManyRequestsException",
  "RequestLimitExceeded",
  "InternalServiceError",
  "InternalServiceErrorException",
  "ServiceUnavailable",
]);
const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH"]);

/**
 * Timeout, throttling, network or a 5xx from Secrets Manager; not access denied, a missing secret or a bad request.
 * Secrets Manager's own answers carry an HTTP status; a failure that never got one (a Node socket error with any
 * `code`, or an AggregateError from trying several addresses) didn't reach the service, so it's transient too.
 */
function isTransientAwsError(e: unknown): boolean {
  const err = e as { name?: string; code?: unknown; $metadata?: { httpStatusCode?: number }; $retryable?: unknown };
  if (!err || typeof err !== "object") return false;
  if (err.name && TRANSIENT_NAMES.has(err.name)) return true;
  if (typeof err.code === "string" && TRANSIENT_CODES.has(err.code)) return true;
  if (err.$retryable) return true;
  const status = err.$metadata?.httpStatusCode;
  if (status !== undefined) return status >= 500 || status === 429;
  return (typeof err.code === "string" && (SOCKET_ERROR_CODE.test(err.code) || err.code === "ERR_SOCKET_CONNECTION_TIMEOUT")) || e instanceof AggregateError;
}

/**
 * Node system (socket) and DNS error codes: ECONNABORTED, ESOCKETTIMEDOUT, EAI_FAIL, EAI_NONAME… Not Node's `ERR_*`
 * codes (programming and TLS errors such as ERR_TLS_CERT_ALTNAME_INVALID; ERR_SOCKET_CONNECTION_TIMEOUT, a connect
 * timeout, is the one exception above) or OpenSSL's certificate codes (CERT_HAS_EXPIRED,
 * UNABLE_TO_VERIFY_LEAF_SIGNATURE): those are setup faults, thrown as they are.
 */
const SOCKET_ERROR_CODE = /^E(AI_)?[A-Z0-9]+$/;

/** Reads `password` out of the secret JSON. Error messages name the secret, never its contents. */
function passwordFromSecret(raw: string | undefined, secretId: string, username: string): string {
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`Secret ${secretId} is not a JSON object with a password`);
  const { password, username: secretUser } = parsed as Record<string, unknown>;
  if (typeof password !== "string" || password === "") throw new Error(`Secret ${secretId} has no password`);
  // Usernames are not secret: catch a URL pointing at the other user's secret before the database refuses it.
  if (typeof secretUser === "string" && secretUser !== "" && secretUser !== username) {
    throw new Error(`Secret ${secretId} is for database user ${secretUser}, not ${username}`);
  }
  return password;
}

/**
 * A `GetSecretValue` fetcher with the per-attempt limits in SDK_ATTEMPT. `endpoint` and `credentials` are for tests
 * (a local server); on AWS the SDK finds the regional endpoint (the interface endpoint, via private DNS) and the
 * Lambda's credentials itself.
 */
export function createSecretsManagerFetcher(opts: {
  region: string;
  endpoint?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string };
}): SecretFetcher {
  const client = new SecretsManagerClient({
    region: opts.region,
    endpoint: opts.endpoint,
    credentials: opts.credentials,
    maxAttempts: SDK_ATTEMPT.maxAttempts,
    requestHandler: { connectionTimeout: SDK_ATTEMPT.connectionTimeout, requestTimeout: SDK_ATTEMPT.requestTimeout, throwOnRequestTimeout: true },
  });
  return async (secretId) => (await client.send(new GetSecretValueCommand({ SecretId: secretId }))).SecretString;
}

/** One client (and so one cache key) per region. */
const defaultFetchers = new Map<string, SecretFetcher>();
function defaultFetcherFor(region: string): SecretFetcher {
  let fetcher = defaultFetchers.get(region);
  if (!fetcher) defaultFetchers.set(region, (fetcher = createSecretsManagerFetcher({ region })));
  return fetcher;
}

const defaultSigner: TokenSigner = ({ hostname, port, username, region }) => new Signer({ hostname, port, username, region }).getAuthToken();
