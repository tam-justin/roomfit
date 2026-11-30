import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { Config } from "./config.js";

/**
 * Object storage. Locally SeaweedFS (S3 API) at S3_ENDPOINT with path-style addressing; on AWS the
 * private `roomfit-data` bucket (no endpoint, virtual-hosted style). Same code both places.
 */
export interface ObjectInfo {
  size: number;
  contentType: string | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
}

export interface PresignedPost {
  url: string;
  fields: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
}

export interface Storage {
  readonly bucket: string;
  ensureBucket(): Promise<void>;
  /** Browser upload form: exact key, `Content-Type` starting with video/, size 1 B..maxBytes, short expiry. */
  presignPost(key: string, opts: { contentType: string; maxBytes: number; expiresSeconds: number }): Promise<PresignedPost>;
  presignGet(key: string, expiresSeconds?: number): Promise<string>;
  /**
   * A PUT link for one exact key (the Modal worker uploads its results with it on AWS). Only the host is signed, so
   * the Content-Type is the stored metadata the uploader is expected to send, not something S3 enforces.
   */
  presignPut(key: string, opts: { contentType: string; expiresSeconds: number }): Promise<string>;
  put(key: string, body: string | Uint8Array, contentType: string): Promise<void>;
  /** Returns null when the object doesn't exist. */
  getText(key: string): Promise<string | null>;
  /** Streams an object to a local file (large videos). */
  download(key: string, file: string): Promise<void>;
  head(key: string): Promise<ObjectInfo | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<number>;
  ping(): Promise<boolean>;
}

const isNotFound = (e: unknown) => {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === "NotFound" || err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
};

export function createS3Storage(cfg: Config["s3"]): Storage {
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: cfg.forcePathStyle,
    credentials: cfg.accessKeyId && cfg.secretAccessKey ? { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } : undefined,
    // SDK v3 checksums every request by default, and a presigned PUT would then sign the CRC32 of an EMPTY body:
    // S3 refuses the real upload (Modal's results.json / floorplan.png). Checksums only where S3 requires them.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  const Bucket = cfg.bucket;

  const storage: Storage = {
    bucket: Bucket,

    async ensureBucket() {
      // Local only (SeaweedFS): on AWS the bucket comes from the serverless.yml stack. Without an endpoint the client
      // would talk to real AWS S3 with whatever credentials the machine has, and could create a bucket there.
      if (!cfg.endpoint) throw new Error("ensureBucket is local-only: set S3_ENDPOINT (e.g. http://localhost:9000); refusing to create a bucket on AWS S3");
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
      } catch (e) {
        if (!isNotFound(e) && (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 403) throw e;
        try {
          await client.send(new CreateBucketCommand({ Bucket }));
        } catch (c) {
          const name = (c as { name?: string }).name;
          if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw c;
        }
      }
    },

    async presignPost(key, { contentType, maxBytes, expiresSeconds }) {
      const { url, fields } = await createPresignedPost(client, {
        Bucket,
        Key: key,
        Conditions: [
          ["content-length-range", 1, maxBytes],
          ["starts-with", "$Content-Type", "video/"],
        ],
        Fields: { "Content-Type": contentType },
        Expires: expiresSeconds,
      });
      return { url, fields, expiresAt: new Date(Date.now() + expiresSeconds * 1000).toISOString(), maxBytes };
    },

    presignGet(key, expiresSeconds = 3600) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: expiresSeconds });
    },

    presignPut(key, { contentType, expiresSeconds }) {
      return getSignedUrl(client, new PutObjectCommand({ Bucket, Key: key, ContentType: contentType }), { expiresIn: expiresSeconds });
    },

    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
    },

    async getText(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return (await out.Body?.transformToString("utf8")) ?? "";
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    },

    async download(key, file) {
      const out = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!out.Body) throw new Error("empty object body");
      await pipeline(out.Body as Readable, createWriteStream(file));
    },

    async head(key) {
      try {
        const h = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { size: h.ContentLength ?? 0, contentType: h.ContentType, etag: h.ETag, lastModified: h.LastModified };
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    },

    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },

    async deletePrefix(prefix) {
      let deleted = 0;
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
        const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k));
        if (keys.length) {
          // One by one: SeaweedFS's multi-delete needs Content-MD5 handling that varies by version.
          if (keys.length === 1) await storage.delete(keys[0]!);
          else {
            // A multi-delete answers 200 even when some keys failed (listed in `Errors`): retry those one by one, so a
            // key that still can't be deleted throws instead of being counted as deleted (the sweeper relies on it).
            const out = await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } })).catch(() => null);
            const left = out ? (out.Errors ?? []).map((e) => e.Key).filter((k): k is string => Boolean(k)) : keys;
            for (const k of left) await storage.delete(k);
          }
          deleted += keys.length;
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return deleted;
    },

    async ping() {
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
        return true;
      } catch {
        return false;
      }
    },
  };
  return storage;
}
