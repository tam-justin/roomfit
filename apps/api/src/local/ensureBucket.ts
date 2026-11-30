import { createS3Storage, loadConfig } from "@roomfit/adapters";

/**
 * `npm run bucket`: creates the local bucket (SeaweedFS at `S3_ENDPOINT`, `S3_BUCKET`) if it's missing. Runs first in
 * `npm run offline`, because serverless-offline loads the Lambda handlers, which never create it; `npm run dev`'s
 * server does it at start. Refuses to run without `S3_ENDPOINT` (it would otherwise reach real AWS S3).
 */
try {
  const config = loadConfig();
  await createS3Storage(config.s3).ensureBucket();
  console.log(JSON.stringify({ msg: "bucket ready", bucket: config.s3.bucket, endpoint: config.s3.endpoint }));
} catch (e) {
  console.error(`Couldn't create the local bucket: ${(e as Error).message}`);
  process.exit(1);
}
