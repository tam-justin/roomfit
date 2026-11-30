import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Job, Tasks } from "./types.js";

export type SendJobMessage = (queueUrl: string, body: string) => Promise<void>;

/**
 * AWS task runner: `start` sends one SQS message `{ kind, jobId, userId, roomId }` to `JOBS_QUEUE_URL`
 * (`roomfit-jobs`), consumed by the `jobWorker` Lambda (outside the VPC; it reaches the database through the internal
 * `db` Lambda). Only IDs go in the message: job state lives in the database row the caller created first, and a
 * duplicate delivery is rejected by the job itself. `wait` and `stop` are no-ops.
 */
export function createQueueTasks(opts: { queueUrl: string | undefined; send?: SendJobMessage }): Tasks {
  const send = opts.send ?? defaultSend();
  return {
    kind: "queue",
    async start(job: Job) {
      if (!opts.queueUrl) throw new Error("JOBS_QUEUE_URL is not set for this function");
      const body: Job = { kind: job.kind, jobId: job.jobId, userId: job.userId, roomId: job.roomId };
      await send(opts.queueUrl, JSON.stringify(body));
    },
    async wait() {},
    stop() {},
  };
}

function defaultSend(): SendJobMessage {
  let client: SQSClient | null = null;
  return async (queueUrl, body) => {
    client ??= new SQSClient({});
    await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
  };
}
