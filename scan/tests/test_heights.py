"""Furniture tops (roomtools.fit_tops: refit.py rules 3 and 4), on synthetic points.

    cd scan && python -m unittest discover -s tests -v
"""

import copy
import sys
import unittest
from pathlib import Path

import numpy as np

SCAN = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCAN / "pipeline"))

import roomtools as rt  # noqa: E402

FLOOR = 0.05  # the floor layer sits 5 cm above z = 0, as in real scans
BED_TOP = 0.55


def room_points():
    rng = np.random.default_rng(0)
    floor = np.c_[rng.uniform(-2.5, 2.5, (40000, 2)), FLOOR + rng.normal(0, 0.005, 40000)]
    under_bed = (np.abs(floor[:, 0]) < 1.0) & (np.abs(floor[:, 1]) < 0.75)
    mattress = np.c_[rng.uniform(-1.0, 1.0, 6000), rng.uniform(-0.75, 0.75, 6000),
                     BED_TOP + rng.normal(0, 0.003, 6000)]
    pillow = np.c_[rng.uniform(0.6, 0.9, 800), rng.uniform(-0.5, 0.5, 800), rng.uniform(BED_TOP, 0.75, 800)]
    return np.vstack([floor[~under_bed], mattress, pillow])


def box(label, i, z0, z1, center=(0.0, 0.0), size=(2.0, 1.5)):
    return {"id": i, "label": label, "angle": 0.0, "center": [center[0], center[1], (z0 + z1) / 2],
            "size": [size[0], size[1], z1 - z0]}


class FitTops(unittest.TestCase):
    def setUp(self):
        self.pts = room_points()
        # the bed's box reaches the top of the pillow; a chair and a wall shelf are left alone
        self.boxes = [box("bed", 0, 0.0, 0.75), box("chair", 1, 0.0, 0.9, (1.8, 1.8), (0.5, 0.5)),
                      box("bed", 2, 1.0, 1.3, (-1.8, 1.8), (0.5, 0.5))]
        rt.settle_on_floor(self.boxes, self.pts)

    def test_bed_top_is_the_mattress_not_the_pillow(self):
        rt.fit_tops(self.boxes, self.pts)
        bed = self.boxes[0]
        self.assertAlmostEqual(bed["center"][2] - bed["size"][2] / 2, FLOOR, delta=0.01)  # still on the floor
        self.assertAlmostEqual(bed["center"][2] + bed["size"][2] / 2, BED_TOP, delta=0.01)
        self.assertIn("top_fit", bed)

    def test_other_items_unchanged(self):
        before = copy.deepcopy(self.boxes[1:])
        rt.fit_tops(self.boxes, self.pts)
        self.assertEqual(self.boxes[1:], before)  # chair: no rule; shelf at 1 m: not on the floor

    def test_running_twice_changes_nothing(self):
        rt.fit_tops(self.boxes, self.pts)
        once = copy.deepcopy(self.boxes)
        rt.settle_on_floor(self.boxes, self.pts)
        self.assertEqual(rt.fit_tops(self.boxes, self.pts), [])
        self.assertEqual(self.boxes, once)


if __name__ == "__main__":
    unittest.main()
