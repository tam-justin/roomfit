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


def main(run):
    run = os.path.normpath(run)
    out = run + "-rewall"
    os.makedirs(out, exist_ok=True)
    res = json.load(open(os.path.join(run, "results.json")))
    pts = read_ply(os.path.join(run, "room_points.ply"))
    old_walls = copy.deepcopy(res["layout"]["walls"])  # the walls Gemini's answer refers to
    walls, notes = rt.fix_wall_chain(copy.deepcopy(res["layout"]["walls"]), pts)
    res["layout"]["walls"] = walls
    res["layout"]["wall_fit_notes"] = notes
    res["rewall_note"] = f"walls re-placed from {os.path.basename(run)} with rewall.py (Nov 26 wall rules: straighten + fake-jog removal)"
    json.dump(res, open(os.path.join(out, "results.json"), "w"), indent=1)
    ply_out = os.path.join(out, "room_points.ply")
    if not os.path.exists(ply_out):
        try:
            os.link(os.path.join(run, "room_points.ply"), ply_out)
        except OSError:
            shutil.copy(os.path.join(run, "room_points.ply"), ply_out)
    layout = dict(res["layout"])
    gem = os.path.join(run, "results_gemini.json")
    if os.path.exists(gem):  # show Gemini's furniture, as on floorplan_gemini.png
        g = json.load(open(gem))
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
