import { posix } from "node:path";
import { WorkerError } from "../errors.js";
import type { FailureSwitches } from "../failures.js";
import type { Storage } from "../storage.js";
import { createModalHttp } from "./modalHttp.js";
import type { ScanWorker } from "./types.js";

/**
 * The AWS scan worker. Modal can reach S3, so instead of the local Volume handoff it gets pre-signed links:
 * a GET link for the room's video and attempt-scoped PUT links for `results.json` and `floorplan.png`. Modal PUTs
 * the result itself, so `collectResult` does nothing (scan-save reads `resultKey`).
 *
 * Links are signed inside scan-start right before the call, because LabRole's temporary credentials expire; they
 * are never logged, returned or put into workflow state. The Modal app only accepts links to `ALLOWED_MEDIA_HOSTS`.
 *
 * `inVpc`: the inside-VPC `rooms` Lambda (DELETE /rooms/{id}) has no internet route, so `cancel` is a no-op there and
 * scan-check stops the job instead; `probe` answers false without a network call.
 */
export interface ModalAwsOptions {
  url: string | undefined;
  key: string | undefined;
  storage: Storage;
  failures?: FailureSwitches;
  inVpc?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Video GET link lifetime (Modal downloads it right after /start). */
  videoLinkSeconds?: number;
  /** Result PUT link lifetime: covers a cold worker and a full scan (the poll deadline is 45 min). */
  resultLinkSeconds?: number;
}

export function createModalAwsWorker(opts: ModalAwsOptions): ScanWorker {
  const http = createModalHttp(opts);
  const { requireConfigured, checkSwitch, status } = http;
  const videoLinkSeconds = opts.videoLinkSeconds ?? 3600;
  const resultLinkSeconds = opts.resultLinkSeconds ?? 2 * 3600;

  return {
    kind: "modal-aws",
    configured: http.configured,

    async start({ attemptId, userId, videoKey, resultKey }) {
      requireConfigured();
      if (!resultKey) throw new WorkerError("worker_bad_request", "The scan has no result location", false);
      await checkSwitch({ attemptId, userId });
      // Idempotent: an existing job (lost start response, retried step) comes back as it is.
      const existing = await status({ attemptId, userId });
      if (existing.state !== "unknown") return existing;

      let video: Awaited<ReturnType<Storage["head"]>>;
      try {
        video = await opts.storage.head(videoKey);
      } catch {
        throw new WorkerError("worker_transfer_failed", "Couldn't read the video from storage", true);
      }
      if (!video) throw new WorkerError("video_missing", "The uploaded video is no longer available; upload it again", false);

      const floorplanKey = posix.join(posix.dirname(resultKey), "floorplan.png");
      let links: { video_url: string; results_json_url: string; floorplan_png_url: string };
      try {
        const [videoUrl, resultsUrl, floorplanUrl] = await Promise.all([
          opts.storage.presignGet(videoKey, videoLinkSeconds),
          opts.storage.presignPut(resultKey, { contentType: "application/json", expiresSeconds: resultLinkSeconds }),
          opts.storage.presignPut(floorplanKey, { contentType: "image/png", expiresSeconds: resultLinkSeconds }),
        ]);
        links = { video_url: videoUrl, results_json_url: resultsUrl, floorplan_png_url: floorplanUrl };
      } catch {
        throw new WorkerError("worker_transfer_failed", "Couldn't prepare the video links", true);
      }
      return http.start({
        job_id: attemptId,
        video_url: links.video_url,
        result_upload: { results_json_url: links.results_json_url, floorplan_png_url: links.floorplan_png_url },
      });
    },

    status,

    async collectResult() {
      // Modal uploads results.json to `resultKey` itself through the pre-signed PUT link.
    },

    async cancel(scope) {
      if (opts.inVpc) return;
      await http.cancel(scope);
    },

    async probe() {
      if (opts.inVpc) return false;
      return http.probe();
    },
  };
}
