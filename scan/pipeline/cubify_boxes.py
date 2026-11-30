"""
Apple's Cubify Anything (CuTR) as a furniture-box option (added Nov 24, 2026).

CuTR looks at ONE photo and directly predicts a 3D box (center, size and
turn) for every object in it. Two versions are tested:
  - photo only ("RGB"): it judges real-world size from the photo itself;
  - photo + depth ("RGB-D"): we also give it MapAnything's distance for each
    pixel, which is what it was trained with (from an iPhone's LiDAR).

The boxes from each of the 40 frames are put into the room using MapAnything's
camera positions and merged in roomtools.cubify_to_boxes. CuTR does not name
objects, so each box gets its name from the Grounding DINO outline it overlaps.

Code: github.com/apple/ml-cubifyanything (Apple Sample Code License).
Models: Apple ML Research Model terms (research and non-commercial use only).
"""

from __future__ import annotations

import numpy as np

CUTR_URLS = {
    "rgb": "https://ml-site.cdn-apple.com/models/cutr/cutr_rgb.pth",
    "rgbd": "https://ml-site.cdn-apple.com/models/cutr/cutr_rgbd.pth",
}


def load_cutr(path: str, device: str = "cuda"):
    import torch
    from cubifyanything.cubify_transformer import make_cubify_transformer

    checkpoint = torch.load(path, map_location="cpu")["model"]
    dim = checkpoint["backbone.0.patch_embed.proj.weight"].shape[0]
    is_depth = any(k.startswith("backbone.0.patch_embed_depth.") for k in checkpoint.keys())
    model = make_cubify_transformer(dimension=dim, depth_model=is_depth).eval()
    model.load_state_dict(checkpoint)
    return model.to(device), is_depth


def gravity_rotation(R_cam_in_room: np.ndarray) -> np.ndarray:
    """CuTR predicts boxes that only turn around the up-down axis, in a
    'level' version of the camera. This returns the rotation from that level
    frame (x right, y straight down, z forward along the floor) into the real,
    tilted camera frame (x right, y down, z forward).

    R_cam_in_room: camera axes (columns) in room space, room z pointing up."""
    down = np.array([0.0, 0.0, -1.0])
    fwd = R_cam_in_room[:, 2].copy()
    fwd[2] = 0.0
    if np.linalg.norm(fwd) < 1e-6:  # looking straight up or down
        fwd = R_cam_in_room[:, 1].copy()
        fwd[2] = 0.0
    fwd /= np.linalg.norm(fwd)
    right = np.cross(down, fwd)
    G = np.stack([right, down, fwd], axis=1)  # level frame axes in room space
    return R_cam_in_room.T @ G


def run_frame(model, is_depth: bool, image: np.ndarray, K: np.ndarray, T_gravity: np.ndarray,
              depth: np.ndarray | None = None, device: str = "cuda", score_thresh: float = 0.25) -> dict:
    """Run CuTR on one upright photo.

    image: (H, W, 3) uint8. For the depth model, H and W must be 4x depth's.
    K: 3x3 camera matrix for `image`. depth: (H/4, W/4) meters, 0 = unknown.
    Returns corners (N, 8, 3) in camera space (x right, y down, z forward),
    scores (N,) and 2D boxes (N, 4) in image pixels.
    """
    import torch
    from cubifyanything.measurement import DepthMeasurementInfo, ImageMeasurementInfo
    from cubifyanything.preprocessor import Augmentor, Preprocessor
    from cubifyanything.sensor import PosedSensorInfo, SensorArrayInfo

    h, w = image.shape[:2]
    wide = PosedSensorInfo()
    wide.image = ImageMeasurementInfo(size=(w, h), K=torch.tensor(K, dtype=torch.float32)[None])
    sample = {"wide": {"image": torch.tensor(np.moveaxis(image, -1, 0).copy())[None]}}
    if is_depth:
        dh, dw = depth.shape
        if (4 * dw, 4 * dh) != (w, h):
            raise ValueError(f"image {w}x{h} must be 4x the depth size {dw}x{dh}")
        Kd = K.copy().astype(np.float32)
        Kd[:2] /= 4.0
        wide.depth = DepthMeasurementInfo(size=(dw, dh), K=torch.tensor(Kd)[None])
        sample["wide"]["depth"] = torch.tensor(depth.astype(np.float32))[None]
    wide.RT = torch.eye(4)[None]
    wide.T_gravity = torch.tensor(T_gravity, dtype=torch.float32)[None]
    sensor_info = SensorArrayInfo()
    sensor_info.wide = wide
    sample["sensor_info"] = sensor_info
    sample["meta"] = {"video_id": 0, "timestamp": 0.0}

    augmentor = Augmentor(("wide/image", "wide/depth") if is_depth else ("wide/image",))
    packaged = augmentor.package(sample)
    dev = next(model.parameters()).device
    packaged = {name: {k: v.to(dev) for k, v in s.items()} for name, s in packaged.items()}
    batched = Preprocessor().preprocess([packaged])
    with torch.no_grad():
        pred = model(batched)[0]
    pred = pred[pred.scores >= score_thresh]
    return {
        "corners": pred.pred_boxes_3d.corners.detach().float().cpu().numpy().reshape(-1, 8, 3),
        "scores": pred.scores.detach().float().cpu().numpy(),
        "box2d": pred.pred_boxes.detach().float().cpu().numpy().reshape(-1, 4),
    }
