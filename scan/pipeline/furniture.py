"""
Furniture finder for the room test (added Nov 24, 2026).

Replaces SpatialLM's furniture boxes, which were unreliable on the first test
(duplicates, labels changing between runs, missed bookshelf, too-shallow boxes).

Two steps per frame, both run on the graphics card inside Modal:
  1. Grounding DINO finds the app's fixed furniture types (no user list).
  2. SAM 2 traces the exact outline of each item it found.

The outlines are turned into 3D boxes later, on the regular processor, by
`roomtools.furniture_from_detections`, using MapAnything's 3D point for every
pixel of the same frames.
"""

from __future__ import annotations

import numpy as np

DINO_MODEL = "IDEA-Research/grounding-dino-base"  # Apache 2.0
SAM2_MODEL = "facebook/sam2.1-hiera-large"  # Apache 2.0


def load_models(device: str = "cuda"):
    import torch
    from transformers import (
        AutoModelForZeroShotObjectDetection,
        AutoProcessor,
        Sam2Model,
        Sam2Processor,
    )

    dino_proc = AutoProcessor.from_pretrained(DINO_MODEL)
    dino = AutoModelForZeroShotObjectDetection.from_pretrained(DINO_MODEL).to(device).eval()
    sam_proc = Sam2Processor.from_pretrained(SAM2_MODEL)
    sam = Sam2Model.from_pretrained(SAM2_MODEL).to(device).eval()
    torch.set_grad_enabled(False)
    return dino, dino_proc, sam, sam_proc


def _iou(a, b) -> float:
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def detect_frames(
    frames: list[np.ndarray],
    dino,
    dino_proc,
    sam,
    sam_proc,
    types: list[str],
    device: str = "cuda",
    box_threshold: float = 0.30,
    text_threshold: float = 0.25,
) -> dict:
    """Find furniture in each frame. Returns arrays ready for np.savez:
    frame, type_index, score, box (x0,y0,x1,y1) and packed outline masks."""
    import torch
    from PIL import Image

    import roomtools as rt

    prompt = rt.dino_prompt(types)
    out = {"frame": [], "type": [], "score": [], "box": [], "mask": []}
    for fi, rgb in enumerate(frames):
        h, w = rgb.shape[:2]
        image = Image.fromarray(rgb)
        inputs = dino_proc(images=image, text=prompt, return_tensors="pt").to(device)
        res = dino(**inputs)
        det = dino_proc.post_process_grounded_object_detection(
            res,
            inputs["input_ids"],
            threshold=box_threshold,
            text_threshold=text_threshold,
            target_sizes=[(h, w)],
        )[0]
        boxes, scores, kinds = [], [], []
        for box, score, text in zip(det["boxes"].tolist(), det["scores"].tolist(), det["text_labels"]):
            kind = rt.match_type(text, types)
            if kind is None:
                continue
            x0, y0, x1, y1 = box
            area = max(0.0, x1 - x0) * max(0.0, y1 - y0)
            if area < 0.004 * w * h or area > 0.85 * w * h:
                continue  # tiny specks and "the whole room" boxes
            boxes.append([max(0, x0), max(0, y0), min(w - 1, x1), min(h - 1, y1)])
            scores.append(score)
            kinds.append(types.index(kind))
        if not boxes:
            continue
        # drop near-identical boxes for the same type, keep at most 15 per frame
        order = np.argsort(scores)[::-1]
        keep = []
        for i in order:
            if all(kinds[i] != kinds[j] or _iou(boxes[i], boxes[j]) < 0.7 for j in keep):
                keep.append(int(i))
            if len(keep) == 15:
                break
        boxes = [boxes[i] for i in keep]
        scores = [scores[i] for i in keep]
        kinds = [kinds[i] for i in keep]
        sam_in = sam_proc(images=image, input_boxes=[boxes], return_tensors="pt").to(device)
        sam_out = sam(**sam_in, multimask_output=False)
        masks = sam_proc.post_process_masks(sam_out.pred_masks.cpu(), sam_in["original_sizes"].cpu())[0]
        masks = masks.numpy().reshape(len(boxes), -1, h, w)[:, 0] > 0
        for b, s, k, m in zip(boxes, scores, kinds, masks):
            out["frame"].append(fi)
            out["type"].append(k)
            out["score"].append(s)
            out["box"].append(b)
            out["mask"].append(np.packbits(m.reshape(-1)))
    n = len(out["frame"])
    return {
        "frame": np.array(out["frame"], dtype=np.int32),
        "type": np.array(out["type"], dtype=np.int32),
        "score": np.array(out["score"], dtype=np.float32),
        "box": np.array(out["box"], dtype=np.float32).reshape(n, 4),
        "mask": np.stack(out["mask"]) if n else np.zeros((0, 1), dtype=np.uint8),
        "types": np.array(types),
        "shape": np.array(frames[0].shape[:2], dtype=np.int32),
    }


# ---------------------------------------------------------------------------
# Tracking each item through the whole video (added Nov 24, 2026)
# ---------------------------------------------------------------------------


def load_tracker(device: str = "cuda"):
    import torch
    from transformers import Sam2VideoModel, Sam2VideoProcessor

    proc = Sam2VideoProcessor.from_pretrained(SAM2_MODEL)
    dtype = torch.bfloat16  # the tracker keeps its memory in bfloat16, so the model must match
    model = Sam2VideoModel.from_pretrained(SAM2_MODEL).to(device, dtype=dtype).eval()
    return model, proc, dtype


def track_items(video_frames: list[np.ndarray], seeds: list[dict], keyframes: list[int], model, proc,
                device: str = "cuda", dtype=None) -> dict:
    """Follow each item through every frame of the video (4 per second).

    video_frames: all the candidate frames, in order.
    seeds: from roomtools.tracking_seeds; each item starts from its best outline
           (prompts[0] = (keyframe number, box)).
    keyframes: video frame index of each of the 40 frames MapAnything used.
    Returns {item number: {keyframe number: outline mask}} for the 40 frames
    only (those are the frames that have 3D points).
    """
    import torch

    if not seeds:
        return {}
    session = proc.init_video_session(video=video_frames, inference_device=device,
                                      dtype=dtype or torch.float32)
    # Add the items one at a time, each on its own best frame. (Adding them all
    # first would make the model guess outlines for items with no hint on that
    # frame.)
    for k, seed in enumerate(seeds):
        kf, box = seed["prompts"][0]
        proc.add_inputs_to_inference_session(inference_session=session, frame_idx=int(keyframes[kf]),
                                             obj_ids=k, input_boxes=[[box]])
        model(inference_session=session, frame_idx=int(keyframes[kf]))

    want = {int(v): j for j, v in enumerate(keyframes)}
    h, w = video_frames[0].shape[:2]
    obj_ids = list(session.obj_ids)
    out: dict[int, dict[int, np.ndarray]] = {k: {} for k in range(len(seeds))}
    for res in model.propagate_in_video_iterator(session, start_frame_idx=0):
        j = want.get(int(res.frame_idx))
        if j is None:
            continue
        masks = proc.post_process_masks([res.pred_masks], original_sizes=[[h, w]], binarize=True)[0]
        masks = masks.float().cpu().numpy().reshape(len(obj_ids), -1, h, w)[:, 0] > 0.5
        for oi, m in zip(obj_ids, masks):
            if m.sum() > 0:
                out[int(oi)][j] = m
    return out
