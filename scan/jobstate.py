"""
Job bookkeeping for the roomfit-scan Modal app, kept free of Modal so it can be
unit-tested with a plain folder standing in for the Volume.

Volume layout (root = where the roomfit-scan-io Volume is mounted):
    inputs/{job_id}/video.<ext>        uploaded by the local app with `modal volume put`
    jobs/{job_id}/status.json          written before any paid work, updated after each step
    jobs/{job_id}/out/results.json     final post-rewall result
    jobs/{job_id}/out/floorplan.png
"""

import hmac
import json
import math
import os
import posixpath
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

STEPS = ("frames", "3d", "walls", "furniture", "review", "cleanup", "done")
TERMINAL_STATES = ("done", "error", "cancelled")
MIN_SECONDS, MAX_SECONDS = 30.0, 120.0
MAX_BYTES = 3 * 1024 ** 3 // 2  # 1.5 GiB = 1610612736 bytes, the same limit as the API's upload form
JOB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
STALE_SECONDS = 120.0  # a queued job with no function call id after this long lost its launch


def allowed_media_hosts(env=None) -> frozenset:
    """Hosts a video_url / result_upload link may point at (env ALLOWED_MEDIA_HOSTS, comma separated,
    e.g. the S3 bucket's virtual-hosted name). Empty = links are refused and only video_path works."""
    raw = (os.environ if env is None else env).get("ALLOWED_MEDIA_HOSTS", "")
    return frozenset(h.strip().lower() for h in raw.split(",") if h.strip())


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # urllib then raises HTTPError for the 3xx instead of following it


def open_no_redirect(req, timeout: float):
    """urlopen that never follows redirects: a signed link must not bounce the worker to another host."""
    return urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout)


def valid_job_id(job_id) -> bool:
    return isinstance(job_id, str) and bool(JOB_ID_RE.match(job_id))


def input_rel_path(job_id: str, video_path) -> str | None:
    """The video's path relative to the Volume root, or None if it isn't a file
    directly inside inputs/{job_id}/ (no '..', no other job's folder)."""
    if not isinstance(video_path, str) or not video_path.strip():
        return None
    rel = posixpath.normpath(video_path.strip().lstrip("/"))
    parent, name = posixpath.split(rel)
    if parent != f"inputs/{job_id}" or not name or name.startswith("."):
        return None
    return rel


def status_file(root, job_id: str) -> Path:
    return Path(root) / "jobs" / job_id / "status.json"


def out_dir(root, job_id: str) -> Path:
    return Path(root) / "jobs" / job_id / "out"


def read_status(root, job_id: str) -> dict | None:
    p = status_file(root, job_id)
    if not p.is_file():
        return None
    return json.loads(p.read_text())


def write_status(root, job_id: str, status: dict) -> dict:
    """Write status.json in one step (temp file + rename), so a reader never sees half a file.
    Once the job has ended, the request (with its signed links) is dropped: it is only needed to relaunch."""
    if status.get("state") in TERMINAL_STATES:
        status.pop("request", None)
    p = status_file(root, job_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name("status.json.tmp")
    tmp.write_text(json.dumps(status, indent=1))
    os.replace(tmp, p)
    return status


def update_status(root, job_id: str, now: float | None = None, **changes) -> dict:
    """Merge changes into status.json. An ended job (done/error/cancelled) is never moved back to a
    non-terminal state: e.g. the orchestrator's next 'running' write after a /cancel is dropped."""
    status = read_status(root, job_id) or {"job_id": job_id}
    if status.get("state") in TERMINAL_STATES and "state" in changes and changes["state"] not in TERMINAL_STATES:
        return status
    status.update(changes)
    status["updated_at"] = time.time() if now is None else now
    return write_status(root, job_id, status)


def error_obj(code: str, message: str, retryable: bool = False) -> dict:
    return {"code": code, "message": message, "retryable": retryable}


def new_status(job_id: str, request: dict, now: float) -> dict:
    """request = what the orchestrator gets: {video_path | video_url, result_upload?}. It is kept
    in the private Volume so a lost launch can be relaunched; public_status never returns it."""
    return {"job_id": job_id, "state": "queued", "step": "frames", "done": False, "error": None,
            "review_skipped": False, "timings": {}, "cost_estimate_usd": None, "function_call_id": None,
            "request": request, "created_at": now, "updated_at": now}


def _https(url, hosts) -> bool:
    """An https:// link to one of the allowed hosts (no userinfo, no other port tricks)."""
    if not (isinstance(url, str) and url.startswith("https://") and len(url) > len("https://")):
        return False
    try:
        u = urlparse(url)
    except ValueError:
        return False
    return (u.hostname or "").lower() in hosts and u.username is None and u.port in (None, 443)


def parse_start(job_id: str, body, allowed_hosts=frozenset()) -> tuple[dict | None, str | None]:
    """(request, None) or (None, error message) for a POST /start body. Exactly one of
    video_path (inside the Volume) or video_url (pre-signed HTTPS GET) is required;
    result_upload = {results_json_url, floorplan_png_url} (pre-signed HTTPS PUTs) is optional.
    Links must point at allowed_hosts; with none configured, links are refused."""
    if not isinstance(body, dict):
        return None, "The body must be a JSON object."
    has_path, has_url = body.get("video_path") is not None, body.get("video_url") is not None
    if has_path == has_url:
        return None, "Give exactly one of video_path or video_url."
    if (has_url or body.get("result_upload") is not None) and not allowed_hosts:
        return None, "This worker accepts only video_path: links are disabled (ALLOWED_MEDIA_HOSTS is not set)."
    if has_path:
        rel = input_rel_path(job_id, body["video_path"])
        if rel is None:
            return None, f"video_path must be a file inside /inputs/{job_id}/."
        request = {"video_path": "/" + rel}
    else:
        if not _https(body["video_url"], allowed_hosts):
            return None, "video_url must be an https:// link to an allowed storage host."
        request = {"video_url": body["video_url"]}
    up = body.get("result_upload")
    if up is not None:
        if not (isinstance(up, dict) and _https(up.get("results_json_url"), allowed_hosts)
                and _https(up.get("floorplan_png_url"), allowed_hosts)):
            return None, "result_upload needs https:// results_json_url and floorplan_png_url on an allowed storage host."
        request["result_upload"] = {"results_json_url": up["results_json_url"],
                                    "floorplan_png_url": up["floorplan_png_url"]}
    return request, None


VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv", ".webm")


def video_ext_from_url(url: str) -> str:
    """File extension for a downloaded video (ffmpeg reads the content anyway)."""
    from urllib.parse import urlparse

    ext = posixpath.splitext(urlparse(url).path)[1].lower()
    return ext if ext in VIDEO_EXTS else ".mov"


def scan_failed(step, internal: str | None = None) -> dict:
    """Changes for a failed run: a fixed public message; exception text goes only to `internal_error`
    (kept in the private status.json and the logs, never returned by GET /status)."""
    out = {"state": "error", "error": error_obj("scan_failed", f"The scan stopped during step '{step}'.",
                                                 retryable=True)}
    if internal:
        out["internal_error"] = internal[:1000]
    return out


def reconcile(status: dict, outcome: str, message: str | None = None, result_exists: bool = False,
              upload_error: str | None = None) -> dict | None:
    """Changes to apply when status.json still says queued/running but the orchestrator's
    function call is over. outcome: 'running', 'finished' (returned, or output expired) or
    'failed' (raised; message is the internal reason). None means leave the status alone.
    upload_error: the job asked for result_upload links and re-uploading the Volume copy failed (the internal
    reason); the job is never reported done unless its result reached the caller's storage."""
    if status.get("state") not in ("queued", "running") or outcome == "running":
        return None
    if outcome == "finished" and result_exists and upload_error:
        return {"state": "error", "error": error_obj("upload_failed", "The result was saved in the Volume but could "
                                                     "not be uploaded.", retryable=True),
                "internal_error": upload_error[:1000]}
    if outcome == "finished" and result_exists:
        return {"state": "done", "step": "done", "done": True, "error": None}
    return scan_failed(status.get("step"), message or "The orchestrator ended without finishing.")


def public_status(status: dict) -> dict:
    """What GET /status returns."""
    return {"job_id": status.get("job_id"), "state": status.get("state"), "step": status.get("step"),
            "done": bool(status.get("done")), "error": status.get("error"),
            "review_skipped": bool(status.get("review_skipped")),
            "cost_estimate_usd": status.get("cost_estimate_usd")}


def bearer_ok(header, key) -> bool:
    """Constant-time check of an `Authorization: Bearer <key>` header. An empty key never matches."""
    if not key or not isinstance(header, str):
        return False
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer":
        return False
    return hmac.compare_digest(token.strip().encode(), key.encode())


def video_only_args(src, dest) -> list[str]:
    """ffmpeg command that copies only the first video stream of `src` into `dest` (no re-encode). Phone videos can
    carry tracks ffmpeg can't decode (newer iPhones' apple_apac spatial audio), which made the decodability check and
    frame picking fail on otherwise good videos; the scan never needs audio, subtitles or data tracks."""
    return ["ffmpeg", "-v", "error", "-y", "-i", str(src), "-map", "0:v:0", "-c", "copy", "-an", "-sn", "-dn",
            "-map_metadata", "0", str(dest)]


def parse_ffprobe(text: str) -> tuple[float | None, bool]:
    """(duration in seconds or None, has a video stream) from `ffprobe -print_format json
    -show_format -show_streams` output."""
    try:
        data = json.loads(text or "{}")
    except ValueError:
        return None, False
    has_video = any(s.get("codec_type") == "video" for s in data.get("streams", []))
    dur = None
    for src in [data.get("format", {})] + [s for s in data.get("streams", []) if s.get("codec_type") == "video"]:
        try:
            d = float(src.get("duration"))
        except (TypeError, ValueError):
            continue
        if d > 0:
            dur = d
            break
    return dur, has_video


def check_video(exists: bool, size_bytes: int | None, duration_s: float | None, has_video: bool,
                decodable: bool) -> dict | None:
    """None if the video may go on to GPU work, otherwise an invalid_video error."""
    def bad(msg):
        return error_obj("invalid_video", msg, retryable=False)

    if not exists:
        return bad("The uploaded video was not found.")
    if size_bytes is not None and size_bytes > MAX_BYTES:
        return bad(f"The video is {math.ceil(size_bytes / 1024 ** 3 * 100) / 100:.2f} GB; the limit is 1.5 GB.")
    if not has_video or not decodable:
        return bad("The file could not be read as a video.")
    if duration_s is None:
        return bad("The video's length could not be read.")
    if duration_s < MIN_SECONDS:
        return bad(f"The video is {duration_s:.0f} seconds long; it must be at least 30 seconds.")
    if duration_s > MAX_SECONDS:
        return bad(f"The video is {duration_s:.0f} seconds long; it must be at most 2 minutes.")
    return None


def needs_relaunch(status: dict, now: float, stale_after: float = STALE_SECONDS) -> bool:
    """A start that wrote 'queued' but never recorded a function call id (lost launch receipt)."""
    return (status.get("state") == "queued" and not status.get("function_call_id")
            and now - float(status.get("created_at") or now) > stale_after)


def claim_is_stale(claimed_at, now: float, stale_after: float = STALE_SECONDS) -> bool:
    """A start claim whose owner never wrote status.json (it crashed before the write)."""
    try:
        return now - float(claimed_at) > stale_after
    except (TypeError, ValueError):
        return True


def relaunch_if_lost(root, job_id: str, status: dict, spawn, *, now: float | None = None,
                     commit=lambda: None) -> dict:
    """POST /start and GET /status both call this: a 'queued' job whose launch receipt was lost
    (no function call id after STALE_SECONDS) is spawned again from its stored request. Paid work
    stays single: the orchestrator's run claim lets only one call do it."""
    now = time.time() if now is None else now
    if not needs_relaunch(status, now) or not status.get("request"):
        return status
    call_id = spawn(job_id, status["request"])
    status = update_status(root, job_id, now=now, function_call_id=call_id)
    commit()
    return status


def cancel_job(root, job_id: str, cancel_call, *, now: float | None = None, commit=lambda: None) -> tuple[int, dict]:
    """POST /cancel logic: stop a queued/running job (cancel_call(function_call_id)) and mark it
    'cancelled'. Ended jobs are returned unchanged; unknown jobs are 404."""
    if not valid_job_id(job_id):
        return 400, {"error": error_obj("bad_request", "job_id is missing or malformed.")}
    status = read_status(root, job_id)
    if status is None:
        return 404, {"error": error_obj("not_found", "No job with that job_id.")}
    if status.get("state") in TERMINAL_STATES:
        return 200, public_status(status)
    if status.get("function_call_id"):
        cancel_call(status["function_call_id"])
    status = update_status(root, job_id, now=now, state="cancelled", done=False,
                           error=error_obj("cancelled", "The scan was cancelled.", retryable=True))
    commit()
    return 200, public_status(status)


def start_job(root, body, spawn, *, now: float | None = None, commit=lambda: None,
              claim=lambda: True, allowed_hosts=None) -> tuple[int, dict]:
    """POST /start logic. Returns (HTTP status code, JSON body).

    Idempotent: an existing status.json is returned instead of starting another paid job.
    Otherwise status 'queued' is written and committed BEFORE spawn(job_id, request) is
    called, then the returned function call id is persisted. claim() is an atomic
    'first caller wins' guard for two starts racing before either status.json is visible."""
    now = time.time() if now is None else now
    job_id = body.get("job_id") if isinstance(body, dict) else None
    if not valid_job_id(job_id):
        return 400, {"error": error_obj("bad_request", "job_id must be 1-64 letters, digits, '-' or '_'.")}
    hosts = allowed_media_hosts() if allowed_hosts is None else allowed_hosts
    request, problem = parse_start(job_id, body, hosts)
    if request is None:
        return 400, {"error": error_obj("bad_request", problem)}

    existing = read_status(root, job_id)
    if existing is not None:
        if needs_relaunch(existing, now) and not existing.get("request"):
            existing = {**existing, "request": request}
        existing = relaunch_if_lost(root, job_id, existing, spawn, now=now, commit=commit)
        return 200, {**public_status(existing), "existing": True}

    if not claim():  # another start for this job is between its claim and its status write
        return 200, {**public_status(new_status(job_id, request, now)), "existing": True}

    status = new_status(job_id, request, now)
    if "video_path" in request and not (Path(root) / request["video_path"].lstrip("/")).is_file():
        status.update(state="error", error=error_obj("invalid_video", "The uploaded video was not found."))
        write_status(root, job_id, status)
        commit()
        return 200, {**public_status(status), "existing": False}

    write_status(root, job_id, status)
    commit()
    status = update_status(root, job_id, now=now, function_call_id=spawn(job_id, request))
    commit()
    return 200, {**public_status(status), "existing": False}
