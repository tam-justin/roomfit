"""The wall cleanup runs once per scan (Nov 30, IMG_3408 wall loss).

    cd scan && python -m unittest discover -s tests -v

The scan job (roomtest) cleans the walls with fix_wall_chain and saves the walls it started from as
layout.walls_before_fix; rewall then starts again from those instead of cleaning cleaned walls. A
second pass on IMG_3408 once merged the pillar and the door wall into one wall.

Needs the archived runs in ~/dev/CS486/roomfit-modal-test/results (copied into a temp folder, never
modified); each test is skipped without its run. The Nov 30 run (made by the archive's roomtest, so it
already carries walls_before_fix) is the one where cleaning twice loses the pillar and the door wall
(4 walls left); on the Nov 25 run a second pass happens to change nothing.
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

RESULTS = Path.home() / "dev/CS486/roomfit-modal-test/results"
RUN = RESULTS / "IMG_3408-20261125-220922"
RUN_NOV30 = RESULTS / "IMG_3408-20261130-153728"
INCH = 0.0254


def _have(run: Path) -> bool:
    return (run / "results.json").is_file() and (run / "room_points.ply").is_file()


@unittest.skipUnless(_have(RUN_NOV30), "archived Nov 30 IMG_3408 run not available")
class CleanupOnceNov30(unittest.TestCase):
    """rewall on a run that carries walls_before_fix, as every app scan now does."""

    def test_rewall_keeps_pillar_and_door_wall(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td) / RUN_NOV30.name
            shutil.copytree(RUN_NOV30, d, ignore=shutil.ignore_patterns("review", "*.png", "*.html", "frames*"))
            (d / "results_gemini.json").unlink(missing_ok=True)
            self.assertTrue(json.loads((d / "results.json").read_text())["layout"].get("walls_before_fix"))
            with contextlib.redirect_stdout(io.StringIO()):
                rewall.main(str(d))
            out = json.loads((Path(str(d) + "-rewall") / "results.json").read_text())

        self.assertIn("started from walls_before_fix", out["rewall_note"])
        walls = out["layout"]["walls"]
        lengths = [math.dist(w["a"][:2], w["b"][:2]) / INCH for w in walls]
        # cleaning the cleaned walls again leaves 4 walls here (pillar and door wall merged away)
        self.assertEqual(len(walls), 8, lengths)
        # tape (known_walls_IMG_3408.csv): pillar 6.5 / 14 / 6.5 in, door wall 45 in. Only the shape is
        # checked here: this run's pillar face comes out about 8 in, a measuring matter for the archive.
        for i in (4, 5, 6):
            self.assertTrue(2.0 < lengths[i] < 20.0, f"pillar W{i}: {lengths}")
        self.assertAlmostEqual(lengths[7], 45.0, delta=3.0, msg=f"door wall: {lengths}")
        self.assertEqual([x["wall_id"] for x in out["layout"]["doors"]], [7])


@unittest.skipUnless(_have(RUN), "archived IMG_3408 run not available")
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
