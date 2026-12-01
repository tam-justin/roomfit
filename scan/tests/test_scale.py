"""Scale decision (roomtools.decide_scale) and the app's trimmed scan job (app.py / roomtest.detect_layout).

    cd scan && python -m unittest discover -s tests -v
"""

import ast
import sys
import unittest
from pathlib import Path

SCAN = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCAN / "pipeline"))

import roomtools as rt  # noqa: E402


class DecideScale(unittest.TestCase):
    def test_always_mapanything_size_from_video(self):
        s = rt.decide_scale({"doors": [{"height": 2.10}]})
        self.assertEqual(s["factor"], 1.0)
        self.assertEqual(s["status"], "from_video")
        self.assertNotIn("label", s)  # no "measured"/"approximate size" decision any more
        self.assertAlmostEqual(s["door_factor"], rt.STANDARD_DOOR_HEIGHT_M / 2.10)
        self.assertIn("information only", s["door_note"])

    def test_no_door(self):
        s = rt.decide_scale({"doors": [{"height": 0.5}]})  # implausible heights are ignored
        self.assertEqual((s["factor"], s["status"], s["door_factor"]), (1.0, "from_video", None))
        self.assertIn("no door found", s["door_note"])


def _calls(tree, name):
    return [n for n in ast.walk(tree) if isinstance(n, ast.Call)
            and (getattr(n.func, "attr", None) == name or getattr(n.func, "id", None) == name)]


class TrimmedJob(unittest.TestCase):
    """Source checks (importing app.py/roomtest.py needs Modal and builds images)."""

    app = ast.parse((SCAN / "app.py").read_text())
    roomtest = ast.parse((SCAN / "pipeline" / "roomtest.py").read_text())

    def test_app_runs_only_what_it_uses(self):
        attrs = {n.attr for n in ast.walk(self.app) if isinstance(n, ast.Attribute)}
        self.assertTrue({"run_mapanything", "find_furniture", "detect_layout"} <= attrs)
        self.assertFalse({"run_da3", "run_sam3d"} & attrs)

    def test_app_asks_for_app_only_outputs(self):
        (call,) = [c for c in _calls(self.app, "remote") if getattr(c.func.value, "attr", None) == "detect_layout"]
        kw = {k.arg: k.value for k in call.keywords}
        self.assertIs(kw["app_only"].value, True)

    def test_detect_layout_defaults_to_every_version(self):
        (fn,) = [n for n in ast.walk(self.roomtest) if isinstance(n, ast.FunctionDef) and n.name == "detect_layout"]
        names = [a.arg for a in fn.args.args]
        default = fn.args.defaults[len(fn.args.defaults) - (len(names) - names.index("app_only"))]
        self.assertIs(default.value, False)

    def test_copy_has_no_da3_or_sam3d(self):
        defs = {n.name for n in ast.walk(self.roomtest) if isinstance(n, ast.FunctionDef)}
        self.assertFalse({"run_da3", "run_sam3d"} & defs)
        names = {t.id for n in ast.walk(self.roomtest) if isinstance(n, ast.Assign) for t in n.targets
                 if isinstance(t, ast.Name)}
        self.assertFalse({"da3_image", "sam3d_image"} & names)

    def test_copy_has_only_the_steps_the_app_runs(self):
        modal_fns = {n.name for n in ast.walk(self.roomtest) if isinstance(n, ast.FunctionDef)
                     and any(isinstance(d, ast.Call) and getattr(d.func, "attr", None) == "function"
                             for d in n.decorator_list)}
        self.assertEqual(modal_fns, {"pick_frames", "run_mapanything", "find_furniture", "detect_layout",
                                     "delete_run"})
        names = {t.id for n in ast.walk(self.roomtest) if isinstance(n, ast.Assign) for t in n.targets
                 if isinstance(t, ast.Name)}
        self.assertFalse({"vda_image", "cubify_image", "boxer_image"} & names)
        self.assertFalse((SCAN / "pipeline" / "cubify_boxes.py").exists())
        self.assertFalse((SCAN / "pipeline" / "boxer_boxes.py").exists())
        for module, gone in (("furniture", {"load_tracker", "track_items"}),
                             ("roomtools", {"tracking_seeds", "tracked_to_detections"})):
            tree = ast.parse((SCAN / "pipeline" / f"{module}.py").read_text())
            self.assertFalse(gone & {n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)}, module)


if __name__ == "__main__":
    unittest.main()
