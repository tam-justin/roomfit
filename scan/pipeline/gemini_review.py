"""
Gemini furniture check for a finished scan (added Nov 24, 2026).

Run it on your computer after `modal run roomtest.py ...` has finished:

    python3 gemini_review.py results/<run folder>

What it does:
  1. Sends Gemini the floor plan plus, for every furniture box, the 1-2 scan
     photos that show it best, with the box drawn in yellow and the walls'
     floor lines and numbers drawn in blue (these pictures are made on Modal
     and saved in <run folder>/review/).
  2. Gemini answers, for each box: is it real furniture, is it a second copy
     of another box (or part of one, like a headboard), what type it really
     is, and which wall(s) it stands against. It also says what each window and
     door the scan found really is (door photos are made here from review/frames).
  3. The code applies that: drops junk and duplicates, fixes names, and slides
     each item flat against the wall(s) Gemini named. Gemini never gives
     coordinates; wall positions come from the scan.
  4. Writes floorplan_gemini.png, results_gemini.json, gemini_changes.md and
     review/gemini_answer.json into the run folder.

Your Gemini key: put it in gemini_key.txt next to this script (just the key),
or run `export GEMINI_API_KEY=...` first. It is only sent to Google.
Or use Google Cloud instead of a key: `gcloud auth application-default login` once
(or set GOOGLE_SERVICE_ACCOUNT_JSON to a service account key), then add
`--vertex YOUR_PROJECT_ID` (billed to that project's credit, about a cent a run).

Options:
  --model NAME   Gemini model (default gemini-flash-latest, or gemini-3.8-flash with --vertex)
  --vertex ID    use Google Cloud (Vertex AI) project ID instead of an AI Studio key
  --fake FILE    use a saved answer instead of calling Gemini (for testing)
"""

from __future__ import annotations

import argparse
import base64
import math
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np

import roomtools as rt

HERE = Path(__file__).resolve().parent
API = "https://generativelanguage.googleapis.com/v1beta"
RULES_VARIANT = "per-frame outlines + layout rules"
TYPES = ["bed", "headboard", "sofa", "chair", "desk", "table", "dresser", "nightstand", "bookshelf",
         "wardrobe", "tv stand", "other furniture"]
DOOR_ANSWERS = ["door", "window", "closet", "opening", "neither"]

SCHEMA = {
    "type": "object",
    "properties": {
        "boxes": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "integer"},
                    "verdict": {"type": "string", "enum": ["keep", "duplicate", "part_of_another", "not_furniture"]},
                    "same_as": {"type": "integer", "nullable": True},
                    "type": {"type": "string", "enum": TYPES},
                    "against_walls": {"type": "array", "items": {"type": "integer"}},
                    "faces_wall_with": {"type": "string", "enum": ["long side", "short side", "not against a wall"]},
                    "back_wall": {"type": "integer", "nullable": True},
                    "faces": {"type": "object", "nullable": True,  # roomfit (Nov 27); optional
                              "properties": {"kind": {"type": "string", "enum": ["item", "wall", "none"]},
                                             "id": {"type": "integer", "nullable": True}},
                              "required": ["kind", "id"]},
                    "spans_whole_wall": {"type": "boolean"},
                    "bed_size": {"type": "string", "enum": ["twin", "full", "queen", "king", "not a bed"]},
                    "item_count": {"type": "integer"},
                    "bed_sizes": {"type": "array", "items": {"type": "string",
                                                             "enum": ["twin", "full", "queen", "king"]}},
                    "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
                    "reason": {"type": "string"},
                },
                "required": ["id", "verdict", "type", "against_walls", "back_wall", "faces_wall_with", "spans_whole_wall",
                             "bed_size", "item_count", "bed_sizes", "confidence", "reason"],
            },
        },
        "missing": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": TYPES},
                    "against_walls": {"type": "array", "items": {"type": "integer"}},
                    "note": {"type": "string"},
                },
                "required": ["type", "against_walls", "note"],
            },
        },
        "windows": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "actually": {"type": "string", "enum": ["window", "door", "neither"]},
                    "reason": {"type": "string"},
                },
                "required": ["id", "actually", "reason"],
            },
        },
        "doors": {  # roomfit (Nov 27); optional, answers saved before it have none
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "actually": {"type": "string", "enum": DOOR_ANSWERS},
                    "reason": {"type": "string"},
                },
                "required": ["id", "actually", "reason"],
            },
        },
        "beds": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "size": {"type": "string", "enum": ["twin", "full", "queen", "king"]},
                    "head_wall": {"type": "integer", "nullable": True},
                    "side_wall": {"type": "integer", "nullable": True},
                    "boxes": {"type": "array", "items": {"type": "integer"}},
                    "note": {"type": "string"},
                },
                "required": ["size", "head_wall", "side_wall", "boxes", "note"],
            },
        },
    },
    "required": ["beds", "boxes", "missing", "windows"],
}

INSTRUCTIONS = """You are checking furniture found automatically in a 3D scan of one room, made from a phone video.

You get:
- A top-down floor plan. Blue lines are walls, labelled W0, W1, ... with their lengths. Yellow rectangles are the furniture boxes the scan found, labelled with a type and a number.
- Overview photos spread through the whole video, with every wall (blue, W#) and every box (yellow, #number) drawn in. Use them to understand the room and to find any box whose own photos are missing or poor.
- For each box, one to three photos from the video (and photos for each window and door the scan found). In each photo that box is drawn as a yellow 3D outline labelled "#<number> <type>", and the walls' floor lines are drawn in blue with their wall numbers (W0, W1, ...) written on them.

The boxes can be wrong in these ways: a box covers the wrong object or part of an object; two boxes cover the same object; a box is not furniture at all (a window, a curtain, a pile of clothes, empty floor); the type is wrong (for example a headboard called a nightstand).

For EVERY box number, answer:
- verdict: "keep" if it is a real piece of furniture not already covered by another box; "duplicate" only if another box covers the SAME physical object. Two objects of the same type standing next to each other (two beds side by side, two matching nightstands) are separate items: keep both. "duplicate" if another box covers the same object (give that box in same_as; keep the box that fits the object better); "part_of_another" if it is part of another item, such as a headboard belonging to a bed (give the bed's box in same_as, and set type "headboard"; the headboard is kept as its own item); "not_furniture" otherwise.
- type: what the object inside the yellow outline really is.
- against_walls: the wall number(s) the object's back stands flat against, read from the blue labels in the photos and the floor plan. One wall, or two if it sits in a corner (touching both walls); always name both walls for a corner. For a bed, list the wall its head end touches first. Empty if it stands free in the room. Only name a wall you can actually see it touching.
- back_wall: the ONE wall the object's back is against: for a sofa or chair, the wall behind its backrest; for a desk, dresser, TV stand or wardrobe, the wall behind it (opposite the side you use it from); for a bed, the wall its head end touches. It must be one of against_walls. For an object in a corner, the other wall only touches its end. null if it stands free. Decide this from the object itself (where its backrest or back panel is, and which blue floor line runs right along that back), NOT from the yellow outline, whose shape and direction may be wrong, and not from where a W# label happens to be printed (labels sit at the middle of each wall).
- faces_wall_with: which side of the object touches its back_wall: "long side" (a desk, dresser or TV stand along a wall) or "short side" (a bed whose headboard end is against the wall).
- faces: for an object that stands free (back_wall null), what its front faces: kind "item" with the number of the box it is used with (a chair at a desk faces the desk), kind "wall" with a wall number, or kind "none" with id null if you can't tell.
- bed_size: for a bed, its mattress size as best you can tell: "twin", "full", "queen" or "king"; otherwise "not a bed".
- item_count: how many separate pieces of furniture this ONE box covers. Usually 1. If one box spans two or more separate items standing side by side (for example two beds next to each other, or two dressers in a row), give how many.
- bed_sizes: only when item_count is 2 or more and the items are beds: one mattress size per bed, starting with the bed nearest the corner (nearest the second wall you named, if any). Otherwise an empty list.
- spans_whole_wall: true only if the object runs along (nearly) the entire length of that wall, like a row of shelves filling the wall; otherwise false.
- confidence: how sure you are about this box overall.
- reason: one short sentence.

Some photos show a window the scan found, drawn as a yellow outline labelled "#win<number> window". For each, answer under "windows" with its id (like "win1") and what is actually inside that outline: "window" (glass, blinds or curtains over a window), "door" (a door, open or closed, including closet doors), or "neither" (plain wall, a mirror, a picture, furniture).

Some photos show a door the scan found, drawn as a yellow outline labelled "#door<number> door". For each, answer under "doors" with its id (like "door1") and what is actually there: "door" (a door, open or closed), "closet" (a closet door), "opening" (a doorway with no door into another space), "window", or "neither". Say "neither" only when the photos clearly show plain wall, furniture or a mirror there; when unsure, say "door".

Separately, under "beds", list EVERY bed in the room, one entry per real bed (count pillow groups, mattresses and frames: two beds pushed together are still two beds). For each: its mattress size; head_wall, the wall its head end (headboard or pillows) touches; side_wall, a wall its long side touches, if any (a bed in a corner); boxes, the numbers of all yellow boxes that cover any part of it (even if you called them duplicates); and a short note.

A long, low shelf or cabinet standing directly behind the head of one or more beds is a headboard: give it type "headboard", even if it has shelves.

Also list under "missing" any large furniture clearly visible in the photos that has no box at all, with the wall it stands against if you can tell.

A wall may be a mirror or glass: furniture seen IN a mirror is a reflection, so a box around a reflection is "not_furniture".
For a bed, the head end is where the headboard (or the pillows) is. If a headboard or a headboard-and-shelf unit stands against a wall, the beds in front of it have their head end on that wall.
Judge from the photos, not from the box sizes, which may be wrong. Answer only with the JSON."""


def read_key() -> str:
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key and (HERE / "gemini_key.txt").is_file():
        key = (HERE / "gemini_key.txt").read_text().strip()
    if not key:
        raise SystemExit("No Gemini key found. Put it in gemini_key.txt next to this script, "
                         "or run: export GEMINI_API_KEY=your_key")
    return key


def read_ply_points(path: Path) -> np.ndarray:
    data = path.read_bytes()
    i = data.index(b"end_header\n") + len(b"end_header\n")
    dt = np.dtype([("x", "<f4"), ("y", "<f4"), ("z", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1")])
    p = np.frombuffer(data[i:], dt)
    return np.c_[p["x"], p["y"], p["z"]].astype(np.float64)


def image_part(path: Path) -> dict:
    mime = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    return {"inline_data": {"mime_type": mime, "data": base64.b64encode(path.read_bytes()).decode()}}


def vertex_token() -> str:
    """Google Cloud sign-in token (roomfit: google.auth instead of the gcloud tool).
    If GOOGLE_SERVICE_ACCOUNT_JSON holds a service account key (for example from the
    Modal secret roomfit-vertex), signs in as that account. Otherwise uses Application
    Default Credentials (on a laptop: `gcloud auth application-default login` once)."""
    try:
        import google.auth
        import google.auth.transport.requests
        from google.oauth2 import service_account
    except ImportError:
        raise SystemExit("google-auth isn't installed. Run `pip install google-auth requests`, "
                         "or use an AI Studio key instead (leave out --vertex).")
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
    sa_json = os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON", "").strip()
    try:
        if sa_json:
            creds = service_account.Credentials.from_service_account_info(json.loads(sa_json), scopes=scopes)
        else:
            creds, _ = google.auth.default(scopes=scopes)
        creds.refresh(google.auth.transport.requests.Request())
    except Exception as e:
        raise SystemExit(f"Couldn't sign in to Google Cloud ({type(e).__name__}: {e}). Set "
                         "GOOGLE_SERVICE_ACCOUNT_JSON to a service account key, or run "
                         "`gcloud auth application-default login` first.")
    return creds.token


def ask_gemini(parts: list, model: str, key: str, vertex_project: str | None = None,
               vertex_location: str = "global") -> dict:
    body = {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {"responseMimeType": "application/json", "responseSchema": SCHEMA, "temperature": 0.2},
    }
    if vertex_project:  # Google Cloud (Vertex AI), billed to that project's credit
        host = "aiplatform.googleapis.com" if vertex_location == "global" else f"{vertex_location}-aiplatform.googleapis.com"
        url = (f"https://{host}/v1/projects/{vertex_project}/locations/{vertex_location}"
               f"/publishers/google/models/{model}:generateContent")
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    else:  # AI Studio key (free tier)
        url = f"{API}/models/{model}:generateContent"
        headers = {"Content-Type": "application/json", "x-goog-api-key": key}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            out = json.loads(r.read())
    except urllib.error.HTTPError as e:
        msg = e.read().decode(errors="replace")[:1500]
        if e.code == 404 and vertex_project:
            msg += ("\n\nThat model or project wasn't found on Google Cloud. Check the project ID, that the "
                    "Vertex AI API is turned on, and try --model gemini-2.5-flash or --vertex-location us-central1.")
        elif e.code == 404:
            names = list_models(key)
            msg += "\n\nThat model name wasn't found. Models your key can use:\n  " + "\n  ".join(names)
            msg += "\nRe-run with --model <one of these>."
        raise SystemExit(f"Gemini returned an error ({e.code}):\n{msg}")
    try:
        text = "".join(p.get("text", "") for p in out["candidates"][0]["content"]["parts"])
        ans = json.loads(text)
    except Exception:
        raise SystemExit("Gemini's answer couldn't be read:\n" + json.dumps(out)[:2000])
    ans["_usage"] = out.get("usageMetadata", {})
    ans["_model"] = out.get("modelVersion", model)
    return ans


def list_models(key: str) -> list:
    try:
        req = urllib.request.Request(f"{API}/models?pageSize=200", headers={"x-goog-api-key": key})
        with urllib.request.urlopen(req, timeout=60) as r:
            ms = json.loads(r.read()).get("models", [])
        return [m["name"].split("/")[-1] for m in ms if "generateContent" in m.get("supportedGenerationMethods", [])]
    except Exception:
        return ["(couldn't list models)"]


BED_SIZES = {"twin": (1.91, 0.99), "full": (1.91, 1.37), "queen": (2.03, 1.52), "king": (2.03, 1.93)}


def _overlap(a: dict, b: dict) -> float:
    pa, pb = rt.box_polygon(a), rt.box_polygon(b)
    return rt.polygon_area(rt.clip_convex(pa, pb))


def _slide_clear(box: dict, others: list, walls: list, wall_id) -> float:
    """If box overlaps items already placed on the same wall, slide it along the
    wall to the nearest free spot that still fits on the wall. Returns how far
    it moved (0 if it didn't)."""
    wl = next(w for w in walls if w["id"] == wall_id)
    a0 = np.array(wl["a"][:2], dtype=float)
    d = np.subtract(wl["b"][:2], wl["a"][:2]).astype(float)
    Lw = float(np.linalg.norm(d)) or 1.0
    d /= Lw
    half = box["size"][0] / 2  # snap_to_walls puts the along-wall size first
    c = np.array(box["center"][:2], dtype=float)
    t0 = float(np.dot(c - a0, d))
    ivs = []
    for o in others:
        if _overlap(box, o) <= 0.01:
            continue
        to = float(np.dot(np.array(o["center"][:2]) - a0, d))
        ho = max(abs(np.dot(np.array(p) - np.array(o["center"][:2]), d)) for p in rt.box_polygon(o))
        ivs.append((to - ho, to + ho))
    if not ivs:
        return 0.0
    lo, hi = min(i[0] for i in ivs), max(i[1] for i in ivs)
    options = [t for t in (hi + half + 0.01, lo - half - 0.01) if half <= t <= Lw - half]
    if not options:
        return 0.0
    t = min(options, key=lambda x: abs(x - t0))
    box["center"][0], box["center"][1] = (c + d * (t - t0)).tolist()
    return abs(t - t0)


def _wall_frame(walls: list, wid):
    wl = next(w for w in walls if w["id"] == wid)
    a = np.array(wl["a"][:2], dtype=float)
    d = np.subtract(wl["b"][:2], wl["a"][:2]).astype(float)
    L = float(np.linalg.norm(d)) or 1.0
    return a, d / L, L


def _in_front_of(bed: dict, hb: dict, walls: list, wid, max_dist: float = 2.0) -> bool:
    """True if the bed stands in front of the headboard: along the headboard's
    wall their spans overlap by at least half the bed's span, and the bed is
    within max_dist meters of that wall."""
    a, d, _ = _wall_frame(walls, wid)
    n = np.array([-d[1], d[0]])

    def spans(b):
        P = np.array(rt.box_polygon(b)) - a
        return (P @ d).min(), (P @ d).max(), np.abs(P @ n).min()
    b0, b1, bdist = spans(bed)
    h0, h1, _ = spans(hb)
    ov = min(b1, h1) - max(b0, h0)
    return ov >= 0.5 * (b1 - b0) and bdist <= max_dist


def _split_box(b: dict, a: dict, walls: list, next_id: int) -> list:
    """One box that covers several items side by side -> one box per item.
    Split along the first wall Gemini named (or the box's long side), using the
    scan's measured total width; beds share it in proportion to their mattress
    widths. The first piece goes nearest the second named wall (the corner)."""
    count = max(2, int(a.get("item_count") or 2))
    sizes = [x for x in a.get("bed_sizes", []) if x in BED_SIZES][:count]
    ws = [w for w in a.get("against_walls", []) if w in {wl["id"] for wl in walls}]
    c, s_ = math.cos(b["angle"]), math.sin(b["angle"])
    ax = [np.array([c, s_]), np.array([-s_, c])]
    if ws:
        _, d, _ = _wall_frame(walls, ws[0])
        k = 0 if abs(ax[0] @ d) >= abs(ax[1] @ d) else 1
    else:
        k = 0 if b["size"][0] >= b["size"][1] else 1
    u, total = ax[k], b["size"][k]
    if len(ws) > 1:  # start at the end nearest the corner wall
        a2, d2, _ = _wall_frame(walls, ws[1])
        n2 = np.array([-d2[1], d2[0]])
        ctr = np.array(b["center"][:2])
        if abs((ctr + u - a2) @ n2) < abs((ctr - u - a2) @ n2):
            u = -u
    weights = [BED_SIZES[x][1] for x in sizes] if len(sizes) == count else [1.0] * count
    parts, start = [], -total / 2
    for i, wgt in enumerate(weights):
        width = total * wgt / sum(weights)
        nb = json.loads(json.dumps(b))
        nb["center"][0], nb["center"][1] = (np.array(b["center"][:2]) + u * (start + width / 2)).tolist()
        nb["size"][k] = width
        nb["id"] = b["id"] if i == 0 else next_id + i - 1
        va = dict(a, item_count=1, against_walls=ws if i == 0 else ws[:1],
                  next_to=None if i == 0 else parts[-1][0]["id"])
        if sizes:
            va["bed_size"] = sizes[i] if i < len(sizes) else sizes[-1]
        parts.append((nb, va))
        start += width
    return parts


def _is_id(x) -> bool:
    return isinstance(x, int) and not isinstance(x, bool)


def valid_faces(f, bid: int, box_ids: set, wall_ids: set, moved_to: dict | None = None) -> dict:
    """Gemini's "faces" answer for box bid, checked (roomfit, Nov 27): an item must be
    another kept box (a box dropped as a copy of another points at that one instead),
    a wall one of the walls. Anything else, or no answer, is {"kind": "none", "id": None}."""
    kind, i = (f.get("kind"), f.get("id")) if isinstance(f, dict) else (None, None)
    if kind == "item" and _is_id(i):
        i = (moved_to or {}).get(i, i)
        if i in box_ids and i != bid:
            return {"kind": "item", "id": i}
    elif kind == "wall" and _is_id(i) and i in wall_ids:
        return {"kind": "wall", "id": i}
    return {"kind": "none", "id": None}


def apply_answer(boxes: list, walls: list, ans: dict, has_photo: dict | None = None) -> tuple[list, list]:
    """Turn Gemini's answer into box changes. Returns (new boxes, change notes).
    has_photo: box id -> whether Gemini got a close-up photo of it."""
    byid = {b["id"]: json.loads(json.dumps(b)) for b in boxes}
    wall_ids = {w["id"] for w in walls}
    notes, drop = [], set()
    verdicts = {a["id"]: a for a in ans.get("boxes", []) if a.get("id") in byid}
    for bid in byid:
        if bid not in verdicts:
            notes.append(f"#{bid} {byid[bid]['label']}: Gemini said nothing about it, left as is")

    # 1. junk, duplicates and parts
    for bid, a in verdicts.items():
        b = byid[bid]
        v = a["verdict"]
        if v == "not_furniture":
            drop.add(bid)
            notes.append(f"#{bid} {b['label']}: removed, not furniture ({a.get('reason', '')})")
        elif v == "part_of_another" and a["type"] == "headboard":
            notes.append(f"#{bid} {b['label']}: kept as the headboard of #{a.get('same_as')}")
            ov = verdicts.get(a.get("same_as"))
            if ov is not None and not ov.get("against_walls") and a.get("against_walls"):
                ov["against_walls"] = a["against_walls"][:1]
                ov["faces_wall_with"] = "short side"
            a["faces_wall_with"] = "long side"
        elif (v == "duplicate" and has_photo is not None and a.get("same_as") in byid
              and not has_photo.get(bid, True) and not has_photo.get(a["same_as"], True)
              and _overlap(b, byid[a["same_as"]]) < 0.5 * min(rt.polygon_area(rt.box_polygon(b)),
                                                             rt.polygon_area(rt.box_polygon(byid[a["same_as"]])))):
            # Gemini never saw either box up close and they barely overlap: too weak to delete an item
            notes.append(f"#{bid} {b['label']}: Gemini said duplicate of #{a['same_as']} without a photo of "
                         "either; kept")
            a["verdict"] = "keep"
        elif v in ("duplicate", "part_of_another") and a.get("same_as") in byid and a.get("same_as") != bid:
            drop.add(bid)
            other = byid[a["same_as"]]
            notes.append(f"#{bid} {b['label']}: removed, {v.replace('_', ' ')} #{a['same_as']} ({a.get('reason', '')})")
            # a headboard tells us which wall the bed's head is against
            if a["type"] == "headboard" and a.get("against_walls"):
                ov = verdicts.get(a["same_as"])
                if ov is not None and not ov.get("against_walls"):
                    ov["against_walls"] = a["against_walls"]
                    ov["faces_wall_with"] = "short side"
                    notes.append(f"#{a['same_as']} {other['label']}: head end goes against "
                                 f"W{a['against_walls'][0]} (from its headboard #{bid})")
        elif v in ("duplicate", "part_of_another"):
            notes.append(f"#{bid} {b['label']}: Gemini said {v} but named no valid other box; kept")

    # 2. names
    for bid, a in verdicts.items():
        if bid in drop:
            continue
        b = byid[bid]
        t = a["type"]
        if t != b["label"] and t != "other furniture":
            notes.append(f"#{bid}: renamed {b['label']} -> {t}")
            b["label"] = t
        b.setdefault("rules", []).append(f"Gemini: {a['verdict']}, {a['confidence']} confidence")

    # 2a. Gemini's own list of beds: the count and head wall come from there, not from the boxes
    beds = [b_ for b_ in ans.get("beds", []) if b_.get("size") in BED_SIZES]
    if beds:
        users = {}  # bed box id -> Gemini beds it covers
        for g in beds:
            cands = [x for x in g.get("boxes", []) if x in byid and byid[x]["label"] in ("bed", "other furniture")
                     or (x in verdicts and verdicts[x].get("type") == "bed")]
            if not cands:
                notes.append(f"Gemini lists a {g['size']} bed with no box ({g.get('note', '')}); not placed")
                continue
            kept_c = [x for x in cands if x not in drop]
            host = kept_c[0] if kept_c else cands[0]
            if host in drop:  # its only box was called a duplicate: bring it back
                drop.discard(host)
                verdicts[host]["verdict"] = "keep"
                byid[host]["label"] = "bed"
                notes.append(f"#{host} bed: brought back, Gemini's bed list has a {g['size']} bed there")
            users.setdefault(host, []).append(g)
        # several beds sharing one box -> hand the extra ones to dropped bed boxes they also cover
        for host, gs in list(users.items()):
            while len(gs) > 1:
                g = gs[-1]
                spare = [x for x in g.get("boxes", []) if x in drop and x in byid and x not in users]
                if not spare:
                    break
                gs.pop()
                drop.discard(spare[0])
                verdicts[spare[0]]["verdict"] = "keep"
                byid[spare[0]]["label"] = "bed"
                users[spare[0]] = [g]
                notes.append(f"#{spare[0]} bed: brought back as its own {g['size']} bed (Gemini lists "
                             f"{len(gs) + 1} beds where it had kept one box)")
        for host, gs in users.items():
            a = verdicts[host]
            ws = [g["head_wall"] for g in gs if g.get("head_wall") in wall_ids][:1]
            side = [g["side_wall"] for g in gs if g.get("side_wall") in wall_ids and g.get("side_wall") not in ws][:1]
            if ws:
                a["against_walls"], a["faces_wall_with"] = ws + side, "short side"
            a["bed_size"] = gs[0]["size"]
            if len(gs) > 1:
                a["item_count"], a["bed_sizes"] = len(gs), [g["size"] for g in gs]
            notes.append(f"#{host} bed: Gemini's bed list says {', '.join(g['size'] for g in gs)}, head on "
                         f"{'W' + str(ws[0]) if ws else 'no wall'}")

    # 2b. a bed standing in front of a headboard has its head end on the headboard's wall
    hbs = [(bid, verdicts[bid]["against_walls"][0]) for bid in verdicts
           if bid not in drop and byid[bid]["label"] == "headboard" and verdicts[bid].get("against_walls")
           and verdicts[bid]["against_walls"][0] in wall_ids]
    for bid, a in verdicts.items():
        if bid in drop or byid[bid]["label"] != "bed":
            continue
        for hid, hw in hbs:
            if _in_front_of(byid[bid], byid[hid], walls, hw):
                old = [w for w in a.get("against_walls", []) if w in wall_ids]
                new = [hw] + [w for w in old if w != hw][:1]
                if old[:1] != [hw] or a.get("faces_wall_with") != "short side":
                    notes.append(f"#{bid} bed: head end goes on W{hw}, where headboard #{hid} is "
                                 f"(Gemini said {', '.join('W' + str(w) for w in old) or 'no wall'})")
                a["against_walls"], a["faces_wall_with"] = new, "short side"
                break

    # 2c. one box covering several items side by side -> one box each
    next_id = max(byid) + 1
    for bid in list(verdicts):
        a = verdicts[bid]
        if bid in drop or int(a.get("item_count") or 1) < 2:
            continue
        parts = _split_box(byid[bid], a, walls, next_id)
        next_id += len(parts) - 1
        for nb, va in parts:
            byid[nb["id"]], verdicts[nb["id"]] = nb, va
        notes.append(f"#{bid} {byid[bid]['label']}: split into {len(parts)} items side by side "
                     f"(#{', #'.join(str(nb['id']) for nb, _ in parts)})"
                     + (f": {', '.join(va['bed_size'] for _, va in parts)}" if a.get("bed_sizes") else ""))

    # 3. beds: standard mattress size for the type Gemini named (shown as approximate)
    for bid, a in verdicts.items():
        if bid in drop or byid[bid]["label"] != "bed" or a.get("bed_size") not in BED_SIZES:
            continue
        L_, W_ = BED_SIZES[a["bed_size"]]
        byid[bid]["size"][0], byid[bid]["size"][1] = L_, W_
        byid[bid]["size_source"] = f"standard {a['bed_size']} mattress"
        notes.append(f"#{bid} bed: sized as a standard {a['bed_size']} ({L_:.2f} x {W_:.2f} m)")

    # 4. slide against the named walls: headboards first, then corner items, then the rest
    def walls_of(bid):
        a = verdicts[bid]
        if a.get("confidence") == "low" or a.get("faces_wall_with") == "not against a wall":
            return []
        ws = [w for w in a.get("against_walls", []) if w in wall_ids]
        bw = a.get("back_wall")
        if bw in ws:  # (Nov 26) the wall behind the object decides which way it faces
            ws = [bw] + [w for w in ws if w != bw]
        return ws

    todo = [bid for bid in verdicts if bid not in drop and walls_of(bid)]
    # headboards first, beds last (so a bed can stand in front of whatever is on its head wall)
    todo.sort(key=lambda bid: (byid[bid]["label"] != "headboard", byid[bid]["label"] == "bed",
                               -len(walls_of(bid))))
    placed = []  # (bid, first wall id)
    headboards = {}  # wall id -> headboard box
    for bid in todo:
        a, ws = verdicts[bid], walls_of(bid)
        side = {"long side": True, "short side": False}.get(a.get("faces_wall_with"))
        whole = bool(a.get("spans_whole_wall"))
        nb, n = rt.snap_to_walls(byid[bid], walls, ws, long_side_to_wall=side, whole_wall=whole)
        hb = headboards.get(ws[0])
        if hb is None and nb["label"] == "bed":
            # a low shelf or cabinet already placed on the bed's head wall acts as its headboard
            hb = next((byid[o] for o, w in placed if w == ws[0] and byid[o]["label"] != "bed"
                       and _overlap(nb, byid[o]) > 0.01 and _in_front_of(nb, byid[o], walls, ws[0])), None)
        if hb is not None and nb["label"] != "headboard" and _overlap(nb, hb) > 0.01:
            # stands in front of the headboard, not inside it
            nb, n = rt.snap_to_walls(byid[bid], walls, ws, long_side_to_wall=side, whole_wall=whole,
                                     gap=hb["size"][1] + 0.01)
            n = [x + f" (in front of headboard #{hb['id']})" for x in n]
        sib = a.get("next_to")
        if sib is not None and sib in byid and len(ws) == 1:
            # a piece split off a shared box: stand it right beside the piece before it
            wa, wd, wL = _wall_frame(walls, ws[0])
            sb = byid[sib]
            t_s = float(np.dot(np.array(sb["center"][:2]) - wa, wd))
            t_n = float(np.dot(np.array(nb["center"][:2]) - wa, wd))
            sgn = 1.0 if t_n >= t_s else -1.0
            t = t_s + sgn * (sb["size"][0] / 2 + nb["size"][0] / 2 + 0.05)
            if nb["size"][0] / 2 <= t <= wL - nb["size"][0] / 2:
                nb["center"][0], nb["center"][1] = (np.array(nb["center"][:2]) + wd * (t - t_n)).tolist()
                n.append(f"placed beside #{sib}")
        elif nb["label"] != "headboard" and len(ws) == 1:
            moved = _slide_clear(nb, [byid[o] for o, w in placed if w == ws[0] and byid[o]["label"] != "headboard"],
                                 walls, ws[0])
            if moved:
                n.append(f"slid {moved * 100:.0f} cm along W{ws[0]} to make room")
        nb.setdefault("rules", []).extend(n)
        byid[bid] = nb
        placed.append((bid, ws[0]))
        if nb["label"] == "headboard":
            headboards[ws[0]] = nb
        notes += [f"#{bid} {nb['label']}: {x}" for x in n]

    kept = [b for bid, b in byid.items() if bid not in drop]
    sure = {bid for bid, a in verdicts.items() if a["verdict"] == "keep" and a.get("confidence") in ("high", "medium")}
    after = rt.apply_layout_rules(kept, walls=walls, protect=sure)
    for b in kept:
        if b["id"] not in {x["id"] for x in after}:
            notes.append(f"#{b['id']} {b['label']}: removed by the overlap rule after moving")
    # roomfit (Nov 27): keep the orientation the code used (back wall = first wall it was snapped to)
    kept_ids = {b["id"] for b in after}
    moved_to = {bid: verdicts[bid].get("same_as") for bid in drop if verdicts.get(bid, {}).get("same_as") in byid}
    for b in after:
        a = verdicts.get(b["id"])
        if a is None:
            continue
        ws = walls_of(b["id"])
        fw = a.get("faces_wall_with")
        fw = fw if fw in ("long side", "short side", "not against a wall") else None
        b["orientation"] = {
            "back_wall": ws[0] if ws else None,
            "faces_wall_with": fw if ws or fw is None else "not against a wall",
            "faces": valid_faces(a.get("faces"), b["id"], kept_ids, wall_ids, moved_to),
            "source": "gemini",
        }
    for m in ans.get("missing", []):
        notes.append(f"MISSING (Gemini): {m['type']} against {', '.join('W' + str(w) for w in m['against_walls']) or 'no wall'}"
                     f" - {m.get('note', '')}")
    return after, notes


def door_pictures(rd: Path, L: dict, scale: float = 1.0, per_door: int = 2) -> list:
    """roomfit (Nov 27): photos of each door for Gemini, made from the frames the scan saved
    (review/frames, review/cameras.json) the way the scan draws its window photos: the door
    as a yellow outline labelled "#door<N> door", the walls in blue. Writes review/door<N>_a.jpg,
    ... and returns [{id, frames, pictures}]; [] when the frames weren't saved."""
    import cv2

    cam_path = rd / "review" / "cameras.json"
    if not L.get("doors") or not cam_path.is_file():
        return []
    cams = json.loads(cam_path.read_text())
    w, h = cams["size_wh"]
    K = np.array(cams["K"], dtype=float)
    poses = np.array(cams["poses_room"], dtype=float)
    poses[:, :3, 3] *= scale  # cameras are at MapAnything's size, results.json at scale.factor times that
    out = []
    for d in L["doors"]:
        b = {**rt.opening_box(d, L["walls"]), "id": f"door{d['id']}", "label": "door"}
        views = rt.best_views(b, poses, K, (w, h), n=per_door)  # flat on its wall: no hidden-view check
        names = []
        for k, f in enumerate(views):
            img = cv2.imread(str(rd / "review" / "frames" / f"f_{f:03d}.jpg"))
            if img is None:
                continue
            pic = rt.draw_review_image(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), b, L["walls"], poses[f],
                                       K[f] * (img.shape[1] / w))
            name = f"review/{b['id']}_{chr(97 + k)}.jpg"
            cv2.imwrite(str(rd / name), cv2.cvtColor(pic, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 85])
            names.append(name)
        out.append({"id": b["id"], "label": "door", "frames": views, "pictures": names})
    return out


def apply_openings(L: dict, ans: dict) -> tuple[list, list, list]:
    """Gemini's window and door answers -> (windows, doors, change notes).
    A window it calls "door" becomes a door, "neither" is dropped. A door (roomfit, Nov 27):
    "door" or "closet" is kept, "opening" is kept with "open": true (a doorway with no door
    leaf), "window" becomes a window (the scan's box; default sill and height if it has none),
    "neither" is dropped. A door with no answer (or an answer saved before doors were asked
    about) is kept as it is."""
    notes = []
    verdict = {w["id"]: w.get("actually", "window") for w in ans.get("windows", [])}
    windows = [w for w in L["windows"] if verdict.get(f"win{w['id']}", "window") == "window"]
    dverdict = {a.get("id"): a.get("actually") for a in ans.get("doors") or []}
    next_win = max([w["id"] for w in L["windows"]], default=-1) + 1
    doors = []
    for d in L["doors"]:
        v = dverdict.get(f"door{d['id']}", "door")
        if v == "neither":
            notes.append(f"Door {d['id']}: removed, Gemini sees no door there")
        elif v == "window":
            win = {**d, "id": next_win}
            win.setdefault("height", 1.2)
            if len(win["center"]) < 3:
                win["center"] = list(win["center"][:2]) + [0.9 + win["height"] / 2]
            windows.append(win)
            notes.append(f"Door {d['id']}: is really a window, now window {next_win}")
            next_win += 1
        elif v == "opening":
            doors.append({**d, "open": True})
            notes.append(f"Door {d['id']}: an opening with no door, marked open")
        else:
            doors.append(d)
    next_id = max([d["id"] for d in L["doors"]], default=-1) + 1
    for w in L["windows"]:
        if verdict.get(f"win{w['id']}") == "door":
            doors.append({**w, "id": next_id})
            notes.append(f"Window {w['id']}: is really a door, now door {next_id}")
            next_id += 1
    for w in ans.get("windows", []):
        notes.append(f"Window {w['id']}: Gemini says {w.get('actually')} ({w.get('reason', '')})")
    for a in ans.get("doors") or []:
        notes.append(f"Door {a.get('id')}: Gemini says {a.get('actually')} ({a.get('reason', '')})")
    return windows, doors, notes


def review(run_dir, vertex_project: str, model: str | None = None, vertex_location: str = "global"):
    """Callable form of `python gemini_review.py <run_dir> --vertex <project>` (roomfit scan job).
    Raises SystemExit on any failure, exactly as the command line does."""
    argv = [str(run_dir), "--vertex", vertex_project, "--vertex-location", vertex_location]
    if model:
        argv += ["--model", model]
    return main(argv)


def main(argv: list | None = None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("run_dir")
    ap.add_argument("--model", default=None,
                    help="default gemini-flash-latest (AI Studio) or gemini-3.8-flash (Google Cloud)")
    ap.add_argument("--vertex", metavar="PROJECT_ID",
                    help="use Google Cloud (Vertex AI) in this project instead of an AI Studio key; needs "
                         "GOOGLE_SERVICE_ACCOUNT_JSON or `gcloud auth application-default login`")
    ap.add_argument("--vertex-location", default="global")
    ap.add_argument("--fake", help="saved answer JSON to use instead of calling Gemini")
    args = ap.parse_args(argv)
    if args.model is None:
        args.model = "gemini-3.8-flash" if args.vertex else "gemini-flash-latest"

    rd = Path(args.run_dir)
    info = json.loads((rd / "results.json").read_text())
    L = info["layout"]
    walls = L["walls"]
    boxes = L.get("furniture_variants", {}).get(RULES_VARIANT) or L["boxes"]
    index_path = rd / "review" / "index.json"
    if not index_path.is_file():
        raise SystemExit(f"No review pictures in {rd}/review. Re-run the scan with the updated roomtest.py.")
    index = {e["id"]: e for e in json.loads(index_path.read_text())["boxes"]}

    pts = read_ply_points(rd / "room_points.ply")
    plan = rd / "review" / "floorplan_for_gemini.png"
    rt.draw_floorplan(pts, {**L, "boxes": boxes}, str(plan), "Floor plan (walls W#, furniture boxes)")

    if args.fake:
        ans = json.loads(Path(args.fake).read_text())
    else:
        parts = [{"text": INSTRUCTIONS}, {"text": "Floor plan:"}, image_part(plan)]
        n_pics = 0
        overview = json.loads(index_path.read_text()).get("overview", [])
        if overview:
            parts.append({"text": f"Overview photos ({len(overview)}), in video order:"})
            for p in overview:
                parts.append(image_part(rd / p))
                n_pics += 1
        for b in boxes:
            e = index.get(b["id"], {"pictures": []})
            sx, sy, sz = b["size"]
            parts.append({"text": f"Box #{b['id']}: found as '{b['label']}', about {max(sx, sy):.2f} x "
                                  f"{min(sx, sy):.2f} m, {sz:.2f} m tall, seen in {b.get('frames', '?')} photos. "
                                  + ("Photos:" if e["pictures"] else
                                     "No close-up photo of it: find #%d in the overview photos." % b["id"])})
            for p in e["pictures"]:
                parts.append(image_part(rd / p))
                n_pics += 1
        wins = json.loads(index_path.read_text()).get("windows", [])
        for e in wins:
            if not e["pictures"]:
                continue
            parts.append({"text": f"Window #{e['id']} (found by the scan):"})
            for p in e["pictures"]:
                parts.append(image_part(rd / p))
                n_pics += 1
        try:
            door_pics = door_pictures(rd, L, float(info.get("scale", {}).get("factor", 1.0)))
        except Exception as e:  # no door photos: doors stay as the scan found them
            print(f"Door photos FAILED ({type(e).__name__}: {e}). Doors are not checked.")
            door_pics = []
        for e in door_pics:
            if not e["pictures"]:
                continue
            parts.append({"text": f"Door #{e['id']} (found by the scan):"})
            for p in e["pictures"]:
                parts.append(image_part(rd / p))
                n_pics += 1
        print(f"Asking Gemini ({args.model}) about {len(boxes)} boxes, {len(wins)} windows and "
              f"{sum(1 for e in door_pics if e['pictures'])} doors with {n_pics} photos...")
        key = vertex_token() if args.vertex else read_key()
        ans = ask_gemini(parts, args.model, key, args.vertex, args.vertex_location)
        u = ans.get("_usage", {})
        print(f"  Answer from {ans.get('_model')}: {u.get('promptTokenCount', '?')} tokens in, "
              f"{u.get('candidatesTokenCount', '?')} out.")
    (rd / "review" / "gemini_answer.json").write_text(json.dumps(ans, indent=2))

    has_photo = {b["id"]: bool(index.get(b["id"], {}).get("pictures")) for b in boxes}
    new_boxes, notes = apply_answer(boxes, walls, ans, has_photo)
    # Nov 26: sofas are re-fit from the heights of their points (seat + backrest),
    # which also says which wall is behind them; then snapped again that way round
    for i, b in enumerate(new_boxes):
        if b.get("label") != "sofa":
            continue
        nb, note = rt.refit_seating(b, pts, walls)
        notes.append(note if nb else f"#{b['id']} sofa: kept as it was ({note})")
        if not nb:
            continue
        bw = rt.back_wall_of(nb, walls)
        ws = rt._snapped_walls(b)
        if bw is not None:
            ws = [bw] + [w for w in ws if w != bw]
            if bw != (rt._snapped_walls(b) or [None])[0]:
                notes.append(f"#{b['id']} sofa: its backrest is on W{bw} (from the point heights), not where Gemini said")
        if ws:
            nb2, n2 = rt.snap_to_walls(nb, walls, ws, long_side_to_wall=True)
            nb2.setdefault("rules", []).append(f"snapped to wall(s) W{', W'.join(map(str, ws))}")
            notes += [f"#{b['id']} sofa: {x}" for x in n2]
            nb = nb2
            if "orientation" in nb:  # roomfit: the wall it was snapped to with its back
                nb["orientation"].update(back_wall=ws[0], faces_wall_with="long side")
        new_boxes[i] = nb
    notes += rt.match_bedside_pairs(new_boxes, walls)  # Nov 26: matching nightstands beside a bed
    windows, doors, op_notes = apply_openings(L, ans)
    notes += op_notes
    L = {**L, "windows": windows, "doors": doors}
    rt.draw_floorplan(pts, {**L, "boxes": new_boxes}, str(rd / "floorplan_gemini.png"),
                      f"{rd.name} (top view, after Gemini check)")
    (rd / "results_gemini.json").write_text(json.dumps({"walls": walls, "doors": doors,
                                                        "windows": windows, "boxes": new_boxes}, indent=2))
    md = ["# Gemini furniture check", "", f"Boxes before: {len(boxes)}, after: {len(new_boxes)}", ""]
    md += ["## What changed", ""] + [f"- {n}" for n in notes] + ["", "## Gemini's answer per box", ""]
    for a in ans.get("boxes", []):
        md.append(f"- #{a['id']}: {a['verdict']}, {a['type']}, walls {a.get('against_walls')}, "
                  f"{a.get('faces_wall_with')}{', whole wall' if a.get('spans_whole_wall') else ''}"
                  f"{', covers ' + str(a['item_count']) + ' items ' + str(a.get('bed_sizes') or '') if (a.get('item_count') or 1) > 1 else ''}, "
                  f"{a['confidence']} - {a.get('reason', '')}")
    (rd / "gemini_changes.md").write_text("\n".join(md) + "\n")
    print("\n".join(notes))
    print(f"\nDone. Open {rd / 'floorplan_gemini.png'} and {rd / 'gemini_changes.md'}.")


if __name__ == "__main__":
    sys.exit(main())
