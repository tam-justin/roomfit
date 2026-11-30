"""
Meta's Boxer as a furniture-box option (added Nov 24, 2026).

Boxer (BoxerNet) takes one photo, its camera, where the camera is, a sprinkle
of 3D points, and the 2D boxes a finder drew, and predicts a full 3D box
(center, size, turn around the up axis) for each 2D box. Its fusion step then
merges the per-photo 3D boxes of the same object into one box.

Unlike our outline method it does not build the box from the outline's pixels,
so a monitor in front of a bed or a lamp next to a bookshelf does not stretch
the box: the network has learned what whole objects look like.

We give it:
  - our Grounding DINO 2D boxes and furniture names (same as the outline method),
  - MapAnything's camera positions and 3D points, already turned so the floor
    is flat and "up" is +z (Boxer needs gravity pointing down -z).

Code and weights: github.com/facebookresearch/boxer, huggingface.co/facebook/boxer,
BOXER License (research and commercial use allowed since Nov 17, 2026).
"""

from __future__ import annotations

import math

import numpy as np

BOXER_COMMIT = "3fd6a70594a923dbf72d6b7585a0c05ac34b7019"
BOXER_CKPTS = [
    "boxernet_hw960in2x6d768-c88128f8.ckpt",
    "dinov3_vits16plus_pretrain_lvd1689m-4057cbaa.pth",
]


def frame_datum(image: np.ndarray, K_small: np.ndarray, small_hw: tuple, pose_room: np.ndarray,
                points_room: np.ndarray, boxes_small: np.ndarray, hw: int, max_points: int = 50000,
                seed: int = 0) -> dict:
    """Inputs for one photo, in Boxer's format.

    image: (H, W, 3) uint8, any size with the same framing as the small frames.
    K_small: fx, fy, cx, cy for the small frames (small_hw = (h, w)).
    pose_room: 4x4 camera-to-room (OpenCV camera: x right, y down, z forward).
    points_room: (N, 3) MapAnything points seen in this photo, room space.
    boxes_small: (M, 4) x0, y0, x1, y1 in small-frame pixels.
    hw: BoxerNet's square input size."""
    import cv2
    import torch
    from loaders.base_loader import BaseLoader
    from utils.tw.pose import PoseTW

    h, w = small_hw
    sx, sy = hw / w, hw / h
    img = cv2.resize(image, (hw, hw), interpolation=cv2.INTER_AREA)
    fx, fy, cx, cy = K_small
    cam = BaseLoader.pinhole_from_K(hw, hw, fx * sx, fy * sy, cx * sx, cy * sy)
    R = torch.tensor(pose_room[:3, :3], dtype=torch.float32)
    t = torch.tensor(pose_room[:3, 3], dtype=torch.float32)
    rng = np.random.default_rng(seed)
    pts = points_room[np.isfinite(points_room).all(axis=1)]
    if len(pts) > max_points:
        pts = pts[rng.choice(len(pts), max_points, replace=False)]
    sdp = torch.full((max_points, 3), float("nan"))
    sdp[: len(pts)] = torch.tensor(pts, dtype=torch.float32)
    b = np.asarray(boxes_small, dtype=np.float32)
    bb2d = np.stack([b[:, 0] * sx, b[:, 2] * sx, b[:, 1] * sy, b[:, 3] * sy], axis=1)  # x1, x2, y1, y2
    return {
        "img0": BaseLoader.img_to_tensor(img),
        "cam0": cam.float(),
        "T_world_rig0": PoseTW.from_Rt(R, t).float(),
        "sdp_w": sdp,
        "bb2d": torch.tensor(bb2d),
    }


def run_frame(model, datum: dict, labels: list[str], scores2d: np.ndarray, thresh3d: float = 0.5):
    """3D boxes (ObbTW, room space) for one photo, with names and scores."""
    import torch
    from utils.tw.tensor_utils import pad_string, string2tensor

    dev = model.device
    if dev == "cuda" and torch.cuda.is_bf16_supported():
        with torch.autocast(device_type="cuda", dtype=torch.bfloat16):
            out = model.forward(datum)
    else:
        out = model.forward(datum)
    obbs = out["obbs_pr_w"].cpu()[0].float()
    s3 = obbs.prob.squeeze(-1).clone()
    keep = s3 >= thresh3d
    obbs = obbs[keep].clone()
    kept_labels = [l for l, k in zip(labels, keep.tolist()) if k]
    if len(kept_labels) == 0:
        return obbs, [], np.zeros(0)
    mean = (torch.tensor(scores2d, dtype=torch.float32)[keep] + s3[keep]) / 2.0
    obbs.set_prob(mean)
    obbs.set_text(torch.stack([string2tensor(pad_string(l, max_len=128)) for l in kept_labels]))
    return obbs, kept_labels, s3[keep].numpy()


def obb_to_box(corners: np.ndarray) -> dict:
    """Our box format (center, size, angle around up) from 8 corners in room space."""
    z = corners[:, 2]
    bottom, top = float(z.min()), float(z.max())
    xy = corners[:, :2]
    c = xy.mean(axis=0)
    rel = xy - c
    cov = rel.T @ rel
    vals, vecs = np.linalg.eigh(cov)
    u = vecs[:, 1]
    a = math.atan2(u[1], u[0])
    ca, sa = math.cos(a), math.sin(a)
    pu = rel @ np.array([ca, sa])
    pv = rel @ np.array([-sa, ca])
    return {
        "center": [float(c[0] + ca * (pu.max() + pu.min()) / 2 - sa * (pv.max() + pv.min()) / 2),
                   float(c[1] + sa * (pu.max() + pu.min()) / 2 + ca * (pv.max() + pv.min()) / 2),
                   (top + bottom) / 2],
        "angle": float(a),
        "size": [float(pu.max() - pu.min()), float(pv.max() - pv.min()), float(top - bottom)],
    }
