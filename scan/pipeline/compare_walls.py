"""
Score a run's WALL lengths against your tape measure. Free: no Modal, no Gemini.

    python3 compare_walls.py results/IMG_3401-20261124-145706
    python3 compare_walls.py results/IMG_3401-*            (every run of that video, one line each)
    python3 compare_walls.py results/<run> my_walls.csv    (a different tape file)

Needs only plain Python. Added Nov 25, 2026.

Tape file (known_walls_<video>.csv): one row per wall you measured, with
  wall         the wall's name on the floor plan you measured from (W3, ...)
  measured_in  your tape value in inches
  note         anything; a note containing "mirror" marks a mirror/glass wall
  ref_mid_x, ref_mid_y, ref_axis
               where that wall's middle was on that floor plan (meters) and
               which way it runs (x or y). Wall numbers can change between
               runs, so the script matches each row to the run's wall that
               runs the same way and has the closest middle.
  ref_len_in   that wall's length on that floor plan. If the matched wall in
               another run is more than 20% different from it, the row says
               "shape differs": that run probably split or merged the wall
               (for example a fake jog), so check its floor plan by eye.

Columns printed:
  App in / Tape in / Off by   the run's wall length vs your tape
  Blur        how thick the wall's layer of scan points is, in cm. A real
              wall seen consistently is a thin line (about 5 cm). A thick or
              doubled layer means different parts of the video put that wall
              in different places, so its length can't be trusted.
              "unseen" = the camera saw almost none of it (its place is a guess).
  App flag    "approx" when the run itself marks the wall as approximate
              (blur over 18 cm, or fewer than 300 scan points). Runs from before Nov 25 don't
              have this flag; the Blur column works for every run.
"""

import csv
import glob
import json
import math
import os
import struct
import sys

TARGET = 15.0          # percent
BLUR_LIMIT_CM = 18.0   # same limit the pipeline uses (roomtools.WALL_BLUR_LIMIT)
HERE = os.path.dirname(os.path.abspath(__file__))


def read_known(path):
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            try:
                inches = float(r["measured_in"])
            except (KeyError, ValueError):
                continue
            # a wall the plan split into pieces (e.g. "W3+W4") lists one ref per piece, separated by ";"
            ref = None
            if (r.get("ref_mid_x") or "").strip() and (r.get("ref_axis") or "").strip():
                xs_ = r["ref_mid_x"].split(";"); ys_ = r["ref_mid_y"].split(";"); axs = r["ref_axis"].split(";")
                ref = [(float(x), float(y), a.strip().lower()) for x, y, a in zip(xs_, ys_, axs)]
            ref_len = (sum(float(v) for v in r["ref_len_in"].split(";"))
                       if (r.get("ref_len_in") or "").strip() else None)
            rows.append({"wall": r["wall"].strip(), "tape_in": inches, "note": (r.get("note") or "").strip(),
                         "ref": ref, "ref_len": ref_len})
    return rows


def wall_len(w):
    return math.dist(w["a"][:2], w["b"][:2])


def axis(w):
    dx, dy = abs(w["b"][0] - w["a"][0]), abs(w["b"][1] - w["a"][1])
    return "x" if dx >= dy else "y"


def match(row, walls):
    """The run's wall for this tape row: same direction, closest middle (within 0.8 m).
    For a row made of several pieces, returns a stand-in wall whose length is
    the sum of the pieces (None if any piece is missing)."""
    if row["ref"] is None:
        wid = int(row["wall"].split("+")[0].lstrip("Ww"))
        return next((w for w in walls if w["id"] == wid), None)
    if len(row["ref"]) > 1:
        parts = [match_one(r, walls) for r in row["ref"]]
        if any(p is None for p in parts):
            return None
        total = sum(wall_len(p) for p in parts)
        a = parts[0]["a"]
        return {"id": "+".join(str(p["id"]) for p in parts), "a": a, "b": [a[0] + total, a[1]],
                "parts": parts, **({"approximate": any(p.get("approximate") for p in parts)}
                                    if any("approximate" in p for p in parts) else {})}
    return match_one(row["ref"][0], walls)


def match_one(ref, walls):
    rx, ry, rax = ref
    best, best_d = None, 0.8
    for w in walls:
        if rax in ("x", "y") and axis(w) != rax:  # "d" (slanted) matches any direction
            continue
        mx, my = (w["a"][0] + w["b"][0]) / 2, (w["a"][1] + w["b"][1]) / 2
        d = math.hypot(mx - rx, my - ry)
        if d < best_d:
            best, best_d = w, d
    return best


def shape_differs(row, app_in):
    return row.get("ref_len") is not None and abs(app_in - row["ref_len"]) > 0.20 * row["ref_len"]


def read_ply_xyz(path):
    """x, y, z lists from the run's room_points.ply (binary, as roomtest writes it)."""
    with open(path, "rb") as f:
        n, props = 0, []
        while True:
            line = f.readline().decode("ascii", "replace").strip()
            if line.startswith("element vertex"):
                n = int(line.split()[-1])
            elif line.startswith("property"):
                props.append(line.split()[1])
            elif line == "end_header":
                break
        sizes = {"float": "f", "float32": "f", "uchar": "B", "uint8": "B", "double": "d"}
        fmt = "<" + "".join(sizes[p] for p in props)
        data = f.read(n * struct.calcsize(fmt))
    xs, ys, zs = [], [], []
    for rec in struct.iter_unpack(fmt, data):
        xs.append(rec[0]); ys.append(rec[1]); zs.append(rec[2])
    return xs, ys, zs


def pct(sorted_vals, q):
    if not sorted_vals:
        return float("nan")
    k = (len(sorted_vals) - 1) * q / 100
    lo, hi = math.floor(k), math.ceil(k)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def wall_blur(walls, cloud, search=0.30, z_band=(1.6, 2.4), end_trim=0.20):
    """Blur (cm) of each wall's layer of scan points: the width holding the
    middle 80% of points within 30 cm of the wall line, high up where furniture
    rarely is. Mirrors roomtools._wall_points_offset. None = unseen."""
    xs, ys, zs = cloud
    out = {}
    for w in walls:
        ax_, ay_ = w["a"][0], w["a"][1]
        L = wall_len(w) or 1.0
        dx, dy = (w["b"][0] - ax_) / L, (w["b"][1] - ay_) / L
        trim = min(end_trim, L * 0.25)
        lo_x, hi_x = min(w["a"][0], w["b"][0]) - search, max(w["a"][0], w["b"][0]) + search
        lo_y, hi_y = min(w["a"][1], w["b"][1]) - search, max(w["a"][1], w["b"][1]) + search
        high, full = [], []
        for x, y, z in zip(xs, ys, zs):
            if x < lo_x or x > hi_x or y < lo_y or y > hi_y or z <= 0.3 or z >= z_band[1]:
                continue
            rx, ry = x - ax_, y - ay_
            t = rx * dx + ry * dy
            s = -rx * dy + ry * dx
            if trim < t < L - trim and abs(s) < search:
                full.append(s)
                if z > z_band[0]:
                    high.append(s)
        sel = high if len(high) >= 50 else full
        if len(sel) < 50:
            out[w["id"]] = None
            continue
        sel.sort()
        out[w["id"]] = (pct(sel, 90) - pct(sel, 10)) * 100
    return out


def score(run, known, with_blur=True, quiet=False):
    with open(os.path.join(run, "results.json")) as f:
        walls = json.load(f)["layout"]["walls"]
    blur = {}
    ply = os.path.join(run, "room_points.ply")
    if with_blur and os.path.exists(ply):
        blur = wall_blur(walls, read_ply_xyz(ply))
    lines = []
    for row in known:
        w = match(row, walls)
        if w is None:
            lines.append((row, None, None, None, None))
            continue
        app_in = wall_len(w) / 0.0254
        off = (app_in - row["tape_in"]) / row["tape_in"] * 100
        if "parts" in w:
            bl = [blur.get(p["id"]) for p in w["parts"]] if blur else ["n/a"]
            b = "n/a" if not blur else (None if any(v is None for v in bl) else max(bl))
        else:
            b = blur.get(w["id"], "n/a") if blur else "n/a"
        lines.append((row, w, app_in, off, b))
    if not quiet:
        print(f"\n{os.path.basename(os.path.normpath(run))}   ({len(walls)} walls)")
        print(f"{'Tape wall':<10}{'Run wall':>9}{'App in':>8}{'Tape in':>9}{'Off by':>9}{'Blur':>9}{'App flag':>10}  Note")
        for row, w, app_in, off, b in lines:
            if w is None:
                print(f"{row['wall']:<10}{'none':>9}{'':>8}{row['tape_in']:9.0f}{'':>9}{'':>9}{'':>10}  no matching wall in this run")
                continue
            btxt = "n/a" if b == "n/a" else ("unseen" if b is None else f"{b:.0f} cm")
            flag = "approx" if w.get("approximate") else ("" if "approximate" in w else "-")
            warn = "  <-- over 15%" if abs(off) > TARGET else ""
            if shape_differs(row, app_in):
                warn += "  <-- shape differs from the reference plan, check by eye"
            print(f"{row['wall']:<10}{'W' + str(w['id']):>9}{app_in:8.0f}{row['tape_in']:9.0f}{off:+8.1f}%{btxt:>9}{flag:>10}  {row['note']}{warn}")
    good = [l for l in lines if l[1] is not None]
    errs = sorted(abs(l[3]) for l in good)
    no_mirror = sorted(abs(l[3]) for l in good if "mirror" not in l[0]["note"].lower())
    ratios = sorted(l[0]["tape_in"] / l[2] for l in good if "mirror" not in l[0]["note"].lower())

    def med(v):
        return pct(v, 50) if v else float("nan")
    summary = {
        "median": med(errs), "median_no_mirror": med(no_mirror),
        "within": sum(e <= TARGET for e in errs), "n": len(errs),
        "worst": errs[-1] if errs else float("nan"),
        "uniform_fix": med(ratios), "walls": len(walls),
    }
    if blur and not quiet:
        sharp = [abs(l[3]) for l in good if isinstance(l[4], float) and l[4] <= BLUR_LIMIT_CM]
        blurry = [abs(l[3]) for l in good if not (isinstance(l[4], float) and l[4] <= BLUR_LIMIT_CM)]
        print(f"\nSharp walls (blur up to {BLUR_LIMIT_CM:.0f} cm): typical error {med(sorted(sharp)):.1f}% over {len(sharp)} walls")
        print(f"Blurry or unseen walls:          typical error {med(sorted(blurry)):.1f}% over {len(blurry)} walls")
    n_shape = sum(shape_differs(l[0], l[2]) for l in good)
    summary["shape_differs"] = n_shape + sum(1 for l in lines if l[1] is None)
    if not quiet:
        if summary["shape_differs"]:
            print(f"WARNING: {summary['shape_differs']} wall(s) don't match the reference plan's shape; their scores may be meaningless.")
        print(f"Typical error (median): {summary['median']:.1f}%  (without mirror wall {summary['median_no_mirror']:.1f}%)   "
              f"Worst: {summary['worst']:.1f}%   Within 15%: {summary['within']} of {summary['n']}")
        print(f"For information: shrinking the whole room by x{summary['uniform_fix']:.3f} would best match the tape "
              f"(if most walls need about the same shrink, the overall size is off; if not, it's local).")
    return summary


def main(argv):
    if not argv:
        print(__doc__)
        return
    known_path = None
    runs = []
    for a in argv:
        if a.lower().endswith(".csv"):
            known_path = a
        else:
            runs.extend(sorted(glob.glob(a)) or [a])
    runs = [r for r in runs if os.path.exists(os.path.join(r, "results.json"))]
    if not runs:
        print("No results folder with results.json found.")
        return
    if known_path is None:
        video = os.path.basename(os.path.normpath(runs[0])).split("-")[0]
        for cand in (f"known_walls_{video}.csv", os.path.join(HERE, f"known_walls_{video}.csv"),
                     os.path.join(HERE, "..", "tape", f"known_walls_{video}.csv")):  # roomfit: scan/tape/
            if os.path.exists(cand):
                known_path = cand
                break
    if known_path is None:
        print("No tape file found. Pass one, for example known_walls_IMG_3401.csv")
        return
    known = read_known(known_path)
    if len(runs) == 1:
        score(runs[0], known)
        return
    print(f"{'Run':<34}{'Walls':>6}{'Typical':>9}{'No mirror':>11}{'Worst':>8}{'Within 15%':>12}  Shape check")
    for r in runs:
        s = score(r, known, with_blur=False, quiet=True)
        print(f"{os.path.basename(os.path.normpath(r)):<34}{s['walls']:>6}{s['median']:8.1f}%{s['median_no_mirror']:10.1f}%"
              f"{s['worst']:7.1f}%{s['within']:>7} of {s['n']}"
              f"  {'OK' if not s['shape_differs'] else str(s['shape_differs']) + ' wall(s) differ, check by eye'}")


if __name__ == "__main__":
    main(sys.argv[1:])
