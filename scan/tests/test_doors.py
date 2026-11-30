"""Gemini door check (gemini_review.apply_openings, door_pictures, SCHEMA).

    cd scan && python -m unittest discover -s tests -v

The photo test needs the archived run in ~/dev/CS486/roomfit-modal-test/results (its review/ folder is
copied into a temp folder, never modified) and is skipped without it.
"""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))

import gemini_review  # noqa: E402

ARCHIVE = Path.home() / "dev/CS486/roomfit-modal-test/results"
RUN = "IMG_3401-20261124-160103"


def layout():
    return {
        "walls": [{"id": 0, "a": [0, 0, 0], "b": [4, 0, 0]}, {"id": 1, "a": [4, 0, 0], "b": [4, 4, 0]}],
        "doors": [{"id": 0, "wall_id": 0, "center": [1.0, 0.0, 1.1], "width": 0.9, "height": 2.2},
                  {"id": 1, "wall_id": 1, "center": [4.0, 2.0, 1.1], "width": 0.9, "height": 2.2},
                  {"id": 2, "wall_id": 1, "center": [4.0, 3.2, 1.1], "width": 0.8, "height": 2.1}],
        "windows": [{"id": 0, "wall_id": 0, "center": [3.0, 0.0, 1.4], "width": 1.0, "height": 1.2},
                    {"id": 1, "wall_id": 1, "center": [4.0, 0.8, 1.4], "width": 0.6, "height": 1.0}],
    }


class Schema(unittest.TestCase):
    def test_doors_in_schema_and_optional(self):
        s = gemini_review.SCHEMA
        self.assertIn("doors", s["properties"])
        self.assertNotIn("doors", s["required"])
        item = s["properties"]["doors"]["items"]
        self.assertEqual(set(item["properties"]["actually"]["enum"]),
                         {"door", "window", "closet", "opening", "neither"})
        self.assertEqual(item["required"], ["id", "actually", "reason"])
        self.assertIn('"doors"', gemini_review.INSTRUCTIONS)


class ApplyOpenings(unittest.TestCase):
    def test_old_answer_without_doors(self):
        L = layout()
        ans = {"windows": [{"id": "win0", "actually": "window", "reason": "glass"},
                           {"id": "win1", "actually": "door", "reason": "a door"}]}
        windows, doors, notes = gemini_review.apply_openings(L, ans)
        self.assertEqual(windows, L["windows"][:1])
        self.assertEqual(doors, L["doors"] + [{**L["windows"][1], "id": 3}])
        self.assertFalse(any("open" in d for d in doors))
        self.assertIn("Window 1: is really a door, now door 3", notes)
        # no answer at all: nothing changes
        self.assertEqual(gemini_review.apply_openings(L, {})[:2], (L["windows"], L["doors"]))

    def test_drop_convert_keep(self):
        L = layout()
        ans = {"windows": [],
               "doors": [{"id": "door0", "actually": "door", "reason": "closed door"},
                         {"id": "door1", "actually": "neither", "reason": "plain wall and a dresser"},
                         {"id": "door2", "actually": "window", "reason": "a tall window"}]}
        windows, doors, notes = gemini_review.apply_openings(L, ans)
        self.assertEqual(doors, [L["doors"][0]])
        self.assertEqual(windows, L["windows"] + [{**L["doors"][2], "id": 2}])
        self.assertIn("Door 1: removed, Gemini sees no door there", notes)
        self.assertIn("Door 2: is really a window, now window 2", notes)
        self.assertIn("Door door1: Gemini says neither (plain wall and a dresser)", notes)

    def test_closet_and_opening(self):
        L = layout()
        ans = {"doors": [{"id": "door0", "actually": "closet", "reason": "sliding closet door"},
                         {"id": "door1", "actually": "opening", "reason": "doorway to the hall"},
                         {"id": "door9", "actually": "neither", "reason": "not a door we have"}]}
        windows, doors, notes = gemini_review.apply_openings(L, ans)
        self.assertEqual(windows, L["windows"])
        self.assertEqual(doors, [L["doors"][0], {**L["doors"][1], "open": True}, L["doors"][2]])
        self.assertNotIn("open", L["doors"][1])  # the input layout is not changed

    def test_window_from_door_without_height(self):
        L = layout()
        L["doors"] = [{"id": 0, "wall_id": 0, "center": [1.0, 0.0], "width": 0.9}]
        windows, doors, _ = gemini_review.apply_openings(
            L, {"doors": [{"id": "door0", "actually": "window", "reason": "glass"}]})
        self.assertEqual(doors, [])
        self.assertEqual(windows[-1], {"id": 2, "wall_id": 0, "center": [1.0, 0.0, 1.5], "width": 0.9,
                                       "height": 1.2})


@unittest.skipUnless((ARCHIVE / RUN / "review" / "cameras.json").is_file(), "archived run not found")
class DoorPhotos(unittest.TestCase):
    def test_photos_for_each_door(self):
        with tempfile.TemporaryDirectory() as tmp:
            rd = Path(tmp) / RUN
            shutil.copytree(ARCHIVE / RUN / "review", rd / "review", ignore=shutil.ignore_patterns("*.png"))
            info = json.loads((ARCHIVE / RUN / "results.json").read_text())
            got = gemini_review.door_pictures(rd, info["layout"], info["scale"]["factor"])
            self.assertEqual([e["id"] for e in got], [f"door{d['id']}" for d in info["layout"]["doors"]])
            for e in got:
                self.assertTrue(e["pictures"], e)
                for p in e["pictures"]:
                    self.assertTrue((rd / p).is_file())
            self.assertEqual(gemini_review.door_pictures(rd, {**info["layout"], "doors": []}), [])


if __name__ == "__main__":
    unittest.main()
