"""
Compare the app's measurements with your tape measure.

1. Open results/<run>/tape_measure.csv in Excel, Numbers or Google Sheets.
2. Type your tape-measure value in the "your_tape_inches" column (or
   "your_tape_cm" if you measured in centimeters) for the rows you measured.
   Leave the other rows empty. Decimals are fine, for example 96.5.
3. Save it as CSV (same name), then run:

       python compare.py results/<run>/tape_measure.csv

Needs only plain Python, no extra installs.

Second way (added Nov 24, 2026), for re-running the same video many times
without typing your tape values again:

       python compare.py results/<run> known_sizes_IMG_1476.csv

The known-sizes file lists each item's type and your tape values once. The
script finds the matching box of that type in the run (checking both the new
outline boxes and SpatialLM's boxes when the run used --furniture both) and
scores it. An item passes when every measured side is within 15 percent; the
plan's furniture test needs at least 4 of 5 items to pass.
"""

import json
import os

import csv
import sys

TARGET = 15.0  # percent; the plan's go/no-go limit is 10 to 15 percent


def main(path: str):
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            cm = (r.get("your_tape_cm") or "").strip()
            inches = (r.get("your_tape_inches") or "").strip()
            try:
                app = float(r["app_cm"])
                if cm:
                    real = float(cm)
                elif inches:
                    real = float(inches) * 2.54
                else:
                    continue
            except ValueError:
                continue
            if real <= 0:
                continue
            rows.append((r["item"], app, real, (app - real) / real * 100))
    if not rows:
        print("No tape-measure values found. Fill in the your_tape_inches (or your_tape_cm) column first.")
        return
    width = max(len(r[0]) for r in rows)
    print(f"{'Item':<{width}}  {'App cm':>8}  {'Tape cm':>8}  {'Off by':>8}")
    for item, app, real, pct in rows:
        flag = "" if abs(pct) <= TARGET else "  <-- over 15%"
        print(f"{item:<{width}}  {app:8.1f}  {real:8.1f}  {pct:+7.1f}%{flag}")
    errs = sorted(abs(r[3]) for r in rows)
    mid = errs[len(errs) // 2] if len(errs) % 2 else (errs[len(errs) // 2 - 1] + errs[len(errs) // 2]) / 2
    within = sum(e <= TARGET for e in errs)
    print()
    print(f"Typical error (median): {mid:.1f}%   Worst: {errs[-1]:.1f}%   Within 15%: {within} of {len(errs)}")
    if mid <= 10:
        print("Result: GO. Typical error is within 10%.")
    elif mid <= TARGET:
        print("Result: GO, but borderline (10 to 15%). Label sizes as approximate in the app.")
    else:
        print("Result: SWITCH. Typical error is over 15%. Try the tips in HOW_TO_RUN.md, then the backup plan.")


SAME_TYPE = {
    "bed": ["bed"],
    "sofa": ["sofa", "combination_sofa"],
    "chair": ["chair", "dining_chair", "bar_chair", "stool"],
    "desk": ["desk", "dressing_table"],
    "table": ["table", "dining_table", "coffee_table", "side_table"],
    "dresser": ["dresser", "cupboard", "shoe_cabinet", "sideboard", "entrance_cabinet", "decorative_cabinet",
                "wine_cabinet", "bathroom_cabinet", "washing_cabinet", "tv_cabinet", "nightstand"],
    "nightstand": ["nightstand", "side_table"],
    "bookshelf": ["bookshelf", "bookcase"],
    "wardrobe": ["wardrobe", "clothes_rack", "cupboard"],
    "tv stand": ["tv stand", "tv_cabinet"],
}


TARGET_INCHES = 2.0  # a fairer bar for thin sides (15% of a 9.5 inch shelf is only 1.4 inches)


def _num(v):
    v = (v or "").strip()
    return float(v) if v else None


def _score(box, known, inches=False):
    """Percent errors for the sides the person measured. Length and depth are
    compared as 'longer side' and 'shorter side', so it doesn't matter which
    way the item faces."""
    sx, sy, sz = (v * 100 / 2.54 for v in box["size"])
    app_long, app_short = max(sx, sy), min(sx, sy)
    tape = [known["length_in"], known["depth_in"]]
    pairs = {}
    if None not in tape:
        pairs["length"] = (app_long, max(tape))
        pairs["depth"] = (app_short, min(tape))
    elif tape[0] is not None:
        pairs["length"] = (app_long, tape[0])
    if known["height_in"] is not None:
        pairs["height"] = (sz, known["height_in"])
    if inches:
        return {side: app - t for side, (app, t) in pairs.items()}
    return {side: (app - t) / t * 100 for side, (app, t) in pairs.items()}


def compare_known(run_dir: str, known_path: str):
    info = json.load(open(os.path.join(run_dir, "results.json")))
    L = info["layout"]
    methods = {}
    method = info.get("furniture_method", "spatiallm")
    if method in ("outlines", "both"):
        methods[f"outline boxes: {L.get('furniture_main_variant', 'per-frame outlines')} (main)"] = L["boxes"]
        for name, boxes in L.get("furniture_variants", {}).items():
            methods[f"outline boxes: {name}"] = boxes
    else:
        methods["SpatialLM boxes"] = L["boxes"]
    if L.get("spatiallm_boxes"):
        methods["SpatialLM boxes"] = L["spatiallm_boxes"]

    known = []
    with open(known_path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            known.append({"name": r["name"], "type": r["type"].strip().lower(),
                          "length_in": _num(r.get("length_in")), "depth_in": _num(r.get("depth_in")),
                          "height_in": _num(r.get("height_in"))})

    for k in known:
        if k["type"] == "ceiling" and k["height_in"]:
            app = info["point_cloud"]["ceiling_height_m"] * 100 / 2.54
            print(f"Ceiling: app {app:.1f} in, tape {k['height_in']:.1f} in, "
                  f"off by {(app - k['height_in']) / k['height_in'] * 100:+.1f}%")
    print()
    for mname, boxes in methods.items():
        print(f"=== {mname} ({len(boxes)} found) ===")
        passed = passed_in = scored = 0
        used = set()
        for k in known:
            if k["type"] == "ceiling":
                continue
            scored += 1
            names = SAME_TYPE.get(k["type"], [k["type"]])
            cands = [b for b in boxes if b["label"].replace("_", " ") in [n.replace("_", " ") for n in names]
                     and id(b) not in used]
            if not cands:
                print(f"  {k['name']}: NOT FOUND (no {k['type']} box)")
                continue
            best = min(cands, key=lambda b: sum(abs(e) for e in _score(b, k).values()) / max(1, len(_score(b, k))))
            used.add(id(best))
            errs = _score(best, k)
            errs_in = _score(best, k, inches=True)
            ok = all(abs(e) <= TARGET for e in errs.values())
            ok_in = all(abs(e) <= TARGET_INCHES for e in errs_in.values())
            passed += ok
            passed_in += ok_in
            detail = ", ".join(f"{side} {e:+.0f}% ({errs_in[side]:+.1f} in)" for side, e in errs.items())
            print(f"  {k['name']}: {best['label']} {best['id']}: {detail}  {'PASS' if ok else 'FAIL'}")
        print(f"  Result: {passed} of {scored} items within 15% on every measured side; "
              f"{passed_in} of {scored} within {TARGET_INCHES:g} inches on every side.")
        print()


if __name__ == "__main__":
    if len(sys.argv) == 3 and os.path.isdir(sys.argv[1]):
        compare_known(sys.argv[1], sys.argv[2])
    elif len(sys.argv) == 2:
        main(sys.argv[1])
    else:
        print(__doc__)
        sys.exit(1)
