"""
Re-place the walls of an EXISTING run with the current wall rules, for free
(no Modal, no Gemini). Added Nov 25, 2026.

    .venv/bin/python rewall.py results/IMG_3401-20261124-160103

Writes a new folder results/<run>-rewall/ with:
  results.json   same as the run, with the walls re-placed and each wall's
                 "blur_cm" and "approximate" flag filled in
  floorplan.png  approximate walls drawn dashed and labelled "about ..."
  room_points.ply  (a link to the original, so compare_walls.py can measure blur)
Then score it:   python3 compare_walls.py results/<run>-rewall
"""

import copy
import json
import os
import shutil
import sys

import numpy as np

import roomtools as rt


def read_ply(path):
    with open(path, "rb") as f:
        n, props = 0, []
        while True:
            line = f.readline().decode("ascii", "replace").strip()
            if line.startswith("element vertex"):
                n = int(line.split()[-1])
            elif line.startswith("property"):
                props.append((line.split()[2], line.split()[1]))
            elif line == "end_header":
                break
        kinds = {"float": "<f4", "float32": "<f4", "uchar": "u1", "uint8": "u1", "double": "<f8"}
        dt = np.dtype([(name, kinds[k]) for name, k in props])
        a = np.frombuffer(f.read(n * dt.itemsize), dtype=dt)
    return np.stack([a["x"], a["y"], a["z"]], 1).astype(np.float64)


def wall_map(old_walls, new_walls, max_angle_deg=15.0, max_dist=0.75, overhang=0.3):
    """Old wall id -> id of the re-placed wall it became (roomfit, Nov 27), or None.
    fix_wall_chain renumbers walls and drops fake jogs, so ids are matched by
    geometry: the nearest new wall that runs the same way (within max_angle_deg),
    lies within max_dist of the old wall's middle and covers it along its length."""
    out = {}
    for ow in old_walls:
        mid = (np.array(ow["a"][:2], float) + np.array(ow["b"][:2], float)) / 2
        od = np.subtract(ow["b"][:2], ow["a"][:2]).astype(float)
        od /= np.linalg.norm(od) or 1.0
        best = None
        for nw in new_walls:
            a = np.array(nw["a"][:2], float)
            d = np.subtract(nw["b"][:2], nw["a"][:2]).astype(float)
            L = float(np.linalg.norm(d)) or 1.0
            d /= L
            if abs(od[0] * d[1] - od[1] * d[0]) > np.sin(np.radians(max_angle_deg)):
                continue
            t = float(np.dot(mid - a, d))
            dist = abs(float(np.dot(mid - a, [-d[1], d[0]])))
            if -overhang <= t <= L + overhang and dist <= max_dist and (best is None or dist < best[0]):
                best = (dist, nw["id"])
        out[ow["id"]] = None if best is None else best[1]
    return out


def remap_orientation(boxes, old_walls, new_walls):
    """Point each box's Gemini orientation (back_wall, faces a wall) at the re-placed walls."""
    m = wall_map(old_walls, new_walls)
    for b in boxes:
        o = b.get("orientation")
        if not o:
            continue
        if o.get("back_wall") is not None:
            o["back_wall"] = m.get(o["back_wall"])
            if o["back_wall"] is None:
                o["faces_wall_with"] = "not against a wall"
        f = o.get("faces") or {}
        if f.get("kind") == "wall":
            nid = m.get(f.get("id"))
            o["faces"] = {"kind": "wall", "id": nid} if nid is not None else {"kind": "none", "id": None}


def nearest_wall(center, walls):
    """Id of the wall closest to a door/window center (as clean_walls assigns them)."""
    c = np.array(center[:2], float)
    best, best_d = None, 1e9
    for w in walls:
        a, b = np.array(w["a"][:2], float), np.array(w["b"][:2], float)
        ab = b - a
        t = np.clip(np.dot(c - a, ab) / max(float(np.dot(ab, ab)), 1e-9), 0, 1)
        d = float(np.linalg.norm(a + t * ab - c))
        if d < best_d:
            best, best_d = w["id"], d
    return best


def main(run):
    run = os.path.normpath(run)
    out = run + "-rewall"
    os.makedirs(out, exist_ok=True)
    res = json.load(open(os.path.join(run, "results.json")))
    pts = read_ply(os.path.join(run, "room_points.ply"))
    old_walls = copy.deepcopy(res["layout"]["walls"])  # the walls Gemini's answer refers to
    gem = os.path.join(run, "results_gemini.json")
    g = json.load(open(gem)) if os.path.exists(gem) else {}
    # (Nov 30) doors/windows of both files follow their walls if they are renumbered
    openings = [res["layout"].get(k, []) for k in ("doors", "windows")] + [g.get(k, []) for k in ("doors", "windows")]
    start = res["layout"]["walls"]
    from_raw = bool(res["layout"].get("walls_before_fix"))
    if from_raw:
        # (Nov 30) the scan already ran the wall cleanup; running it again on its own
        # output is not a no-op (IMG_3408: a 2nd pass merged a pillar and the door
        # wall into one wall), so start again from the walls the scan cleaned
        # (SpatialLM's walls after clean_walls, before fix_wall_chain)
        start = res["layout"]["walls_before_fix"]
        ids = {w["id"] for w in start}
        for group in openings:
            for o in group:
                # the scan job's own assignment when saved; else the nearest wall
                # (Gemini-added doors, runs made before Nov 30)
                pre = o.get("wall_id_before_fix")
                o["wall_id"] = pre if pre in ids else nearest_wall(o["center"], start)
    walls, notes = rt.fix_wall_chain(copy.deepcopy(start), pts, openings=openings)
    if not from_raw and any(k in x for x in res["layout"].get("wall_fit_notes") or []
                            for k in ("straightened", "jog", "renumbered")):
        notes.insert(0, "WARNING: this run has no walls_before_fix, so its already-cleaned walls were "
                        "cleaned again; a 2nd pass can change the room shape (e.g. merge a pillar)")
    res["layout"]["walls"] = walls
    res["layout"]["wall_fit_notes"] = notes
    res["rewall_note"] = (f"walls re-placed from {os.path.basename(run)} with rewall.py (Nov 26 wall rules: straighten + fake-jog removal)"
                          + ("; started from walls_before_fix (cleanup runs once)" if from_raw
                             else "; WARNING: no walls_before_fix, already-cleaned walls cleaned again"
                             if notes and notes[0].startswith("WARNING") else ""))
    json.dump(res, open(os.path.join(out, "results.json"), "w"), indent=1)
    ply_out = os.path.join(out, "room_points.ply")
    if not os.path.exists(ply_out):
        try:
            os.link(os.path.join(run, "room_points.ply"), ply_out)
        except OSError:
            shutil.copy(os.path.join(run, "room_points.ply"), ply_out)
    layout = dict(res["layout"])
    if g:  # show Gemini's furniture, as on floorplan_gemini.png
        layout.update({k: g[k] for k in ("boxes", "doors", "windows") if k in g})
    layout, item_notes = rt.resettle_items(layout, walls)  # Nov 26: furniture/doors follow the walls
    notes = notes + item_notes
    notes += rt.settle_on_floor(layout.get("boxes", []), pts)  # Nov 28: heights from the real floor
    notes += rt.fit_tops(layout.get("boxes", []), pts)  # Nov 28: tops of beds, tables, sofas (refit.py rules 3-4)
    res["point_cloud"].update(rt.point_cloud_measurements(pts))  # Nov 28: ceiling from the real floor
    remap_orientation(layout.get("boxes", []), old_walls, walls)  # roomfit: ids of THIS file's walls
    for k in ("boxes", "doors", "windows"):
        if k in layout:
            res["layout"][k] = layout[k]
    json.dump(res, open(os.path.join(out, "results.json"), "w"), indent=1)
    rt.draw_floorplan(pts, layout, os.path.join(out, "floorplan.png"),
                      f"{os.path.basename(run)} (walls re-placed Nov 26; dashed = approximate)")
    for line in notes:
        print(line)
    print(f"\nWrote {out}/  -> now run:  python3 compare_walls.py {out}")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__)
    else:
        main(sys.argv[1])
