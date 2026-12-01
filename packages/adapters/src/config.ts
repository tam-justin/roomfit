import { homedir } from "node:os";
import { TEST_SECRETS } from "./turnstile.js";

/**
 * App configuration. Locally everything comes from environment variables (.env.local).
 * On AWS the same `Config` is built from Lambda environment variables plus the `roomfit/app`
 * Secrets Manager secret: implement an `AsyncConfigSource` whose `load()` reads the secret once per cold start
 * and pass it to `loadConfigAsync` (lambda.ts awaits it before the first event). Handlers only ever see `Config`.
 */
export interface Config {
  runtime: "local" | "aws";
  databaseUrl: string;
  /** Connections per process. The plan asks for one per process; tests raise it to exercise concurrency. */
  dbPoolMax: number;
  /** How long opening a database connection may take (`DB_CONNECT_TIMEOUT_MS`, default 5000; the scheduled jobs use 3000). */
  dbConnectTimeoutMs: number;
  s3: {
    endpoint: string | undefined;
    region: string;
    accessKeyId: string | undefined;
    secretAccessKey: string | undefined;
    bucket: string;
    forcePathStyle: boolean;
  };
  apiPort: number;
  /** Exact CORS origin allowlist. */
  webOrigins: string[];
  /** Public site origin used to build share links. */
  webOrigin: string;
  devAuthSecret: string;
  turnstile: { secret: string; expectedHostname: string; action: string };
  scanResultsDir: string;
  modal: { url: string | undefined; key: string | undefined; bin: string; volume: string };
  ai: {
    vertexProject: string | undefined;
    vertexLocation: string | undefined;
    geminiModel: string | undefined;
    /** Vertex service-account key JSON (AWS: from the `roomfit/app` secret). Unset locally: gcloud ADC. */
    serviceAccountJson: string | undefined;
  };
  /** AWS only (RUNTIME=aws); ignored locally. */
  aws: {
    /** `vpc`: talks to RDS directly, env-only config. `outside`: reaches the database through the `db` Lambda. */
    placement: Placement | undefined;
    dbFunctionName: string | undefined;
    /** The `dbProbe` Lambda that answers outside-VPC functions' pings (scheduled jobs, GET /status). */
    dbProbeFunctionName: string | undefined;
    stateMachineArn: string | undefined;
    jobsQueueUrl: string | undefined;
  };
  productHostAllowlist: string[];
  /** Product lookups may fetch IKEA pages themselves to read the size from the title (PRODUCT_PAGE_FETCH, default on). */
  productPageFetch: boolean;
  adminEmails: string[];
  limits: {
    userDailyScans: number;
    adminDailyScans: number;
    globalDailyScans: number;
    maxItems: number;
    maxBodyBytes: number;
    maxLayoutBytes: number;
    uploadMaxBytes: number;
    uploadFormSeconds: number;
    /** Grace after the form expires before an unconsumed reservation is swept. */
    reservationGraceSeconds: number;
    chatPerWindow: number;
    productPerWindow: number;
    fitPerWindow: number;
    rateWindowSeconds: number;
  };
}

export type Placement = "vpc" | "outside";

/** Where raw settings come from (env now, Secrets Manager + env on AWS). */
export interface ConfigSource {
  get(name: string): string | undefined;
}

/**
 * A source that must do I/O first (e.g. Secrets Manager `GetSecretValue`). `load()` runs once and returns a
 * synchronous source; `loadConfigAsync` awaits it, so a cold start never builds config from half the settings.
 */
export interface AsyncConfigSource {
  load(): Promise<ConfigSource>;
}

export const envSource = (env: NodeJS.ProcessEnv = process.env): ConfigSource & AsyncConfigSource => {
  const src: ConfigSource & AsyncConfigSource = {
    get: (name) => {
      const v = env[name];
      return v === undefined || v === "" ? undefined : v;
    },
    load: async () => src,
  };
  return src;
};

/** The documented placeholder in .env.example; never accepted as a real dev-login secret. */
export const DEFAULT_DEV_AUTH_SECRET = "local-dev-only-change-me";
export const MIN_DEV_AUTH_SECRET_BYTES = 32;

/** Why a dev-login secret is unusable, or null when it is fine. */
export function devAuthSecretProblem(secret: string): string | null {
  if (secret === DEFAULT_DEV_AUTH_SECRET) return "DEV_AUTH_SECRET is still the documented placeholder";
  if (Buffer.byteLength(secret, "utf8") < MIN_DEV_AUTH_SECRET_BYTES) return `DEV_AUTH_SECRET is shorter than ${MIN_DEV_AUTH_SECRET_BYTES} bytes`;
  return null;
}

/** RUNTIME=aws must never run with local placeholders: fail the cold start instead of serving with them. */
function assertAwsConfig(c: Config, databaseUrlSet: boolean): void {
  const problems: string[] = [];
  const { placement } = c.aws;
  if (placement === undefined) problems.push("PLACEMENT must be vpc or outside");
  if (placement === "vpc" && !databaseUrlSet) problems.push("PLACEMENT=vpc needs DATABASE_URL");
  if (placement === "outside" && databaseUrlSet) problems.push("PLACEMENT=outside must not have DATABASE_URL (it reaches the database through the db Lambda)");
  if (placement === "outside" && !c.aws.dbFunctionName) problems.push("PLACEMENT=outside needs DB_FUNCTION_NAME");
  if (placement === "outside" && !c.aws.dbProbeFunctionName) problems.push("PLACEMENT=outside needs DB_PROBE_FUNCTION_NAME");
  // Turnstile is only checked by outside-VPC functions (POST /rooms); inside ones never get the secret.
  if (placement === "outside") assertTurnstile(c, problems);
  if (problems.length) throw new Error(`RUNTIME=aws config is not safe to serve: ${problems.join("; ")}`);
}

function assertTurnstile(c: Config, problems: string[]): void {
  if (!c.turnstile.secret || TEST_SECRETS.has(c.turnstile.secret)) problems.push("TURNSTILE_SECRET is missing or a Cloudflare test secret");
  const host = c.turnstile.expectedHostname.toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost")) problems.push("TURNSTILE_EXPECTED_HOSTNAME is missing or localhost");
  if (problems.length) throw new Error(`RUNTIME=aws config is not safe to serve: ${problems.join("; ")}`);
}

export function expandHome(p: string): string {
  return p.replace(/^~(?=$|\/)/, homedir());
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Unset or "on" → true, "off" → false; anything else is a config mistake. */
const onOff = (name: string, v: string | undefined) => {
  if (v === undefined || v === "on") return true;
  if (v === "off") return false;
  throw new Error(`${name} must be "on" or "off"`);
};

const int = (v: string | undefined, d: number) => {
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
};

export function loadConfigFrom(src: ConfigSource): Config {
  const g = (n: string) => src.get(n);
  const origins = list(g("WEB_ORIGIN") ?? "http://localhost:5173");
  const runtime = g("RUNTIME") === "aws" ? "aws" : "local";
  const placement = g("PLACEMENT");
  const config: Config = {
    runtime,
    // On AWS there is no localhost default: only inside-VPC functions get a DATABASE_URL.
    databaseUrl: g("DATABASE_URL") ?? (runtime === "aws" ? "" : "postgres://roomfit:roomfit@localhost:5433/roomfit"),
    dbPoolMax: Math.max(1, int(g("DB_POOL_MAX"), 1)),
    dbConnectTimeoutMs: Math.max(500, int(g("DB_CONNECT_TIMEOUT_MS"), 5000)),
    s3: {
      endpoint: g("S3_ENDPOINT"),
      region: g("S3_REGION") ?? "us-east-1",
      accessKeyId: g("S3_ACCESS_KEY"),
      secretAccessKey: g("S3_SECRET_KEY"),
      bucket: g("S3_BUCKET") ?? "roomfit-data",
      forcePathStyle: Boolean(g("S3_ENDPOINT")),
    },
    apiPort: int(g("API_PORT"), 8787),
    webOrigins: origins,
    webOrigin: origins[0] ?? "http://localhost:5173",
    devAuthSecret: g("DEV_AUTH_SECRET") ?? DEFAULT_DEV_AUTH_SECRET,
    turnstile: {
      secret: g("TURNSTILE_SECRET") ?? "1x0000000000000000000000000000000AA",
      expectedHostname: g("TURNSTILE_EXPECTED_HOSTNAME") ?? "localhost",
      action: g("TURNSTILE_ACTION") ?? "upload",
    },
    scanResultsDir: expandHome(g("SCAN_RESULTS_DIR") ?? "~/dev/CS486/roomfit-modal-test/results"),
    modal: {
      url: g("MODAL_SCAN_URL")?.replace(/\/+$/, ""),
      key: g("MODAL_SCAN_KEY"),
      bin: expandHome(g("MODAL_BIN") ?? "modal"),
      volume: g("MODAL_VOLUME") ?? "roomfit-scan-io",
    },
    ai: {
      vertexProject: g("VERTEX_PROJECT"),
      vertexLocation: g("VERTEX_LOCATION"),
      geminiModel: g("GEMINI_MODEL"),
      serviceAccountJson: g("GOOGLE_SERVICE_ACCOUNT_JSON"),
    },
    aws: {
      placement: placement === "vpc" || placement === "outside" ? placement : undefined,
      dbFunctionName: g("DB_FUNCTION_NAME"),
      dbProbeFunctionName: g("DB_PROBE_FUNCTION_NAME"),
      stateMachineArn: g("STATE_MACHINE_ARN"),
      jobsQueueUrl: g("JOBS_QUEUE_URL"),
    },
    productHostAllowlist: list(g("PRODUCT_HOST_ALLOWLIST") ?? "www.ikea.com,www.amazon.com").map((h) => h.toLowerCase()),
    productPageFetch: onOff("PRODUCT_PAGE_FETCH", g("PRODUCT_PAGE_FETCH")),
    adminEmails: list(g("ADMIN_EMAILS")).map((e) => e.toLowerCase()),
    limits: {
      userDailyScans: 3,
      adminDailyScans: int(g("ADMIN_SCAN_ALLOWANCE"), 10),
      globalDailyScans: int(g("GLOBAL_DAILY_SCAN_CAP"), 30),
      maxItems: 60,
      maxBodyBytes: 1_000_000,
      maxLayoutBytes: 512_000,
      // 1.5 GiB: 2 minutes of standard HEVC/H.264 phone video up to 4K 60 fps (~0.9 GB); higher settings don't help the scan.
      // The web app has its own copy (`VIDEO_LIMITS.maxBytes` in apps/web/src/data/upload.ts); keep them equal.
      uploadMaxBytes: 1.5 * 1024 ** 3,
      // From POST /rooms (the moment the user starts the upload): long enough for a slow large upload.
      uploadFormSeconds: 1800,
      reservationGraceSeconds: 3600,
      chatPerWindow: int(g("CHAT_RATE_LIMIT"), 20),
      productPerWindow: int(g("PRODUCT_RATE_LIMIT"), 10),
      fitPerWindow: int(g("FIT_RATE_LIMIT"), 60),
      rateWindowSeconds: 600,
    },
  };
  if (config.runtime === "aws") assertAwsConfig(config, Boolean(g("DATABASE_URL")));
  return config;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return loadConfigFrom(envSource(env));
}

/** Async path (cold start on AWS): awaits the source's I/O once, then builds the same `Config`. */
export async function loadConfigAsync(src: AsyncConfigSource): Promise<Config> {
  return loadConfigFrom(await src.load());
}
