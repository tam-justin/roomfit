import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { WorkerError } from "../errors.js";
import type { FailureSwitches } from "../failures.js";
import type { Storage } from "../storage.js";
import { createModalHttp } from "./modalHttp.js";
import type { ScanWorker } from "./types.js";

const run = promisify(execFile);

/**
 * LOCAL-ONLY WORKAROUND. The laptop's storage (SeaweedFS) is not reachable from Modal, so this worker copies the
 * room's video into the Modal Volume with the `modal` CLI (`/inputs/{attemptId}/video.<ext>`), starts the job with
 * `video_path`, and copies `/jobs/{id}/out/results.json` back into storage when it is done.
 * On AWS this is replaced by a worker that sends pre-signed S3 `video_url` + `result_upload` links instead
 * (the Modal app already supports them); see DEPLOY-NOTES.md.
 */
export interface ModalLocalOptions {
  url: string | undefined;
  key: string | undefined;
  bin: string;
  volume: string;
  storage: Storage;
  failures?: FailureSwitches;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** A real "no such object" from storage (S3 NoSuchKey / 404), as opposed to an outage. */
const isNotFound = (e: unknown) => {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === "NoSuchKey" || err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404;
};

export function createModalLocalWorker(opts: ModalLocalOptions): ScanWorker {
  const http = createModalHttp(opts);
  const { requireConfigured, checkSwitch, status } = http;

  const modal = async (args: string[]) => {
    try {
      await run(opts.bin, args, { timeout: 30 * 60_000, maxBuffer: 10 * 1024 * 1024 });
    } catch (e) {
      throw new WorkerError("worker_transfer_failed", `The modal CLI failed (${(e as { code?: string }).code ?? "error"})`, true);
    }
  };

  return {
    kind: "modal-local",
    configured: http.configured,

    async start({ attemptId, userId, videoKey }) {
      requireConfigured();
      await checkSwitch({ attemptId, userId });
      // Idempotent: an existing job (lost start response, restart) comes back as it is, nothing is re-uploaded.
      const existing = await status({ attemptId, userId });
      if (existing.state !== "unknown") return existing;

      const dir = await mkdtemp(join(tmpdir(), "roomfit-video-"));
      const ext = (extname(videoKey) || ".mov").toLowerCase();
      const local = join(dir, `video${ext}`);
      const remote = `/inputs/${attemptId}/video${ext}`;
      try {
        try {
          await opts.storage.download(videoKey, local);
        } catch (e) {
          // Only a real "not found" is final; a storage hiccup is retried like any other transfer error.
          if (isNotFound(e)) throw new WorkerError("video_missing", "The uploaded video is no longer available; upload it again", false);
          throw new WorkerError("worker_transfer_failed", "Couldn't read the video from storage", true);
        }
        await modal(["volume", "put", "--force", opts.volume, local, remote]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      return http.start({ job_id: attemptId, video_path: remote });
    },

    status,

    async collectResult({ attemptId, resultKey }) {
      requireConfigured();
      const dir = await mkdtemp(join(tmpdir(), "roomfit-result-"));
      const local = join(dir, "results.json");
      try {
        await modal(["volume", "get", "--force", opts.volume, `/jobs/${attemptId}/out/results.json`, local]);
        await opts.storage.put(resultKey, await readFile(local), "application/json");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },

    cancel: http.cancel,
    probe: http.probe,
  };
}
