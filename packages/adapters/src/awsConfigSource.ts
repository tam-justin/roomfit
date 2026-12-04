import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { envSource, type AsyncConfigSource, type ConfigSource } from "./config.js";

/** The secret every outside-VPC function reads at cold start. */
export const APP_SECRET_ID = "roomfit/app";

/** The only settings taken from the secret; anything else in it (a stray DATABASE_URL, PLACEMENT…) is ignored. */
export const SECRET_KEYS = ["TURNSTILE_SECRET", "MODAL_SCAN_KEY", "GOOGLE_SERVICE_ACCOUNT_JSON"] as const;
const SECRET_KEY_SET = new Set<string>(SECRET_KEYS);

export interface SecretsManagerSourceOptions {
  secretId?: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: returns the secret string (default: Secrets Manager `GetSecretValue`). */
  getSecretString?: (secretId: string) => Promise<string | undefined>;
}

/**
 * AWS config source. `load()` runs once per cold start: it reads the `roomfit/app` secret (a JSON object whose keys
 * are env-var names: `TURNSTILE_SECRET`, `MODAL_SCAN_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`) and returns a source
 * where those keys win over Lambda env vars. Other keys in the secret are ignored.
 *
 * `PLACEMENT=vpc` functions skip `roomfit/app`: they need no provider secret, and nothing outside the database
 * password should reach them. They do reach Secrets Manager (an interface endpoint in the private subnets), but
 * only to read their database password (`roomfit/db-app` or `roomfit/db-migrator`), which `pgConfigFrom`
 * (`db/connection.ts`) fetches from the `secret=` named in `DATABASE_URL`.
 */
export function createSecretsManagerSource(opts: SecretsManagerSourceOptions = {}): AsyncConfigSource {
  const env = opts.env ?? process.env;
  const base = envSource(env);
  return {
    async load(): Promise<ConfigSource> {
      if (base.get("PLACEMENT") === "vpc") return base;
      const secretId = opts.secretId ?? APP_SECRET_ID;
      const raw = await (opts.getSecretString ?? defaultGetSecretString)(secretId);
      const secret = parseSecret(raw, secretId);
      return {
        get(name) {
          if (!SECRET_KEY_SET.has(name)) return base.get(name);
          const v = secret[name];
          if (typeof v === "string" && v !== "") return v;
          // A service-account key stored as a nested JSON object instead of a string.
          if (v && typeof v === "object") return JSON.stringify(v);
          return base.get(name);
        },
      };
    },
  };
}

function parseSecret(raw: string | undefined, secretId: string): Record<string, unknown> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never echo the secret itself.
    throw new Error(`Secret ${secretId} is not a JSON object of settings`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`Secret ${secretId} is not a JSON object of settings`);
  return parsed as Record<string, unknown>;
}

let client: SecretsManagerClient | null = null;
async function defaultGetSecretString(secretId: string): Promise<string | undefined> {
  client ??= new SecretsManagerClient({});
  const out = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  return out.SecretString;
}

/** The config source for lambda.ts: Secrets Manager + env when `RUNTIME=aws`, env alone otherwise. */
export function defaultConfigSource(env: NodeJS.ProcessEnv = process.env): AsyncConfigSource {
  return env.RUNTIME === "aws" ? createSecretsManagerSource({ env }) : envSource(env);
}
