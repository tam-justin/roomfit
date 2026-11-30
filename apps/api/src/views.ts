import type { AttemptError, AttemptRow, RoomDetail, RoomSummary } from "@roomfit/adapters";
import { SCAN_STEPS } from "@roomfit/schema";

/**
 * Fixed user-facing text per attempt error code. The raw worker/internal message (exception text, provider bodies,
 * setup hints) stays in the attempt row, failure.json and the logs; it is never sent to the browser.
 */
const ERROR_MESSAGES: Record<string, string> = {
  invalid_video: "The video couldn't be used. Record a clear 30-second to 2-minute video under 1.5 GB and upload it again.",
  video_missing: "The uploaded video is no longer available. Upload it again.",
  worker_not_configured: "The scan service isn't connected on this computer yet.",
  worker_unavailable: "The scan service couldn't be reached.",
  worker_auth: "The scan service refused this server's credentials.",
  worker_bad_request: "The scan service refused the request.",
  worker_transfer_failed: "The video or result couldn't be copied to or from the scan service.",
  worker_timeout: "The scan took too long and was stopped.",
  cancelled: "The scan was cancelled.",
  scan_failed: "The scan stopped before it finished.",
  download_failed: "The scan service couldn't download the video.",
  upload_failed: "The scan finished but its result couldn't be uploaded.",
  result_missing: "The scan finished but its result is missing.",
  unusable_result: "The scan finished but its result couldn't be turned into a floor plan.",
  database_unavailable: "We couldn't save the scan because the database was unavailable.",
};
const DEFAULT_ERROR_MESSAGE = "The scan failed.";

export function publicAttemptError(e: AttemptError | null): AttemptError | null {
  if (!e) return null;
  return { code: e.code, message: ERROR_MESSAGES[e.code] ?? DEFAULT_ERROR_MESSAGE, retryable: e.retryable, ...(e.step ? { step: e.step } : {}) };
}

/** Response shapes shared by handlers. Never include storage keys, signed URLs of others, or other users' ids. */
export function attemptView(a: AttemptRow) {
  return {
    id: a.id,
    state: a.state,
    step: a.step,
    mode: a.mode,
    paid: a.paid,
    error: publicAttemptError(a.error),
    reviewSkipped: a.reviewSkipped,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

const STEP_LABEL: Record<string, string> = {
  frames: "reading the video",
  "3d": "the 3D step",
  walls: "finding the walls",
  furniture: "finding the furniture",
  review: "the AI review",
  cleanup: "cleaning up the walls",
  done: "saving",
};

export function failureMessage(a: AttemptRow): string | null {
  if (a.state !== "failed" || !a.error) return null;
  const where = STEP_LABEL[a.error.step ?? a.step] ?? "the scan";
  return `Scan failed at ${where}: ${publicAttemptError(a.error)!.message}`;
}

export function scanView(detail: RoomDetail) {
  if (!detail.scan) return null;
  const a = detail.scan.attempt;
  return {
    id: detail.scan.id,
    steps: SCAN_STEPS,
    attempt: a ? attemptView(a) : null,
    failure: a ? failureMessage(a) : null,
    canRetry: Boolean(a && (a.state === "failed" || a.state === "cancelled")),
  };
}

export function roomSummaryView(r: RoomSummary, thumbnailUrl: string | null) {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    version: r.version,
    shareEnabled: r.shareEnabled,
    thumbnailUrl,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}
