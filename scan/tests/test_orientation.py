"""Gemini orientation answers saved into results.json (gemini_review.py + rewall.py).

    cd scan && python -m unittest discover -s tests -v

The replay test needs the archived run in ~/dev/CS486/roomfit-modal-test/results (copied into a temp
folder, never modified) and is skipped without it.
"""

import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))

import gemini_review  # noqa: E402
import rewall  # noqa: E402

ARCHIVE = Path.home() / "dev/CS486/roomfit-modal-test/results"
RUN = "IMG_3408-20261125-220922"


def wall(i, a, b):
    return {"id": i, "a": list(a), "b": list(b)}


class FacesValidation(unittest.TestCase):
    def test_valid_and_invalid(self):
        v = gemini_review.valid_faces
        boxes, walls = {1, 2, 3}, {0, 1}
        self.assertEqual(v({"kind": "item", "id": 2}, 1, boxes, walls), {"kind": "item", "id": 2})
        self.assertEqual(v({"kind": "wall", "id": 1}, 1, boxes, walls), {"kind": "wall", "id": 1})
        none = {"kind": "none", "id": None}
        for bad in ({"kind": "item", "id": 9}, {"kind": "item", "id": 1}, {"kind": "wall", "id": 5},
                    {"kind": "item", "id": None}, {"kind": "item", "id": True}, {"kind": "none", "id": None},
                    {"kind": "sofa", "id": 2}, None, "desk"):
            self.assertEqual(v(bad, 1, boxes, walls), none, bad)
        # a box dropped as a copy of box 3 points at box 3
        self.assertEqual(v({"kind": "item", "id": 7}, 1, boxes, walls, {7: 3}), {"kind": "item", "id": 3})


class WallRemap(unittest.TestCase):
    # square room, old walls numbered 0..3 starting at the south; the new chain starts at the north,
    # moves the walls a few cm, and the old fake jog W4 (short, across) is gone
    OLD = [wall(0, (0, 0), (4, 0)), wall(1, (4, 0), (4, 4)), wall(2, (4, 4), (0, 4)),
           wall(3, (0, 4), (0, 2)), wall(4, (0, 2), (0.3, 2)), wall(5, (0.3, 2), (0.3, 0))]
    NEW = [wall(0, (4, 4.03), (0, 4.03)), wall(1, (0, 4.03), (0, 0)), wall(2, (0, 0), (4, 0)),
           wall(3, (4, 0), (4, 4.03))]

    def test_wall_map(self):
        m = rewall.wall_map(self.OLD, self.NEW)
        self.assertEqual(m, {0: 2, 1: 3, 2: 0, 3: 1, 4: None, 5: 1})

    def test_remap_orientation(self):
        boxes = [
            {"id": 0, "orientation": {"back_wall": 2, "faces_wall_with": "short side",
                                      "faces": {"kind": "none", "id": None}, "source": "gemini"}},
            {"id": 1, "orientation": {"back_wall": None, "faces_wall_with": "not against a wall",
                                      "faces": {"kind": "wall", "id": 1}, "source": "gemini"}},
            {"id": 2, "orientation": {"back_wall": 4, "faces_wall_with": "long side",
                                      "faces": {"kind": "wall", "id": 4}, "source": "gemini"}},
            {"id": 3, "orientation": {"back_wall": None, "faces_wall_with": "not against a wall",
                                      "faces": {"kind": "item", "id": 0}, "source": "gemini"}},
            {"id": 4},  # no review answer: stays without orientation
        ]
        rewall.remap_orientation(boxes, self.OLD, self.NEW)
        o = [b.get("orientation") for b in boxes]
        self.assertEqual(o[0]["back_wall"], 0)
        self.assertEqual(o[1]["faces"], {"kind": "wall", "id": 3})
        self.assertEqual((o[2]["back_wall"], o[2]["faces_wall_with"], o[2]["faces"]),
                         (None, "not against a wall", {"kind": "none", "id": None}))
        self.assertEqual(o[3]["faces"], {"kind": "item", "id": 0})
        self.assertIsNone(o[4])


@unittest.skipUnless((ARCHIVE / RUN / "review" / "gemini_answer.json").is_file(), "archived run not found")
class ReplayIMG3408(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        run = Path(cls._tmp.name) / RUN
        shutil.copytree(ARCHIVE / RUN, run, ignore=shutil.ignore_patterns("*.png", "*.html"))
        saved = Path(cls._tmp.name) / "gemini_answer.json"
        shutil.copy(ARCHIVE / RUN / "review" / "gemini_answer.json", saved)
        with contextlib.redirect_stdout(io.StringIO()):
            gemini_review.main([str(run), "--fake", str(saved)])
            rewall.main(str(run))
        cls.res = json.loads((Path(str(run) + "-rewall") / "results.json").read_text())
        cls.ref = json.loads((ARCHIVE / (RUN + "-rewall") / "results.json").read_text())

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def box(self, label):
        return next(b for b in self.res["layout"]["boxes"] if b["label"] == label)

    def test_every_box_has_orientation(self):
        walls = {w["id"] for w in self.res["layout"]["walls"]}
        ids = {b["id"] for b in self.res["layout"]["boxes"]}
        for b in self.res["layout"]["boxes"]:
            o = b["orientation"]
            self.assertEqual(o["source"], "gemini")
            self.assertIn(o["back_wall"], walls | {None})
            self.assertIn(o["faces_wall_with"], ("long side", "short side", "not against a wall", None))
            f = o["faces"]  # the saved answer predates "faces"
            self.assertIn(f["kind"], ("item", "wall", "none"))
            if f["kind"] != "none":
                self.assertIn(f["id"], ids if f["kind"] == "item" else walls)

    def test_back_walls(self):
        walls = self.res["layout"]["walls"]
        north = max(walls, key=lambda w: w["a"][1] + w["b"][1])["id"]
        south = min(walls, key=lambda w: w["a"][1] + w["b"][1])["id"]
        self.assertEqual(self.box("bed")["orientation"]["back_wall"], north)
        self.assertEqual(self.box("bed")["orientation"]["faces_wall_with"], "short side")
        self.assertEqual(self.box("desk")["orientation"]["back_wall"], south)
        chair = self.box("chair")["orientation"]
        self.assertEqual((chair["back_wall"], chair["faces_wall_with"]), (None, "not against a wall"))

    def test_geometry_unchanged(self):
        """The orientation edits change no geometry. The reference run predates the Nov 28 floor-level fix, so
        floor-standing boxes may only differ by starting higher (top kept, height shrunk) and the ceiling by the
        floor's offset; beds, tables and sofas also get the Nov 28 top rules (rt.fit_tops), so their top before
        those rules (top_fit.raw_top) is the one compared; everything else must match exactly."""
        got = json.loads(json.dumps(self.res))
        ref = json.loads(json.dumps(self.ref))
        for b in got["layout"]["boxes"]:
            del b["orientation"]
        self.assertEqual(got["layout"]["walls"], ref["layout"]["walls"])
        self.assertEqual(len(got["layout"]["boxes"]), len(ref["layout"]["boxes"]))
        shrunk = 0
        for g, r in zip(got["layout"]["boxes"], ref["layout"]["boxes"]):
            g_top, r_top = g["center"][2] + g["size"][2] / 2, r["center"][2] + r["size"][2] / 2
            fit = g.pop("top_fit", None)
            if fit:
                self.assertAlmostEqual(g_top, fit["top"], places=6, msg=g["label"])
                g_top = fit["raw_top"]
            self.assertAlmostEqual(g_top, r_top, places=6, msg=g["label"])
            drop = r["size"][2] - (g_top - (g["center"][2] - g["size"][2] / 2))
            self.assertTrue(0 <= drop < 0.12, f"{g['label']}: height {r['size'][2]:.3f} -> {g['size'][2]:.3f}")
            shrunk += drop > 0.005
            for b in (g, r):
                b["center"], b["size"] = b["center"][:2], b["size"][:2]
            self.assertEqual(g, r)
        self.assertGreater(shrunk, 0)
        pc, rpc = got.pop("point_cloud"), ref.pop("point_cloud")
        floor = pc.pop("floor_level_m")
        self.assertTrue(0 < floor < 0.12)
        self.assertAlmostEqual(pc.pop("ceiling_height_m"), rpc.pop("ceiling_height_m") - floor, places=6)
        self.assertEqual(pc.keys(), rpc.keys())
        for k in pc:  # re-measured by rewall from the same points: equal up to float noise
            self.assertAlmostEqual(pc[k], rpc[k], places=5, msg=k)
        del got["layout"]["boxes"], ref["layout"]["boxes"]
        self.assertEqual(got, ref)


if __name__ == "__main__":
    unittest.main()
