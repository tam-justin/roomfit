"""
Private room-model test on Modal.

Run it from this folder with:

    modal run roomtest.py --video path/to/your_room_video.mp4

What happens, in order:
  1. Your video is uploaded to private storage in YOUR Modal account (nothing
     goes to Hugging Face or any public demo).
  2. Frame picking (no graphics card): about 40 sharp frames, spread evenly.
  3. MapAnything builds a real-size 3D model from the frames.
     (Add --backup to also run Video Depth Anything as a cross-check; it is
     only reported, never used.)
  4. MapAnything's size is always used. SpatialLM then finds walls, doors and
     windows in the 3D points, and zigzag walls are straightened.
  Furniture (--furniture, default "outlines"): Grounding DINO finds the app's
  preset furniture types in each frame, SAM 2 traces their outlines, and each
  item becomes a floor-standing box from MapAnything's 3D points. Use
  "--furniture both" to also get SpatialLM's furniture boxes for comparison,
  or "--furniture spatiallm" for the old behavior.
  5. Results are downloaded into ./results/<video name and time>/ and the
     uploaded video and frames are deleted from Modal (add --keep-files to keep).

Only the model weights stay cached in Modal storage, so later runs start faster.
"""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

import modal

app = modal.App("room-model-test")
storage = modal.Volume.from_name("room-model-test", create_if_missing=True)
CACHE = "/cache"

# Exact versions of each model's code (latest on November 22, 2026), so a
# change upstream can't break the test halfway through the week.
MAPANYTHING_COMMIT = "3d10cf7a3016fc0f9bb13a071ee66c47b10be0d9"
VDA_COMMIT = "4f5ae23172ba60fd7bc11ef671cca678842c7072"
SPATIALLM_COMMIT = "8913c44d84a450c53e9340b13317f8cf7144a738"
CUBIFY_COMMIT = "00e9cb1f9c1b478bf49e08fea4d88e486794cfc1"

# Model weights on Hugging Face (all free for non-commercial / research use).
MAPANYTHING_MODEL = "facebook/map-anything"  # CC-BY-NC 4.0
VDA_REPO = "depth-anything/Metric-Video-Depth-Anything-Large"  # CC-BY-NC 4.0
VDA_FILE = "metric_video_depth_anything_vitl.pth"
DEFAULT_SPATIALLM = "manycore-research/SpatialLM1.1-Qwen-0.5B"

ENV = {
    "HF_HOME": f"{CACHE}/hf",
    "TORCH_HOME": f"{CACHE}/torch",
    "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
    "HF_HUB_ENABLE_HF_TRANSFER": "0",
}
SYSTEM_LIBS = ["git", "ffmpeg", "libgl1", "libglib2.0-0", "libgomp1", "libx11-6", "libusb-1.0-0"]

# Only needed if Hugging Face ever asks you to accept a model's terms: set
# HF_TOKEN on your computer before running and it is passed along privately.
_hf_token = os.environ.get("HF_TOKEN")
if not _hf_token:  # also accept the token saved by `hf auth login` (or pasted into this file)
    _tok_file = Path.home() / ".cache" / "huggingface" / "token"
    if _tok_file.is_file():
        _hf_token = _tok_file.read_text().strip() or None
SECRETS = [modal.Secret.from_dict({"HF_TOKEN": _hf_token})] if _hf_token else []

# Graphics cards: L40S (48 GB) is a good price for the two big 3D models.
# If none is free, Modal tries the next one in the list.
BIG_GPU = ["L40S", "A100-40GB"]
SMALL_GPU = ["L4", "A10G", "L40S"]
# (Nov 30) one card type only: on A100 vs L40S the same video gives a different
# point cloud (floor tilt 1.8 vs 1.6 deg on IMG_3401, 6.0 vs 5.8 on IMG_1476) and
# different walls; L40S matched the reference room shape better (IMG_1476)
MAPANYTHING_GPU = "L40S"
# SpatialLM: A10 family only (the "A10G" type can land on an A10 or A10G card;
# results.json "gpus"/"layout_gpu" records which)
SPATIALLM_GPU = "A10G"

# ---------------------------------------------------------------------------
# Software images (built once by Modal, then reused)
# ---------------------------------------------------------------------------

frames_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(*SYSTEM_LIBS)
    .pip_install("numpy<2", "opencv-python-headless==4.10.0.84", "scipy")
    .env(ENV)
    .add_local_python_source("roomtools")
)

mapanything_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install(*SYSTEM_LIBS)
    .pip_install("torch==2.5.1", "torchvision==0.20.1")
    .run_commands(
        "git clone https://github.com/facebookresearch/map-anything.git /opt/map-anything",
        f"cd /opt/map-anything && git checkout {MAPANYTHING_COMMIT} && pip install -e .",
    )
    .pip_install("scipy")
    .env(ENV)
    .add_local_python_source("roomtools")
)

vda_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(*SYSTEM_LIBS)
    .pip_install(
        "torch==2.1.1", "torchvision==0.16.1", "numpy<2", "opencv-python-headless==4.10.0.84",
        "matplotlib", "pillow", "imageio", "einops==0.4.1", "easydict", "tqdm", "huggingface_hub", "scipy",
    )
    .run_commands(
        "git clone https://github.com/DepthAnything/Video-Depth-Anything.git /opt/vda",
        f"cd /opt/vda && git checkout {VDA_COMMIT}",
    )
    .env(ENV)
    .add_local_python_source("roomtools")
)

TORCH_CU124 = "https://download.pytorch.org/whl/cu124"
spatiallm_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(*SYSTEM_LIBS)
    .pip_install("torch==2.4.1", "torchvision==0.19.1", index_url=TORCH_CU124)
    .pip_install(
        "torch==2.4.1", "transformers==4.46.1", "tokenizers>=0.20,<0.21", "safetensors>=0.4.5",
        "pandas", "einops", "numpy<2", "scipy", "scikit-learn", "toml", "huggingface_hub<1.0",
        "shapely", "bbox", "terminaltables", "open3d==0.18.0", "addict", "timm", "spconv-cu120",
        "matplotlib", "opencv-python-headless==4.10.0.84",
        extra_index_url=TORCH_CU124,
    )
    .pip_install("torch-scatter", "torch==2.4.1", find_links="https://data.pyg.org/whl/torch-2.4.0+cu124.html",
                 extra_index_url=TORCH_CU124)
    .pip_install(
        "https://github.com/Dao-AILab/flash-attention/releases/download/v2.7.4.post1/"
        "flash_attn-2.7.4.post1+cu12torch2.4cxx11abiFALSE-cp311-cp311-linux_x86_64.whl"
    )
    .run_commands(
        "git clone https://github.com/manycore-research/SpatialLM.git /opt/SpatialLM",
        f"cd /opt/SpatialLM && git checkout {SPATIALLM_COMMIT}",
    )
    .env(ENV)
    .add_local_python_source("roomtools")
)


# Furniture finder (Grounding DINO + SAM 2 through Hugging Face transformers)
furniture_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(*SYSTEM_LIBS)
    .pip_install(
        "torch==2.5.1", "torchvision==0.20.1", "transformers==4.57.1", "pillow", "numpy<2", "scipy",
        "opencv-python-headless==4.10.0.84",
    )
    .env(ENV)
    .add_local_python_source("roomtools", "furniture")
)


cubify_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install(*SYSTEM_LIBS)
    .pip_install(
        "torch==2.5.1", "torchvision==0.20.1", "timm==1.0.31", "pillow", "numpy<2", "scipy",
        "opencv-python-headless==4.10.0.84",
    )
    .run_commands(
        "git clone https://github.com/apple/ml-cubifyanything.git /opt/cubify",
        f"cd /opt/cubify && git checkout {CUBIFY_COMMIT}",
    )
    .env({**ENV, "PYTHONPATH": "/opt/cubify"})  # used straight from the folder (its setup.py needs an old setuptools)
    .add_local_python_source("roomtools", "cubify_boxes")
)


# Meta's Boxer: lifts 2D boxes to whole 3D boxes. Needs only torch, numpy and OpenCV.
BOXER_COMMIT = "3fd6a70594a923dbf72d6b7585a0c05ac34b7019"
boxer_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git", "libgl1", "libglib2.0-0")
    .pip_install("torch==2.5.1", "torchvision==0.20.1", index_url="https://download.pytorch.org/whl/cu121")
    .pip_install("numpy<2", "opencv-python-headless==4.10.0.84", "tqdm", "dill", "scipy")
    .run_commands(
        "git clone https://github.com/facebookresearch/boxer.git /opt/boxer",
        f"cd /opt/boxer && git checkout {BOXER_COMMIT}",
        "mkdir -p /opt/boxer/ckpts && cd /opt/boxer/ckpts && python -c \""
        "import urllib.request as u; "
        "[u.urlretrieve('https://huggingface.co/facebook/boxer/resolve/main/' + f, f) for f in "
        "['boxernet_hw960in2x6d768-c88128f8.ckpt', 'dinov3_vits16plus_pretrain_lvd1689m-4057cbaa.pth']]\"",
    )
    .env({**ENV, "PYTHONPATH": "/opt/boxer"})
    .add_local_python_source("roomtools", "boxer_boxes")
)


def run_dir(run_id: str) -> Path:
    return Path(CACHE) / "runs" / run_id


def frame_paths(run_id: str) -> list[str]:
    return sorted(str(p) for p in (run_dir(run_id) / "frames").glob("*.jpg"))


# ---------------------------------------------------------------------------
# Step 2: pick frames (no graphics card, very cheap)
# ---------------------------------------------------------------------------


@app.function(image=frames_image, volumes={CACHE: storage}, cpu=4, memory=8192, timeout=900)
def pick_frames(run_id: str, video_name: str, n_frames: int, candidates_per_second: float = 4.0) -> dict:
    import subprocess

    import cv2
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    video = rd / video_name
    raw = Path("/tmp/raw")
    raw.mkdir(exist_ok=True)
    # ffmpeg turns phone videos the right way up automatically
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-i", str(video), "-vf",
         f"fps={candidates_per_second},scale='min(1920,iw)':-2", "-q:v", "2", str(raw / "c_%05d.jpg")],
        check=True,
    )
    raw_files = sorted(raw.glob("c_*.jpg"))
    if len(raw_files) < 8:
        raise RuntimeError(f"Only {len(raw_files)} frames could be read from the video. Is it at least 10 seconds long?")

    first = cv2.imread(str(raw_files[0]))
    size = rt.choose_frame_size(first.shape[1], first.shape[0])
    cand_dir, frames_dir = rd / "candidates", rd / "frames"
    cand_dir.mkdir(parents=True, exist_ok=True)
    frames_dir.mkdir(parents=True, exist_ok=True)
    scores = []
    for i, f in enumerate(raw_files):
        img = cv2.cvtColor(cv2.imread(str(f)), cv2.COLOR_BGR2RGB)
        img = rt.center_crop_resize(img, size)
        scores.append(rt.sharpness(img))
        cv2.imwrite(str(cand_dir / f"c_{i:05d}.jpg"), cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
    picks = rt.pick_sharpest_per_window(scores, n_frames)
    big_size, _ = rt.cubify_sizes(*size)
    big_dir = rd / "frames_big"  # sharper copies (about 1000 pixels tall) for the review photos and Cubify
    big_dir.mkdir(parents=True, exist_ok=True)
    for j, i in enumerate(picks):
        shutil.copy(cand_dir / f"c_{i:05d}.jpg", frames_dir / f"f_{j:03d}.jpg")
        raw_img = cv2.cvtColor(cv2.imread(str(raw_files[i])), cv2.COLOR_BGR2RGB)
        cv2.imwrite(str(big_dir / f"f_{j:03d}.jpg"),
                    cv2.cvtColor(rt.center_crop_resize(raw_img, big_size), cv2.COLOR_RGB2BGR),
                    [cv2.IMWRITE_JPEG_QUALITY, 95])
    meta = {
        "frame_size": list(size),
        "candidates": len(raw_files),
        "picked": picks,
        "candidates_per_second": candidates_per_second,
        "video_seconds": round(len(raw_files) / candidates_per_second, 1),
        "seconds": time.time() - t0,
    }
    (rd / "frames_meta.json").write_text(json.dumps(meta))
    storage.commit()
    return meta


# ---------------------------------------------------------------------------
# Step 3a: MapAnything (main 3D model, real-world size)
# ---------------------------------------------------------------------------


@app.function(image=mapanything_image, gpu=MAPANYTHING_GPU, volumes={CACHE: storage}, secrets=SECRETS, timeout=1800)
def run_mapanything(run_id: str) -> dict:
    import numpy as np
    import torch
    from mapanything.models import MapAnything
    from mapanything.utils.image import load_images

    t0 = time.time()
    storage.reload()
    paths = frame_paths(run_id)
    model = MapAnything.from_pretrained(MAPANYTHING_MODEL).to("cuda")
    t_load = time.time()
    views = load_images(paths)
    preds = model.infer(
        views,
        memory_efficient_inference=True,
        use_amp=True,
        amp_dtype="bf16",
        apply_mask=True,
        mask_edges=True,
        apply_confidence_mask=False,
    )

    def grab(key):
        return np.stack([p[key][0].float().cpu().numpy() for p in preds])

    img = grab("img_no_norm")
    if img.max() <= 1.5:
        img = img * 255.0
    out = {
        "pts3d": grab("pts3d").astype(np.float32),
        "depth": grab("depth_z")[..., 0].astype(np.float32),
        "mask": grab("mask")[..., 0] > 0.5,
        "conf": grab("conf").astype(np.float32),
        "poses": grab("camera_poses").astype(np.float32),  # camera-to-world
        "colors": np.clip(img, 0, 255).astype(np.uint8),
    }
    np.savez(run_dir(run_id) / "mapanything.npz", **out)
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0,
            "gpu": torch.cuda.get_device_name(0), "frames": len(paths)}


# ---------------------------------------------------------------------------
# Step 3b (only with --backup): Video Depth Anything, real-size version
# ---------------------------------------------------------------------------


@app.function(image=vda_image, gpu=BIG_GPU, volumes={CACHE: storage}, secrets=SECRETS, timeout=1800)
def run_vda(run_id: str) -> dict:
    import sys

    import cv2
    import numpy as np
    import torch
    from huggingface_hub import hf_hub_download

    sys.path.insert(0, "/opt/vda")
    from video_depth_anything.video_depth import VideoDepthAnything

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    meta = json.loads((rd / "frames_meta.json").read_text())
    weights = hf_hub_download(VDA_REPO, VDA_FILE)
    model = VideoDepthAnything(encoder="vitl", features=256, out_channels=[256, 512, 1024, 1024], metric=True)
    model.load_state_dict(torch.load(weights, map_location="cpu"), strict=True)
    model = model.to("cuda").eval()
    t_load = time.time()
    cands = sorted((rd / "candidates").glob("c_*.jpg"))
    frames = np.stack([cv2.cvtColor(cv2.imread(str(p)), cv2.COLOR_BGR2RGB) for p in cands])
    depths, _ = model.infer_video_depth(frames, meta["candidates_per_second"], input_size=392, device="cuda")
    np.savez(rd / "vda.npz", depth=depths[meta["picked"]].astype(np.float32))
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0, "gpu": torch.cuda.get_device_name(0)}


# ---------------------------------------------------------------------------
# Step 3d: furniture outlines (Grounding DINO + SAM 2), runs alongside step 3
# ---------------------------------------------------------------------------


@app.function(image=furniture_image, gpu=SMALL_GPU, volumes={CACHE: storage}, secrets=SECRETS, timeout=1800)
def find_furniture(run_id: str) -> dict:
    import cv2
    import numpy as np
    import torch

    import furniture
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    frames = [cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB) for p in frame_paths(run_id)]
    models = furniture.load_models("cuda")
    t_load = time.time()
    dets = furniture.detect_frames(frames, *models, types=rt.FURNITURE_TYPES, device="cuda")
    np.savez(run_dir(run_id) / "furniture.npz", **dets)
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0,
            "gpu": torch.cuda.get_device_name(0), "detections": int(len(dets["frame"]))}


# ---------------------------------------------------------------------------
# Step 3e: follow each item through the whole video (SAM 2 video tracking)
# ---------------------------------------------------------------------------


@app.function(image=furniture_image, gpu=SMALL_GPU, volumes={CACHE: storage}, secrets=SECRETS, timeout=1800)
def track_furniture(run_id: str) -> dict:
    """Uses MapAnything's 3D points to tell which per-frame outlines are the
    same item, then follows each item through every video frame (4 per
    second) so it gets an outline in frames where the finder missed it or only
    saw part of it. Saves the extra outlines to furniture_tracked.npz."""
    import cv2
    import numpy as np
    import torch

    import furniture
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    meta = json.loads((rd / "frames_meta.json").read_text())
    ma = np.load(rd / "mapanything.npz")
    dets = dict(np.load(rd / "furniture.npz"))
    T = rt.room_alignment(ma)[0]
    groups = rt.group_detections(dets, ma["pts3d"], ma["mask"], T, [], poses=ma["poses"].astype(np.float64))
    seeds = rt.tracking_seeds(groups, dets)
    cands = sorted((rd / "candidates").glob("c_*.jpg"))
    video = [cv2.cvtColor(cv2.imread(str(c)), cv2.COLOR_BGR2RGB) for c in cands]
    model, proc, dtype = furniture.load_tracker("cuda")
    t_load = time.time()
    tracked = furniture.track_items(video, seeds, meta["picked"], model, proc, device="cuda", dtype=dtype)
    types = [str(t) for t in dets["types"]]
    extra = rt.tracked_to_detections(seeds, tracked, ma["pts3d"], ma["mask"], T, types,
                                     tuple(int(v) for v in dets["shape"]))
    used, dropped = extra.pop("used"), extra.pop("dropped")
    np.savez(rd / "furniture_tracked.npz", **extra)
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0, "gpu": torch.cuda.get_device_name(0),
            "items": len(seeds), "video_frames": len(video), "outlines_added": used, "outlines_rejected": dropped}


# ---------------------------------------------------------------------------
# Step 3f: Apple's Cubify Anything (one 3D box per object, straight from a photo)
# ---------------------------------------------------------------------------


@app.function(image=cubify_image, gpu=SMALL_GPU, volumes={CACHE: storage}, secrets=SECRETS, timeout=1800)
def run_cubify(run_id: str) -> dict:
    import urllib.request

    import cv2
    import numpy as np
    import torch

    import cubify_boxes as cb
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    models_dir = Path(CACHE) / "models" / "cutr"
    models_dir.mkdir(parents=True, exist_ok=True)
    for name, url in cb.CUTR_URLS.items():
        dest = models_dir / f"cutr_{name}.pth"
        if not dest.exists():
            urllib.request.urlretrieve(url, str(dest) + ".part")
            Path(str(dest) + ".part").rename(dest)
            storage.commit()
    ma = np.load(rd / "mapanything.npz")
    T = rt.room_alignment(ma)[0]
    K_small = rt.camera_intrinsics(ma["pts3d"], ma["poses"], ma["mask"])
    big_paths = sorted((rd / "frames_big").glob("f_*.jpg"))
    images = [cv2.cvtColor(cv2.imread(str(p)), cv2.COLOR_BGR2RGB) for p in big_paths]
    H, W = images[0].shape[:2]
    h, w = ma["depth"].shape[1:3]
    dw, dh = W // 4, H // 4
    t_load = time.time()
    out = {"big_size": np.array([W, H])}
    for name in ("rgb", "rgbd"):
        model, is_depth = cb.load_cutr(str(models_dir / f"cutr_{name}.pth"), "cuda")
        rows = {"frame": [], "corners": [], "scores": [], "box2d": []}
        for f, img in enumerate(images):
            fx, fy, cx, cy = K_small[f]
            K = np.array([[fx * W / w, 0, cx * W / w], [0, fy * H / h, cy * H / h], [0, 0, 1]], dtype=np.float32)
            Tg = cb.gravity_rotation(T[:3, :3] @ ma["poses"][f][:3, :3])
            depth = None
            if is_depth:
                depth = cv2.resize((ma["depth"][f] * ma["mask"][f]).astype(np.float32), (dw, dh),
                                   interpolation=cv2.INTER_NEAREST)
            r = cb.run_frame(model, is_depth, img, K, Tg, depth, device="cuda")
            rows["frame"] += [f] * len(r["scores"])
            rows["corners"].append(r["corners"])
            rows["scores"].append(r["scores"])
            rows["box2d"].append(r["box2d"])
        out[f"{name}_frame"] = np.array(rows["frame"], dtype=np.int32)
        out[f"{name}_corners"] = np.concatenate(rows["corners"]) if rows["corners"] else np.zeros((0, 8, 3))
        out[f"{name}_scores"] = np.concatenate(rows["scores"]) if rows["scores"] else np.zeros(0)
        out[f"{name}_box2d"] = np.concatenate(rows["box2d"]) if rows["box2d"] else np.zeros((0, 4))
        del model
        torch.cuda.empty_cache()
    np.savez(rd / "cubify.npz", **out)
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0, "gpu": torch.cuda.get_device_name(0),
            "boxes_rgb": int(len(out["rgb_frame"])), "boxes_rgbd": int(len(out["rgbd_frame"]))}


# ---------------------------------------------------------------------------
# Step 4: compare sizes, straighten the room, run SpatialLM, write reports
# ---------------------------------------------------------------------------


@app.function(image=spatiallm_image, gpu=SPATIALLM_GPU, volumes={CACHE: storage}, secrets=SECRETS, cpu=4, memory=16384, timeout=1800)
def detect_layout(run_id: str, title: str, spatiallm_model: str, timings: dict, keep_files: bool,
                  furniture_method: str = "outlines", app_only: bool = False) -> dict:
    """app_only=True (the Roomfit app): build only the furniture versions the app uses ("per-frame
    outlines", the main boxes, and "per-frame outlines + layout rules", which the Gemini review reads)
    and only the files the app's later steps read (results.json, room_points.ply, floorplan.png,
    review/). app_only=False (default, same as the test kit): every comparison version and report."""
    import subprocess

    import numpy as np
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    meta = json.loads((rd / "frames_meta.json").read_text())
    ma = np.load(rd / "mapanything.npz")

    # --- scale checks -------------------------------------------------------
    # information only (report.md); the size is always MapAnything's (rt.decide_scale)
    checks, paths_len = {}, {"MapAnything": rt.path_length(ma["poses"][:, :3, 3])}
    if (rd / "vda.npz").exists():
        vda = np.load(rd / "vda.npz")
        checks["Video Depth Anything (backup)"] = rt.depth_ratio(ma["depth"], ma["mask"], vda["depth"])

    # --- build one cleaned point cloud from all frames ------------------------
    T, align_info, pts, cols = rt.room_alignment(ma)

    work = Path("/tmp/work")
    work.mkdir(exist_ok=True)
    ply_in = work / "room_for_spatiallm.ply"
    rt.write_ply(str(ply_in), pts.astype(np.float32), cols)

    # --- SpatialLM ------------------------------------------------------------
    t_slm = time.time()
    layout_txt = work / "layout.txt"
    proc = subprocess.run(
        ["python", "inference.py", "--point_cloud", str(ply_in), "--output", str(layout_txt),
         "--model_path", spatiallm_model, "--seed", "0",
         # with the outline method SpatialLM only does walls, doors and windows
         "--detect_type", "arch" if furniture_method == "outlines" else "all"],
        cwd="/opt/SpatialLM", capture_output=True, text=True,
    )
    raw_layout = layout_txt.read_text() if layout_txt.exists() else ""
    slm_error = None if proc.returncode == 0 else proc.stderr[-3000:]
    layout_ref = rt.parse_layout(raw_layout)
    slm_seconds = time.time() - t_slm

    # --- straighten zigzag walls ------------------------------------------------
    layout_ref = rt.clean_walls(layout_ref)
    # put each wall on its own scan points and rebuild the corners; walls the camera
    # barely saw are marked "seen": False so the app can show them as estimated
    # (Nov 30) keep the walls before fix_wall_chain (SpatialLM's walls after clean_walls)
    # so rewall can redo the cleanup once instead of cleaning cleaned walls; debug data,
    # not for display
    layout_ref["walls_before_fix"] = json.loads(json.dumps(layout_ref["walls"]))
    for o in layout_ref.get("doors", []) + layout_ref.get("windows", []):
        o["wall_id_before_fix"] = o.get("wall_id")  # so rewall replays this assignment exactly
    layout_ref["walls"], wall_fit_notes = rt.fix_wall_chain(
        layout_ref["walls"], pts, openings=[layout_ref.get("doors", []), layout_ref.get("windows", [])])
    # (Nov 30) doors/windows onto their wall's line, or the next wall if they now hang
    # past a corner - the same step rewall runs, so scan and rewall agree
    settled, open_notes = rt.resettle_items({"doors": layout_ref.get("doors", []),
                                             "windows": layout_ref.get("windows", []), "boxes": []},
                                            layout_ref["walls"])
    layout_ref["doors"], layout_ref["windows"] = settled["doors"], settled["windows"]
    layout_ref["wall_fit_notes"] = wall_fit_notes + open_notes

    # --- furniture from outlines ------------------------------------------------
    furniture_note = None
    review_files = {}
    if furniture_method in ("outlines", "both"):
        slm_boxes = layout_ref["boxes"]
        layout_ref["boxes"] = []
        if (rd / "furniture.npz").exists():
            dets = dict(np.load(rd / "furniture.npz"))
            cams = {"poses": ma["poses"].astype(np.float64), "depth": ma["depth"], "valid": ma["mask"],
                    "K": rt.camera_intrinsics(ma["pts3d"], ma["poses"], ma["mask"])}
            args = (ma["pts3d"], ma["mask"], T, layout_ref["walls"])
            poses = ma["poses"].astype(np.float64)
            # main method: each outline keeps only the item itself, not things in front of it
            variants = {"per-frame outlines": rt.furniture_from_detections(dets, *args, room_pts=pts, poses=poses)}
            if not app_only:  # comparison versions, scored in the test kit
                variants["per-frame outlines (before Nov 24 fix)"] = rt.furniture_from_detections(dets, *args,
                                                                                                  room_pts=pts)
                variants["per-frame outlines + several angles"] = rt.furniture_from_detections(
                    dets, *args, room_pts=pts, cams=cams, poses=poses)
            if not app_only and (rd / "furniture_tracked.npz").exists():
                both_dets = rt.combine_detections(dets, dict(np.load(rd / "furniture_tracked.npz")))
                variants["tracked"] = rt.furniture_from_detections(both_dets, *args, room_pts=pts)
                variants["tracked + several angles"] = rt.furniture_from_detections(both_dets, *args, room_pts=pts,
                                                                                    cams=cams)
            if not app_only and (rd / "cubify.npz").exists():
                cz = np.load(rd / "cubify.npz")
                for key, label in (("rgb", "Cubify Anything, photo only"),
                                   ("rgbd", "Cubify Anything, photo + MapAnything depth")):
                    cub = {"frame": cz[f"{key}_frame"], "corners": cz[f"{key}_corners"],
                           "scores": cz[f"{key}_scores"], "box2d": cz[f"{key}_box2d"], "big_size": cz["big_size"]}
                    variants[label] = rt.cubify_to_boxes(cub, ma["poses"].astype(np.float64), T, dets)
            # always built: the Gemini review checks these boxes (gemini_review.RULES_VARIANT)
            variants["per-frame outlines + layout rules"] = rt.apply_layout_rules(variants["per-frame outlines"],
                                                                                 walls=layout_ref["walls"])
            if not app_only and (rd / "boxer.json").exists():
                variants["Boxer (Meta), fused"] = json.loads((rd / "boxer.json").read_text())["boxes"]
                variants["Boxer + layout rules"] = rt.apply_layout_rules(variants["Boxer (Meta), fused"])
            main_variant = "tracked + several angles" if "tracked" in variants else "per-frame outlines"
            layout_ref["boxes"] = variants[main_variant]
            layout_ref["furniture_variants"] = {k: v for k, v in variants.items() if k != main_variant}
            layout_ref["furniture_main_variant"] = main_variant
            # pictures for the Gemini check: each rules box drawn on its 2 best scan photos, walls labelled
            try:
                review_files = make_review_pack(rd, ma, T, layout_ref["walls"],
                                                variants["per-frame outlines + layout rules"],
                                                windows=layout_ref.get("windows", []))
            except Exception as e:
                print(f"Review pictures FAILED ({type(e).__name__}: {e}). Continuing without them.")
            if not layout_ref["boxes"]:
                furniture_note = (f"The outline finder made {len(dets['frame'])} detections, but no item was "
                                  "seen in at least 3 frames.")
        else:
            furniture_note = "The outline finder did not run (see the Terminal output), so no outline boxes."
        if furniture_method == "both":
            layout_ref["spatiallm_boxes"] = slm_boxes

    # --- final scale and outputs ----------------------------------------------
    scale = rt.decide_scale(layout_ref)
    f = scale["factor"]
    layout = rt.scale_layout(layout_ref, f)
    pts_final = pts * f
    pc = rt.point_cloud_measurements(pts_final)
    # Nov 28: furniture heights from the real floor around each item (see rt.settle_on_floor)
    for blist in ([layout.get("boxes", []), layout.get("spatiallm_boxes", [])]
                  + list(layout.get("furniture_variants", {}).values())):
        rt.settle_on_floor(blist, pts_final)
        rt.fit_tops(blist, pts_final)  # Nov 28: tops of beds, tables, sofas (refit.py rules 3-4)

    timings = dict(timings)
    timings["SpatialLM"] = slm_seconds
    timings["Compare, straighten and report"] = time.time() - t0 - slm_seconds
    try:
        import torch

        layout_gpu = torch.cuda.get_device_name(0)
    except Exception:
        layout_gpu = "L4"
    info = {
        "frames_used": len(meta["picked"]),
        "frames_considered": meta["candidates"],
        "video_seconds": meta["video_seconds"],
        "alignment": align_info,
        "scale_checks": checks,
        "path_lengths": paths_len,
        "scale": scale,
        "point_cloud": pc,
        "layout": layout,
        "spatiallm_model": spatiallm_model,
        "furniture_method": furniture_method,
        "furniture_note": furniture_note,
        "spatiallm_error": slm_error,
        "timings": timings,
        "layout_gpu": layout_gpu,
    }
    rt.draw_floorplan(pts_final, layout, str(work / "floorplan.png"), f"{title} (top view)")
    rt.write_ply(str(work / "room_points.ply"), pts_final.astype(np.float32), cols)
    files = {
        "results.json": json.dumps(info, indent=2, default=float).encode(),
        "floorplan.png": (work / "floorplan.png").read_bytes(),
        "room_points.ply": (work / "room_points.ply").read_bytes(),
    }
    if not app_only:  # reports for a person reading the run folder (test kit)
        report = rt.report_markdown(title, info)
        if slm_error:
            report += "\n## SpatialLM error\n\n```\n" + slm_error + "\n```\n"
        files["report.md"] = report.encode()
        files["tape_measure.csv"] = rt.tape_template_csv(rt.build_measurement_rows(layout, pc)).encode()
        files["room_3d.html"] = rt.viewer_html(pts_final, cols, layout, title).encode()
        files["spatiallm_raw_output.txt"] = raw_layout.encode()
        if (rd / "boxer_raw.json").exists():
            files["boxer_raw.json"] = (rd / "boxer_raw.json").read_bytes()
        for vname, fname in (("Boxer (Meta), fused", "floorplan_boxer.png"),
                             ("per-frame outlines + layout rules", "floorplan_rules.png"),
                             ("Boxer + layout rules", "floorplan_boxer_rules.png")):
            vb = layout.get("furniture_variants", {}).get(vname)
            if vb is not None:
                rt.draw_floorplan(pts_final, {**layout, "boxes": vb}, str(work / fname),
                                  f"{title} (top view, {vname})")
                files[fname] = (work / fname).read_bytes()

    files.update(review_files)
    if not keep_files:
        shutil.rmtree(rd, ignore_errors=True)
        storage.commit()
    return files


def make_review_pack(rd: Path, ma, T, walls: list, boxes: list, per_box: int = 2, long_side: int = 960,
                     windows: list | None = None, n_overview: int = 8) -> dict:
    """For the Gemini check (gemini_review.py, run on your computer): each
    furniture box drawn on the scan photos that show it best, with the walls'
    floor lines and numbers drawn too. Boxes and walls are at MapAnything's
    size, same as the camera positions. Returns {file name: bytes}."""
    import cv2
    import numpy as np
    import roomtools as rt

    small_h, small_w = ma["pts3d"].shape[1:3]
    K = rt.camera_intrinsics(ma["pts3d"], ma["poses"], ma["mask"])
    poses_room = np.array([T @ p.astype(np.float64) for p in ma["poses"]])
    pts_room = ma["pts3d"].astype(np.float64) @ T[:3, :3].T + T[:3, 3]  # every pixel's 3D point, room coordinates
    out, index, win_index = {}, [], []
    items = [(b, False) for b in boxes] + [(rt.opening_box(w, walls), True) for w in (windows or [])]
    def photo(f, draw):
        path = rd / "frames_big" / f"f_{f:03d}.jpg"
        if not path.exists():
            path = rd / "frames" / f"f_{f:03d}.jpg"
        img = cv2.cvtColor(cv2.imread(str(path)), cv2.COLOR_BGR2RGB)
        K4 = K[f] * (img.shape[1] / small_w)
        pic = draw(img, poses_room[f], K4)
        r = long_side / max(pic.shape[:2])
        if r < 1:
            pic = cv2.resize(pic, (round(pic.shape[1] * r), round(pic.shape[0] * r)), interpolation=cv2.INTER_AREA)
        ok, jpg = cv2.imencode(".jpg", cv2.cvtColor(pic, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 85])
        return jpg.tobytes()

    for b, is_win in items:
        # big items (beds, long headboards, rows of shelves) get one extra photo
        n = per_box + (1 if not is_win and max(b["size"][0], b["size"][1]) > 1.5 else 0)
        if is_win:  # a window is flat on its wall, so skip the hidden-view check (the wall itself would "hide" it)
            views = rt.best_views(b, poses_room, K, (small_w, small_h), n=n)
        else:
            views = rt.best_views(b, poses_room, K, (small_w, small_h), n=n, pts_room=pts_room,
                                  valid=ma["mask"])
        names = []
        for k, f in enumerate(views):
            name = (f"review/{b['id']}_{chr(97 + k)}.jpg" if is_win else f"review/box_{b['id']:02d}_{chr(97 + k)}.jpg")
            out[name] = photo(f, lambda img, pose, K4, b=b: rt.draw_review_image(img, b, walls, pose, K4))
            names.append(name)
        entry = {"id": b["id"], "label": b["label"], "frames": views, "pictures": names}
        (win_index if is_win else index).append(entry)
    # Overview photos (round 3): evenly spread through the video, every box and wall labelled, so
    # Gemini sees the whole room even where an item's own close-ups are poor or missing.
    n_frames = len(poses_room)
    overview, ov_names = sorted({round(i * (n_frames - 1) / max(1, n_overview - 1)) for i in range(n_overview)}), []
    for k, f in enumerate(overview):
        name = f"review/overview_{k:02d}.jpg"
        out[name] = photo(f, lambda img, pose, K4: rt.draw_overview_image(img, boxes, walls, pose, K4))
        ov_names.append(name)
    # Keep every frame (small) and the camera positions on your computer, so later photo or Gemini
    # changes can be tried locally without paying for a new Modal run.
    for f in range(n_frames):
        out[f"review/frames/f_{f:03d}.jpg"] = photo(f, lambda img, pose, K4: img)
    out["review/cameras.json"] = json.dumps({"size_wh": [small_w, small_h], "K": K.tolist(),
                                             "poses_room": poses_room.tolist()}).encode()
    out["review/index.json"] = json.dumps({"boxes": index, "windows": win_index, "overview": ov_names,
                                           "overview_frames": overview}, indent=2).encode()
    return out


@app.function(volumes={CACHE: storage}, timeout=300)
def delete_run(run_id: str):
    storage.reload()
    shutil.rmtree(run_dir(run_id), ignore_errors=True)
    storage.commit()


# ---------------------------------------------------------------------------
# What runs on your computer
# ---------------------------------------------------------------------------


# Modal's list prices per second (November 2026), by graphics card name
GPU_DOLLARS_PER_SECOND = {"L4": 0.000222, "A10": 0.000306, "L40S": 0.000542, "A100-SXM4-40GB": 0.000583,
                          "A100": 0.000583, "H100": 0.001097}


def estimate_cost(timings: dict, gpus: dict) -> tuple[float, list]:
    """Graphics card cost from measured step times. Leaves out container
    start-up and the small processor and memory charges, so the real bill is a
    little higher."""
    rows, total = [], 0.0
    for name, secs in timings.items():
        g = gpus.get(name)
        if not g:
            continue
        rate = next((r for k, r in sorted(GPU_DOLLARS_PER_SECOND.items(), key=lambda kv: -len(kv[0])) if k in g),
                    0.000583)
        rows.append((f"{name} ({g})", secs, secs * rate))
        total += secs * rate
    return total, rows


@app.function(image=boxer_image, gpu=SMALL_GPU, volumes={CACHE: storage}, timeout=1800)
def run_boxer(run_id: str) -> dict:
    import os

    import cv2
    import numpy as np
    import torch

    import boxer_boxes as bx
    import roomtools as rt

    t0 = time.time()
    storage.reload()
    rd = run_dir(run_id)
    os.chdir("/opt/boxer")
    from boxernet.boxernet import BoxerNet
    from utils.fuse_3d_boxes import BoundingBox3DFuser

    model = BoxerNet.load_from_checkpoint("/opt/boxer/ckpts/" + bx.BOXER_CKPTS[0], device="cuda")
    t_load = time.time()

    ma = np.load(rd / "mapanything.npz")
    dets = dict(np.load(rd / "furniture.npz"))
    T = rt.room_alignment(ma)[0]
    types = [str(t) for t in dets["types"]]
    h, w = (int(v) for v in dets["shape"])
    K = rt.camera_intrinsics(ma["pts3d"], ma["poses"], ma["mask"])
    big = {int(p.stem.split("_")[1]): p for p in (rd / "frames_big").glob("f_*.jpg")}
    small = {int(p.stem.split("_")[1]): p for p in (rd / "frames").glob("f_*.jpg")}
    all_obbs, per_frame, raw = [], [], []
    for f in range(len(ma["poses"])):
        sel = np.flatnonzero(dets["frame"] == f)
        if len(sel) == 0:
            continue
        path = big.get(f, small.get(f))
        img = cv2.cvtColor(cv2.imread(str(path)), cv2.COLOR_BGR2RGB)
        pose_room = T @ ma["poses"][f].astype(np.float64)
        pts = rt.apply_transform(T, ma["pts3d"][f][ma["mask"][f]].astype(np.float64))
        datum = bx.frame_datum(img, K[f], (h, w), pose_room, pts, dets["box"][sel], model.hw)
        labels = [types[int(dets["type"][i])] for i in sel]
        obbs, kept, s3 = bx.run_frame(model, datum, labels, dets["score"][sel].astype(np.float32))
        per_frame.append(len(kept))
        if len(kept):
            all_obbs.append(obbs)
            raw.append({"frame": f, "labels": kept, "obb": obbs._data.tolist()})
    t_net = time.time()
    boxes = []
    if all_obbs:
        allc = torch.cat(all_obbs, dim=0)
        fuser = BoundingBox3DFuser(iou_threshold=0.3, min_detections=3, conf_threshold=0.5)
        fused = fuser.fuse(allc)
        for inst in fused:
            corners = inst.obb.bb3corners_world.reshape(-1, 3).detach().float().numpy()
            b = bx.obb_to_box(corners)
            b.update({"label": inst.obb.text_string(), "frames": int(inst.support_count),
                      "confidence": round(float(inst.obb.prob.reshape(-1)[0]), 2)})
            boxes.append(b)
    boxes.sort(key=lambda b: (b["label"], -b["frames"]))
    for k, b in enumerate(boxes):
        b["id"] = k
    (rd / "boxer.json").write_text(json.dumps({"boxes": boxes, "per_frame": per_frame}))
    # every photo's own 3D boxes, so the merging step can be tuned later without the graphics card
    (rd / "boxer_raw.json").write_text(json.dumps({"frames": raw}))
    storage.commit()
    return {"seconds": time.time() - t0, "load_seconds": t_load - t0, "net_seconds": t_net - t_load,
            "gpu": torch.cuda.get_device_name(0), "items": len(boxes),
            "detections_3d": int(sum(per_frame))}


@app.local_entrypoint()
def main(
    video: str,
    frames: int = 40,
    backup: bool = False,
    keep_files: bool = False,
    spatiallm: str = DEFAULT_SPATIALLM,
    furniture: str = "outlines",
    track: bool = False,
    cubify: bool = False,
    boxer: bool = False,
    out: str = "results",
):
    src = Path(video).expanduser()
    if not src.is_file():
        raise SystemExit(f"Can't find the video file: {src}")
    size_mb = src.stat().st_size / 1e6
    if size_mb > 1000:
        raise SystemExit(f"The video is {size_mb:.0f} MB. Please use a shorter clip (under about 2 minutes).")
    frames = max(12, min(frames, 80))
    if furniture not in ("outlines", "spatiallm", "both"):
        raise SystemExit("--furniture must be outlines, spatiallm or both.")

    stamp = time.strftime("%Y%m%d-%H%M%S")
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in src.stem)[:40]
    run_id = f"{safe}-{stamp}"
    video_name = "video" + src.suffix.lower()
    started = time.time()

    print(f"1/4  Uploading {src.name} ({size_mb:.0f} MB) to your private Modal storage...")
    with storage.batch_upload() as batch:
        batch.put_file(str(src), f"/runs/{run_id}/{video_name}")

    try:
        print(f"2/4  Picking {frames} sharp frames...")
        meta = pick_frames.remote(run_id, video_name, frames)
        print(f"     Video is about {meta['video_seconds']} s; picked {len(meta['picked'])} frames "
              f"at {meta['frame_size'][0]}x{meta['frame_size'][1]}.")

        print("3/4  Building the 3D model (MapAnything"
              + (", plus Video Depth Anything" if backup else "") + ").")
        print("     The first run also builds the software and downloads about 10 GB of model files,")
        print("     so it can take 20 to 30 minutes. Later runs take about 5 to 10 minutes.")
        calls = {"MapAnything": run_mapanything.spawn(run_id)}
        if backup:
            calls["Video Depth Anything (backup)"] = run_vda.spawn(run_id)
        if furniture in ("outlines", "both"):
            calls["Furniture outlines (Grounding DINO + SAM 2)"] = find_furniture.spawn(run_id)
        timings = {"Frame picking": meta["seconds"]}
        gpus = {}
        for name, call in calls.items():
            try:
                res = call.get()
                timings[name] = res["seconds"]
                gpus[name] = res["gpu"]
                print(f"     {name} finished in {res['seconds']:.0f} s on {res['gpu']}.")
            except Exception as e:  # a failed cross-check or furniture step shouldn't stop the test
                if name == "MapAnything":
                    raise
                print(f"     {name} FAILED ({type(e).__name__}: {e}). Continuing without it.")

        if cubify and furniture in ("outlines", "both"):
            print("     Running Apple's Cubify Anything on each frame (photo only, and photo + depth)...")
            try:
                res = run_cubify.remote(run_id)
                timings["Cubify Anything"] = res["seconds"]
                gpus["Cubify Anything"] = res["gpu"]
                print(f"     Cubify Anything finished in {res['seconds']:.0f} s on {res['gpu']} "
                      f"({res['boxes_rgb']} photo-only boxes, {res['boxes_rgbd']} photo + depth boxes "
                      f"over all frames; the first run also downloads its two model files).")
            except Exception as e:
                print(f"     Cubify Anything FAILED ({type(e).__name__}: {e}). Continuing without it.")
        if boxer and "Furniture outlines (Grounding DINO + SAM 2)" in timings:
            print("     Running Meta's Boxer on the outline finder's boxes...")
            try:
                res = run_boxer.remote(run_id)
                timings["Boxer"] = res["seconds"]
                gpus["Boxer"] = res["gpu"]
                print(f"     Boxer finished in {res['seconds']:.0f} s on {res['gpu']} "
                      f"({res['detections_3d']} per-photo 3D boxes fused into {res['items']} items).")
            except Exception as e:
                print(f"     Boxer FAILED ({type(e).__name__}: {e}). Continuing without it.")
        if track and "Furniture outlines (Grounding DINO + SAM 2)" in timings:
            print("     Following each piece of furniture through the whole video (SAM 2 tracking)...")
            try:
                res = track_furniture.remote(run_id)
                timings["Furniture tracking (SAM 2 video)"] = res["seconds"]
                gpus["Furniture tracking (SAM 2 video)"] = res["gpu"]
                print(f"     Tracked {res['items']} items through {res['video_frames']} video frames in "
                      f"{res['seconds']:.0f} s on {res['gpu']} ({res['outlines_added']} outlines added, "
                      f"{res['outlines_rejected']} rejected as drift).")
            except Exception as e:
                print(f"     Furniture tracking FAILED ({type(e).__name__}: {e}). Continuing without it.")

        print("4/4  Finding walls, doors and windows (SpatialLM) and building furniture boxes...")
        files = detect_layout.remote(run_id, src.stem, spatiallm, timings, keep_files, furniture)
    except Exception:
        if not keep_files:
            print("Something failed. Deleting the uploaded video from Modal storage...")
            delete_run.remote(run_id)
        raise

    dest = Path(out) / run_id
    dest.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (dest / name).parent.mkdir(parents=True, exist_ok=True)
        (dest / name).write_bytes(data)
    info = json.loads(files["results.json"])
    s = info["scale"]
    print()
    print(f"Done in {(time.time() - started) / 60:.1f} minutes. Results are in: {dest.resolve()}")
    for name, r in info["scale_checks"].items():
        if r["ratio"] == r["ratio"]:
            print(f"  {name} vs MapAnything: {(r['ratio'] - 1) * 100:+.1f}% size difference")
    print(f"  Decision: {s['method']} (scale status: {s['status']})")
    L = info["layout"]
    print(f"  Found {len(L['walls'])} walls, {len(L['doors'])} doors, {len(L['windows'])} windows, "
          f"{len(L['boxes'])} furniture boxes ({furniture} method).")
    if L.get("walls_before_cleanup") and L["walls_before_cleanup"] != len(L["walls"]):
        print(f"  Straightened {L['walls_before_cleanup']} SpatialLM walls into {len(L['walls'])}.")
    if info.get("spatiallm_error"):
        print("  WARNING: SpatialLM reported an error. See the end of report.md.")
    gpus["SpatialLM"] = gpus["Compare, straighten and report"] = info.get("layout_gpu", "L4")
    # (Nov 30) keep the graphics card each step ran on: different card types give
    # slightly different 3D points and walls for the same video
    info["gpus"] = gpus
    (dest / "results.json").write_text(json.dumps(info, indent=1))
    cost, rows = estimate_cost(info["timings"], gpus)
    print(f"  Estimated graphics card cost of this run: ${cost:.2f} "
          "(from measured times; Modal's Usage page has the exact amount)")
    for name, secs, dollars in rows:
        print(f"     {name}: {secs:.0f} s, ${dollars:.3f}")
    print("  Open report.md first, then floorplan.png and room_3d.html.")
    if not keep_files:
        print("  Your video and frames were deleted from Modal storage.")
