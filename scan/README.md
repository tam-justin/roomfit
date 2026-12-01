# roomfit-scan (Modal app)

The scan pipeline from `~/dev/CS486/roomfit-modal-test` as one deployable Modal app.
It replaces three laptop commands (`modal run roomtest.py --frames 80`,
`gemini_review.py --vertex`, `rewall.py`) with one `POST /start` and a `GET /status` poll.
The measuring rules are the archive's (including its Nov 28 floor-level fix). The modules in `pipeline/` are copies
of the archive, with only the edits listed at the end of this file.

```
scan/
  app.py            Modal app: web API (/start, /status, /cancel) and the orchestrator
  jobstate.py       status, idempotency, validation and auth logic (no Modal; unit-tested)
  pipeline/         copied scan modules (roomtest.py's GPU functions and images are reused as they are)
  tape/             tape-measure files (known_walls_*.csv, known_sizes_*.csv)
  tests/            python -m unittest discover -s tests
```

## One-time setup

Use the Modal CLI from the archive's venv (Modal client 1.6.4):

```
MODAL=~/dev/CS486/roomfit-modal-test/.venv/bin/modal
```

1. **Shared API key** (required: the deploy fails without it):

   ```
   $MODAL secret create roomfit-scan-key SCAN_API_KEY="$(openssl rand -hex 32)"
   ```

   Put the same value in the app's config (the `scanWorker` adapter sends `Authorization: Bearer <key>`).

   **Link hosts (AWS only):** `video_url` and `result_upload` links are accepted only for hosts listed in
   `ALLOWED_MEDIA_HOSTS` (comma separated, e.g. the bucket's virtual-hosted name
   `roomfit-data-<account id>.s3.us-east-1.amazonaws.com`). Add it to the same secret:

   ```
   $MODAL secret create --force roomfit-scan-key SCAN_API_KEY="..." ALLOWED_MEDIA_HOSTS="roomfit-data-<account id>.s3.us-east-1.amazonaws.com"
   ```

   When it is unset (the local app), links are refused with `400` and only `video_path` works.

2. **Gemini review credentials** (optional): a Google Cloud service account with the *Vertex AI User* role.

   ```
   $MODAL secret create roomfit-vertex \
     GOOGLE_SERVICE_ACCOUNT_JSON="$(cat roomfit-vertex-key.json)" \
     VERTEX_PROJECT=<your-gcp-project-id>
   ```

   Optional extra keys: `VERTEX_MODEL` (default `gemini-3.8-flash`, as in `gemini_review.py --vertex`)
   and `VERTEX_LOCATION` (default `global`). Without this secret, every scan finishes with
   `review_skipped: true` and the un-reviewed boxes.

## Deploy

Run from the repo root:

```
$MODAL deploy scan/app.py                          # no Gemini review (review_skipped: true)
ROOMFIT_WITH_VERTEX=1 $MODAL deploy scan/app.py    # attaches the roomfit-vertex secret
```

The Vertex secret is gated by `ROOMFIT_WITH_VERTEX=1` because a missing named secret makes
`modal deploy` fail. Deploy with the variable only after `roomfit-vertex` exists. Deploy prints one URL for
the `api` function (`https://<workspace>--roomfit-scan-api.modal.run`). `/start` and `/status` are paths
under that URL.

The app reuses roomtest.py's `room-model-test` Volume for runs and model weights, so cached weights
(about 10 GB) are not downloaded again. The first deploy also builds roomtest.py's images (frames,
MapAnything, outline finder, SpatialLM). Images that `modal run roomtest.py` already built are reused from
Modal's cache.

## Storage

Volume `roomfit-scan-io` (created on first deploy):

```
/inputs/{job_id}/video.<ext>        local app uploads here before /start; deleted after the run
/jobs/{job_id}/status.json          written before any paid work, updated after every step
/jobs/{job_id}/out/results.json     final result (after Gemini review + rewall)
/jobs/{job_id}/out/floorplan.png    floor plan of that result
```

Dict `roomfit-scan-claims` holds the atomic claims (`start:{job_id}`, `run:{job_id}`) that stop two
starts from launching two paid jobs. Modal Dict entries expire after a period of inactivity. That is fine
here, because `status.json` is the durable record and is checked first.

Scratch files for the GPU steps go in `room-model-test:/runs/{job_id}/`. `detect_layout` deletes them,
and so does the job when it fails.

## API

Every request needs `Authorization: Bearer $SCAN_API_KEY` (constant-time compare). A missing or wrong key
returns `401 {"error":{"code":"unauthorized",...}}`. All errors have the shape
`{ "error": { "code", "message", "retryable" } }`.

### POST /start

Request body: give exactly one of `video_path` or `video_url`. `result_upload` is optional.

```json
{
  "job_id": "att_01HX...",                         // 1-64 of [A-Za-z0-9_-], the attempt ID
  "video_path": "/inputs/att_01HX.../video.mov",   // local app: a file in the Volume under /inputs/{job_id}/
  "video_url": "https://...s3...?X-Amz-...",      // AWS: pre-signed HTTPS GET link (downloaded into the Volume)
  "result_upload": {                               // optional, AWS: pre-signed HTTPS PUT links
    "results_json_url": "https://...",
    "floorplan_png_url": "https://..."
  }
}
```

Response `200`:

```json
{ "job_id": "att_01HX...", "state": "queued", "step": "frames", "done": false,
  "error": null, "review_skipped": false, "existing": false }
```

- **Idempotent by `job_id`.** If `/jobs/{job_id}/status.json` exists, its current status comes back with
  `"existing": true` and nothing is started. A deliberate retry needs a new `job_id`.
- **Order:** claim → write `status.json` (`queued`, step `frames`) and commit → spawn the orchestrator →
  save its function call ID in `status.json`. If the spawn response is lost, the status stays `queued` with
  no call ID. A `/start` **or `/status`** for that `job_id` more than 120 s later spawns again. The
  `run:{job_id}` claim means only one orchestrator does paid work.
- A `video_path` that does not exist returns `state: "error"`, `error.code: "invalid_video"`. Nothing is spawned.
- `400 bad_request`: the job_id is malformed, both or neither video fields are given, the path is outside
  `/inputs/{job_id}/`, a link is not `https://` on a host in `ALLOWED_MEDIA_HOSTS` (or that variable is
  unset), or `result_upload` is incomplete.
- Downloads and result uploads never follow redirects.
- Signed links are kept only in the private `status.json` while the job may need a relaunch, and removed once
  it ends (`done`, `error`, `cancelled`). They are never returned or logged.

### POST /cancel

Body `{"job_id": "..."}`. Stops a `queued`/`running` job (`modal.FunctionCall.from_id(id).cancel()`) and sets
its status to `cancelled` (`error.code: "cancelled"`). The API calls it when its polling deadline passes, or
when the attempt was superseded or its room deleted. A job that already ended comes back unchanged; an
unknown `job_id` is `404`.

### GET /status?job_id=...

```json
{ "job_id": "att_01HX...", "state": "running", "step": "walls", "done": false,
  "error": null, "review_skipped": false }
```

- `state`: `queued | running | done | error | cancelled`.
- `step`: `frames | 3d | walls | furniture | review | cleanup | done`.
- When finished: `{"state":"done","step":"done","done":true,"error":null,"review_skipped":false}`.
- On failure: `error = {"code": ..., "message": ..., "retryable": ...}`, `done: false`. Messages are fixed
  text; exception details go only to `internal_error` in the private `status.json` and the Modal logs. Codes:
  - `invalid_video` (not retryable): missing or undecodable, not 30–120 s, or over 1.5 GiB (1610612736 bytes,
    the API's upload limit).
  - `download_failed`: `video_url` could not be fetched.
  - `scan_failed`: a step raised. The message names the step.
  - `upload_failed`: the result is in the Volume, but a `result_upload` PUT failed.
- `404 not_found`: unknown job_id.
- **Reconcile:** if `status.json` still says `queued`/`running`, `/status` checks the saved function call
  without waiting (`modal.FunctionCall.from_id(id).get(timeout=0)`).
  - It raises `TimeoutError`: the job is still running, so the status is left alone.
  - It returns, or raises `OutputExpiredError`: the call is finished. The status becomes `done` if
    `out/results.json` exists. Otherwise it becomes an `error` (`scan_failed`, "stopped during step X").
  - It raises anything else: the call failed. The status becomes an `error` (`scan_failed`); the exception
    text is kept in `internal_error`.

  This covers a container killed by a timeout or running out of memory, which can't write its own status.

`status.json` also holds `timings` (seconds per step), `cost_estimate_usd` (GPU time at Modal list
prices from roomtest.py's `estimate_cost`, plus about $0.01 when Gemini ran; excludes container start-up
and CPU), `gpus` (the card each step ran on, once the walls step is done), `function_call_id`, `created_at` and
`updated_at`. `cost_estimate_usd`, `gpus` and `review_skipped` go into every status write once known, so a
`/status` reconcile that saves an older copy over the final write keeps them. The final results.json also has
`gpus`. Read it with
`$MODAL volume get roomfit-scan-io /jobs/<job_id>/status.json -`.

### What the steps run

| step | work (as `modal run roomtest.py --frames 80 --furniture outlines`; no Video Depth Anything, SAM 2 tracking, Cubify, Boxer, Depth Anything 3 or SAM 3D Objects in this copy) |
|---|---|
| frames | fetch `video_url` if given; validate (ffprobe: video stream, decodes a frame, 30–120 s, ≤1.5 GiB); copy the video to the run storage; `pick_frames` (80 frames) |
| 3d | `run_mapanything` and `find_furniture` side by side. MapAnything must succeed; the outline finder is skipped on failure, as in `modal run` |
| walls | `detect_layout(..., app_only=True)` (SpatialLM walls/doors/windows, wall straightening, furniture boxes, review photos). Builds only the "per-frame outlines" boxes (the main result) and the "per-frame outlines + layout rules" copy the Gemini review checks |
| furniture | write the result folder (results.json, room_points.ply, floorplan.png, review/) |
| review | `gemini_review.review(run, VERTEX_PROJECT)`. Any failure or missing credentials sets `review_skipped: true` (plus `review_error` in results.json) and continues with the un-reviewed boxes |
| cleanup | `rewall.main(run)`; adds `review_skipped`, `job_id` and `gpus` to its results.json and writes it plus floorplan.png to `/jobs/{job_id}/out/`, then PUTs them to `result_upload` if given (`Content-Type: application/json` / `image/png`) |
| done | status done; the input video is deleted (it is also deleted on any failure) |

## curl examples

```
URL=https://<workspace>--roomfit-scan-api.modal.run
KEY=...   # SCAN_API_KEY

# local app: upload into the Volume, then start
$MODAL volume put roomfit-scan-io IMG_3408.MOV /inputs/att1/video.mov
curl -s -X POST "$URL/start" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d '{"job_id":"att1","video_path":"/inputs/att1/video.mov"}'

# AWS: pre-signed links instead
curl -s -X POST "$URL/start" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
     -d '{"job_id":"att2","video_url":"https://...","result_upload":{"results_json_url":"https://...","floorplan_png_url":"https://..."}}'

# poll every 20 s
curl -s "$URL/status?job_id=att1" -H "Authorization: Bearer $KEY"

# fetch the result
$MODAL volume get roomfit-scan-io /jobs/att1/out/results.json .
$MODAL volume get roomfit-scan-io /jobs/att1/out/floorplan.png .
```

For S3 PUT links signed with a `ContentType`, sign `application/json` and `image/png` to match.

## Output: what the app reads

The app (`packages/schema/src/convert.ts`) reads only `layout.{walls,doors,windows,boxes}`,
`point_cloud.ceiling_height_m`, `review_skipped` and each box's `top_cut_off` from the final results.json.
`scale` holds `factor` (always 1.0, MapAnything's size), `status: "from_video"` and an information-only door check;
there is no "measured"/"approximate size" label any more. The app shows one note per room (sizes from the video,
usually within about 10%, with an optional typed measurement). `floorplan.png` is not read by the app but is
part of the `/start` contract (`result_upload.floorplan_png_url`).

## Output: furniture orientation

When the Gemini review ran, every box in `layout.boxes` of the final results.json has an `orientation`
block. It holds the answers the code actually used to place the box:

```json
"orientation": {
  "back_wall": 2,                       // id in THIS file's layout.walls, or null (stands free)
  "faces_wall_with": "short side",      // "long side" | "short side" | "not against a wall" | null
  "faces": { "kind": "item", "id": 11 },  // "item" (a box id here) | "wall" (a wall id here) | "none" (id null)
  "source": "gemini"
}
```

- `back_wall` is the wall the box was snapped to with its back: Gemini's `back_wall`, after the code's own
  corrections (the bed/headboard rules, and a sofa's backrest found from the point heights). Low-confidence
  or free-standing boxes are not snapped and get `null`. Whenever `back_wall` is `null`,
  `faces_wall_with` is `"not against a wall"`.
- `faces` is what the front of a free-standing object faces (a desk chair faces the desk). Ids that don't
  exist are dropped (`{"kind":"none","id":null}`); a box Gemini removed as a copy of another points at that
  other box. Answers saved before Nov 27 have no `faces` and give `none`.
- Wall ids refer to the walls after the cleanup step: `rewall.py` renumbers walls and removes fake jogs, so
  the ids Gemini saw are matched by geometry to the nearest re-placed wall running the same way (within
  15°, 0.75 m). A wall with no match becomes `null` (and `faces` becomes `none`).
- If the review was skipped (`review_skipped: true`) or Gemini said nothing about a box, it has no
  `orientation` key.

## Output: door check

The Gemini review also checks every door SpatialLM found (same call, no extra cost). Door photos are drawn
by `gemini_review.py` from the frames the scan saved (`review/frames`, `review/cameras.json`) the same
way as the window photos: the door as a yellow outline labelled `#door<N> door`, written to
`review/door<N>_a.jpg`, ... Gemini answers `doors: [{id: "door<N>", actually, reason}]`:

| `actually` | what happens to the door in `layout.doors` |
|---|---|
| `door`, `closet` | kept as it is (closet doors are doors) |
| `opening` | kept, with `"open": true`: a doorway with no door leaf, passable but nothing swings |
| `window` | moved to `layout.windows` with a new window id (the scan's box: same wall, center and size) |
| `neither` | removed (Gemini is told to say this only when the photos clearly show wall, furniture or a mirror) |

A door with no answer keeps its place, so answers saved before Nov 27 (no `doors`) change nothing. Door ids
are not renumbered; a window Gemini calls a door still becomes a new door. `"open"` is only present when
true. Each change and Gemini's reason are listed in `gemini_changes.md`.

## Cost and time

Before Nov 28 a scan was about $0.20 and 8 minutes of GPU time once images and weights were cached; most
of the saving from dropping Depth Anything 3 (L40S) and SAM 3D Objects (A100/L40S) is still to be measured on
a real run. Now: L40S for MapAnything and A10G (an A10 or A10G card) for SpatialLM, each pinned to that one card
type since Nov 30 (different card types give slightly different point clouds and walls for the same video), and
L4/A10G/L40S (first free) for the outline finder. The Gemini review adds about
1 cent. The first deploy and first run take longer (image builds, weight downloads).
Each scan is a paid run, so tests never call it (see `SCAN_WORKER=stub` in the app).
Score a real run against the tape with
`python scan/pipeline/compare_walls.py <folder with results.json and room_points.ply>`. It finds
`scan/tape/known_walls_<video>.csv` by itself when the folder name starts with the video name. Otherwise,
pass the CSV path.

## Tests

```
cd scan && ~/dev/CS486/roomfit-modal-test/.venv/bin/python -m unittest discover -s tests -v
```

## Edits to the copied modules

- `pipeline/gemini_review.py`
  - `vertex_token()` signs in with `google.auth` (service account from `GOOGLE_SERVICE_ACCOUNT_JSON`,
    otherwise Application Default Credentials) instead of the `gcloud` CLI. On the laptop, run
    `pip install google-auth requests` and `gcloud auth application-default login`.
  - `main(argv=None)` accepts an argument list.
  - New `review(run_dir, vertex_project, model=None, vertex_location="global")` wrapper.
  - Asks for one more per-box field, `faces` (optional in the schema), and writes each kept box's
    `orientation` block (see "Output: furniture orientation"). Placement is unchanged.
  - Door check (see "Output: door check"): `door_pictures()` makes the door photos, the schema has an optional
    `doors` list, and `apply_openings()` applies the window and door answers.
- `pipeline/rewall.py`: `wall_map()` / `remap_orientation()` point the orientation wall ids at the re-placed walls.
  It also applies the archive's Nov 28 floor-level lines (`rt.settle_on_floor`, `point_cloud_measurements`) after
  `resettle_items`; the archive's own rewall.py has them in the same place.
- `pipeline/roomtools.py`, `pipeline/roomtest.py`: copied again on Nov 28, 2026 with the archive's floor-level fix
  (furniture heights and the ceiling measured from the densest floor layer, new `point_cloud.floor_level_m`).
  Then trimmed for the app (Nov 28; the archive keeps everything for scoring):
  - `roomtest.py`: no Depth Anything 3 (`da3_image`, `run_da3`) and no SAM 3D Objects (`sam3d_image`, `run_sam3d`;
    `pipeline/sam3d_boxes.py` removed). `detect_layout` has `app_only` (default `False`, same as the archive: every
    box version and report). `app.py` passes `True`: only "per-frame outlines" and "per-frame outlines + layout
    rules", and no `report.md`, `room_3d.html`, `tape_measure.csv`, `spatiallm_raw_output.txt` or extra floor plans.
  - `roomtools.py`: `decide_scale(layout)` always keeps MapAnything's size with `status: "from_video"` (no
    `label`, no cross-check); `WARN_LIMIT` removed; `report_markdown` prints the status.
- `pipeline/roomtools.py`, `pipeline/roomtest.py`, `pipeline/rewall.py` (Nov 28, 2026, second copy): the archive's
  furniture-top rules (its `refit.py` rules 3 and 4, moved into its `roomtools.py`). New `rt.fit_tops` (with
  `flat_top`, `top_mid` and their constants), called right after every `rt.settle_on_floor` in `roomtest.py` and
  `rewall.py`. For floor-standing boxes only: a bed, desk, table, nightstand or dresser is as tall as the 3 cm point
  layer covering the most of its inner footprint (needs 50%, only ever lowers); a bed or sofa's top is then the
  middle of its top point layer. Each fitted box keeps `top_fit` (`raw_top`, `top`, `note`) so running it again
  changes nothing (the app ignores the key). Only these functions and the two call lines were merged; the archive's
  other differences (Depth Anything 3, `decide_scale`, ...) were not copied.
- `pipeline/roomtools.py`, `pipeline/roomtest.py`, `pipeline/rewall.py` (Nov 30, 2026): the archive's walls-once
  fix (IMG_3408 lost its pillar and door wall when rewall cleaned the scan's cleaned walls again). `detect_layout`
  saves `layout.walls_before_fix` and each opening's `wall_id_before_fix`, then runs `resettle_items` on the doors
  and windows; `rewall.py` starts again from `walls_before_fix` (with a warning note for runs without it);
  `fix_wall_chain` takes `openings` and has rule 3 (`_place_unplaced`); `resettle_items` re-snaps a box only to
  walls still beside it (`_wall_beside_box`). Also the archive's GPU pins (`MAPANYTHING_GPU`, `SPATIALLM_GPU`) and
  its `info["gpus"]` line in `main`.
- `pipeline/roomtest.py` (Nov 30, 2026): also trimmed the scan steps the app never calls: `run_vda`
  (`--backup`), `track_furniture` (`--track`), `run_cubify` (`--cubify`), `run_boxer` (`--boxer`), their images
  and pins, and `pipeline/cubify_boxes.py` / `pipeline/boxer_boxes.py`. The tracking helpers only that step
  used went too: `furniture.load_tracker` / `track_items` and `roomtools.tracking_seeds` /
  `tracked_to_detections` (no measuring rules). `detect_layout` is unchanged; its
  optional branches for those steps' files (`vda.npz`, `furniture_tracked.npz`, `cubify.npz`, `boxer.json`)
  find nothing and are skipped. Use the archive to run those comparisons.
- `pipeline/compare_walls.py`: also looks for `../tape/known_walls_<video>.csv`.
- Everything else is copied unchanged.
