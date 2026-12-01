import { api, ApiRequestError } from "./api";

/**
 * Upload flow from the app plan ("Rooms and upload"):
 *   1. POST /rooms { name, turnstileToken, contentType, sizeBytes } with an idempotency key → room + pre-signed POST form
 *      (or 429 scan_quota / global_scan_quota when no scans are left today, so nothing is uploaded).
 *   2. POST the video straight to storage with that form (real progress via XMLHttpRequest).
 *   3. POST /rooms/{id}/scan (its own key, derived from the upload key) → the scan starts; the room page polls.
 * The caller keeps `key` across retries, so a retry after a dropped connection reuses the same room.
 */
export interface UploadInput {
  name: string;
  file: File;
  turnstileToken: string | null;
  /** Idempotency key for this upload; reuse it when retrying the same upload. */
  key: string;
}

export type UploadStage = "reserving" | "uploading" | "starting";

export function uploadToStorage(url: string, fields: Record<string, string>, file: File, onProgress: (fraction: number) => void): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    // S3 POST policy: the file must be the last field.
    form.append("file", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve(xhr.getResponseHeader("ETag") ?? undefined);
      } else {
        const tooBig = xhr.status === 400 && /EntityTooLarge/i.test(xhr.responseText ?? "");
        reject(
          new ApiRequestError(
            tooBig ? "That video is over 1.5 GB. Record a shorter clip, in 4K at 30 fps or lower." : "The storage server didn't accept the video. Try again.",
            xhr.status,
            tooBig ? "video_too_large" : "upload_failed",
            !tooBig,
          ),
        );
      }
    };
    xhr.onerror = () => reject(new ApiRequestError("The video upload stopped. Check your connection and try again.", 0, "network", true));
    xhr.send(form);
  });
}

/** Runs the whole flow and returns the room's id. */
export async function uploadRoom(input: UploadInput, onStage: (stage: UploadStage) => void, onProgress: (fraction: number) => void): Promise<string> {
  onStage("reserving");
  const created = await api.createRoom(
    { name: input.name, turnstileToken: input.turnstileToken, contentType: input.file.type || "video/quicktime", sizeBytes: input.file.size },
    input.key,
  );
  const roomId = created.room.id;
  // Same key after the scan already started: nothing left to do.
  if (created.reservation.state === "consumed" || created.room.status === "scanning") return roomId;
  if (!created.upload) throw new ApiRequestError("That upload expired. Start a new upload.", 410, "upload_expired", false);
  onStage("uploading");
  const etag = await uploadToStorage(created.upload.url, created.upload.fields, input.file, onProgress);
  onStage("starting");
  try {
    await api.startScan(roomId, `${input.key}-scan`, etag);
  } catch (e) {
    // The limit was reached between the reservation and the scan (another tab or device): this room can't be
    // scanned today, so remove it instead of leaving a "Waiting for video" room behind. Best effort.
    if (isQuotaError(e)) await api.deleteRoom(roomId).catch(() => {});
    throw e;
  }
  return roomId;
}

const isQuotaError = (e: unknown) => e instanceof ApiRequestError && (e.code === "scan_quota" || e.code === "global_scan_quota");

export interface UploadProblem {
  title: string;
  message: string;
  /** The old idempotency key can't be reused (start over with a new one). */
  freshKey: boolean;
  /** The Turnstile token was used or rejected; the widget must run again. */
  resetCheck: boolean;
  retryable: boolean;
}

/** Plain-language explanation of an upload error, and what a retry needs. */
export function explainUploadError(e: unknown): UploadProblem {
  if (!(e instanceof ApiRequestError)) {
    return { title: "Couldn't start the scan", message: "Something unexpected went wrong. Try again.", freshKey: false, resetCheck: true, retryable: true };
  }
  const base = { freshKey: false, resetCheck: false, retryable: e.retryable };
  switch (e.code) {
    // No room is kept for these (refused before the upload, or deleted after it), so a later try starts afresh.
    case "scan_quota":
      return { ...base, title: "Today's scans are used up", message: e.message, freshKey: true, resetCheck: true, retryable: false };
    case "global_scan_quota":
      return { ...base, title: "Roomfit is at today's scan limit", message: e.message, freshKey: true, resetCheck: true, retryable: false };
    case "turnstile_required":
    case "turnstile_failed":
      return { ...base, title: "The “I'm human” check didn't pass", message: "Run the check again, then upload.", resetCheck: true, retryable: true };
    case "upload_expired":
    case "idempotency_conflict":
    case "upload_changed":
      return { ...base, title: "Let's start that upload again", message: e.message, freshKey: true, resetCheck: true, retryable: true };
    case "video_too_large":
      return { ...base, title: "That video is too big", message: e.message, freshKey: true, retryable: false };
    default:
      return { ...base, title: "Couldn't start the scan", message: e.message };
  }
}

/** `maxBytes` must equal the API's `uploadMaxBytes` (packages/adapters/src/config.ts); a test checks it. */
export const VIDEO_LIMITS = { minSeconds: 30, maxSeconds: 120, maxBytes: 1.5 * 1024 ** 3 };

/** Reads a video's duration in the browser (no upload). Null if the file can't be decoded. */
export function readVideoDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    const done = (d: number | null) => {
      URL.revokeObjectURL(url);
      v.removeAttribute("src");
      resolve(d);
    };
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => done(null);
    v.src = url;
  });
}
