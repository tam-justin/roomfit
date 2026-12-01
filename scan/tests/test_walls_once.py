"""The wall cleanup runs once per scan (Nov 30, IMG_3408 wall loss).

    cd scan && python -m unittest discover -s tests -v

The scan job (roomtest) cleans the walls with fix_wall_chain and saves the walls it started from as
layout.walls_before_fix; rewall then starts again from those instead of cleaning cleaned walls. A
second pass on IMG_3408 once merged the pillar and the door wall into one wall.

Needs the archived run in ~/dev/CS486/roomfit-modal-test/results (copied into a temp folder, never
modified); skipped without it.
"""

import contextlib
import copy
import io
import json
import math
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))

import rewall  # noqa: E402
import roomtools as rt  # noqa: E402

RUN = Path.home() / "dev/CS486/roomfit-modal-test/results/IMG_3408-20261125-220922"
INCH = 0.0254


@unittest.skipUnless((RUN / "results.json").is_file() and (RUN / "room_points.ply").is_file(),
                     "archived IMG_3408 run not available")
class CleanupOnce(unittest.TestCase):
    def test_3408_keeps_pillar_and_door_wall(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td) / RUN.name
            shutil.copytree(RUN, d, ignore=shutil.ignore_patterns("review", "*.png", "frames*"))
            (d / "results_gemini.json").unlink(missing_ok=True)
            res = json.loads((d / "results.json").read_text())
            L = res["layout"]
            pts = rewall.read_ply(str(d / "room_points.ply"))
            # what roomtest now does in the scan job
            L["walls_before_fix"] = copy.deepcopy(L["walls"])
            for o in L["doors"] + L["windows"]:
                o["wall_id_before_fix"] = o.get("wall_id")
            L["walls"], _ = rt.fix_wall_chain(L["walls"], pts, openings=[L["doors"], L["windows"]])
            (d / "results.json").write_text(json.dumps(res))

            with contextlib.redirect_stdout(io.StringIO()):
                rewall.main(str(d))
            out = json.loads((Path(str(d) + "-rewall") / "results.json").read_text())

        self.assertIn("started from walls_before_fix", out["rewall_note"])
        walls = out["layout"]["walls"]
        lengths = [math.dist(w["a"][:2], w["b"][:2]) / INCH for w in walls]
        # tape: 154, 160, 154, 108, pillar 6.5 / 14 / 6.5, door wall 45 (known_walls_IMG_3408.csv)
        self.assertEqual(len(walls), 8, lengths)
        self.assertAlmostEqual(lengths[0], 158.0, delta=2.0)
        for i, tape in ((4, 6.5), (5, 14.0), (6, 6.5)):
            self.assertAlmostEqual(lengths[i], tape, delta=3.0, msg=f"pillar W{i}: {lengths}")
        self.assertEqual([x["wall_id"] for x in out["layout"]["doors"]], [7])


if __name__ == "__main__":
    unittest.main()
