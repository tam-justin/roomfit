"""
roomfit-scan: the Roomfit scan pipeline as one deployable Modal app.

    modal deploy scan/app.py                          # without the Gemini review
    ROOMFIT_WITH_VERTEX=1 modal deploy scan/app.py    # with it (needs the roomfit-vertex secret)

One scan = POST /start (video_path inside the roomfit-scan-io Volume, or a pre-signed
video_url; optional result_upload PUT links, both only to ALLOWED_MEDIA_HOSTS), then poll GET /status;
POST /cancel stops a job nobody wants any more. The job runs the steps that used to be
three laptop commands (roomtest.py --frames 80, gemini_review.py --vertex, rewall.py):

    frames     check the video, copy it to the run storage, pick 80 sharp frames
    3d         MapAnything + the outline finder (Grounding DINO + SAM 2) side by side
    walls      SpatialLM walls/doors/windows, wall straightening and furniture boxes
               (detect_layout with app_only=True: only the box versions and files the app uses)
    furniture  unpack the result folder (results.json, point cloud, floorplan.png, review photos)
    review     Gemini furniture check (skipped, never fatal, if it fails or has no credentials)
    cleanup    rewall.py (Nov 26 wall rules; furniture and doors follow the walls)
    done       /jobs/{job_id}/out/results.json + floorplan.png written, input video deleted

The GPU functions and images are pipeline/roomtest.py's, included with App.include. That copy
leaves out the test kit's Depth Anything 3 and SAM 3D Objects steps (see scan/README.md).
See scan/README.md for secrets, the Volume layout and curl examples.
"""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import modal

_HERE = Path(__file__).resolve().parent
for _p in (_HERE, _HERE / "pipeline"):  # locally: scan/ and scan/pipeline/; in the container: /root
    if _p.is_dir() and str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import jobstate as js  # noqa: E402
import roomtest  # noqa: E402  (its GPU functions, images and run storage)

app = modal.App("roomfit-scan")
app.include(roomtest.app)

IO = "/io"
io_vol = modal.Volume.from_name("roomfit-scan-io", create_if_missing=True)
claims = modal.Dict.from_name("roomfit-scan-claims", create_if_missing=True)
scan_key = modal.Secret.from_name("roomfit-scan-key", required_keys=["SCAN_API_KEY"])
# A missing named secret fails the deploy, so the optional Gemini credentials are attached
# only when asked for at deploy time. Without them the review step is skipped.
# The flag is also baked into orchestrator_image (below): the container re-imports this file and
# must build the same secrets list, or it fails at startup ("Function has 3 dependencies but
# container got 4 object ids").
WITH_VERTEX = "1" if os.environ.get("ROOMFIT_WITH_VERTEX") == "1" else "0"
VERTEX_SECRETS = ([modal.Secret.from_name("roomfit-vertex", required_keys=["GOOGLE_SERVICE_ACCOUNT_JSON",
                                                                            "VERTEX_PROJECT"])]
                  if WITH_VERTEX == "1" else [])

# Same defaults as `modal run roomtest.py --video X.MOV --frames 80`
FRAMES = 80
FURNITURE_METHOD = "outlines"
OUTLINES = "Furniture outlines (Grounding DINO + SAM 2)"
GEMINI_COST_USD = 0.01  # about a cent per review on Vertex

web_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi[standard]")
    .add_local_python_source("jobstate", "roomtest")
)

orchestrator_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("numpy<2", "scipy", "matplotlib", "shapely", "opencv-python-headless==4.10.0.84",
                 "google-auth", "requests")
    .env({"ROOMFIT_WITH_VERTEX": WITH_VERTEX})  # same secrets list in the container as at deploy
    .add_local_python_source("jobstate", "roomtest", "roomtools", "gemini_review", "rewall")
)


def _probe_video(path: Path) -> dict | None:
    """Cheap CPU check before any GPU work: exists, <= 1.5 GB, decodable, 30-120 s."""
    if not path.is_file():
        return js.check_video(False, None, None, False, False)
    size = path.stat().st_size
    if size > js.MAX_BYTES:
        return js.check_video(True, size, None, True, True)
    probe = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
                            str(path)], capture_output=True, text=True, timeout=120)
    duration, has_video = js.parse_ffprobe(probe.stdout if probe.returncode == 0 else "")
    decodable = has_video and subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-frames:v", "1", "-f", "null", "-"],
        capture_output=True, timeout=120).returncode == 0
    return js.check_video(True, size, duration, has_video, decodable)


def _video_only(src: Path, dest: Path) -> Path:
    """Copies only the video stream to container-local `dest` (no re-encode); falls back to `src` if that fails, so
    the check below reports the real problem with the upload."""
    if not src.is_file():
        return src
    dest.parent.mkdir(parents=True, exist_ok=True)
    r = subprocess.run(js.video_only_args(src, dest), capture_output=True, text=True, timeout=300)
    if r.returncode != 0 or not dest.is_file():
        print(f"video-only copy failed ({r.returncode}): {r.stderr[-500:]}")
        return src
    return dest


def _download(url: str, dest: Path) -> dict | None:
    """Fetch a pre-signed GET link into the Volume (no redirects), stopping past 1.5 GiB. Returns an error or None."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    got = 0
    try:
        with js.open_no_redirect(url, timeout=120) as r, open(dest, "wb") as f:
            while chunk := r.read(8 << 20):
                got += len(chunk)
                if got > js.MAX_BYTES:
                    return js.check_video(True, got, None, True, True)
                f.write(chunk)
    except Exception as e:  # never echo the signed link itself
        print(f"download failed: {type(e).__name__}")
        return js.error_obj("download_failed", "The video could not be downloaded.", retryable=True)
    return None


def _put(url: str, data: bytes, content_type: str):
    import urllib.request

    req = urllib.request.Request(url, data=data, method="PUT", headers={"Content-Type": content_type})
    with js.open_no_redirect(req, timeout=300) as r:
        if r.status >= 300:
            raise RuntimeError(f"upload returned HTTP {r.status}")


@app.function(image=orchestrator_image, volumes={IO: io_vol, roomtest.CACHE: roomtest.storage},
              secrets=VERTEX_SECRETS, cpu=2, memory=8192, timeout=4 * 3600)
def orchestrate(job_id: str, request: dict):
    import gemini_review
    import rewall

    me = modal.current_function_call_id()
    # Only one orchestrator ever does paid work for a job, even if a lost launch was relaunched.
    if not claims.put(f"run:{job_id}", me, skip_if_exists=True):
        owner = claims.get(f"run:{job_id}")
        if owner != me:
            print(f"{job_id}: run {owner} already owns this job; exiting.")
            io_vol.reload()
            if js.read_status(IO, job_id) is not None:  # so GET /status reconciles against the real run
                js.update_status(IO, job_id, function_call_id=owner)
                io_vol.commit()
            return
    io_vol.reload()
    status = js.read_status(IO, job_id)
    if status is not None and status.get("state") != "queued":
        print(f"{job_id}: already {status.get('state')}; exiting.")
        return

    step_times: dict = {}
    state = {"step": "frames", "t": time.time()}
    # gpus / cost_estimate_usd / review_skipped go into every status write once known: GET /status can mark the job done
    # from a copy read before the final write (js.reconcile), and that copy must already carry them
    known: dict = {}

    def set_status(**changes):
        js.update_status(IO, job_id, function_call_id=me, timings=step_times, **{**known, **changes})
        io_vol.commit()

    def begin(step: str):
        now = time.time()
        step_times[state["step"]] = round(now - state["t"], 1)
        state.update(step=step, t=now)
        set_status(state="running", step=step)

    if "video_url" in request:  # AWS: pre-signed S3 GET link, fetched into the Volume like an upload
        src = Path(IO) / "inputs" / job_id / ("video" + js.video_ext_from_url(request["video_url"]))
    else:  # local app: already uploaded with `modal volume put`
        src = Path(IO) / request["video_path"].lstrip("/")
    run_id = job_id
    work = Path("/tmp/roomfit") / job_id  # the laptop's results/<run> folder
    clean_dir = Path("/tmp/roomfit-input") / job_id  # container-local video-only copy of the upload
    try:
        set_status(state="running", step="frames")
        bad = _download(request["video_url"], src) if "video_url" in request else None
        # Audio and data tracks are dropped before anything reads the video (people upload their normal video).
        video = src if bad else _video_only(src, clean_dir / ("video" + src.suffix.lower()))
        bad = bad or _probe_video(video)
        if bad:
            set_status(state="error", error=bad)
            return

        # ---- frames (roomtest main: upload, then pick_frames) ----
        video_name = "video" + src.suffix.lower()
        rd = roomtest.run_dir(run_id)
        rd.mkdir(parents=True, exist_ok=True)
        shutil.copy(video, rd / video_name)
        roomtest.storage.commit()
        meta = roomtest.pick_frames.remote(run_id, video_name, FRAMES)
        timings = {"Frame picking": meta["seconds"]}
        gpus: dict = {}

        # ---- 3d (roomtest main: MapAnything + outline finder at once) ----
        begin("3d")
        calls = {"MapAnything": roomtest.run_mapanything.spawn(run_id),
                 OUTLINES: roomtest.find_furniture.spawn(run_id)}
        for name, call in calls.items():
            try:
                res = call.get()
                timings[name], gpus[name] = res["seconds"], res["gpu"]
            except Exception as e:  # a failed furniture step shouldn't stop the scan
                if name == "MapAnything":
                    raise
                print(f"{name} FAILED ({type(e).__name__}: {e}). Continuing without it.")

        # ---- walls (roomtest step 4/4: SpatialLM, straightening, furniture boxes, review photos) ----
        begin("walls")
        files = roomtest.detect_layout.remote(run_id, job_id, roomtest.DEFAULT_SPATIALLM, timings, False,
                                              FURNITURE_METHOD, app_only=True)

        # ---- furniture (write the run folder as the laptop did) ----
        begin("furniture")
        shutil.rmtree(work, ignore_errors=True)
        for name, data in files.items():
            (work / name).parent.mkdir(parents=True, exist_ok=True)
            (work / name).write_bytes(data)
        info = json.loads(files["results.json"])
        gpus["SpatialLM"] = gpus["Compare, straighten and report"] = info.get("layout_gpu", "L4")
        cost, _ = roomtest.estimate_cost(info["timings"], gpus)
        known.update(gpus=dict(gpus), cost_estimate_usd=round(cost, 3))  # the card each step ran on
        print(f"{len(info['layout']['walls'])} walls, {len(info['layout']['boxes'])} furniture boxes.")

        # ---- review (gemini_review.py --vertex; any failure -> review_skipped) ----
        begin("review")
        review_skipped, review_error = True, None
        project = os.environ.get("VERTEX_PROJECT", "").strip()
        if not (project and os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON", "").strip()):
            review_error = "No Vertex credentials (Modal secret roomfit-vertex not attached)."
        else:
            try:
                gemini_review.review(work, project, model=os.environ.get("VERTEX_MODEL") or None,
                                     vertex_location=os.environ.get("VERTEX_LOCATION") or "global")
                review_skipped = not (work / "results_gemini.json").is_file()
                cost += GEMINI_COST_USD
            except BaseException as e:  # gemini_review exits with SystemExit on errors
                if isinstance(e, KeyboardInterrupt):
                    raise
                review_error = f"{type(e).__name__}: {e}"[:1000]
        if review_skipped:
            (work / "results_gemini.json").unlink(missing_ok=True)  # rewall then keeps the un-reviewed boxes
            print(f"Gemini review skipped: {review_error}")
        known.update(cost_estimate_usd=round(cost, 3), review_skipped=review_skipped)

        # ---- cleanup (rewall.py <run>) ----
        begin("cleanup")
        rewall.main(str(work))
        final = Path(str(work) + "-rewall")
        result = json.loads((final / "results.json").read_text())
        result["review_skipped"] = review_skipped
        if review_error:
            result["review_error"] = review_error
        result["job_id"] = job_id
        result["gpus"] = dict(gpus)  # same video + same cards = same room; differing cards explain drift
        od = js.out_dir(IO, job_id)
        od.mkdir(parents=True, exist_ok=True)
        (od / "results.json").write_text(json.dumps(result, indent=1, default=float))
        shutil.copy(final / "floorplan.png", od / "floorplan.png")
        io_vol.commit()
        up = request.get("result_upload")
        if up:  # AWS: attempt-scoped pre-signed PUT links, in addition to the Volume copy
            try:
                _put(up["results_json_url"], (od / "results.json").read_bytes(), "application/json")
                _put(up["floorplan_png_url"], (od / "floorplan.png").read_bytes(), "image/png")
            except Exception as e:
                set_status(state="error", review_skipped=review_skipped, cost_estimate_usd=round(cost, 3),
                           error=js.error_obj("upload_failed", "The result was saved in the Volume but could not "
                                              "be uploaded.", retryable=True),
                           internal_error=f"result_upload: {type(e).__name__}")
                return

        begin("done")
        set_status(state="done", step="done", done=True, review_skipped=review_skipped,
                   cost_estimate_usd=round(cost, 3), error=None)
    except Exception as e:
        try:
            roomtest.delete_run.remote(run_id)
        except Exception:
            pass
        set_status(**js.scan_failed(state["step"], f"{state['step']}: {type(e).__name__}: {e}"))
        raise
    finally:
        src.unlink(missing_ok=True)  # the input video is deleted after every run
        shutil.rmtree(clean_dir, ignore_errors=True)
        io_vol.commit()


def _spawn(job_id: str, request: dict) -> str:
    """Launch the orchestrator; the returned function call id is persisted in status.json."""
    return orchestrate.spawn(job_id, request).object_id


def _call_outcome(call_id: str) -> tuple[str, str | None]:
    """('running' | 'finished' | 'failed', message) for an orchestrator call, without waiting.
    In Modal 1.6, FunctionCall.get(timeout=0) raises the builtin TimeoutError while the call
    is still running, OutputExpiredError once its output is gone (it ended long ago), and
    re-raises the function's own exception if it failed."""
    from modal.exception import OutputExpiredError

    try:
        modal.FunctionCall.from_id(call_id).get(timeout=0)
        return "finished", None
    except TimeoutError:
        return "running", None
    except OutputExpiredError:
        return "finished", None
    except Exception as e:  # internal only (status.json internal_error), never in GET /status
        return "failed", f"{type(e).__name__}: {e}"


@app.function(image=web_image, volumes={IO: io_vol}, secrets=[scan_key], timeout=120)
@modal.asgi_app()
def api():
    from fastapi import Body, FastAPI, Header
    from fastapi.responses import JSONResponse

    web = FastAPI(title="roomfit-scan")

    def unauthorized():
        return JSONResponse({"error": js.error_obj("unauthorized", "Missing or wrong bearer key.")}, status_code=401)

    def authorized(header) -> bool:
        return js.bearer_ok(header, os.environ.get("SCAN_API_KEY", ""))

    @web.post("/start")
    def start(body: dict = Body(...), authorization: str | None = Header(default=None)):
        if not authorized(authorization):
            return unauthorized()
        job_id = body.get("job_id")
        io_vol.reload()

        def claim() -> bool:
            key, now = f"start:{job_id}", time.time()
            if claims.put(key, now, skip_if_exists=True):
                return True
            if js.claim_is_stale(claims.get(key), now):  # its owner crashed before writing status.json
                claims.put(key, now)
                return True
            return False

        code, out = js.start_job(IO, body, _spawn, commit=io_vol.commit, claim=claim)
        return JSONResponse(out, status_code=code)

    @web.post("/cancel")
    def cancel(body: dict = Body(...), authorization: str | None = Header(default=None)):
        if not authorized(authorization):
            return unauthorized()
        io_vol.reload()

        def cancel_call(call_id: str):
            modal.FunctionCall.from_id(call_id).cancel()

        code, out = js.cancel_job(IO, body.get("job_id") if isinstance(body, dict) else None, cancel_call,
                                  commit=io_vol.commit)
        return JSONResponse(out, status_code=code)

    @web.get("/status")
    def status(job_id: str = "", authorization: str | None = Header(default=None)):
        if not authorized(authorization):
            return unauthorized()
        if not js.valid_job_id(job_id):
            return JSONResponse({"error": js.error_obj("bad_request", "job_id is missing or malformed.")},
                                status_code=400)
        io_vol.reload()
        st = js.read_status(IO, job_id)
        if st is None:
            return JSONResponse({"error": js.error_obj("not_found", "No job with that job_id.")}, status_code=404)
        # A lost launch is retried from polling too, not only from a repeated POST /start.
        st = js.relaunch_if_lost(IO, job_id, st, _spawn, commit=io_vol.commit)
        if st.get("state") in ("queued", "running") and st.get("function_call_id"):
            outcome, message = _call_outcome(st["function_call_id"])
            od = js.out_dir(IO, job_id)
            result_exists = (od / "results.json").is_file()
            upload_error = None
            up = (st.get("request") or {}).get("result_upload")
            if outcome == "finished" and result_exists and up:
                # The orchestrator ended without marking the job done, so its S3 upload may never have happened:
                # upload the Volume copy again (the links are still valid while the job is running) before
                # reporting done. A repeated PUT of the same object is harmless.
                try:
                    _put(up["results_json_url"], (od / "results.json").read_bytes(), "application/json")
                    _put(up["floorplan_png_url"], (od / "floorplan.png").read_bytes(), "image/png")
                except Exception as e:
                    upload_error = f"result_upload on reconcile: {type(e).__name__}"
            changes = js.reconcile(st, outcome, message, result_exists=result_exists, upload_error=upload_error)
            if changes:
                st = js.update_status(IO, job_id, **changes)
                io_vol.commit()
        return js.public_status(st)

    return web
