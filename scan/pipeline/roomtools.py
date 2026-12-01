"""
Helper code for the private room-model test (runs inside Modal, but has no
Modal or GPU code in it, so it can also be tested on a normal computer).

Everything here works in meters. The point cloud convention after
`align_room` is: z points up, the floor is at z = 0, and the main walls run
along the x and y directions (this is what SpatialLM expects).
"""

from __future__ import annotations

import base64
import json
import math
import re

import numpy as np

STANDARD_DOOR_HEIGHT_M = 2.03  # 80 inches, the usual interior door in the US


# ---------------------------------------------------------------------------
# Frame picking
# ---------------------------------------------------------------------------

# Frame sizes MapAnything uses (width, height); all are multiples of 14
# (the patch size of the 3D models).
FRAME_SIZES = {
    16 / 9: (518, 294),
    9 / 16: (294, 518),
    4 / 3: (518, 392),
    3 / 4: (392, 518),
}


def choose_frame_size(width: int, height: int) -> tuple[int, int]:
    aspect = width / height
    best = min(FRAME_SIZES, key=lambda a: abs(math.log(a / aspect)))
    return FRAME_SIZES[best]


def center_crop_resize(img: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    """Crop the middle of the picture to the target shape, then resize."""
    import cv2

    tw, th = size
    h, w = img.shape[:2]
    target_aspect = tw / th
    if w / h > target_aspect:  # too wide: trim the sides
        new_w = int(round(h * target_aspect))
        x0 = (w - new_w) // 2
        img = img[:, x0 : x0 + new_w]
    else:  # too tall: trim top and bottom
        new_h = int(round(w / target_aspect))
        y0 = (h - new_h) // 2
        img = img[y0 : y0 + new_h]
    return cv2.resize(img, (tw, th), interpolation=cv2.INTER_AREA)


def sharpness(img: np.ndarray) -> float:
    """Higher means less blurry (variance of the Laplacian)."""
    import cv2

    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def pick_sharpest_per_window(scores: list[float], n_pick: int) -> list[int]:
    """Split the video into n_pick equal time slices and keep the sharpest
    frame from each slice. Returns indexes into `scores`."""
    n = len(scores)
    if n <= n_pick:
        return list(range(n))
    edges = np.linspace(0, n, n_pick + 1).astype(int)
    picks = []
    for a, b in zip(edges[:-1], edges[1:]):
        if b > a:
            picks.append(int(a + np.argmax(scores[a:b])))
    return picks


# ---------------------------------------------------------------------------
# Scale comparison
# ---------------------------------------------------------------------------


def resize_nearest(arr: np.ndarray, shape: tuple[int, int]) -> np.ndarray:
    h, w = arr.shape[:2]
    th, tw = shape
    if (h, w) == (th, tw):
        return arr
    ys = (np.arange(th) * h / th).astype(int)
    xs = (np.arange(tw) * w / tw).astype(int)
    return arr[ys][:, xs]


def depth_ratio(
    ref_depth: np.ndarray,
    ref_valid: np.ndarray,
    other_depth: np.ndarray,
    other_valid: np.ndarray | None = None,
) -> dict:
    """How much bigger `other` thinks the room is compared with `ref`.

    Both inputs are (frames, H, W) depth maps of the SAME frames. Returns the
    median of the per-frame median pixel ratios, plus the spread across frames.
    A value of 1.08 means the other model measures everything 8% larger.
    """
    per_frame = []
    for i in range(ref_depth.shape[0]):
        d_ref = ref_depth[i]
        d_oth = resize_nearest(other_depth[i], d_ref.shape)
        ok = ref_valid[i] & (d_ref > 0.05) & (d_oth > 0.05) & np.isfinite(d_oth)
        if other_valid is not None:
            ok &= resize_nearest(other_valid[i], d_ref.shape)
        if ok.sum() < 500:
            continue
        per_frame.append(float(np.median(d_oth[ok] / d_ref[ok])))
    if not per_frame:
        return {"ratio": float("nan"), "low": float("nan"), "high": float("nan"), "frames_used": 0}
    arr = np.array(per_frame)
    return {
        "ratio": float(np.median(arr)),
        "low": float(np.percentile(arr, 25)),
        "high": float(np.percentile(arr, 75)),
        "frames_used": int(len(arr)),
    }


def path_length(cam_positions: np.ndarray) -> float:
    """Total distance the phone travelled (sum of steps between frames)."""
    if len(cam_positions) < 2:
        return float("nan")
    return float(np.linalg.norm(np.diff(cam_positions, axis=0), axis=1).sum())


# ---------------------------------------------------------------------------
# Point cloud alignment (make the floor flat and the walls straight)
# ---------------------------------------------------------------------------


def _rotation_from_to(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Rotation matrix that turns unit vector a into unit vector b."""
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v = np.cross(a, b)
    c = float(np.dot(a, b))
    if c < -0.999999:
        # opposite directions: rotate 180 degrees around any perpendicular axis
        axis = np.cross(a, [1.0, 0.0, 0.0])
        if np.linalg.norm(axis) < 1e-6:
            axis = np.cross(a, [0.0, 1.0, 0.0])
        axis /= np.linalg.norm(axis)
        return 2 * np.outer(axis, axis) - np.eye(3)
    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + vx + vx @ vx * (1.0 / (1.0 + c))


def _fit_plane(points: np.ndarray, iters: int = 300, tol: float = 0.03, seed: int = 0):
    """Simple RANSAC plane fit. Returns (normal, offset, inlier_count)."""
    rng = np.random.default_rng(seed)
    best = (None, None, -1)
    n = len(points)
    if n < 3:
        return best
    for _ in range(iters):
        p = points[rng.choice(n, 3, replace=False)]
        normal = np.cross(p[1] - p[0], p[2] - p[0])
        norm = np.linalg.norm(normal)
        if norm < 1e-9:
            continue
        normal /= norm
        d = -normal @ p[0]
        count = int((np.abs(points @ normal + d) < tol).sum())
        if count > best[2]:
            best = (normal, d, count)
    # refine with least squares on the inliers
    normal, d, _ = best
    inl = points[np.abs(points @ normal + d) < tol]
    if len(inl) >= 3:
        c = inl.mean(axis=0)
        _, _, vt = np.linalg.svd(inl - c, full_matrices=False)
        n2 = vt[-1]
        if n2 @ normal < 0:
            n2 = -n2
        normal, d = n2, -n2 @ c
    return normal, d, best[2]


def estimate_normals(points: np.ndarray, k: int = 16) -> np.ndarray:
    from scipy.spatial import cKDTree

    tree = cKDTree(points)
    _, idx = tree.query(points, k=k)
    nbrs = points[idx]  # (n, k, 3)
    centered = nbrs - nbrs.mean(axis=1, keepdims=True)
    cov = np.einsum("nki,nkj->nij", centered, centered)
    _, vecs = np.linalg.eigh(cov)
    return vecs[:, :, 0]  # smallest eigenvalue direction


def align_room(points: np.ndarray, up_guess: np.ndarray, seed: int = 0) -> tuple[np.ndarray, dict]:
    """Rotate/translate so the floor is z=0, up is +z, walls run along x and y.

    `up_guess` comes from the phone's orientation (people hold the phone
    roughly upright), and is refined by finding the floor.
    Returns (4x4 transform, info dict).
    """
    rng = np.random.default_rng(seed)
    up = up_guess / np.linalg.norm(up_guess)
    sample = points[rng.choice(len(points), min(len(points), 60000), replace=False)]

    # 1) find the floor: a big flat surface near the bottom
    h = sample @ up
    low = sample[h < np.percentile(h, 25)]
    floor_info = "phone orientation only"
    if len(low) > 200:
        normal, _, count = _fit_plane(low, seed=seed)
        if normal is not None:
            if normal @ up < 0:
                normal = -normal
            angle = math.degrees(math.acos(min(1.0, abs(float(normal @ up)))))
            if angle < 20 and count > 0.15 * len(low):
                up = normal
                floor_info = f"floor found (tilt correction {angle:.1f} degrees)"
    R1 = _rotation_from_to(up, np.array([0.0, 0.0, 1.0]))
    rot = sample @ R1.T

    # 2) turn the room so walls line up with x and y
    sub = rot[rng.choice(len(rot), min(len(rot), 20000), replace=False)]
    normals = estimate_normals(sub)
    vertical_surfaces = np.abs(normals[:, 2]) < 0.15
    yaw = 0.0
    if vertical_surfaces.sum() > 100:
        ang = np.arctan2(normals[vertical_surfaces, 1], normals[vertical_surfaces, 0])
        # walls come in 4 directions 90 degrees apart: fold them together
        folded = np.mod(ang, np.pi / 2)
        hist, edges = np.histogram(folded, bins=90, range=(0, np.pi / 2))
        smooth = np.convolve(np.r_[hist[-3:], hist, hist[:3]], np.ones(5) / 5, mode="same")[3:-3]
        yaw = float(edges[int(np.argmax(smooth))] + (edges[1] - edges[0]) / 2)
    c, s = math.cos(-yaw), math.sin(-yaw)
    R2 = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.0]])
    R = R2 @ R1

    # 3) put the floor at z = 0
    z = (sample @ R.T)[:, 2]
    floor_z = float(np.percentile(z, 1.0))
    T = np.eye(4)
    T[:3, :3] = R
    T[2, 3] = -floor_z
    return T, {"floor": floor_info, "wall_turn_degrees": round(math.degrees(yaw), 1)}


def apply_transform(T: np.ndarray, pts: np.ndarray) -> np.ndarray:
    return pts @ T[:3, :3].T + T[:3, 3]


def clean_room_points(points: np.ndarray, colors: np.ndarray, max_height: float = 3.6):
    """Drop stray points: below the floor, far above the ceiling, or far outside."""
    keep = (points[:, 2] > -0.15) & (points[:, 2] < max_height)
    p, c = points[keep], colors[keep]
    lo = np.percentile(p[:, :2], 0.5, axis=0) - 0.3
    hi = np.percentile(p[:, :2], 99.5, axis=0) + 0.3
    keep = np.all((p[:, :2] > lo) & (p[:, :2] < hi), axis=1)
    return p[keep], c[keep]


def voxel_downsample(points: np.ndarray, colors: np.ndarray, voxel: float):
    keys = np.floor(points / voxel).astype(np.int64)
    _, first = np.unique(keys, axis=0, return_index=True)
    return points[first], colors[first]


def point_cloud_measurements(points: np.ndarray) -> dict:
    """Room size straight from the points (assumes walls along x and y)."""
    z = points[:, 2]
    walls_band = points[(z > 0.3) & (z < 2.0)]
    if len(walls_band) < 100:
        walls_band = points
    x_lo, x_hi = np.percentile(walls_band[:, 0], [1, 99])
    y_lo, y_hi = np.percentile(walls_band[:, 1], [1, 99])
    # Nov 28: measured from the floor's densest layer, not from z = 0 (see floor_peak)
    floor = floor_peak(z)
    floor = 0.0 if floor is None else floor
    return {
        "ceiling_height_m": float(np.percentile(z, 99) - floor),
        "floor_level_m": float(floor),
        "room_length_x_m": float(x_hi - x_lo),
        "room_width_y_m": float(y_hi - y_lo),
    }


# ---------------------------------------------------------------------------
# Floor level (Nov 28, 2026). align_room/clean_room_points put z = 0 at the
# lowest 1% of points: the BOTTOM of the floor's layer of scan noise. The real
# floor is the densest part of that layer, 4-7 cm higher in our scans, and it
# also varies by several cm across a room. Measuring from z = 0 made every
# furniture height and the ceiling 1.5-3 in too tall. Checked against tape:
# ceilings went from +2.8% / +2.0% to -0.2% / +0.7%, and the share of furniture
# sides within 15% of tape rose on the tuned-on video (78 -> 89%) and on two
# videos it was never tuned on (61 -> 67%, 61 -> 78%). (refit.py, Nov 28.)
# ---------------------------------------------------------------------------

FLOOR_BIN = 0.005   # m, histogram step for the floor layer
FLOOR_RING = 0.50   # m, ring around an item where its floor is measured


def floor_peak(z: np.ndarray) -> float | None:
    """Height of the densest floor layer among points between -10 and +20 cm,
    smoothed over 2 cm so one noisy bin can't win. None if too few points."""
    z = np.asarray(z)
    z = z[(z > -0.10) & (z < 0.20)]
    if len(z) < 200:
        return None
    h, e = np.histogram(z, bins=np.arange(-0.10, 0.20 + FLOOR_BIN, FLOOR_BIN))
    k = int(round(0.02 / FLOOR_BIN))
    hs = np.convolve(h, np.ones(k), mode="same")
    i = int(hs.argmax())
    return float(e[i] + FLOOR_BIN / 2)


def local_floor(box: dict, pts: np.ndarray, ring: float = FLOOR_RING) -> float | None:
    """The floor's height right around one item: floor_peak of the points in a
    ring around its footprint (the footprint itself plus 5 cm is left out)."""
    c, s = math.cos(box["angle"]), math.sin(box["angle"])
    rel = pts[:, :2] - np.asarray(box["center"][:2], float)
    u = rel @ np.array([c, s])
    v = rel @ np.array([-s, c])
    sx, sy = box["size"][0] / 2, box["size"][1] / 2
    m = ((np.abs(u) < sx + ring) & (np.abs(v) < sy + ring)
         & ~((np.abs(u) < sx + 0.05) & (np.abs(v) < sy + 0.05)))
    return floor_peak(pts[m, 2])


def settle_on_floor(boxes: list[dict], pts: np.ndarray) -> list[str]:
    """Start each floor-standing box at the real floor around it, keeping its
    top where it is (so its height shrinks by the floor's offset). Changes the
    boxes in place; running it twice changes nothing more. Boxes starting above
    15 cm (wall shelves) are left alone."""
    notes = []
    room = floor_peak(pts[:, 2])
    for b in boxes:
        bottom = b["center"][2] - b["size"][2] / 2
        top = b["center"][2] + b["size"][2] / 2
        if bottom > 0.15:
            continue
        lf = local_floor(b, pts)
        if lf is None:
            lf = room
        if lf is None or lf >= top or abs(lf - bottom) < 0.002:
            continue
        b["size"][2] = float(top - lf)
        b["center"][2] = float((top + lf) / 2)
        notes.append(f"{b.get('label', 'item')} {b.get('id', '?')}: height measured from the floor around it "
                     f"({(top - bottom) * 100:.0f} -> {b['size'][2] * 100:.0f} cm)")
    return notes


# ---------------------------------------------------------------------------
# Top of an item (Nov 28, 2026; refit.py rules 3 and 4, moved here so roomtest.py
# and rewall.py use them right after settle_on_floor). Tape-checked on ten rooms:
# items passing 10 -> 12 of 61 with no item worse; couches +12-18% -> +3-8%.
# ---------------------------------------------------------------------------

# Rule 3: flat-top items are as tall as their top surface, not their highest point
FLAT_TOP = {"bed", "desk", "dressing_table", "table", "dining_table", "coffee_table", "side_table",
            "nightstand", "dresser"}
TOP_INSET = 0.10        # share of each side left out (side faces and neighbours live at the edges)
TOP_CELL = 0.05         # m, grid cell for "how much of the footprint does a layer cover"
TOP_SLICE = 0.03        # m, thickness of one height layer
TOP_STEP = 0.01         # m, step between layers
TOP_MIN_COVER = 0.50    # the top layer must cover at least half of the footprint
TOP_MIN_Z = 0.15        # m above the floor: lower layers are never a top surface
# Rule 4: beds and sofas are as tall as the middle of their top layer of points
# (applying it to every item made some chairs and bookshelves worse)
TOP_MID_LABELS = {"bed", "sofa", "combination_sofa"}


def flat_top(b: dict, pts: np.ndarray, floor: float) -> tuple[float | None, str]:
    """(height of the top surface above the floor, or None; note). The top is
    the 3 cm layer of points that covers the most of the box's inner footprint
    (5 cm cells, 10% of each side left out). Pillows, lamps and monitors cover
    only a small part, so they don't win. Needs >= 50% cover, else None."""
    c, s = math.cos(b["angle"]), math.sin(b["angle"])
    rel = pts[:, :2] - np.asarray(b["center"][:2], float)
    u = rel @ np.array([c, s])
    v = rel @ np.array([-s, c])
    hx, hy = b["size"][0] / 2 * (1 - 2 * TOP_INSET), b["size"][1] / 2 * (1 - 2 * TOP_INSET)
    top = b["center"][2] + b["size"][2] / 2
    z = pts[:, 2] - floor
    m = (np.abs(u) < hx) & (np.abs(v) < hy) & (z > TOP_MIN_Z) & (z < top - floor + TOP_SLICE)
    nx, ny = max(1, int(2 * hx / TOP_CELL)), max(1, int(2 * hy / TOP_CELL))
    if m.sum() < 50:
        return None, "top: too few points inside"
    cx = np.clip(((u[m] + hx) / TOP_CELL).astype(int), 0, nx - 1)
    cy = np.clip(((v[m] + hy) / TOP_CELL).astype(int), 0, ny - 1)
    cell, zm = cx * ny + cy, z[m]
    best = (0.0, None)
    for z0 in np.arange(TOP_MIN_Z, zm.max(), TOP_STEP):
        k = (zm >= z0) & (zm < z0 + TOP_SLICE)
        cover = len(np.unique(cell[k])) / (nx * ny)
        if cover > best[0]:
            best = (cover, float(np.median(zm[k])))
    if best[1] is None or best[0] < TOP_MIN_COVER:
        return None, f"top: no layer covers half the footprint (best {best[0] * 100:.0f}%)"
    return best[1], f"top layer covers {best[0] * 100:.0f}%"


def top_mid(b: dict, pts: np.ndarray) -> tuple[float | None, str]:
    """The middle of the box's top point layer (absolute z, or None; note).
    Points inside the inner 80% footprint from 15 cm below to 3 cm above the
    box top; the top layer is the highest 1 cm bin (2 cm smoothing) holding at
    least 30% of the busiest bin, widened while neighbours hold >= 50% of it.
    Returns the median height of that layer, or None if too few points."""
    c, s = math.cos(b["angle"]), math.sin(b["angle"])
    rel = pts[:, :2] - np.asarray(b["center"][:2], float)
    u, v = rel @ np.array([c, s]), rel @ np.array([-s, c])
    top = b["center"][2] + b["size"][2] / 2
    z = pts[:, 2]
    m = (np.abs(u) < b["size"][0] * 0.4) & (np.abs(v) < b["size"][1] * 0.4) & (z > top - 0.15) & (z < top + 0.03)
    if m.sum() < 30:
        return None, "top-mid: too few points"
    edges = np.arange(top - 0.15, top + 0.03 + 1e-9, 0.01)
    h, _ = np.histogram(z[m], bins=edges)
    hs = np.convolve(h, np.ones(2) / 2, mode="same")
    i = max(k for k in range(len(hs)) if hs[k] >= 0.3 * hs.max())
    lo = hi = i
    while lo > 0 and hs[lo - 1] >= 0.5 * hs[i]:
        lo -= 1
    while hi < len(hs) - 1 and hs[hi + 1] >= 0.5 * hs[i]:
        hi += 1
    k = m & (z >= edges[lo]) & (z < edges[hi + 1])
    mid = float(np.median(z[k]))
    return mid, f"top-mid: layer {edges[lo] * 100:.0f}-{edges[hi + 1] * 100:.0f} cm, top {top * 100:.1f} -> {mid * 100:.1f} cm"


def fit_tops(boxes: list[dict], pts: np.ndarray, rule4: bool = True) -> list[str]:
    """Rules 3 and 4 for floor-standing boxes (bottom on the floor around them,
    as settle_on_floor leaves them; call it right after settle_on_floor). Changes
    the boxes in place and keeps b["top_fit"] = {"raw_top", "top", "note"}: when
    the box's top is still the fitted one, the next call starts again from
    raw_top, so running it twice changes nothing more, and a box that moved is
    measured again at its new place. A top changed by another step is kept as
    the new starting point."""
    notes = []
    room = floor_peak(pts[:, 2])
    for b in boxes:
        label = b.get("label")
        if label not in FLAT_TOP and not (rule4 and label in TOP_MID_LABELS):
            continue
        lf = local_floor(b, pts)
        if lf is None:
            lf = room
        bottom = b["center"][2] - b["size"][2] / 2
        if lf is None or abs(bottom - lf) >= 0.002:
            continue  # not standing on the floor (wall shelf, or settle_on_floor left it alone)
        top = b["center"][2] + b["size"][2] / 2
        prev = b.get("top_fit")
        raw = prev["raw_top"] if prev and abs(top - prev["top"]) < 0.001 else top
        if raw <= lf:
            continue
        b["size"][2] = float(raw - lf)
        b["center"][2] = float((raw + lf) / 2)
        msgs = []
        if label in FLAT_TOP:
            h, note = flat_top(b, pts, lf)
            if h is not None and h < b["size"][2]:  # only ever lowers the top
                msgs.append(f"{note}: height {b['size'][2] * 100:.1f} -> {h * 100:.1f} cm")
                b["size"][2] = h
                b["center"][2] = lf + h / 2
            else:
                msgs.append(note if h is None else f"{note}, at or above the box top: kept")
        if rule4 and label in TOP_MID_LABELS:
            mid, note = top_mid(b, pts)
            if mid is not None and mid > lf:
                b["size"][2] = mid - lf
                b["center"][2] = (mid + lf) / 2
            msgs.append(note)
        new_top = b["center"][2] + b["size"][2] / 2
        b["top_fit"] = {"raw_top": float(raw), "top": float(new_top), "note": "; ".join(msgs)}
        if abs(new_top - top) > 0.0005:
            notes.append(f"{label} {b.get('id', '?')}: top {top * 100:.1f} -> {new_top * 100:.1f} cm "
                         f"({b['top_fit']['note']})")
    return notes


# ---------------------------------------------------------------------------
# SpatialLM output
# ---------------------------------------------------------------------------

_LINE = re.compile(r"^(wall|door|window|bbox)_(\d+)=\w+\((.*)\)\s*$")


def parse_layout(text: str) -> dict:
    """Read SpatialLM's text output into plain dictionaries (meters)."""
    walls, doors, windows, boxes = [], [], [], []
    for line in text.splitlines():
        m = _LINE.match(line.strip())
        if not m:
            continue
        kind, ident, args = m.group(1), int(m.group(2)), m.group(3).split(",")
        try:
            if kind == "wall":
                ax, ay, az, bx, by, bz, height, thick = map(float, args[:8])
                walls.append(
                    {"id": ident, "a": [ax, ay, az], "b": [bx, by, bz], "height": height, "thickness": thick}
                )
            elif kind in ("door", "window"):
                wall_id = int(args[0].split("_")[1])
                x, y, z, width, height = map(float, args[1:6])
                (doors if kind == "door" else windows).append(
                    {"id": ident, "wall_id": wall_id, "center": [x, y, z], "width": width, "height": height}
                )
            else:
                label = args[0]
                x, y, z, angle, sx, sy, sz = map(float, args[1:8])
                boxes.append(
                    {"id": ident, "label": label, "center": [x, y, z], "angle": angle, "size": [sx, sy, sz]}
                )
        except (ValueError, IndexError):
            continue
    return {"walls": walls, "doors": doors, "windows": windows, "boxes": boxes}


def scale_layout(layout: dict, f: float) -> dict:
    out = json.loads(json.dumps(layout))
    # (Nov 30) walls_before_fix too, so rewall can replay it against the scaled room_points.ply
    for w in out["walls"] + out.get("walls_before_fix", []):
        w["a"] = [v * f for v in w["a"]]
        w["b"] = [v * f for v in w["b"]]
        w["height"] *= f
        w["thickness"] *= f
    for d in out["doors"] + out["windows"]:
        d["center"] = [v * f for v in d["center"]]
        d["width"] *= f
        d["height"] *= f
    extra = [b for v in out.get("furniture_variants", {}).values() for b in v]
    for b in out["boxes"] + out.get("spatiallm_boxes", []) + extra:
        b["center"] = [v * f for v in b["center"]]
        b["size"] = [v * f for v in b["size"]]
    return out


def wall_length(w: dict) -> float:
    return float(math.dist(w["a"][:2], w["b"][:2]))


def floor_area_from_walls(walls: list[dict]) -> float | None:
    """Area of the outline traced by the wall ends (works for L-shaped rooms
    too, as long as SpatialLM found a closed loop of walls)."""
    if len(walls) < 3:
        return None
    try:
        from shapely.geometry import LineString
        from shapely.ops import polygonize, unary_union

        lines = [LineString([w["a"][:2], w["b"][:2]]) for w in walls]
        # stretch each wall a little so nearly-touching corners connect
        snapped = []
        for ln in lines:
            (x0, y0), (x1, y1) = ln.coords
            dx, dy = x1 - x0, y1 - y0
            L = math.hypot(dx, dy) or 1.0
            e = 0.15 / L
            snapped.append(LineString([(x0 - dx * e, y0 - dy * e), (x1 + dx * e, y1 + dy * e)]))
        polys = list(polygonize(unary_union(snapped)))
        if not polys:
            return None
        return float(max(p.area for p in polys))
    except Exception:
        return None


def decide_scale(layout_at_ref: dict) -> dict:
    """Decide the final size. MapAnything's size is always used (factor 1.0).

    History: from Nov 23, 2026 Depth Anything 3 ran as a cross-check and labeled
    sizes "approximate size" when it disagreed by more than 15 percent. On
    Justin's room MapAnything was within a few percent of the tape measure while
    Depth Anything 3 read 11 to 20 percent too large on every run, so the
    warning was noise. Roomfit (Nov 28) dropped Depth Anything 3 from the app:
    every scan's scale status is "from_video", and the app turns it into
    "user_corrected" when the user types one measurement. The test kit
    (roomfit-modal-test) still runs the cross-check.

    The door check is logged for information and never changes the size.
    layout_at_ref: SpatialLM output measured on the MapAnything-scale cloud.
    """
    door_heights = [d["height"] for d in layout_at_ref["doors"] if 1.2 < d["height"] < 3.0]
    door_factor = STANDARD_DOOR_HEIGHT_M / float(np.median(door_heights)) if door_heights else None
    door_note = (
        f"Door check (information only): SpatialLM's door is {np.median(door_heights):.2f} m tall; "
        f"a standard 80 inch door would suggest x{door_factor:.3f}."
        if door_factor is not None else "Door check (information only): no door found."
    )
    return {
        "factor": 1.0,
        "method": "MapAnything size",
        "status": "from_video",
        "explanation": ("MapAnything's size is used as measured from the video (usually within about 10 percent). "
                        "The user can correct it in the app with one typed measurement."),
        "door_factor": door_factor,
        "door_note": door_note,
    }


# ---------------------------------------------------------------------------
# Reports
# ---------------------------------------------------------------------------


def ft_in(m: float) -> str:
    inches = m / 0.0254
    feet = int(inches // 12)
    rest = inches - feet * 12
    if rest >= 11.95:
        feet, rest = feet + 1, 0.0
    return f"{feet} ft {rest:.0f} in"


def both(m: float) -> str:
    return f"{m:.2f} m ({ft_in(m)})"


def build_measurement_rows(layout: dict, pc: dict) -> list[dict]:
    """Every number Justin can check with a tape measure, in centimeters."""
    rows = [
        {"item": "Ceiling height (from points)", "app_cm": round(pc["ceiling_height_m"] * 100, 1)},
        {"item": "Room size along x (from points)", "app_cm": round(pc["room_length_x_m"] * 100, 1)},
        {"item": "Room size along y (from points)", "app_cm": round(pc["room_width_y_m"] * 100, 1)},
    ]
    for w in layout["walls"]:
        rows.append({"item": f"Wall {w['id']} length", "app_cm": round(wall_length(w) * 100, 1)})
    if layout["walls"]:
        rows.append(
            {"item": "Wall height (median)", "app_cm": round(float(np.median([w["height"] for w in layout["walls"]])) * 100, 1)}
        )
    for d in layout["doors"]:
        rows.append({"item": f"Door {d['id']} width", "app_cm": round(d["width"] * 100, 1)})
        rows.append({"item": f"Door {d['id']} height", "app_cm": round(d["height"] * 100, 1)})
    for d in layout["windows"]:
        rows.append({"item": f"Window {d['id']} width", "app_cm": round(d["width"] * 100, 1)})
        rows.append({"item": f"Window {d['id']} height", "app_cm": round(d["height"] * 100, 1)})
    for prefix, boxes in (("", layout["boxes"]), ("SpatialLM ", layout.get("spatiallm_boxes", []))):
        for b in boxes:
            sx, sy, sz = b["size"]
            long_side, short_side = max(sx, sy), min(sx, sy)
            name = prefix + b["label"].replace("_", " ")
            rows.append({"item": f"{name} {b['id']} length", "app_cm": round(long_side * 100, 1)})
            rows.append({"item": f"{name} {b['id']} depth", "app_cm": round(short_side * 100, 1)})
            rows.append({"item": f"{name} {b['id']} height", "app_cm": round(sz * 100, 1)})
    return rows


def tape_template_csv(rows: list[dict]) -> str:
    lines = ["item,app_cm,app_inches,your_tape_cm,your_tape_inches"]
    for r in rows:
        lines.append(f"\"{r['item']}\",{r['app_cm']},{r['app_cm'] / 2.54:.1f},,")
    return "\n".join(lines) + "\n"


def report_markdown(video_name: str, info: dict) -> str:
    s = info["scale"]
    L = info["layout"]
    pc = info["point_cloud"]
    out = [f"# Room test results: {video_name}", ""]
    out.append(f"Frames used: {info['frames_used']} (picked from {info['frames_considered']} candidates)")
    out.append(f"Room straightening: {info['alignment']['floor']}; walls turned {info['alignment']['wall_turn_degrees']} degrees")
    out.append("")
    out.append("## 1. Scale check (do the models agree on size?)")
    out.append("")
    out.append("| Model | Size compared with MapAnything | Spread across frames |")
    out.append("|---|---|---|")
    out.append("| MapAnything | 1.000 (reference) | |")
    for name, r in info.get("scale_checks", {}).items():
        if np.isfinite(r["ratio"]):
            pct = (r["ratio"] - 1) * 100
            out.append(f"| {name} | {r['ratio']:.3f} ({pct:+.1f}%) | {r['low']:.3f} to {r['high']:.3f}, {r['frames_used']} frames |")
        else:
            out.append(f"| {name} | not available | |")
    if info.get("path_lengths"):
        pl = ", ".join(f"{k} {v:.2f} m" for k, v in info["path_lengths"].items() if np.isfinite(v))
        out.append("")
        out.append(f"Distance the phone moved, by model: {pl}")
    out.append("")
    out.append(f"**Decision:** {s['method']}. {s['explanation']}")
    out.append(f"Final size correction applied: x{s['factor']:.3f}. Scale status: **{s['status']}**.")
    if s.get("door_note"):
        out.append(s["door_note"])
    out.append("")
    out.append("## 2. Room size")
    out.append("")
    out.append(f"- Ceiling height: {both(pc['ceiling_height_m'])}")
    out.append(f"- Room along x: {both(pc['room_length_x_m'])}")
    out.append(f"- Room along y: {both(pc['room_width_y_m'])}")
    area = floor_area_from_walls(L["walls"])
    if area:
        out.append(f"- Floor area traced from walls: {area:.1f} square meters ({area * 10.7639:.0f} square feet)")
    out.append("")
    out.append("## 3. Walls, doors and windows (SpatialLM)")
    out.append("")
    if not L["walls"]:
        out.append("SpatialLM found no walls. See the tips in HOW_TO_RUN.md.")
    elif L.get("walls_before_cleanup") and L["walls_before_cleanup"] != len(L["walls"]):
        out.append(f"(SpatialLM drew {L['walls_before_cleanup']} walls; after straightening short zigzag pieces there are {len(L['walls'])}.)")
        out.append("")
    for w in L["walls"]:
        out.append(f"- Wall {w['id']}: length {both(wall_length(w))}, height {both(w['height'])}")
    for d in L["doors"]:
        out.append(f"- Door {d['id']} (on wall {d['wall_id']}): {both(d['width'])} wide, {both(d['height'])} tall")
    for d in L["windows"]:
        out.append(f"- Window {d['id']} (on wall {d['wall_id']}): {both(d['width'])} wide, {both(d['height'])} tall")
    out.append("")
    method = info.get("furniture_method", "spatiallm")
    sections = []
    if method in ("outlines", "both"):
        sections.append(("Furniture boxes (outlines: Grounding DINO + SAM 2)", L["boxes"], True))
        if info.get("furniture_note"):
            sections.append((None, info["furniture_note"], False))
    else:
        sections.append(("Furniture boxes (SpatialLM)", L["boxes"], False))
    if method == "both":
        sections.append(("Furniture boxes (SpatialLM, for comparison)", L.get("spatiallm_boxes", []), False))
    n = 4
    for title, boxes, detail in sections:
        if title is None:
            out.append(f"Note: {boxes}")
            out.append("")
            continue
        out.append(f"## {n}. {title}")
        out.append("")
        n += 1
        if not boxes:
            out.append("No furniture found.")
        for b in boxes:
            sx, sy, sz = b["size"]
            line = f"- {b['label'].replace('_', ' ')} {b['id']}: {both(max(sx, sy))} long, {both(min(sx, sy))} deep, {both(sz)} tall"
            if detail:
                line += f" (seen in {b.get('frames', '?')} frames"
                if b.get("extended_to_wall_cm"):
                    line += f"; stretched {', '.join(str(c) for c in b['extended_to_wall_cm'])} cm back to the wall"
                if b.get("top_cut_off"):
                    line += "; top was cut off in most frames, so it may be taller"
                line += ")"
            out.append(line)
        out.append("")
    out.append(f"## {n}. Time each step took")
    out.append("")
    for k, v in info.get("timings", {}).items():
        out.append(f"- {k}: {v:.0f} seconds")
    out.append("")
    out.append("Wall numbers match the labels in floorplan.png. Fill in tape_measure.csv (centimeters or inches) and run compare.py to get percent errors.")
    return "\n".join(out) + "\n"


def draw_floorplan(points: np.ndarray, layout: dict, path: str, title: str):
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.patches import Polygon

    fig, ax = plt.subplots(figsize=(10, 10), dpi=130)
    band = points[(points[:, 2] > 0.1) & (points[:, 2] < 2.2)]
    if len(band) > 200000:
        band = band[np.random.default_rng(0).choice(len(band), 200000, replace=False)]
    ax.scatter(band[:, 0], band[:, 1], s=0.2, c="#9aa0a6", alpha=0.35, linewidths=0)

    for w in layout["walls"]:
        (x0, y0), (x1, y1) = w["a"][:2], w["b"][:2]
        approx = bool(w.get("approximate"))
        ax.plot([x0, x1], [y0, y1], color="#1a73e8", lw=3, ls=(0, (4, 2)) if approx else "-")
        size_txt = ("about " if approx else "") + ft_in(wall_length(w))
        ax.text((x0 + x1) / 2, (y0 + y1) / 2, f"W{w['id']}\n{size_txt}", color="#1a73e8",
                fontsize=9, ha="center", va="center", bbox=dict(fc="white", ec="none", alpha=0.8))
    for kind, color in (("doors", "#d93025"), ("windows", "#188038")):
        for d in layout[kind]:
            wall = next((w for w in layout["walls"] if w["id"] == d["wall_id"]), None)
            cx, cy = d["center"][:2]
            if wall is not None:
                dx, dy = np.subtract(wall["b"][:2], wall["a"][:2])
                L = math.hypot(dx, dy) or 1.0
                ux, uy = dx / L, dy / L
            else:
                ux, uy = 1.0, 0.0
            hw = d["width"] / 2
            ax.plot([cx - ux * hw, cx + ux * hw], [cy - uy * hw, cy + uy * hw], color=color, lw=6, solid_capstyle="butt")
            tag = "D" if kind == "doors" else "Win"
            ax.text(cx, cy, f"{tag}{d['id']}", color=color, fontsize=8, ha="center", va="bottom")
    for b in layout["boxes"]:
        cx, cy = b["center"][:2]
        sx, sy = b["size"][:2]
        c, s = math.cos(b["angle"]), math.sin(b["angle"])
        corners = np.array([[-sx, -sy], [sx, -sy], [sx, sy], [-sx, sy]]) / 2
        corners = corners @ np.array([[c, s], [-s, c]]) + [cx, cy]
        ax.add_patch(Polygon(corners, closed=True, fc="#fbbc04", ec="#b06000", alpha=0.35))
        ax.text(cx, cy, f"{b['label'].replace('_', ' ')} {b['id']}", fontsize=7, ha="center", va="center")
    ax.set_aspect("equal")
    ax.set_xlabel("x (meters)")
    ax.set_ylabel("y (meters)")
    ax.set_title(title)
    ax.grid(True, alpha=0.3)
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def write_ply(path: str, points: np.ndarray, colors: np.ndarray):
    """Binary PLY that most 3D viewers (and SpatialLM) can read."""
    n = len(points)
    header = (
        "ply\nformat binary_little_endian 1.0\n"
        f"element vertex {n}\n"
        "property float x\nproperty float y\nproperty float z\n"
        "property uchar red\nproperty uchar green\nproperty uchar blue\n"
        "end_header\n"
    ).encode()
    rec = np.empty(n, dtype=[("x", "<f4"), ("y", "<f4"), ("z", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1")])
    rec["x"], rec["y"], rec["z"] = points[:, 0], points[:, 1], points[:, 2]
    rec["r"], rec["g"], rec["b"] = colors[:, 0], colors[:, 1], colors[:, 2]
    with open(path, "wb") as f:
        f.write(header)
        f.write(rec.tobytes())


VIEWER_TEMPLATE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Room 3D View</title>
<style>
 html,body{margin:0;height:100%;background:#15171a;color:#e8eaed;font:14px system-ui,sans-serif}
 #info{position:absolute;top:10px;left:10px;max-width:340px;background:rgba(0,0,0,.6);padding:10px 12px;border-radius:8px}
 #info b{color:#fff} label{display:block;margin-top:4px} canvas{display:block}
</style>
<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/"}}</script>
</head><body>
<div id="info"><b>__TITLE__</b><br>Drag to turn, scroll to zoom, right-drag to slide.<br>
<label><input type="checkbox" id="showPts" checked> Points</label>
<label><input type="checkbox" id="showLayout" checked> Walls (blue), doors (red), windows (green), furniture (yellow)</label>
<div id="hover" style="margin-top:6px;color:#fbbc04"></div></div>
<script type="module">
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
const DATA = __DATA__;
function b64(s, T){const bin=atob(s);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return new T(u.buffer);}
const pos=b64(DATA.pos,Float32Array), col=b64(DATA.col,Uint8Array);
const scene=new THREE.Scene(); scene.background=new THREE.Color(0x15171a);
const cam=new THREE.PerspectiveCamera(60,innerWidth/innerHeight,0.01,200); cam.up.set(0,0,1);
const r=new THREE.WebGLRenderer({antialias:true}); r.setSize(innerWidth,innerHeight); r.setPixelRatio(devicePixelRatio); document.body.appendChild(r.domElement);
const g=new THREE.BufferGeometry(); g.setAttribute('position',new THREE.BufferAttribute(pos,3));
const cf=new Float32Array(col.length); for(let i=0;i<col.length;i++)cf[i]=col[i]/255; g.setAttribute('color',new THREE.BufferAttribute(cf,3));
const pts=new THREE.Points(g,new THREE.PointsMaterial({size:0.015,vertexColors:true})); scene.add(pts);
const layout=new THREE.Group(); scene.add(layout); const pickables=[];
function box(c,s,ang,color,name,opacity){const geo=new THREE.BoxGeometry(Math.max(s[0],0.02),Math.max(s[1],0.02),Math.max(s[2],0.02));
 const m=new THREE.Mesh(geo,new THREE.MeshBasicMaterial({color,transparent:true,opacity,depthWrite:false})); m.position.set(c[0],c[1],c[2]); m.rotation.z=ang; m.userData.name=name;
 const e=new THREE.LineSegments(new THREE.EdgesGeometry(geo),new THREE.LineBasicMaterial({color})); m.add(e); layout.add(m); pickables.push(m);}
for(const w of DATA.layout.walls){const dx=w.b[0]-w.a[0],dy=w.b[1]-w.a[1],L=Math.hypot(dx,dy);
 box([(w.a[0]+w.b[0])/2,(w.a[1]+w.b[1])/2,w.a[2]+w.height/2],[L,0.04,w.height],Math.atan2(dy,dx),0x1a73e8,`Wall ${w.id}: ${L.toFixed(2)} m long`,0.12);}
const wallAng=id=>{const w=DATA.layout.walls.find(w=>w.id===id);return w?Math.atan2(w.b[1]-w.a[1],w.b[0]-w.a[0]):0};
for(const d of DATA.layout.doors)box(d.center,[d.width,0.08,d.height],wallAng(d.wall_id),0xd93025,`Door ${d.id}: ${d.width.toFixed(2)} x ${d.height.toFixed(2)} m`,0.35);
for(const d of DATA.layout.windows)box(d.center,[d.width,0.08,d.height],wallAng(d.wall_id),0x188038,`Window ${d.id}: ${d.width.toFixed(2)} x ${d.height.toFixed(2)} m`,0.35);
for(const b of DATA.layout.boxes)box(b.center,b.size,b.angle,0xfbbc04,`${b.label.replaceAll('_',' ')} ${b.id}: ${b.size.map(v=>v.toFixed(2)).join(' x ')} m`,0.25);
g.computeBoundingBox(); const ctr=new THREE.Vector3(); g.boundingBox.getCenter(ctr); const size=new THREE.Vector3(); g.boundingBox.getSize(size);
cam.position.set(ctr.x-size.x*0.2,ctr.y-size.y*0.9,ctr.z+Math.max(size.x,size.y)*0.9);
const ctl=new OrbitControls(cam,r.domElement); ctl.target.copy(ctr); ctl.update();
document.getElementById('showPts').onchange=e=>pts.visible=e.target.checked;
document.getElementById('showLayout').onchange=e=>layout.visible=e.target.checked;
const ray=new THREE.Raycaster(), mouse=new THREE.Vector2();
addEventListener('pointermove',e=>{mouse.set(e.clientX/innerWidth*2-1,-(e.clientY/innerHeight)*2+1);ray.setFromCamera(mouse,cam);
 const hit=layout.visible?ray.intersectObjects(pickables,false)[0]:null; document.getElementById('hover').textContent=hit?hit.object.userData.name:'';});
addEventListener('resize',()=>{cam.aspect=innerWidth/innerHeight;cam.updateProjectionMatrix();r.setSize(innerWidth,innerHeight);});
(function loop(){requestAnimationFrame(loop);r.render(scene,cam);})();
</script></body></html>
"""


def viewer_html(points: np.ndarray, colors: np.ndarray, layout: dict, title: str, max_points: int = 250000) -> str:
    if len(points) > max_points:
        idx = np.random.default_rng(0).choice(len(points), max_points, replace=False)
        points, colors = points[idx], colors[idx]
    data = {
        "pos": base64.b64encode(points.astype("<f4").tobytes()).decode(),
        "col": base64.b64encode(colors.astype(np.uint8).tobytes()).decode(),
        "layout": layout,
    }
    return VIEWER_TEMPLATE.replace("__TITLE__", title).replace("__DATA__", json.dumps(data))


# ---------------------------------------------------------------------------
# Wall cleanup (added Nov 24, 2026)
# ---------------------------------------------------------------------------
# SpatialLM sometimes draws an angled wall as a staircase of short walls (on
# IMG_1476 the angled corner became seven walls under 1 ft). This joins the
# walls into chains and straightens each chain, keeping only the corners that
# really stick out more than `tolerance` meters.


def _simplify(points: list, tolerance: float) -> list:
    """Douglas-Peucker line simplification on a list of (x, y) points."""
    if len(points) <= 2:
        return list(points)
    a, b = np.array(points[0]), np.array(points[-1])
    ab = b - a
    L = np.linalg.norm(ab)
    pts = np.array(points[1:-1])
    if L < 1e-9:
        d = np.linalg.norm(pts - a, axis=1)
    else:
        d = np.abs(ab[0] * (pts[:, 1] - a[1]) - ab[1] * (pts[:, 0] - a[0])) / L
    i = int(np.argmax(d))
    if d[i] <= tolerance:
        return [points[0], points[-1]]
    left = _simplify(points[: i + 2], tolerance)
    right = _simplify(points[i + 1 :], tolerance)
    return left[:-1] + right


def clean_walls(layout: dict, tolerance: float = 0.12, snap: float = 0.06, min_length: float = 0.15) -> dict:
    """Return a copy of the layout with staircase walls straightened, walls
    that continue in a straight line merged, and doors/windows re-attached to
    the nearest cleaned wall."""
    walls = layout["walls"]
    if len(walls) < 2:
        return json.loads(json.dumps(layout))

    # 1) give wall ends that touch the same corner the same id
    corners: list[np.ndarray] = []

    def corner_id(p):
        p = np.array(p[:2], dtype=float)
        for i, c in enumerate(corners):
            if np.linalg.norm(c - p) < snap:
                return i
        corners.append(p)
        return len(corners) - 1

    edges = []
    for w in walls:
        a, b = corner_id(w["a"]), corner_id(w["b"])
        if a != b:
            edges.append((a, b))
    adj: dict[int, list[int]] = {}
    for k, (a, b) in enumerate(edges):
        adj.setdefault(a, []).append(k)
        adj.setdefault(b, []).append(k)

    # 2) walk chains of walls through corners shared by exactly two walls
    used = [False] * len(edges)
    chains = []

    def walk(start_corner, first_edge):
        chain = [start_corner]
        cur, e = start_corner, first_edge
        while e is not None and not used[e]:
            used[e] = True
            a, b = edges[e]
            nxt = b if a == cur else a
            chain.append(nxt)
            cur = nxt
            nexts = [k for k in adj[cur] if not used[k]]
            e = nexts[0] if len(adj[cur]) == 2 and nexts else None
        return chain

    for c, ks in adj.items():  # open chains start at dead ends and junctions
        if len(ks) != 2:
            for k in ks:
                if not used[k]:
                    chains.append(walk(c, k))
    for k in range(len(edges)):  # closed loops (a full room outline)
        if not used[k]:
            chains.append(walk(edges[k][0], k))

    # 3) straighten each chain
    new_segments = []
    for chain in chains:
        pts = [tuple(corners[i]) for i in chain]
        closed = len(chain) > 3 and chain[0] == chain[-1]
        if closed:
            # split the loop at its two most distant corners, simplify both halves
            arr = np.array(pts[:-1])
            i0 = 0
            i1 = int(np.argmax(np.linalg.norm(arr - arr[0], axis=1)))
            i0 = int(np.argmax(np.linalg.norm(arr - arr[i1], axis=1)))
            n = len(arr)
            order = [(i0 + j) % n for j in range(n + 1)]
            ring = [tuple(arr[k]) for k in order]
            cut = order.index(i1)
            simple = _simplify(ring[: cut + 1], tolerance)[:-1] + _simplify(ring[cut:], tolerance)
        else:
            simple = _simplify(pts, tolerance)
        for p, q in zip(simple[:-1], simple[1:]):
            if math.dist(p, q) >= min_length:
                new_segments.append((p, q))

    height = float(np.median([w["height"] for w in walls]))
    z0 = float(np.median([w["a"][2] for w in walls]))
    new_walls = [
        {"id": i, "a": [p[0], p[1], z0], "b": [q[0], q[1], z0], "height": height, "thickness": 0.0}
        for i, (p, q) in enumerate(new_segments)
    ]

    def nearest_wall(center):
        best, best_d = None, 1e9
        c = np.array(center[:2])
        for w in new_walls:
            a, b = np.array(w["a"][:2]), np.array(w["b"][:2])
            ab = b - a
            t = np.clip(np.dot(c - a, ab) / max(np.dot(ab, ab), 1e-9), 0, 1)
            d = np.linalg.norm(a + t * ab - c)
            if d < best_d:
                best, best_d = w["id"], d
        return best

    out = json.loads(json.dumps(layout))
    out["walls"] = new_walls
    for kind in ("doors", "windows"):
        for d in out[kind]:
            wid = nearest_wall(d["center"])
            if wid is not None:
                d["wall_id"] = wid
    out["walls_before_cleanup"] = len(walls)
    return out


# ---------------------------------------------------------------------------
# Furniture from outlines (Grounding DINO + SAM 2), added Nov 24, 2026
# ---------------------------------------------------------------------------

# The app's fixed preset furniture types (from the Roomfit mockup, plus a few
# common ones). The detector only looks for these; users never type a list.
# types that usually stand with their back to a wall (their box may be stretched
# back to the wall); chairs and tables stand free
AGAINST_WALL_TYPES = {"bed", "sofa", "desk", "dresser", "nightstand", "bookshelf", "wardrobe", "tv stand",
                      "headboard"}
FURNITURE_TYPES = [
    "bed", "sofa", "chair", "desk", "table", "dresser",
    "nightstand", "bookshelf", "wardrobe", "tv stand",
]

# Words the detector or SpatialLM may use for the same thing.
TYPE_SYNONYMS = {
    "bed": ["bed", "mattress"],
    "sofa": ["sofa", "couch", "combination_sofa"],
    "chair": ["chair", "dining_chair", "bar_chair", "stool", "armchair"],
    "desk": ["desk", "dressing_table"],
    "table": ["table", "dining_table", "coffee_table", "side_table"],
    "dresser": ["dresser", "drawer", "chest of drawers", "cupboard", "cabinet", "shoe_cabinet",
                "sideboard", "entrance_cabinet", "decorative_cabinet"],
    "nightstand": ["nightstand", "night stand", "bedside table"],
    "bookshelf": ["bookshelf", "bookcase", "shelf", "shelves"],
    "wardrobe": ["wardrobe", "closet", "armoire", "clothes_rack"],
    "tv stand": ["tv stand", "tv_cabinet", "media console"],
}


def dino_prompt(types: list[str]) -> str:
    """Grounding DINO wants lower-case phrases separated by periods."""
    return " ".join(f"{t.lower()}." for t in types)


def match_type(text: str, types: list[str]) -> str | None:
    """Map a detector or SpatialLM label onto one of the preset types."""
    text = text.lower().replace("_", " ").strip()
    if not text:
        return None
    best, best_len = None, 0
    for t in types:
        for word in TYPE_SYNONYMS.get(t, [t]):
            w = word.replace("_", " ")
            if re.search(rf"\b{re.escape(w)}\b", text) and len(w) > best_len:
                best, best_len = t, len(w)
    return best


def _erode(mask: np.ndarray, steps: int = 2) -> np.ndarray:
    m = mask.copy()
    for _ in range(steps):
        m[1:, :] &= m[:-1, :]
        m[:-1, :] &= m[1:, :]
        m[:, 1:] &= m[:, :-1]
        m[:, :-1] &= m[:, 1:]
    return m


def _main_lump(points: np.ndarray, dist: np.ndarray, voxel: float = 0.05, gap: float = 0.30) -> np.ndarray:
    """One outline from one photo often also covers something in front of the
    item (the back of a monitor in front of a bed). Split the outline's 3D
    points into separate lumps and find the lump with the most real surface
    (each point counts by its distance squared, since a far pixel covers more
    surface). Lumps clearly in front of it, or tiny ones, are dropped."""
    from scipy import ndimage

    if len(points) < 20:
        return points
    keys = np.floor(points / voxel).astype(np.int64)
    keys -= keys.min(axis=0)
    shape = keys.max(axis=0) + 1
    if np.prod(shape) > 30_000_000:
        return points
    grid = np.zeros(shape, dtype=bool)
    grid[tuple(keys.T)] = True
    labels, n = ndimage.label(grid, structure=np.ones((3, 3, 3)))
    if n <= 1:
        return points
    lab = labels[tuple(keys.T)]
    area = np.bincount(lab, weights=dist ** 2, minlength=n + 1)
    area[0] = 0
    main = int(np.argmax(area))
    near_edge = np.percentile(dist[lab == main], 10)
    keep = []
    for k in np.flatnonzero(area > 0):
        if k == main:
            keep.append(k)
        elif np.median(dist[lab == k]) < near_edge - gap:
            continue  # clearly in front of the item: something blocking the view
        elif area[k] >= 0.10 * area[main]:
            keep.append(k)
    return points[np.isin(lab, keep)]


def _largest_blob(points: np.ndarray, voxel: float = 0.05) -> np.ndarray:
    """Keep the biggest connected lump of points (drops stray bits of wall or
    floor that leaked in at the outline's edges)."""
    from scipy import ndimage

    if len(points) < 20:
        return points
    keys = np.floor(points / voxel).astype(np.int64)
    keys -= keys.min(axis=0)
    shape = keys.max(axis=0) + 1
    if np.prod(shape) > 30_000_000:
        return points
    grid = np.zeros(shape, dtype=bool)
    grid[tuple(keys.T)] = True
    labels, n = ndimage.label(grid, structure=np.ones((3, 3, 3)))
    if n <= 1:
        return points
    lab = labels[tuple(keys.T)]
    sizes = np.bincount(lab)
    sizes[0] = 0
    # keep every big lump, not just the biggest: a chair's back and seat are
    # often seen as two separate lumps with a gap between them
    big = np.flatnonzero(sizes >= 0.10 * sizes.max())
    return points[np.isin(lab, big)]


def fit_floor_box(points: np.ndarray) -> dict:
    """Smallest upright box (turned only around the vertical) around the
    points, ignoring the outer 1 percent on each side."""
    xy = points[:, :2]
    best = None
    for deg in range(0, 90, 2):
        a = math.radians(deg)
        c, s = math.cos(a), math.sin(a)
        u = xy @ np.array([c, s])
        v = xy @ np.array([-s, c])
        ulo, uhi = np.percentile(u, [1, 99])
        vlo, vhi = np.percentile(v, [1, 99])
        area = (uhi - ulo) * (vhi - vlo)
        if best is None or area < best[0]:
            best = (area, a, ulo, uhi, vlo, vhi)
    _, a, ulo, uhi, vlo, vhi = best
    c, s = math.cos(a), math.sin(a)
    cu, cv = (ulo + uhi) / 2, (vlo + vhi) / 2
    center_xy = cu * np.array([c, s]) + cv * np.array([-s, c])
    z = points[:, 2]
    top = float(np.percentile(z, 98))
    low = float(np.percentile(z, 3))
    # every preset type stands on the floor; the legs and the floor-level part are
    # often hidden or too thin to show up, so only a box starting above 1 m
    # (a wall shelf) is left floating
    bottom = 0.0 if low < 1.0 else low
    return {
        "center": [float(center_xy[0]), float(center_xy[1]), (top + bottom) / 2],
        "angle": float(a),
        "size": [float(uhi - ulo), float(vhi - vlo), float(top - bottom)],
    }


BASEBOARD_GAP = 0.03  # furniture "against" a wall usually stands ~3 cm off it (baseboard, cables)


def wall_surface_behind(box: dict, axis: int, side: int, room_pts: np.ndarray, max_dist: float = 0.70):
    """Look at the room points just ABOVE the item (where the wall behind it is
    visible) and return how far beyond the box face the wall surface is, or
    None if there's no clear wall there. More reliable than SpatialLM's wall
    lines, which were 4 to 12 cm off on IMG_1476."""
    if room_pts is None or len(room_pts) == 0:
        return None
    top = box["center"][2] + box["size"][2] / 2
    if top > 2.0:
        return None
    a = box["angle"]
    axes = [np.array([math.cos(a), math.sin(a)]), np.array([-math.sin(a), math.cos(a)])]
    n, along = axes[axis], axes[1 - axis]
    half_n, half_along = box["size"][axis] / 2, box["size"][1 - axis] / 2
    rel = room_pts[:, :2] - np.array(box["center"][:2])
    dn = rel @ n * side - half_n
    da = rel @ along
    z = room_pts[:, 2]
    sel = (dn > 0.0) & (dn < max_dist) & (np.abs(da) < 0.8 * half_along) & (z > top + 0.10) & (z < top + 0.9)
    d = dn[sel]
    if len(d) < 80:
        return None
    hist, edges = np.histogram(d, bins=int(max_dist / 0.02), range=(0, max_dist))
    k = int(np.argmax(hist))
    if hist[k] < 0.25 * len(d) / 3:  # no clear flat surface
        return None
    return float((edges[k] + edges[k + 1]) / 2)


def extend_to_walls(box: dict, walls: list[dict], max_gap: float = 0.20, max_angle_deg: float = 10.0,
                    thin_box: float = 0.30, thin_max_gap: float = 0.45, room_pts: np.ndarray | None = None,
                    point_max_gap: float = 0.60) -> dict:
    """If a box side runs parallel to a wall and stops a little short of it,
    stretch the box back to the wall. The camera never sees the back of a
    dresser standing against a wall, so its depth always comes out too small.

    Gaps up to `max_gap` are closed. A box thinner than `thin_box` (usually
    only its front was seen) may be stretched across a gap up to
    `thin_max_gap`."""
    box = json.loads(json.dumps(box))
    a = box["angle"]
    axes = [np.array([math.cos(a), math.sin(a)]), np.array([-math.sin(a), math.cos(a)])]
    center = np.array(box["center"][:2], dtype=float)
    half = [box["size"][0] / 2, box["size"][1] / 2]
    moved = []
    for k in (0, 1):  # k = axis we may extend along; the wall must run along the other axis
        n = axes[k]
        along = axes[1 - k]
        for side in (1, -1):
            # first choice: the real wall surface seen above the item
            near_spatiallm_wall = False
            for w in walls:
                pa, pb = np.array(w["a"][:2]), np.array(w["b"][:2])
                d = pb - pa
                L = np.linalg.norm(d)
                if L >= 0.2 and abs(float(np.dot(d / L, along))) >= math.cos(math.radians(max_angle_deg)):
                    dist = float(np.dot((pa + pb) / 2 - center, n)) * side - half[k]
                    if -0.05 < dist < point_max_gap + 0.15:
                        near_spatiallm_wall = True
            cur = {"center": [center[0], center[1], box["center"][2]], "angle": a,
                   "size": [2 * half[0], 2 * half[1], box["size"][2]]}
            seen = wall_surface_behind(cur, k, side, room_pts) if near_spatiallm_wall else None
            if seen is not None and seen < point_max_gap:
                gap = seen - BASEBOARD_GAP
                if gap > 0.005:
                    half[k] += gap / 2
                    center = center + n * side * gap / 2
                    moved.append(round(gap * 100))
                continue
            best_gap = None
            for w in walls:
                pa, pb = np.array(w["a"][:2]), np.array(w["b"][:2])
                d = pb - pa
                L = np.linalg.norm(d)
                if L < 0.2:
                    continue
                cosang = abs(float(np.dot(d / L, along)))
                if cosang < math.cos(math.radians(max_angle_deg)):
                    continue
                # wall must overlap the box along its length
                t0, t1 = sorted([np.dot(pa - center, along), np.dot(pb - center, along)])
                h_along = half[1 - k]
                if t1 < -h_along + 0.05 or t0 > h_along - 0.05:
                    continue
                dist = float(np.dot((pa + pb) / 2 - center, n)) * side
                gap = dist - half[k]
                limit = thin_max_gap if 2 * half[k] < thin_box else max_gap
                if -0.05 < gap < limit and (best_gap is None or gap < best_gap):
                    best_gap = gap
            if best_gap is not None and best_gap - BASEBOARD_GAP > 0.005:
                g = best_gap - BASEBOARD_GAP
                half[k] += g / 2
                center = center + n * side * g / 2
                moved.append(round(g * 100))
    box["center"][0], box["center"][1] = float(center[0]), float(center[1])
    box["size"][0], box["size"][1] = 2 * half[0], 2 * half[1]
    if moved:
        box["extended_to_wall_cm"] = moved
    return box


def _footprints_touch(gi: dict, gj: dict, margin: float) -> bool:
    """Do two groups' floor footprints overlap (with a small margin)?
    Catches one chair seen from different sides (back in one frame, seat in
    another), whose 3D points barely overlap."""
    a = np.vstack(gi["points"])[:, :2]
    b = np.vstack(gj["points"])[:, :2]
    alo, ahi = np.percentile(a, 5, axis=0), np.percentile(a, 95, axis=0)
    blo, bhi = np.percentile(b, 5, axis=0), np.percentile(b, 95, axis=0)
    return bool(np.all(alo - margin <= bhi) and np.all(blo - margin <= ahi))


def cubify_sizes(w: int, h: int, long_side: int = 1016) -> tuple:
    """Image size for Cubify Anything (long side about 1000 pixels, same shape
    as our frames) and its depth size, which must be exactly a quarter."""
    s = long_side / max(w, h)
    dw, dh = round(w * s / 4), round(h * s / 4)
    return (4 * dw, 4 * dh), (dw, dh)


def _cuboid_measure(c: np.ndarray) -> tuple:
    """Center, (length, depth, height) and turn angle of a box given by its 8
    corners in room space (z up). The three edges at a corner are the three
    lines to other corners that meet at right angles; the most up-and-down one
    is the height."""
    d = c[1:] - c[0]
    d = d[np.argsort(np.linalg.norm(d, axis=1))]
    unit = d / np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
    picked = [0]  # the shortest one is always an edge; the others are the shortest at right angles to it
    for i in range(1, len(d)):
        if all(abs(float(unit[i] @ unit[j])) < 0.1 for j in picked):
            picked.append(i)
        if len(picked) == 3:
            break
    edges = d[picked]
    k = int(np.argmax(np.abs(edges[:, 2]) / np.maximum(np.linalg.norm(edges, axis=1), 1e-9)))
    flat = [edges[i] for i in range(3) if i != k]
    flat.sort(key=lambda e: -np.linalg.norm(e))
    L, D, H = float(np.linalg.norm(flat[0])), float(np.linalg.norm(flat[1])), float(np.linalg.norm(edges[k]))
    angle = float(math.atan2(flat[0][1], flat[0][0]))
    return c.mean(axis=0), (L, D, H), angle


def _iou2d(a, b) -> float:
    x0, y0, x1, y1 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / u if u > 0 else 0.0


def cubify_to_boxes(cub: dict, poses: np.ndarray, T: np.ndarray, dets: dict, min_frames: int = 2,
                    min_iou: float = 0.4) -> list[dict]:
    """Put Cubify Anything's per-photo boxes into the room and merge the
    sightings of each item. Its boxes have no names, so each sighting takes the
    name of the Grounding DINO box it overlaps in the same photo (boxes that
    overlap none are left out, since only the preset furniture types count).

    cub: {"frame", "corners" (camera space, Cubify's own size), "scores",
          "box2d" (pixels of the big photo), "big_size" (W, H)}
    poses: MapAnything camera-to-world. T: world-to-room (roomtools.align_room).
    """
    types = [str(t) for t in dets["types"]]
    h, w = (int(v) for v in dets["shape"])
    W, H = (float(v) for v in cub["big_size"])
    sx, sy = w / W, h / H
    sightings = []
    for i in range(len(cub["frame"])):
        f = int(cub["frame"][i])
        R, t = poses[f][:3, :3], poses[f][:3, 3]
        room = apply_transform(T, cub["corners"][i] @ R.T + t)
        center, (L, D, Hh), angle = _cuboid_measure(room)
        if Hh < 0.12 or L < 0.2 or L > 3.5:
            continue
        b = cub["box2d"][i] * np.array([sx, sy, sx, sy])
        votes = {}
        for j in np.flatnonzero(dets["frame"] == f):
            iou = _iou2d(b, dets["box"][j])
            if iou >= min_iou:
                k = types[int(dets["type"][j])]
                votes[k] = votes.get(k, 0.0) + iou * float(dets["score"][j])
        if not votes:
            continue
        sightings.append({"frame": f, "center": center, "size": (L, D, Hh), "angle": angle,
                          "score": float(cub["scores"][i]), "votes": votes})
    sightings.sort(key=lambda s: -s["score"])
    clusters: list[dict] = []
    for s in sightings:
        best = None
        for c in clusters:
            gap = np.linalg.norm(c["members"][0]["center"][:2] - s["center"][:2])
            if gap < 0.45 * max(c["members"][0]["size"][0], s["size"][0]) and \
                    abs(c["members"][0]["center"][2] - s["center"][2]) < 0.5:
                best = c
                break
        if best is None:
            clusters.append({"members": [s]})
        else:
            best["members"].append(s)
    boxes = []
    for c in clusters:
        m = c["members"]
        frames = {s["frame"] for s in m}
        if len(frames) < min_frames:
            continue
        votes = {}
        for s in m:
            for k, v in s["votes"].items():
                votes[k] = votes.get(k, 0.0) + v
        label = max(votes, key=votes.get)
        size = np.median(np.array([s["size"] for s in m]), axis=0)
        center = np.median(np.array([s["center"] for s in m]), axis=0)
        boxes.append({"center": [float(v) for v in center], "size": [float(v) for v in size],
                      "angle": m[0]["angle"], "label": label, "frames": len(frames),
                      "confidence": round(float(np.mean([s["score"] for s in m])), 2)})
    boxes.sort(key=lambda b: (b["label"], -b["frames"]))
    for i, b in enumerate(boxes):
        b["id"] = i
    return boxes


def room_alignment(ma) -> tuple:
    """The cleaned, straightened point cloud for the whole room, built the same
    way everywhere (detect_layout and the furniture tracker)."""
    conf = ma["conf"]
    keep = ma["mask"] & (conf >= np.percentile(conf[ma["mask"]], 20))
    pts = ma["pts3d"][keep].astype(np.float64)
    cols = ma["colors"][keep]
    pts, cols = voxel_downsample(pts, cols, 0.015)
    up_guess = -ma["poses"][:, :3, 1].mean(axis=0)  # phone's "up" direction
    T, info = align_room(pts, up_guess)
    pts = apply_transform(T, pts)
    pts, cols = clean_room_points(pts, cols)
    return T, info, pts, cols


def tracking_seeds(groups: list[dict], dets: dict, min_frames: int = 2, max_items: int = 12,
                   prompts_per_item: int = 3) -> list[dict]:
    """Pick, for each likely item, its best outlines (up to 3 different frames)
    to start the video tracker from."""
    seeds = []
    for gi, g in enumerate(groups):
        if len(g["frames"]) < min_frames:
            continue
        label = max(g["votes"], key=g["votes"].get)
        by_frame = {}
        for i in g["dets"]:
            f = int(dets["frame"][i])
            if f not in by_frame or dets["score"][i] > dets["score"][by_frame[f]]:
                by_frame[f] = i
        best = sorted(by_frame.values(), key=lambda i: -float(dets["score"][i]))[:prompts_per_item]
        seeds.append({"group": gi, "label": label, "weight": float(sum(g["votes"].values())),
                      "prompts": [(int(dets["frame"][i]), [float(v) for v in dets["box"][i]]) for i in best],
                      "voxels": g["voxels"]})
    seeds.sort(key=lambda s: -s["weight"])
    return seeds[:max_items]


def tracked_to_detections(seeds: list[dict], tracked: dict, pts3d: np.ndarray, valid: np.ndarray, T: np.ndarray,
                          types: list[str], shape: tuple, min_overlap: float = 0.2, voxel: float = 0.05,
                          score: float = 0.25) -> dict:
    """Turn the tracker's outlines (item number -> {frame: mask}) into extra
    detections in the same format as furniture.detect_frames. An outline is
    only used if its 3D points overlap the item it started from (stops the
    tracker drifting onto something else)."""
    h, w = shape
    out = {"frame": [], "type": [], "score": [], "box": [], "mask": []}
    used = dropped = 0
    for k, seed in enumerate(seeds):
        for f, m in sorted(tracked.get(k, {}).items()):
            mm = _erode(m) & valid[f]
            if mm.sum() < 150:
                continue
            p = apply_transform(T, pts3d[f][mm].astype(np.float64))
            p = p[(p[:, 2] > 0.03) & (p[:, 2] < 2.6)]
            if len(p) < 100:
                continue
            vox = set(map(tuple, np.floor(p / voxel).astype(np.int64)))
            if len(vox & seed["voxels"]) / max(1, len(vox)) < min_overlap:
                dropped += 1
                continue
            ys, xs = np.nonzero(m)
            out["frame"].append(f)
            out["type"].append(types.index(seed["label"]))
            out["score"].append(score)
            out["box"].append([xs.min(), ys.min(), xs.max(), ys.max()])
            out["mask"].append(np.packbits(m.reshape(-1)))
            used += 1
    n = len(out["frame"])
    return {
        "frame": np.array(out["frame"], dtype=np.int32),
        "type": np.array(out["type"], dtype=np.int32),
        "score": np.array(out["score"], dtype=np.float32),
        "box": np.array(out["box"], dtype=np.float32).reshape(n, 4),
        "mask": np.stack(out["mask"]) if n else np.zeros((0, (h * w + 7) // 8), dtype=np.uint8),
        "types": np.array(types),
        "shape": np.array([h, w], dtype=np.int32),
        "used": used,
        "dropped": dropped,
    }


def combine_detections(a: dict, b: dict) -> dict:
    out = {k: np.concatenate([a[k], b[k]]) for k in ("frame", "type", "score", "box", "mask")}
    out["types"], out["shape"] = a["types"], a["shape"]
    return out


def camera_intrinsics(pts3d: np.ndarray, poses: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """Recover each frame's focal length and image center from MapAnything's
    per-pixel 3D points and camera positions (they aren't saved directly).
    Returns an (N, 4) array of fx, fy, cx, cy in pixels."""
    n, h, w = pts3d.shape[:3]
    vv, uu = np.mgrid[0:h, 0:w]
    out = np.zeros((n, 4))
    rng = np.random.default_rng(0)
    for f in range(n):
        sel = np.flatnonzero(valid[f].reshape(-1))
        if len(sel) > 20000:
            sel = rng.choice(sel, 20000, replace=False)
        R, t = poses[f][:3, :3], poses[f][:3, 3]
        loc = (pts3d[f].reshape(-1, 3)[sel] - t) @ R  # world -> camera (x right, y down, z forward)
        ok = loc[:, 2] > 0.05
        x, y = loc[ok, 0] / loc[ok, 2], loc[ok, 1] / loc[ok, 2]
        u, v = uu.reshape(-1)[sel][ok] + 0.5, vv.reshape(-1)[sel][ok] + 0.5
        fx, cx = np.linalg.lstsq(np.c_[x, np.ones_like(x)], u, rcond=None)[0]
        fy, cy = np.linalg.lstsq(np.c_[y, np.ones_like(y)], v, rcond=None)[0]
        out[f] = [fx, fy, cx, cy]
    return out


def multiview_keep(points_world: np.ndarray, frame_masks: dict, cams: dict, tol: float = 0.06,
                   rel_tol: float = 0.04) -> np.ndarray:
    """Check every 3D point of an item against the OTHER frames where the item
    was outlined. If another frame looks straight at that spot, sees a surface
    at that distance, and that surface is NOT inside the item's outline, the
    point belongs to something else (for example a desk in front of a
    bookshelf). If another frame sees through the spot to a surface behind it,
    the point is floating noise. Returns a keep flag per point.

    frame_masks: {frame index: outline mask (H, W) bool}
    cams: {"poses": cam2world (N,4,4), "K": camera_intrinsics output,
           "depth": (N,H,W) distance along the view, "valid": (N,H,W)}
    """
    support = np.ones(len(points_world))  # the frame it came from
    against = np.zeros(len(points_world))
    for f, m in frame_masks.items():
        h, w = m.shape
        R, t = cams["poses"][f][:3, :3], cams["poses"][f][:3, 3]
        loc = (points_world - t) @ R
        z = loc[:, 2]
        fx, fy, cx, cy = cams["K"][f]
        with np.errstate(divide="ignore", invalid="ignore"):
            u = np.floor(fx * loc[:, 0] / z + cx).astype(np.int64)
            v = np.floor(fy * loc[:, 1] / z + cy).astype(np.int64)
        inside = (z > 0.1) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
        idx = np.flatnonzero(inside)
        if len(idx) == 0:
            continue
        uu, vv = u[idx], v[idx]
        ok = cams["valid"][f][vv, uu]
        idx, uu, vv = idx[ok], uu[ok], vv[ok]
        d_obs = cams["depth"][f][vv, uu]
        zz = z[idx]
        band = tol + rel_tol * zz
        seen = np.abs(zz - d_obs) < band
        in_mask = m[vv, uu]
        support[idx[seen & in_mask]] += 1
        against[idx[seen & ~in_mask]] += 1
        against[idx[zz < d_obs - 2 * band]] += 1  # we can see past it, so nothing is there
    return support > against


def _dilate(mask: np.ndarray, steps: int = 2) -> np.ndarray:
    return ~_erode(~mask, steps)


def _multiview_clean(pts_room: np.ndarray, group: dict, dets: dict, cams: dict, T: np.ndarray,
                     h: int, w: int) -> np.ndarray:
    """Run multiview_keep on one item's points (they are in room space; the
    cameras are in MapAnything's space)."""
    masks: dict[int, np.ndarray] = {}
    for i in group["dets"]:
        f = int(dets["frame"][i])
        m = np.unpackbits(dets["mask"][i])[: h * w].reshape(h, w).astype(bool)
        masks[f] = masks.get(f, np.zeros((h, w), bool)) | _dilate(m)
    world = apply_transform(np.linalg.inv(T), pts_room)
    keep = multiview_keep(world, masks, cams)
    return pts_room[keep] if keep.sum() >= 200 else pts_room


def group_detections(
    dets: dict,
    pts3d: np.ndarray,
    valid: np.ndarray,
    T: np.ndarray,
    walls: list[dict],
    min_frames: int = 3,
    overlap_needed: float = 0.25,
    voxel: float = 0.05,
    min_score: float = 0.0,
    poses: np.ndarray | None = None,
) -> list[dict]:
    """Merge per-frame outlines into groups, one per real piece of furniture.

    dets: output of furniture.detect_frames (loaded from the .npz).
    pts3d, valid: MapAnything's 3D point and valid flag for every pixel.
    T: the transform from roomtools.align_room (so boxes match the walls).
    walls: SpatialLM walls in the same (aligned, MapAnything-scale) space.
    """
    types = [str(t) for t in dets["types"]]
    h, w = (int(v) for v in dets["shape"])
    rng = np.random.default_rng(0)
    pieces = []
    for i in range(len(dets["frame"])):
        f = int(dets["frame"][i])
        if float(dets["score"][i]) < min_score:
            continue
        mask = np.unpackbits(dets["mask"][i])[: h * w].reshape(h, w).astype(bool)
        mask = _erode(mask) & valid[f]
        if mask.sum() < 150:
            continue
        pw = pts3d[f][mask].astype(np.float64)
        p = apply_transform(T, pw)
        keep_h = (p[:, 2] > 0.03) & (p[:, 2] < 2.6)  # drop floor pixels at the outline's bottom edge
        p = p[keep_h]
        if len(p) < 100:
            continue
        if poses is not None:
            dist = np.linalg.norm(pw[keep_h] - poses[f][:3, 3], axis=1)
            p = _main_lump(p, dist)
            if len(p) < 100:
                continue
        if len(p) > 4000:
            p = p[rng.choice(len(p), 4000, replace=False)]
        pieces.append({
            "det": i,
            "top_cut": bool(dets["box"][i][1] <= 3),  # outline touches the top of the picture
            "frame": f,
            "type": types[int(dets["type"][i])],
            "score": float(dets["score"][i]),
            "points": p,
            "voxels": set(map(tuple, np.floor(p / voxel).astype(np.int64))),
        })

    # merge sightings of the same item from different frames
    pieces.sort(key=lambda d: -d["score"])
    groups: list[dict] = []
    for d in pieces:
        best, best_ov = None, overlap_needed
        for g in groups:
            inter = len(d["voxels"] & g["voxels"])
            ov = inter / max(1, min(len(d["voxels"]), len(g["voxels"])))
            if ov >= best_ov:
                best, best_ov = g, ov
        if best is None:
            groups.append({"voxels": set(d["voxels"]), "points": [d["points"]], "frames": {d["frame"]},
                           "votes": {d["type"]: d["score"]}, "cut": {d["frame"]: d["top_cut"]},
                           "dets": [d["det"]]})
        else:
            best["voxels"] |= d["voxels"]
            best["points"].append(d["points"])
            best["frames"].add(d["frame"])
            best["votes"][d["type"]] = best["votes"].get(d["type"], 0.0) + d["score"]
            best["cut"][d["frame"]] = best["cut"].get(d["frame"], False) or d["top_cut"]
            best["dets"].append(d["det"])

    # groups can grow into each other after merging; join any that now overlap a lot
    merged = True
    while merged:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                gi, gj = groups[i], groups[j]
                inter = len(gi["voxels"] & gj["voxels"])
                close_same_kind = (
                    max(gi["votes"], key=gi["votes"].get) == max(gj["votes"], key=gj["votes"].get)
                    and _footprints_touch(gi, gj, margin=0.10)
                )
                if inter / max(1, min(len(gi["voxels"]), len(gj["voxels"]))) >= 0.5 or close_same_kind:
                    gi["voxels"] |= gj["voxels"]
                    gi["points"] += gj["points"]
                    gi["frames"] |= gj["frames"]
                    for k, v in gj["votes"].items():
                        gi["votes"][k] = gi["votes"].get(k, 0.0) + v
                    for k, v in gj["cut"].items():
                        gi["cut"][k] = gi["cut"].get(k, False) or v
                    gi["dets"] += gj["dets"]
                    groups.pop(j)
                    merged = True
                    break
            if merged:
                break

    return groups


def furniture_from_detections(
    dets: dict,
    pts3d: np.ndarray,
    valid: np.ndarray,
    T: np.ndarray,
    walls: list[dict],
    min_frames: int = 3,
    overlap_needed: float = 0.25,
    voxel: float = 0.05,
    debug: dict | None = None,
    room_pts: np.ndarray | None = None,
    cams: dict | None = None,
    poses: np.ndarray | None = None,
) -> list[dict]:
    """Turn per-frame outlines into one 3D box per real piece of furniture.

    dets: output of furniture.detect_frames (plus any tracked outlines).
    pts3d, valid: MapAnything's 3D point and valid flag for every pixel.
    T: the transform from roomtools.align_room (so boxes match the walls).
    walls: SpatialLM walls in the same (aligned, MapAnything-scale) space.
    cams: optional cameras for the several-angle check (see multiview_keep).
    """
    h, w = (int(v) for v in dets["shape"])
    groups = group_detections(dets, pts3d, valid, T, walls, overlap_needed=overlap_needed, voxel=voxel,
                              poses=poses)
    if debug is not None:
        debug["groups"] = groups
    boxes = []
    for g in groups:
        if len(g["frames"]) < min_frames:
            continue
        pts = np.vstack(g["points"])
        if cams is not None:
            pts = _multiview_clean(pts, g, dets, cams, T, h, w)
        pts = _largest_blob(pts)
        if len(pts) < 200:
            continue
        box = fit_floor_box(pts)
        label = max(g["votes"], key=g["votes"].get)
        if label in AGAINST_WALL_TYPES:
            box = extend_to_walls(box, walls, room_pts=room_pts)
        box.update({"label": label, "frames": len(g["frames"]),
                    "confidence": round(g["votes"][label] / len(g["frames"]), 2)})
        if sum(g["cut"].values()) > 0.5 * len(g["cut"]):
            box["top_cut_off"] = True  # height is a lower bound
        boxes.append(box)
    boxes.sort(key=lambda b: (b["label"], -b["frames"]))
    for i, b in enumerate(boxes):
        b["id"] = i
    return boxes


# ---------------------------------------------------------------------------
# Simple layout rules for furniture boxes (added Nov 24, 2026)
# ---------------------------------------------------------------------------

# items that may legitimately stand partly over or under another item
TUCKS_UNDER = {"chair": {"desk", "table", "bed"}, "headboard": {"bed", "nightstand", "bookshelf"}}


def _aabb(b):
    cx, cy = b["center"][:2]
    sx, sy = b["size"][:2]
    return [cx - sx / 2, cx + sx / 2, cy - sy / 2, cy + sy / 2]


def _set_aabb(b, x0, x1, y0, y1):
    b["center"][0], b["center"][1] = (x0 + x1) / 2, (y0 + y1) / 2
    b["size"][0], b["size"][1] = x1 - x0, y1 - y0


def apply_layout_rules(boxes: list[dict], snap_deg: float = 20.0, keep_frac: float = 0.35,
                       walls: list[dict] | None = None, same_frac: float = 0.5,
                       protect: set | None = None) -> list[dict]:
    """Make furniture boxes obey how real rooms look. The room is already turned
    so its walls run along x and y.

    1. Every item stands on the floor (bottom at 0).
    2. Items are turned square to the walls when they are within `snap_deg`.
    3. Items don't overlap: when two boxes overlap, the one seen in more photos
       stays and the other is cut back to the overlap's edge (this removes a TV
       that leaked into a bookshelf's box). If less than `keep_frac` of the
       weaker box is left, it was a second copy of the same thing and is
       dropped. A chair may stand partly under a desk, table or bed.
    4. (Nov 24 evening) Boxes at an angle are checked too: if two boxes share
       more than `same_frac` of the smaller one's floor area, the weaker one
       is dropped as a second copy (they can't be trimmed neatly).
    5. If `walls` is given, boxes whose middle is outside the room are dropped.
    6. Box ids in `protect` (Gemini confirmed them as real) are never dropped;
       if one sits inside a bigger box, the bigger box is trimmed instead.
    Returns new boxes; each says which rules changed it in "rules"."""
    out = json.loads(json.dumps(boxes))
    for b in out:
        b.setdefault("rules", [])
        top = b["center"][2] + b["size"][2] / 2
        if b["center"][2] - b["size"][2] / 2 < 1.0:
            b["center"][2], b["size"][2] = top / 2, top
        a = math.degrees(b["angle"]) % 90.0
        off = a if a < 45 else a - 90
        # only items that stand against a wall are turned square to it; free-standing
        # items (chairs, tables) keep their real angle unless it is only noise
        limit = snap_deg if b["label"] in AGAINST_WALL_TYPES else 5.0
        if abs(off) <= limit:
            quarter = round((math.degrees(b["angle"]) - off) / 90.0) % 2
            if quarter == 1:
                b["size"][0], b["size"][1] = b["size"][1], b["size"][0]
            b["angle"] = 0.0
            if abs(off) > 1:
                b["rules"].append(f"turned {-off:+.0f} deg to face the wall")
            b["_square"] = True
    protect = protect or set()
    order = sorted(range(len(out)), key=lambda i: (-out[i].get("frames", 0), -out[i].get("confidence", 0)))
    dropped = set()
    if walls:
        for i, b in enumerate(out):
            if not inside_room(b["center"][:2], walls):
                dropped.add(i)
    for ii, i in enumerate(order):
        if i in dropped:
            continue
        for j in order[ii + 1:]:
            if j in dropped:
                continue
            A, B = out[i], out[j]
            if B["label"] in TUCKS_UNDER and A["label"] in TUCKS_UNDER[B["label"]]:
                continue
            if A["label"] in TUCKS_UNDER and B["label"] in TUCKS_UNDER[A["label"]]:
                continue
            if not (A.get("_square") and B.get("_square")):
                pa, pb = box_polygon(A), box_polygon(B)
                inter = polygon_area(clip_convex(pa, pb))
                if inter > same_frac * min(polygon_area(pa), polygon_area(pb)):
                    if B.get("id") in protect:
                        continue
                    dropped.add(j)
                    A["rules"].append(f"absorbed overlapping {B['label']} {B.get('id', '')}".strip())
                continue
            ax0, ax1, ay0, ay1 = _aabb(A)
            bx0, bx1, by0, by1 = _aabb(B)
            ox, oy = min(ax1, bx1) - max(ax0, bx0), min(ay1, by1) - max(ay0, by0)
            if ox <= 0.02 or oy <= 0.02:
                continue
            area = (bx1 - bx0) * (by1 - by0)
            cuts = [(ax1, bx1, by0, by1), (bx0, ax0, by0, by1), (bx0, bx1, ay1, by1), (bx0, bx1, by0, ay0)]
            cuts = [(x0, x1, y0, y1) for x0, x1, y0, y1 in cuts if x1 > x0 and y1 > y0]
            best = max(cuts, key=lambda c: (c[1] - c[0]) * (c[3] - c[2]), default=None)
            if best is None or (best[1] - best[0]) * (best[3] - best[2]) < keep_frac * area:
                if B.get("id") in protect:
                    # B is a confirmed item swallowed by A: trim A back to B's edge instead
                    a_area = (ax1 - ax0) * (ay1 - ay0)
                    acuts = [(bx1, ax1, ay0, ay1), (ax0, bx0, ay0, ay1), (ax0, ax1, by1, ay1), (ax0, ax1, ay0, by0)]
                    acuts = [c for c in acuts if c[1] > c[0] and c[3] > c[2]]
                    abest = max(acuts, key=lambda c: (c[1] - c[0]) * (c[3] - c[2]), default=None)
                    if abest is not None and (abest[1] - abest[0]) * (abest[3] - abest[2]) >= keep_frac * a_area:
                        _set_aabb(A, *abest)
                        A["rules"].append(f"cut back to make room for {B['label']} {B.get('id', '')}".strip())
                    continue
                dropped.add(j)
                A["rules"].append(f"absorbed overlapping {B['label']} {B.get('id', '')}".strip())
                continue
            _set_aabb(B, *best)
            B["rules"].append(f"cut back where it overlapped {A['label']} {A.get('id', '')}".strip())
    res = [b for k, b in enumerate(out) if k not in dropped]
    for b in res:
        b.pop("_square", None)
    return res


# ---------------------------------------------------------------------------
# Geometry helpers for the angled-overlap rule, the inside-the-room rule,
# the Gemini review pictures and wall snapping (added Nov 24, 2026 evening)
# ---------------------------------------------------------------------------


def box_polygon(b: dict) -> list:
    """Floor footprint corners of a box, counter-clockwise."""
    cx, cy = b["center"][:2]
    sx, sy = b["size"][:2]
    c, s = math.cos(b["angle"]), math.sin(b["angle"])
    out = []
    for dx, dy in ((-sx / 2, -sy / 2), (sx / 2, -sy / 2), (sx / 2, sy / 2), (-sx / 2, sy / 2)):
        out.append((cx + dx * c - dy * s, cy + dx * s + dy * c))
    return out


def polygon_area(poly: list) -> float:
    if len(poly) < 3:
        return 0.0
    a = 0.0
    for (x0, y0), (x1, y1) in zip(poly, poly[1:] + poly[:1]):
        a += x0 * y1 - x1 * y0
    return abs(a) / 2


def clip_convex(subject: list, clip: list) -> list:
    """Overlap of two convex polygons (Sutherland-Hodgman). Both counter-clockwise."""
    def inside(p, a, b):
        return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) >= 0

    def cross_pt(p, q, a, b):
        x1, y1, x2, y2 = p[0], p[1], q[0], q[1]
        x3, y3, x4, y4 = a[0], a[1], b[0], b[1]
        den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
        if abs(den) < 1e-12:
            return q
        t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

    out = list(subject)
    for a, b in zip(clip, clip[1:] + clip[:1]):
        if not out:
            break
        inp, out = out, []
        for p, q in zip(inp, inp[1:] + inp[:1]):
            if inside(q, a, b):
                if not inside(p, a, b):
                    out.append(cross_pt(p, q, a, b))
                out.append(q)
            elif inside(p, a, b):
                out.append(cross_pt(p, q, a, b))
    return out


def inside_room(pt, walls: list[dict], stretch: float = 0.15) -> bool:
    """Is a floor point inside the outline the walls trace? Counts how many
    walls a ray from the point crosses, in three directions, and takes the
    majority (so one small gap between walls doesn't break it). Walls are
    stretched a little so nearly-touching corners connect. If there are too few
    walls to tell, says yes."""
    if len(walls) < 3:
        return True
    segs = []
    for w in walls:
        (x0, y0), (x1, y1) = w["a"][:2], w["b"][:2]
        L = math.hypot(x1 - x0, y1 - y0) or 1.0
        ex, ey = (x1 - x0) / L * stretch, (y1 - y0) / L * stretch
        segs.append(((x0 - ex, y0 - ey), (x1 + ex, y1 + ey)))
    votes = 0
    for ang in (0.37, 2.21, 4.03):  # odd angles so rays don't run along walls
        dx, dy = math.cos(ang), math.sin(ang)
        hits = 0
        for (ax, ay), (bx, by) in segs:
            ex, ey = bx - ax, by - ay
            den = dx * ey - dy * ex
            if abs(den) < 1e-12:
                continue
            t = ((ax - pt[0]) * ey - (ay - pt[1]) * ex) / den
            u = ((ax - pt[0]) * dy - (ay - pt[1]) * dx) / den
            if t > 0 and 0 <= u <= 1:
                hits += 1
        votes += hits % 2
    return votes >= 2


def box_corners_3d(b: dict) -> np.ndarray:
    """8 corners: the 4 floor corners (same order as box_polygon), then the 4 top corners."""
    z0 = b["center"][2] - b["size"][2] / 2
    z1 = b["center"][2] + b["size"][2] / 2
    poly = box_polygon(b)
    return np.array([[x, y, z0] for x, y in poly] + [[x, y, z1] for x, y in poly], dtype=np.float64)


BOX_EDGES = [(0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4), (0, 4), (1, 5), (2, 6), (3, 7)]


def project_points(pts_room: np.ndarray, pose_room: np.ndarray, K4) -> tuple:
    """Room points -> pixels. pose_room is camera-to-room; K4 is fx, fy, cx, cy.
    Returns (uv, depth); depth <= 0 means behind the camera."""
    R, t = pose_room[:3, :3], pose_room[:3, 3]
    loc = (pts_room - t) @ R
    z = loc[:, 2]
    zs = np.where(np.abs(z) < 1e-6, 1e-6, z)
    uv = np.c_[K4[0] * loc[:, 0] / zs + K4[2], K4[1] * loc[:, 1] / zs + K4[3]]
    return uv, z


def best_views(box: dict, poses_room: np.ndarray, K: np.ndarray, size_wh: tuple, n: int = 2,
               min_gap: int = 6, pts_room=None, valid=None) -> list[int]:
    """Frames that show the box well: every corner in front of the camera,
    middle inside the picture, and a good share of the picture filled (but not
    so close that it's cut off). Spread out in time so the views differ.

    Changed Nov 24, 2026 (round 3): big items (beds, long headboards) used to
    get NO photo at all, because the hidden-view check tested points inside
    the box, which the item's own top surface "hides". It now tests points on
    the box's outside faces that point toward the camera, accepts a partly
    framed view of a big item, and never returns nothing if any frame shows
    the item at all (it falls back to the least-hidden views)."""
    w, h = size_wh
    corners = box_corners_3d(box)
    mid = np.array([box["center"]], dtype=np.float64)
    big = max(box["size"][0], box["size"][1]) > 1.5
    scored, loose = [], []  # (score, frame, visible share)
    for f in range(len(poses_room)):
        uv, z = project_points(corners, poses_room[f], K[f])
        if (z <= 0.05).any():
            continue  # part of the box is behind the camera: its outline can't be drawn
        muv, _ = project_points(mid, poses_room[f], K[f])
        mx, my = muv[0]
        inside = ((uv[:, 0] >= 0) & (uv[:, 0] < w) & (uv[:, 1] >= 0) & (uv[:, 1] < h)).mean()
        strict = ((z > 0.2).all() and 0.1 * w < mx < 0.9 * w and 0.1 * h < my < 0.9 * h
                  and inside >= (0.5 if big else 0.75))
        if not strict:
            if 0 <= mx < w and 0 <= my < h and inside >= 0.25:
                loose.append((inside, f, 0.0))  # last resort: at least the middle of the item is in the photo
            continue
        x0, x1 = np.clip(uv[:, 0], 0, w).min(), np.clip(uv[:, 0], 0, w).max()
        y0, y1 = np.clip(uv[:, 1], 0, h).min(), np.clip(uv[:, 1], 0, h).max()
        fill = (x1 - x0) * (y1 - y0) / (w * h)
        score = inside + min(fill, 0.5) - max(0.0, fill - 0.7)
        vis = 1.0
        if pts_room is not None:
            vis = _visible_share(box, f, poses_room[f], K[f], pts_room, valid, w, h)
            score += vis
        scored.append((score, f, vis))
    picks = []
    loose.sort(reverse=True)
    for need, pool in ((0.5, scored), (0.25, scored), (-1.0, scored), (-1.0, loose)):
        # prefer clear views; fall back to partly hidden ones, then to partly framed ones
        for _, f, vis in sorted(pool, reverse=True):
            if vis >= need and f not in picks and all(abs(f - p) >= min_gap for p in picks):
                picks.append(f)
            if len(picks) == n:
                return picks
    return picks


def _surface_samples(box: dict, cam: np.ndarray) -> np.ndarray:
    """Points on the box's outside faces that face the camera (top face, and
    the side faces turned toward it), pulled 10% in from the edges."""
    c = np.array(box["center"], dtype=np.float64)
    sx, sy, sz = box["size"]
    ca, sa = math.cos(box["angle"]), math.sin(box["angle"])
    ex, ey = np.array([ca, sa, 0.0]), np.array([-sa, ca, 0.0])
    ez = np.array([0.0, 0.0, 1.0])
    g = np.linspace(-0.4, 0.4, 3)
    out = []
    faces = [(ez, sz / 2, ex, sx, ey, sy), (-ez, sz / 2, ex, sx, ey, sy),
             (ex, sx / 2, ey, sy, ez, sz), (-ex, sx / 2, ey, sy, ez, sz),
             (ey, sy / 2, ex, sx, ez, sz), (-ey, sy / 2, ex, sx, ez, sz)]
    for nrm, half, u, su, v, sv in faces:
        fc = c + nrm * half
        if np.dot(cam - fc, nrm) <= 0:
            continue  # this face points away from the camera
        for a in g:
            for b in g:
                out.append(fc + u * a * su + v * b * sv)
    return np.array(out) if out else c[None]


def _visible_share(box: dict, f: int, pose_room: np.ndarray, K4, pts_room, valid, w: int, h: int) -> float:
    """Share of sample points on the box's camera-facing surfaces that the
    camera actually sees: the scan's own 3D point at that pixel must not be
    much closer to the camera than the sample (else a wall or another item
    hides it)."""
    cam = pose_room[:3, 3]
    samples = _surface_samples(box, cam)
    uv, z = project_points(samples, pose_room, K4)
    seen = total = 0
    for (u, v), zz, X in zip(uv, z, samples):
        if zz <= 0.1 or not (0 <= u < w and 0 <= v < h):
            continue
        ui, vi = int(u), int(v)
        if valid is not None and not valid[f][vi, ui]:
            continue
        total += 1
        scene = np.linalg.norm(pts_room[f][vi, ui] - cam)
        if scene >= 0.8 * np.linalg.norm(X - cam) - 0.15:
            seen += 1
    return seen / total if total else 0.0


def draw_overview_image(img_rgb: np.ndarray, boxes: list, walls: list[dict], pose_room: np.ndarray, K4) -> np.ndarray:
    """A wide scan photo with the walls (blue, W#) and every furniture box in
    view (yellow, #number), so Gemini can see the whole room, including items
    whose own close-up photos are poor."""
    out = draw_review_image(img_rgb, None, walls, pose_room, K4)
    for b in boxes:
        out = draw_review_image(out, b, walls, pose_room, K4, draw_walls=False)
    return out


def draw_review_image(img_rgb: np.ndarray, box: dict | None, walls: list[dict], pose_room: np.ndarray, K4,
                      wall_height: float = 2.4, draw_walls: bool = True) -> np.ndarray:
    """One scan photo with the furniture box drawn in yellow (labelled with its
    number) and each wall's floor line drawn in blue with its wall number, so
    Gemini can say which wall an item stands against."""
    import cv2

    out = img_rgb.copy()
    h, w = out.shape[:2]
    lw = max(2, w // 300)
    fs = max(0.6, w / 1300)
    for wl in (walls if draw_walls else []):
        a = np.array([wl["a"][0], wl["a"][1], 0.0])
        b = np.array([wl["b"][0], wl["b"][1], 0.0])
        ts = np.linspace(0, 1, 30)
        line = a[None] + ts[:, None] * (b - a)[None]
        uv, z = project_points(line, pose_room, K4)
        ok = z > 0.2
        pts = [tuple(int(v) for v in p) for p, k in zip(uv, ok) if k and -w < p[0] < 2 * w and -h < p[1] < 2 * h]
        for p, q in zip(pts, pts[1:]):
            cv2.line(out, p, q, (30, 110, 235), lw, cv2.LINE_AA)
        seen = [k for k in range(len(ts)) if ok[k] and 0 <= uv[k][0] < w and 0 <= uv[k][1] < h]
        if not seen:
            continue
        m = line[seen[len(seen) // 2]]
        mid = np.array([[m[0], m[1], 1.0]])  # label on the wall at about waist height, middle of the visible part
        muv, mz = project_points(mid, pose_room, K4)
        if mz[0] > 0.2 and 0 <= muv[0][0] < w and 0 <= muv[0][1] < h:
            org = (int(muv[0][0]) - 20, int(muv[0][1]))
            cv2.putText(out, f"W{wl['id']}", org, cv2.FONT_HERSHEY_SIMPLEX, fs * 1.2, (255, 255, 255), lw * 3, cv2.LINE_AA)
            cv2.putText(out, f"W{wl['id']}", org, cv2.FONT_HERSHEY_SIMPLEX, fs * 1.2, (30, 110, 235), lw, cv2.LINE_AA)
    if box is None:
        return out
    uv, z = project_points(box_corners_3d(box), pose_room, K4)
    if (z > 0.05).all():
        for i, j in BOX_EDGES:
            cv2.line(out, tuple(int(v) for v in uv[i]), tuple(int(v) for v in uv[j]), (255, 200, 0), lw + 1, cv2.LINE_AA)
        top = uv[4:].mean(axis=0)
        org = (int(np.clip(top[0] - 40, 0, w - 160)), int(np.clip(uv[:, 1].min() - 10, 30, h - 10)))
        tag = f"#{box['id']} {box['label']}"
        cv2.putText(out, tag, org, cv2.FONT_HERSHEY_SIMPLEX, fs, (0, 0, 0), lw * 3, cv2.LINE_AA)
        cv2.putText(out, tag, org, cv2.FONT_HERSHEY_SIMPLEX, fs, (255, 220, 0), lw, cv2.LINE_AA)
    return out


def snap_to_walls(box: dict, walls: list[dict], wall_ids: list, long_side_to_wall: bool | None = None,
                  gap: float = 0.01, max_move: float = 2.5, whole_wall: bool = False) -> tuple[dict, list[str]]:
    """Move a box so it stands flat against the named walls (one wall, or two
    for a corner). The walls' positions come from the scan; only which walls
    to use comes from Gemini. The box is turned square to the first wall;
    long_side_to_wall picks whether its long side (a desk) or short side (a
    bed's headboard end) faces it, and None keeps its current way round.
    Moves bigger than max_move meters are refused (probably a wrong wall)."""
    b = json.loads(json.dumps(box))
    notes = []
    byid = {w["id"]: w for w in walls}
    ws = [byid[i] for i in wall_ids if i in byid][:2]
    if not ws:
        return b, notes
    w0 = ws[0]
    ux, uy = np.subtract(w0["b"][:2], w0["a"][:2])
    L = math.hypot(ux, uy) or 1.0
    ux, uy = ux / L, uy / L
    wall_ang = math.atan2(uy, ux)
    # which box axis currently runs along the wall?
    c, s = math.cos(b["angle"]), math.sin(b["angle"])
    along_x = abs(c * ux + s * uy) >= abs(-s * ux + c * uy)
    along, across = (b["size"][0], b["size"][1]) if along_x else (b["size"][1], b["size"][0])
    if long_side_to_wall is True and along < across:
        along, across = across, along
    elif long_side_to_wall is False and along > across:
        along, across = across, along
    if whole_wall:  # e.g. shelves that run the full length of the wall
        along = max(along, L - 2 * gap)
        notes.append(f"stretched to the full {L:.2f} m of W{w0['id']}")
    b["angle"] = wall_ang
    b["size"][0], b["size"][1] = along, across
    old = np.array(b["center"][:2], dtype=float)
    new = old.copy()
    for k, wl in enumerate(ws):
        a = np.array(wl["a"][:2], dtype=float)
        d = np.subtract(wl["b"][:2], wl["a"][:2])
        d = d / (np.linalg.norm(d) or 1.0)
        n = np.array([-d[1], d[0]])
        if np.dot(new - a, n) < 0:  # point the normal into the room (the box's side)
            n = -n
        half = across / 2 if k == 0 else along / 2
        g = gap if k == 0 else 0.01  # extra gap (e.g. a headboard's depth) only applies to the first wall
        if k > 0 and abs(np.dot(d, [ux, uy])) > 0.7:
            continue  # second wall parallel to the first: can't be a corner
        dist = float(np.dot(new - a, n))
        new = new + (half + g - dist) * n
    # keep it within the first wall's length (so it doesn't poke out past a corner)
    a0 = np.array(w0["a"][:2], dtype=float)
    d0 = np.array([ux, uy])
    t = float(np.dot(new - a0, d0))
    lo, hi = along / 2, L - along / 2
    if lo <= hi and not (lo <= t <= hi):
        new = new + (min(max(t, lo), hi) - t) * d0
    move = float(np.linalg.norm(new - old))
    if move > max_move:
        notes.append(f"did NOT snap to wall(s) {wall_ids}: it would move {move:.1f} m")
        return box, notes
    b["center"][0], b["center"][1] = float(new[0]), float(new[1])
    notes.append(f"snapped to wall(s) {', '.join('W' + str(w['id']) for w in ws)} (moved {move * 100:.0f} cm)")
    return b, notes


def opening_box(op: dict, walls: list[dict]) -> dict:
    """A window or door as a thin box on its wall, so it can be drawn on the
    review photos like furniture."""
    wl = next((w for w in walls if w["id"] == op.get("wall_id")), None)
    ang = 0.0
    if wl is not None:
        ang = math.atan2(wl["b"][1] - wl["a"][1], wl["b"][0] - wl["a"][0])
    return {"id": f"win{op['id']}", "label": "window", "center": list(op["center"]),
            "size": [op["width"], 0.06, op["height"]], "angle": ang}


# ---------------------------------------------------------------------------
# Wall refit (added Nov 24, 2026 evening): put each wall where the scan's own
# points say it is, then rebuild corners where neighbouring walls meet.
# ---------------------------------------------------------------------------


# Nov 25, 2026: a wall seen consistently is a thin layer of scan points (about
# 5 cm). When the layer is thicker than this, different parts of the video put
# the wall in different places (the camera tracking drifted, giving doubled or
# bent walls). Then (1) the wall goes in the MIDDLE of the layer, because the
# outermost copy makes the room too big, and (2) the wall is marked
# "approximate" so the app can ask the user to check it. On Justin's room
# (IMG_3401) walls under this limit were within 6% of the tape, walls over it
# 11-18% off.
WALL_BLUR_LIMIT = 0.18  # meters
WALL_FEW_POINTS = 300   # fewer scan points than this on a wall: mark it approximate


def _wall_points_offset(pts: np.ndarray, a: np.ndarray, d: np.ndarray, n: np.ndarray, length: float,
                        search: float, z_band: tuple, end_trim: float, outward: float = 1.0) -> tuple:
    """Distance (along the wall's normal n) to the layer of scan points that
    forms this wall, using only points high up (z_band) where furniture rarely
    is and away from the corners. Returns (offset, number of points, blur in
    meters), where blur is the width holding the middle 80% of those points
    (None when there are too few points)."""
    rel = pts[:, :2] - a
    t = rel @ d
    s = rel @ n
    trim = min(end_trim, length * 0.25)
    base = (t > trim) & (t < length - trim) & (np.abs(s) < search)
    sel = base & (pts[:, 2] > z_band[0]) & (pts[:, 2] < z_band[1])
    if sel.sum() < 50:  # few points high up (e.g. a short hallway wall): use the full height
        sel = base & (pts[:, 2] > 0.3) & (pts[:, 2] < z_band[1])
    if sel.sum() < 50:
        return 0.0, int(sel.sum()), None
    ss = s[sel] * outward  # positive = away from the room
    q10, q50, q90 = np.percentile(ss, [10, 50, 90])
    blur = float(q90 - q10)
    if blur > WALL_BLUR_LIMIT:  # doubled/bent wall: the middle, not the outermost copy
        return float(q50) * outward, int(sel.sum()), blur
    # the wall is the OUTERMOST dense layer of points (furniture faces sit in front of it)
    hist, edges = np.histogram(ss, bins=np.arange(-search, search + 0.01, 0.01))
    sm = np.convolve(hist, np.ones(3), mode="same")
    dense = np.flatnonzero(sm >= 0.3 * sm.max())
    k = int(dense.max())
    while k > 0 and sm[k - 1] > sm[k]:  # climb to the top of that layer's peak
        k -= 1
    peak = (edges[k] + edges[k + 1]) / 2
    near = ss[np.abs(ss - peak) < 0.03]
    off = float(np.median(near)) if len(near) >= 20 else float(peak)
    return off * outward, int(sel.sum()), blur


def refit_walls(walls: list[dict], pts: np.ndarray, search: float = 0.30, z_band: tuple = (1.6, 2.4),
                end_trim: float = 0.20, max_shift: float = 0.25,
                refused: list | None = None) -> tuple[list[dict], list[str]]:
    """refused (Nov 30): if a list is given, (id, offset the points asked for along
    the wall's normal n = left of a->b, scan point count) is appended for each wall
    whose point fit was refused ("too far, ignored").
    Slide each wall (keeping its direction) onto the layer of scan points
    that forms it, then recompute every corner as the meeting point of the two
    neighbouring walls. Only works on a closed chain of walls (wall i ends
    where wall i+1 starts), which is what clean_walls produces; otherwise the
    walls are returned unchanged. Shifts larger than max_shift are ignored."""
    import copy

    n_w = len(walls)
    if n_w < 3 or any(math.dist(walls[i]["b"][:2], walls[(i + 1) % n_w]["a"][:2]) > 0.05 for i in range(n_w)):
        return walls, ["walls are not a closed chain; left as SpatialLM placed them"]
    lines, notes, counts, blurs = [], [], [], []
    for w in walls:
        a = np.array(w["a"][:2], dtype=float)
        b = np.array(w["b"][:2], dtype=float)
        L = float(np.linalg.norm(b - a)) or 1.0
        d = (b - a) / L
        n = np.array([-d[1], d[0]])
        mid = (a + b) / 2
        outward = -1.0 if inside_room(mid + n * 0.3, walls) else 1.0
        off, cnt, blur = _wall_points_offset(pts, a, d, n, L, search, z_band, end_trim, outward)
        blurs.append(blur)
        if abs(off) > max_shift or (abs(off) > 0.15 and cnt < 1000):
            # (Nov 26) a barely seen wall's "layer" is usually furniture or an open
            # door, not the wall, so it may not drag the wall far
            off_seen = off  # along n (Nov 30: kept for fix_wall_chain rule 3)
            notes.append(f"W{w['id']}: point fit said move {off * 100:+.0f} cm, too far, ignored")
            off = 0.0
            if refused is not None:
                refused.append((w["id"], float(off_seen), int(cnt)))
        elif cnt >= 50:
            notes.append(f"W{w['id']}: moved {off * 100:+.1f} cm onto its points ({cnt} points, "
                         f"layer {blur * 100:.0f} cm thick{', blurry: middle used, marked approximate' if blur > WALL_BLUR_LIMIT else ''})")
        else:
            notes.append(f"W{w['id']}: too few points ({cnt}), kept")
        lines.append((a + n * off, d))
        counts.append(cnt)
    out = copy.deepcopy(walls)
    for w, cnt, blur in zip(out, counts, blurs):
        w["scan_points"] = cnt
        w["seen"] = cnt >= 50  # False: the camera barely saw it, so its position is SpatialLM's guess
        w["blur_cm"] = None if blur is None else round(blur * 100, 1)
        # approximate: show "about" and ask the user to check the length
        # (Nov 25: also when only a few hundred points saw it, e.g. a wall hidden
        # behind a bookshelf or at the edge of the video; its length is a guess)
        w["approximate"] = (cnt < WALL_FEW_POINTS) or (blur is not None and blur > WALL_BLUR_LIMIT)
    for i in range(n_w):
        (p1, d1), (p2, d2) = lines[i], lines[(i + 1) % n_w]
        den = d1[0] * d2[1] - d1[1] * d2[0]
        if abs(den) < 0.2:  # nearly parallel neighbours: put the corner halfway
            corner = (p1 + d1 * float(np.dot(np.array(walls[i]["b"][:2]) - p1, d1)) + p2) / 2
            corner = (corner + np.array(walls[i]["b"][:2])) / 2
        else:
            t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den
            corner = p1 + d1 * t
        out[i]["b"] = [float(corner[0]), float(corner[1])] + list(walls[i]["b"][2:])
        out[(i + 1) % n_w]["a"] = [float(corner[0]), float(corner[1])] + list(walls[(i + 1) % n_w]["a"][2:])
    return out, notes


def _intersect(p1, d1, p2, d2):
    den = d1[0] * d2[1] - d1[1] * d2[0]
    if abs(den) < 0.2:  # nearly parallel: halfway between the two lines' nearest points
        return (p1 + d1 * float(np.dot(p2 - p1, d1)) + p2) / 2
    t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den
    return p1 + d1 * t


def fix_wall_chain(walls: list[dict], pts: np.ndarray, snap_deg: float = 10.0, jog_len: float = 0.5,
                   jog_points: int = 1000, jog_depth: float = 0.6,
                   openings: list | None = None) -> tuple[list[dict], list[str]]:
    """Room-shape cleanup that knows nothing about the room (added Nov 26, 2026).
    Runs refit_walls, then two general rules, then refit_walls again:
      1. Nearly straight walls: a wall within snap_deg of the room's axes is turned
         onto the axis (around its middle). A real angled wall (like a 45 degree
         corner) is far outside this, so it is kept.
      2. Fake jogs: a run of short (< jog_len) walls the camera barely saw
         (< jog_points scan points each) that steps between two long walls running
         the same way, less than jog_depth apart, is removed and the two long walls
         become one, placed where the better-seen of the two was. This is what
         happens when one stretch of a wall is hidden (behind a dresser, an open
         door) and SpatialLM puts that stretch on the furniture front instead.
    Walls are renumbered W0.. afterwards. openings (Nov 30): lists of doors/windows
    (dicts with "wall_id"); their wall ids are moved to the new numbers in place,
    so a door never points at a wall that was joined into another.
      3. (Nov 30) Unplaced walls: a long wall whose own points couldn't place it
         (refit refused the move) and that continues a parallel wall across only
         short walls, within jog_depth of that wall's line, is put on that line.
         The short walls are kept; a wall the scan placed itself never moves.
         (IMG_3408: the door wall, mostly door opening, sat 25 cm out in empty
         space beside a pillar.)"""
    refused1 = []
    first, notes = refit_walls(walls, pts, refused=refused1)
    if any("not a closed chain" in s for s in notes):
        return first, notes
    segs = []
    # Shapes are judged on the fitted walls' point counts, but rebuilt from the
    # walls as given, so the single refit at the end moves each wall only once.
    for w0, w in zip(walls, first):
        a, b = np.array(w0["a"][:2], float), np.array(w0["b"][:2], float)
        L = float(np.linalg.norm(b - a)) or 1e-6
        d = (b - a) / L
        mid = (a + b) / 2
        ang = math.degrees(math.atan2(d[1], d[0]))
        off = (ang + 45) % 90 - 45  # distance from nearest axis direction, signed
        if 0.5 < abs(off) <= snap_deg:
            r = math.radians(-off)
            d = np.array([d[0] * math.cos(r) - d[1] * math.sin(r), d[0] * math.sin(r) + d[1] * math.cos(r)])
            notes.append(f"W{w['id']}: {abs(off):.1f} degrees off square, straightened")
        w = dict(w0, scan_points=w.get("scan_points"))
        segs.append({"w": w, "p": mid, "d": d, "len": L, "cnt": w.get("scan_points") or 0, "ids": [w["id"]]})

    def short(s):
        return s["len"] < jog_len and s["cnt"] < jog_points

    changed = True
    while changed and len(segs) > 3:
        changed = False
        n = len(segs)
        for i in range(n):
            if short(segs[i]):
                continue
            k = 1
            while k < n - 1 and short(segs[(i + k) % n]):
                k += 1
            j = (i + k) % n
            if k == 1 or j == i or short(segs[j]) or n - k < 3:
                continue
            si, sj = segs[i], segs[j]
            if abs(si["d"][0] * sj["d"][1] - si["d"][1] * sj["d"][0]) > math.sin(math.radians(10)) \
                    or float(np.dot(si["d"], sj["d"])) < 0:
                continue
            nrm = np.array([-si["d"][1], si["d"][0]])
            depth = abs(float(np.dot(sj["p"] - si["p"], nrm)))
            # depth near 0 means the short walls go out and come back: a pillar or
            # bump, which is real (IMG_3408's 6.5 inch pillar), so keep it
            if depth > jog_depth or depth < 0.15:
                continue
            keep = si if si["cnt"] >= sj["cnt"] else sj
            gone = [segs[(i + m) % n]["ids"][0] for m in range(1, k)]
            notes.append(f"W{'+W'.join(map(str, si['ids'] + gone + sj['ids']))}: fake jog of {depth * 100:.0f} cm "
                         f"through short, barely seen walls; joined into one wall along W{keep['ids'][0]}")
            merged = {"w": keep["w"], "p": keep["p"], "d": keep["d"], "len": si["len"] + sj["len"],
                      "cnt": si["cnt"] + sj["cnt"], "ids": si["ids"] + gone + sj["ids"]}
            drop = {(i + m) % n for m in range(1, k + 1)}
            segs = [merged if q == i else s for q, s in enumerate(segs) if q not in drop]
            changed = True
            break
    import copy
    n = len(segs)
    chain = []
    for q, s in enumerate(segs):
        prev, nxt = segs[q - 1], segs[(q + 1) % n]
        a = _intersect(prev["p"], prev["d"], s["p"], s["d"])
        b = _intersect(s["p"], s["d"], nxt["p"], nxt["d"])
        w = copy.deepcopy(s["w"])
        w["a"] = [float(a[0]), float(a[1])] + list(s["w"]["a"][2:])
        w["b"] = [float(b[0]), float(b[1])] + list(s["w"]["b"][2:])
        w["id"] = q
        chain.append(w)
    renum = [f"W{q}<-{'+'.join('W%d' % x for x in s['ids'])}" for q, s in enumerate(segs) if s["ids"] != [q]]
    if renum:
        notes.append("walls renumbered: " + ", ".join(renum))
    if not any(s["ids"] != [w["id"]] for s, w in zip(segs, walls)) and not any("straightened" in x for x in notes):
        return _place_unplaced(first, refused1, notes, jog_len, jog_points, jog_depth), notes
    # doors/windows follow their wall to its new number (callers then run
    # resettle_items, which puts each one on its wall's line or the next wall)
    new_id = {old: q for q, s in enumerate(segs) for old in s["ids"]}
    for group in openings or []:
        for o in group:
            if o.get("wall_id") in new_id and new_id[o["wall_id"]] != o["wall_id"]:
                notes.append(f"door/window {o.get('id')}: wall W{o['wall_id']} is now W{new_id[o['wall_id']]}")
                o["wall_id"] = new_id[o["wall_id"]]
    refused2 = []
    final, notes2 = refit_walls(chain, pts, refused=refused2)
    final = _place_unplaced(final, refused2, notes2, jog_len, jog_points, jog_depth)
    return final, [x for x in notes if "straightened" in x or "jog" in x or "renumbered" in x or "is now W" in x] + notes2


def _place_unplaced(walls: list[dict], refused: list, notes: list[str], jog_len: float,
                    jog_points: int, jog_depth: float) -> list[dict]:
    """Rule 3 of fix_wall_chain (Nov 30, 2026). walls: a closed chain;
    refused: (id, offset along the wall's normal the points asked for, points)
    for each wall whose refit was refused. A barely-seen long wall u moves onto
    the line of a long parallel wall j it continues across short walls only when
      - the short walls between go out AND back (a pillar/bump, not one step),
      - the scan points asked for about the same move (same direction, within
        agree m) - the points say "about X that way" and j's line is X that way,
      - no short wall ends up shorter than 2 cm or turned around.
    Only u's two corners change; u is marked approximate. Appends a note per
    moved wall and returns a new list (input unchanged)."""
    import copy
    n = len(walls)
    if n < 4 or not refused:
        return walls
    agree, bump_min = 0.08, 0.05
    pos = {w["id"]: q for q, w in enumerate(walls)}
    asked = {pos[i]: (off, c) for i, off, c in refused if i in pos}

    def geom(w):
        a, b = np.array(w["a"][:2], float), np.array(w["b"][:2], float)
        L = float(np.linalg.norm(b - a)) or 1e-6
        return a, b, (b - a) / L, L

    def corner(p0, d0, p1, d1, old):
        if abs(d0[0] * d1[1] - d0[1] * d1[0]) < 0.2:  # nearly parallel: old corner put on both lines
            return ((p0 + d0 * float((old - p0) @ d0)) + (p1 + d1 * float((old - p1) @ d1))) / 2
        return _intersect(p0, d0, p1, d1)

    out = copy.deepcopy(walls)
    G = [geom(w) for w in out]
    cnt = [w.get("scan_points") or 0 for w in out]
    short = [G[i][3] < jog_len and cnt[i] < jog_points for i in range(n)]
    for u in sorted(asked):
        off, c_u = asked[u]
        if short[u] or c_u >= jog_points:
            continue
        au, bu, du, Lu = G[u]
        best = None
        for step in (1, -1):  # over the short walls after it, then before it
            mids, j = [], (u + step) % n
            while short[j] and len(mids) < n - 3:
                mids.append(j)
                j = (j + step) % n
            if not mids or j == u or short[j] or j in asked or G[j][3] < jog_len:
                continue
            aj, bj, dj, _ = G[j]
            if abs(du[0] * dj[1] - du[1] * dj[0]) > math.sin(math.radians(10)) or float(du @ dj) < 0:
                continue
            nrm = np.array([-dj[1], dj[0]])
            depth = float(((au + bu) / 2 - aj) @ nrm)  # u's line relative to j's
            move = -depth  # along nrm, which is u's own normal (same direction)
            if not (0.03 < abs(depth) <= jog_depth) or move * off <= 0 or abs(abs(move) - abs(off)) > agree:
                continue
            # both ends must move about what the points asked (u is turned onto j's direction)
            if any(abs(abs(float((e - aj) @ nrm)) - abs(off)) > agree for e in (au, bu)):
                continue
            # the neighbour on the far side must cross u's new line cleanly
            far = (u - step) % n
            if abs(G[far][2][0] * dj[1] - G[far][2][1] * dj[0]) < 0.2:
                continue
            steps = [float((G[m][1] - G[m][0]) @ nrm) for m in mids]
            if not (any(s >= bump_min for s in steps) and any(s <= -bump_min for s in steps)):
                continue
            if best is None or abs(abs(move) - abs(off)) < best[0]:
                best = (abs(abs(move) - abs(off)), j, depth, nrm, dj)
        if best is None:
            continue
        _, j, depth, nrm, dj = best
        p_new = (au + bu) / 2 - nrm * depth
        prv, nxt = (u - 1) % n, (u + 1) % n
        ap, bp, dp, _ = G[prv]
        an, bn, dn, _ = G[nxt]
        c0 = corner(ap, dp, p_new, dj, au)
        c1 = corner(p_new, dj, an, dn, bu)
        # neighbours must keep a real length and their direction
        if (float((c0 - ap) @ dp) < 0.02 or float((bn - c1) @ dn) < 0.02 or float((c1 - c0) @ du) < 0.02):
            continue
        out[prv]["b"] = [float(c0[0]), float(c0[1])] + list(out[prv]["b"][2:])
        out[u]["a"] = [float(c0[0]), float(c0[1])] + list(out[u]["a"][2:])
        out[u]["b"] = [float(c1[0]), float(c1[1])] + list(out[u]["b"][2:])
        out[nxt]["a"] = [float(c1[0]), float(c1[1])] + list(out[nxt]["a"][2:])
        out[u]["approximate"] = True
        for q in (prv, u, nxt):
            G[q] = geom(out[q])
            short[q] = G[q][3] < jog_len and cnt[q] < jog_points
        notes.append(f"W{out[u]['id']}: its scan points couldn't place it (they asked for {off * 100:+.0f} cm); "
                     f"put on W{out[j]['id']}'s line ({-depth * 100:+.0f} cm), the pillar/bump walls between kept")
    return out


def _wall_beside_box(b: dict, w: dict, max_gap: float = 0.6, max_deg: float = 15.0) -> bool:
    """True when wall w runs parallel to one side of box b (within max_deg) and
    that side is within max_gap of the wall's line, alongside the wall (Nov 30)."""
    a, e = np.array(w["a"][:2], float), np.array(w["b"][:2], float)
    L = float(np.linalg.norm(e - a))
    if L < 1e-6:
        return False
    u = (e - a) / L
    ang = math.atan2(u[1], u[0]) - b.get("angle", 0.0)
    off = abs((math.degrees(ang) + 45) % 90 - 45)  # how far the wall is from the box's axes
    if off > max_deg:
        return False
    c = np.array(b["center"][:2], float)
    sx, sy = b["size"][0] / 2, b["size"][1] / 2
    # the box half-extent across the wall
    ca, sa = abs(math.cos(ang)), abs(math.sin(ang))
    half_across = sx * sa + sy * ca
    half_along = sx * ca + sy * sa
    rel = c - a
    gap = abs(float(rel @ np.array([-u[1], u[0]]))) - half_across
    t = float(rel @ u)
    return gap <= max_gap and -half_along - max_gap <= t <= L + half_along + max_gap


def resettle_items(layout: dict, walls: list[dict]) -> tuple[dict, list[str]]:
    """After walls are re-placed (rewall / fix_wall_chain), put furniture and doors
    back on the walls they belong to. Knows nothing about the room (Nov 26, 2026).
      - A box Gemini snapped to walls ("snapped to wall(s) W3" in its rules) is
        snapped again to those walls at their new place, so it can't end up
        hanging outside the room.
      - A door or window that hangs more than 10 cm past the end of its wall
        can't be there (it would cross a corner); it moves to the wall on the
        other side of that corner, next to the corner, if it fits there."""
    import re
    out, notes = json.loads(json.dumps(layout)), []
    byid = {w["id"]: w for w in walls}
    n_w = len(walls)
    for b in out.get("boxes", []):
        ids = None
        for r in b.get("rules", []):
            m = re.search(r"snapped to wall\(s\) ([W0-9, ]+)", r)
            if m:
                ids = [int(x) for x in re.findall(r"W(\d+)", m.group(1))]
        if ids and all(i in byid for i in ids):
            # (Nov 30) the ids come from the walls Gemini saw; if walls were renumbered
            # differently since, W3 may now be another wall. Only re-snap to walls that
            # are still beside the box (parallel to a side, within 60 cm of it).
            far = [i for i in ids if not _wall_beside_box(b, byid[i])]
            if far:
                notes.append(f"{b.get('label')} {b['id']}: not re-snapped; W{', W'.join(map(str, far))} "
                             f"is no longer beside it (walls renumbered?)")
                continue
            old = list(b["center"][:2])
            nb, _ = snap_to_walls(b, walls, ids)
            moved = math.dist(old, nb["center"][:2])
            if moved > 0.01:
                b.update(nb)
                notes.append(f"{b.get('label')} {b['id']}: re-snapped to W{', W'.join(map(str, ids))} after the walls moved ({moved * 100:.0f} cm)")
    order = [w["id"] for w in walls]
    for kind in ("doors", "windows"):
        for o in out.get(kind, []):
            w = byid.get(o.get("wall_id"))
            if w is None:
                continue
            a, bb = np.array(w["a"][:2], float), np.array(w["b"][:2], float)
            L = float(np.linalg.norm(bb - a)) or 1e-6
            u = (bb - a) / L
            t = float(np.dot(np.array(o["center"][:2]) - a, u))
            half = o["width"] / 2
            k = order.index(w["id"])
            if t - half < -0.10:
                nw, at_start_of_nw = walls[(k - 1) % n_w], False  # corner = end of previous wall
            elif t + half > L + 0.10:
                nw, at_start_of_nw = walls[(k + 1) % n_w], True
            else:
                t = min(max(t, half), L - half) if L > 2 * half else L / 2
                o["center"] = [float(x) for x in (a + u * t)] + list(o["center"][2:])
                continue
            na, nb_ = np.array(nw["a"][:2], float), np.array(nw["b"][:2], float)
            NL = float(np.linalg.norm(nb_ - na))
            if NL < o["width"] + 0.05:
                continue
            nu = (nb_ - na) / NL
            s = half + 0.05 if at_start_of_nw else NL - half - 0.05
            o["center"] = [float(x) for x in (na + nu * s)] + list(o["center"][2:])
            notes.append(f"{kind[:-1]} {o['id']}: hung {max(-(t - half), t + half - L) * 100:.0f} cm past the end of W{w['id']}, "
                         f"moved to W{nw['id']} next to that corner")
            o["wall_id"] = nw["id"]
    notes += match_bedside_pairs(out.get("boxes", []), walls)
    return out, notes


def _snapped_walls(b: dict) -> list[int]:
    import re
    ids = []
    for r in b.get("rules", []):
        m = re.search(r"snapped to wall\(s\) ([W0-9, ]+)", r)
        if m:
            ids = [int(x) for x in re.findall(r"W(\d+)", m.group(1))]
    return ids


def match_bedside_pairs(boxes: list[dict], walls: list[dict], reach: float = 0.6) -> list[str]:
    """Nightstands beside a bed (Nov 26, 2026; knows nothing about the room).
    For each bed, the nearest nightstand on each side that stands on the bed's head
    wall within `reach` of the bed is slid along the wall to touch the bed (they
    usually belong to the headboard unit). When there is one on each side they are
    taken to be a matching pair and both get the size of the SMALLER one: a scan
    box that comes out too big has almost always swallowed a lamp or clutter
    beside it, while a too-small box is rare. Edits boxes in place."""
    notes = []
    byid = {w["id"]: w for w in walls}

    def along_across(b, u):
        c, s = math.cos(b["angle"]), math.sin(b["angle"])
        x_along = abs(c * u[0] + s * u[1]) >= 0.7071
        return (b["size"][0], b["size"][1], x_along) if x_along else (b["size"][1], b["size"][0], x_along)

    for bed in [b for b in boxes if b.get("label") == "bed"]:
        bw = _snapped_walls(bed)
        if not bw or bw[0] not in byid:
            continue
        w = byid[bw[0]]
        a = np.array(w["a"][:2], float)
        u = np.subtract(w["b"][:2], w["a"][:2]).astype(float)
        u /= np.linalg.norm(u) or 1.0
        nrm = np.array([-u[1], u[0]])
        if np.dot(np.array(bed["center"][:2]) - a, nrm) < 0:
            nrm = -nrm
        tb = float(np.dot(np.array(bed["center"][:2]) - a, u))
        hb = along_across(bed, u)[0] / 2
        sides = {}
        for n in boxes:
            if n.get("label") != "nightstand" or (_snapped_walls(n)[:1] != [w["id"]]):
                continue
            t = float(np.dot(np.array(n["center"][:2]) - a, u))
            al = along_across(n, u)[0]
            gap = abs(t - tb) - hb - al / 2
            if -0.05 < gap < reach:
                k = 1 if t > tb else -1
                if k not in sides or gap < sides[k][1]:
                    sides[k] = (n, gap)
        if not sides:
            continue
        if len(sides) == 2:
            pair = [sides[-1][0], sides[1][0]]
            small = min(pair, key=lambda n: n["size"][0] * n["size"][1])
            s_al, s_ac, _ = along_across(small, u)
            for n in pair:
                if n is small or abs(n["size"][0] * n["size"][1] - small["size"][0] * small["size"][1]) < 1e-4:
                    continue
                al, ac, x_along = along_across(n, u)
                back = float(np.dot(np.array(n["center"][:2]) - a, nrm)) - ac / 2
                n["size"] = ([s_al, s_ac] if x_along else [s_ac, s_al]) + [small["size"][2]]
                n["center"][2] = small["center"][2]
                c = a + u * float(np.dot(np.array(n["center"][:2]) - a, u)) + nrm * (back + s_ac / 2)
                n["center"][:2] = [float(c[0]), float(c[1])]
                n.setdefault("rules", []).append(f"sized like its matching nightstand {small['id']} on the other side of bed {bed['id']}")
                notes.append(f"nightstand {n['id']}: same size as nightstand {small['id']} (matching pair beside bed {bed['id']}; "
                             f"was {al / 0.0254:.0f} x {ac / 0.0254:.0f} in)")
        for k, (n, gap) in sides.items():
            al = along_across(n, u)[0]
            t_new = tb + k * (hb + al / 2)
            t_old = float(np.dot(np.array(n["center"][:2]) - a, u))
            if abs(t_new - t_old) > 0.005:
                c = np.array(n["center"][:2]) + u * (t_new - t_old)
                n["center"][:2] = [float(c[0]), float(c[1])]
                n.setdefault("rules", []).append(f"slid {abs(t_new - t_old) * 100:.0f} cm to touch bed {bed['id']}")
                notes.append(f"nightstand {n['id']}: slid {abs(t_new - t_old) * 100:.0f} cm along W{w['id']} to touch bed {bed['id']}")
    return notes


def refit_seating(box: dict, pts: np.ndarray, walls: list[dict], cell: float = 0.1, grow: float = 0.6,
                  seat=(0.30, 0.58), upper=(0.55, 1.0)) -> tuple[dict | None, str]:
    """Re-fit a sofa's floor box from the heights of the scan points (Nov 26, 2026).
    Knows nothing about the room: a sofa is a low, flat seat (30-58 cm) with a
    taller backrest (55-100 cm) along one LONG side of the seat and arms on the
    short sides. Steps: height map (90th percentile per 10 cm cell) around the
    box; the seat = connected low cells starting from seat cells inside the old
    box; the back = whichever long side of the seat has the taller strip next to
    it; the box = seat + back strip + arm strips. Returns (new box, note), or
    (None, reason) when the pattern isn't clear (the old box is then kept)."""
    from collections import deque
    ang = float(box["angle"])
    c, s = math.cos(ang), math.sin(ang)
    cx, cy = box["center"][:2]
    sx, sy = box["size"][:2]
    d = pts[:, :2] - [cx, cy]
    u = d[:, 0] * c + d[:, 1] * s
    v = -d[:, 0] * s + d[:, 1] * c
    hu, hv = sx / 2 + grow, sy / 2 + grow
    m = (np.abs(u) < hu) & (np.abs(v) < hv) & (pts[:, 2] > 0.05) & (pts[:, 2] < 1.2)
    u, v, z, xy = u[m], v[m], pts[m, 2], pts[m, :2]
    nu, nv = int(math.ceil(2 * hu / cell)), int(math.ceil(2 * hv / cell))
    iu = np.clip(((u + hu) / cell).astype(int), 0, nu - 1)
    iv = np.clip(((v + hv) / cell).astype(int), 0, nv - 1)
    H = np.full((nu, nv), np.nan)
    flat = iu * nv + iv
    order = np.argsort(flat)
    flat_s, z_s = flat[order], z[order]
    starts = np.flatnonzero(np.r_[True, np.diff(flat_s) > 0])
    ends = np.r_[starts[1:], len(flat_s)]
    for a_, b_ in zip(starts, ends):
        if b_ - a_ >= 30:
            H.flat[flat_s[a_]] = np.percentile(z_s[a_:b_], 90)
    # cells outside the room's walls never count
    ug = (np.arange(nu) + 0.5) * cell - hu
    vg = (np.arange(nv) + 0.5) * cell - hv
    for i in range(nu):
        for j in range(nv):
            if not np.isnan(H[i, j]):
                px, py = cx + ug[i] * c - vg[j] * s, cy + ug[i] * s + vg[j] * c
                if not inside_room((px, py), walls, stretch=0.0):
                    H[i, j] = np.nan
    is_seat = (H >= seat[0]) & (H <= seat[1])
    inbox = (np.abs(ug)[:, None] < sx / 2) & (np.abs(vg)[None, :] < sy / 2)
    seeds = list(zip(*np.nonzero(is_seat & inbox)))
    if len(seeds) < 4:
        return None, "no seat-height cells inside the box"
    # flood fill from the largest group of seeds
    lab = np.zeros((nu, nv), int)
    best, nlab = None, 0
    for sd in seeds:
        if lab[sd]:
            continue
        nlab += 1
        q, comp = deque([sd]), []
        lab[sd] = nlab
        while q:
            i, j = q.popleft()
            comp.append((i, j))
            for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                a2, b2 = i + di, j + dj
                if 0 <= a2 < nu and 0 <= b2 < nv and not lab[a2, b2] and is_seat[a2, b2]:
                    lab[a2, b2] = nlab
                    q.append((a2, b2))
        if best is None or len(comp) > len(best):
            best = comp
    seat_cells = np.array(best)
    i0, i1 = seat_cells[:, 0].min(), seat_cells[:, 0].max()
    j0, j1 = seat_cells[:, 1].min(), seat_cells[:, 1].max()
    lu, lv = (i1 - i0 + 1) * cell, (j1 - j0 + 1) * cell
    if not (0.25 <= lu * lv <= 3.0) or len(best) < 6:
        return None, f"seat area {lu * lv:.2f} m2 doesn't look like a sofa seat"

    def strip(axis, side, k):  # heights in the k-th cell row just outside the seat
        if axis == 0:
            i = i1 + k if side > 0 else i0 - k
            if not 0 <= i < nu:
                return np.array([])
            vals = H[i, j0:j1 + 1]
        else:
            j = j1 + k if side > 0 else j0 - k
            if not 0 <= j < nv:
                return np.array([])
            vals = H[i0:i1 + 1, j]
        return vals[~np.isnan(vals)]

    def upper_share(axis, side):
        best_ = (0.0, 0.0, 0)
        for k in (1, 2, 3):
            vals = strip(axis, side, k)
            if len(vals):
                share = float(np.mean((vals >= upper[0]) & (vals <= upper[1])))
                if share > best_[0]:
                    best_ = (share, float(np.median(vals)), k)
        return best_

    long_axis = 1 if lv >= lu else 0  # the seat's long side runs along this box axis
    cross = 1 - long_axis  # the back sits on one side of the seat across the long axis
    cand = {side: upper_share(cross, side) for side in (-1, 1)}
    back_side = max(cand, key=lambda k: (cand[k][0], cand[k][1]))
    if cand[back_side][0] < 0.5 or cand[back_side][0] - cand[-back_side][0] < 0.3:
        return None, f"no clear backrest (backrest-height share {cand[-1][0]:.0%} vs {cand[1][0]:.0%})"
    back_k = cand[back_side][2]
    # grow the box: seat + back strip (up to back_k rows) + arms where they are present
    lo = {0: i0, 1: j0}
    hi = {0: i1, 1: j1}
    if back_side > 0:
        hi[cross] += back_k
    else:
        lo[cross] -= back_k
    for side in (-1, 1):
        share, _, k = upper_share(long_axis, side)
        if share >= 0.5:
            if side > 0:
                hi[long_axis] += k
            else:
                lo[long_axis] -= k
    bu0, bu1 = ug[lo[0]] - cell / 2, ug[hi[0]] + cell / 2
    bv0, bv1 = vg[lo[1]] - cell / 2, vg[hi[1]] + cell / 2
    mu, mv = (bu0 + bu1) / 2, (bv0 + bv1) / 2
    nb = json.loads(json.dumps(box))
    nb["center"][0] = float(cx + mu * c - mv * s)
    nb["center"][1] = float(cy + mu * s + mv * c)
    nb["size"][0], nb["size"][1] = float(bu1 - bu0), float(bv1 - bv0)
    back_vals = strip(cross, back_side, back_k)
    top = float(np.percentile(back_vals, 90)) if len(back_vals) else nb["size"][2]
    nb["size"][2] = top
    nb["center"][2] = top / 2
    nb["back_dir"] = [float(back_side * (c if cross == 0 else -s)), float(back_side * (s if cross == 0 else c))]
    nb.setdefault("rules", []).append(
        f"re-fit from point heights: seat {lv if long_axis else lu:.2f} m long, backrest on one long side")
    return nb, (f"{box.get('label')} {box['id']}: re-fit from seat and backrest heights, now "
                f"{max(nb['size'][:2]) / 0.0254:.0f} x {min(nb['size'][:2]) / 0.0254:.0f} in "
                f"(was {max(sx, sy) / 0.0254:.0f} x {min(sx, sy) / 0.0254:.0f})")


def back_wall_of(box: dict, walls: list[dict], max_dist: float = 0.6):
    """The wall behind a box with a known back direction (back_dir), or None."""
    bd = box.get("back_dir")
    if not bd:
        return None
    best = None
    for w in walls:
        a = np.array(w["a"][:2], float)
        uu = np.subtract(w["b"][:2], w["a"][:2]).astype(float)
        L = np.linalg.norm(uu) or 1.0
        uu /= L
        if abs(float(np.dot(uu, bd))) > 0.3:  # wall must run across the back direction
            continue
        rel = np.array(box["center"][:2]) - a
        t = float(np.dot(rel, uu))
        if t < -0.2 or t > L + 0.2:
            continue
        nrm = np.array([-uu[1], uu[0]])
        dist = float(np.dot(rel, nrm))
        if dist * float(np.dot(nrm, bd)) >= 0:  # the wall must be on the back side
            continue
        if abs(dist) <= max_dist + max(box["size"][:2]) / 2 and (best is None or abs(dist) < best[0]):
            best = (abs(dist), w["id"])
    return None if best is None else best[1]
