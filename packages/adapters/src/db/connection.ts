import { Signer } from "@aws-sdk/rds-signer";
import type pg from "pg";

/** Query parameter that turns on IAM database sign-in: `postgres://roomfit_app@host:5432/roomfit?auth=rds-iam`. */
export const RDS_IAM_PARAM = "auth";
export const RDS_IAM_VALUE = "rds-iam";

export type TokenSigner = (opts: { hostname: string; port: number; username: string; region: string }) => Promise<string>;

export interface PgConfigOptions {
  /** Tests: replaces `@aws-sdk/rds-signer`. */
  signer?: TokenSigner;
  /** Defaults to `AWS_REGION` (set by Lambda), then us-east-1. */
  region?: string;
}

/**
 * Turns `DATABASE_URL` into a `pg` config. A plain URL (local, tests) is passed through unchanged.
 *
 * With `?auth=rds-iam` (inside-VPC Lambdas on AWS) there is no stored password: the password is an IAM auth token
 * from `@aws-sdk/rds-signer`, signed locally with the Lambda's LabRole credentials (no network call, so it works in
 * the private subnets). `pg` calls the password function for every new connection, so a reconnect after the token's
 * 15 minutes gets a fresh one. TLS is required and verified; the RDS CA comes from the Lambda runtime's bundle
 * (`NODE_EXTRA_CA_CERTS=/var/runtime/ca-cert.pem`, set in serverless.yml).
 */
export function pgConfigFrom(connectionString: string, opts: PgConfigOptions = {}): pg.ClientConfig {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return { connectionString };
  }
  if (url.searchParams.get(RDS_IAM_PARAM) !== RDS_IAM_VALUE) return { connectionString };

  const hostname = url.hostname;
  const port = url.port ? Number(url.port) : 5432;
  const username = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!hostname || !username || !database) throw new Error("DATABASE_URL with auth=rds-iam needs a user, host and database name");
  if (url.password) throw new Error("DATABASE_URL with auth=rds-iam must not contain a password");
  const region = opts.region ?? process.env.AWS_REGION ?? "us-east-1";
  const sign = opts.signer ?? defaultSigner;
  return {
    host: hostname,
    port,
    user: username,
    database,
    password: () => sign({ hostname, port, username, region }),
    ssl: { rejectUnauthorized: true },
  };
}

const defaultSigner: TokenSigner = ({ hostname, port, username, region }) => new Signer({ hostname, port, username, region }).getAuthToken();
