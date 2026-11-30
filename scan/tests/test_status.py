"""Unit tests for scan/jobstate.py with a temp folder standing in for the roomfit-scan-io Volume.

    cd scan && python -m unittest discover -s tests -v      (or: python -m pytest tests)
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jobstate as js  # noqa: E402

HOST = "bucket.s3.amazonaws.com"
HOSTS = frozenset({HOST})
URL = f"https://{HOST}/inputs/a1/video.MOV?X-Amz-Signature=abc"
UP = {"results_json_url": f"https://{HOST}/out/results.json?sig=1",
      "floorplan_png_url": f"https://{HOST}/out/floorplan.png?sig=2"}


class FakeSpawner:
    def __init__(self, fail=False):
        self.calls, self.fail = [], fail

    def __call__(self, job_id, request):
        if self.fail:
            raise RuntimeError("lost launch")
        self.calls.append((job_id, request))
        return f"fc-{len(self.calls)}"


class VolumeCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def upload(self, job_id="a1", name="video.mov"):
        p = self.root / "inputs" / job_id / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"\0" * 10)
        return f"/inputs/{job_id}/{name}"


class StartJobTests(VolumeCase):
    def test_first_start_writes_queued_before_spawn_and_persists_call_id(self):
        path = self.upload()
        seen = {}

        def spawn(job_id, request):
            seen["status_at_spawn"] = js.read_status(self.root, job_id)  # durable before paid work
            return "fc-1"

        commits = []
        code, body = js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, now=100.0,
                                  commit=lambda: commits.append(1))
        self.assertEqual(code, 200)
        self.assertEqual(seen["status_at_spawn"]["state"], "queued")
        self.assertEqual(seen["status_at_spawn"]["step"], "frames")
        self.assertIsNone(seen["status_at_spawn"]["function_call_id"])
        self.assertEqual(body, {"job_id": "a1", "state": "queued", "step": "frames", "done": False,
                                "error": None, "review_skipped": False, "cost_estimate_usd": None, "existing": False})
        st = js.read_status(self.root, "a1")
        self.assertEqual(st["function_call_id"], "fc-1")
        self.assertEqual(st["request"], {"video_path": path})
        self.assertGreaterEqual(len(commits), 2)

    def test_second_start_returns_existing_without_spawning(self):
        path = self.upload()
        spawn = FakeSpawner()
        js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, now=100.0)
        js.update_status(self.root, "a1", state="running", step="walls")
        code, body = js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, now=105.0)
        self.assertEqual(code, 200)
        self.assertEqual(len(spawn.calls), 1)
        self.assertTrue(body["existing"])
        self.assertEqual(body["step"], "walls")

    def test_lost_claim_race_does_not_spawn(self):
        path = self.upload()
        spawn = FakeSpawner()
        code, body = js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, claim=lambda: False)
        self.assertEqual((code, body["state"], body["existing"]), (200, "queued", True))
        self.assertEqual(spawn.calls, [])
        self.assertIsNone(js.read_status(self.root, "a1"))

    def test_lost_launch_receipt_is_relaunched_once_stale(self):
        path = self.upload()
        with self.assertRaises(RuntimeError):
            js.start_job(self.root, {"job_id": "a1", "video_path": path}, FakeSpawner(fail=True), now=100.0)
        st = js.read_status(self.root, "a1")
        self.assertEqual((st["state"], st["function_call_id"]), ("queued", None))
        spawn = FakeSpawner()
        js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, now=150.0)  # not stale yet
        self.assertEqual(spawn.calls, [])
        js.start_job(self.root, {"job_id": "a1", "video_path": path}, spawn, now=100.0 + js.STALE_SECONDS + 1)
        self.assertEqual(spawn.calls, [("a1", {"video_path": path})])
        self.assertEqual(js.read_status(self.root, "a1")["function_call_id"], "fc-1")

    def test_missing_upload_is_invalid_video_and_never_spawns(self):
        spawn = FakeSpawner()
        code, body = js.start_job(self.root, {"job_id": "a1", "video_path": "/inputs/a1/video.mov"}, spawn)
        self.assertEqual(code, 200)
        self.assertEqual(body["state"], "error")
        self.assertEqual(body["error"]["code"], "invalid_video")
        self.assertEqual(spawn.calls, [])
        # idempotent: a retry with the same job_id returns the same error
        _, again = js.start_job(self.root, {"job_id": "a1", "video_path": "/inputs/a1/video.mov"}, spawn)
        self.assertEqual(again["error"]["code"], "invalid_video")
        self.assertEqual(spawn.calls, [])

    def test_video_url_and_result_upload_are_passed_to_the_job(self):
        spawn = FakeSpawner()
        code, body = js.start_job(self.root, {"job_id": "a1", "video_url": URL, "result_upload": UP}, spawn,
                                  allowed_hosts=HOSTS)
        self.assertEqual(code, 200)
        self.assertEqual(spawn.calls, [("a1", {"video_url": URL, "result_upload": UP})])
        self.assertNotIn("video_url", json.dumps(body))  # signed links are never echoed back

    def test_links_need_an_allowed_host_and_are_refused_when_none_is_configured(self):
        spawn = FakeSpawner()
        for hosts, body in [
            (frozenset(), {"job_id": "a1", "video_url": URL}),
            (frozenset(), {"job_id": "a1", "video_path": "/inputs/a1/video.mov", "result_upload": UP}),
            (HOSTS, {"job_id": "a1", "video_url": "https://evil.example/video.mov"}),
            (HOSTS, {"job_id": "a1", "video_url": f"https://user@{HOST}/video.mov"}),
            (HOSTS, {"job_id": "a1", "video_url": f"https://{HOST}:8443/video.mov"}),
            (HOSTS, {"job_id": "a1", "video_url": URL,
                     "result_upload": {**UP, "floorplan_png_url": "https://169.254.169.254/latest"}}),
        ]:
            code, out = js.start_job(self.root, body, spawn, allowed_hosts=hosts)
            self.assertEqual(code, 400, body)
            self.assertEqual(out["error"]["code"], "bad_request")
        self.assertIn("ALLOWED_MEDIA_HOSTS", js.parse_start("a1", {"video_url": URL})[1])
        self.assertEqual(spawn.calls, [])

    def test_allowed_hosts_come_from_env(self):
        self.assertEqual(js.allowed_media_hosts({"ALLOWED_MEDIA_HOSTS": " Bucket.S3.amazonaws.com, x.io ,"}),
                         frozenset({HOST, "x.io"}))
        self.assertEqual(js.allowed_media_hosts({}), frozenset())

    def test_signed_links_are_dropped_from_status_once_the_job_ends(self):
        js.start_job(self.root, {"job_id": "a1", "video_url": URL, "result_upload": UP}, FakeSpawner(),
                     allowed_hosts=HOSTS)
        self.assertIn("request", js.read_status(self.root, "a1"))  # needed while queued, to relaunch
        js.update_status(self.root, "a1", state="running", step="walls")
        self.assertIn("request", js.read_status(self.root, "a1"))
        js.update_status(self.root, "a1", state="done", step="done", done=True)
        st = js.read_status(self.root, "a1")
        self.assertNotIn("request", st)
        self.assertNotIn("Signature", json.dumps(st))

    def test_bad_requests(self):
        spawn = FakeSpawner()
        self.upload("b2")
        cases = [
            {"job_id": "../x", "video_path": "/inputs/x/video.mov"},
            {"job_id": "", "video_path": "/inputs/a1/video.mov"},
            {"job_id": "a1"},
            {"job_id": "a1", "video_path": "/inputs/a1/video.mov", "video_url": URL},
            {"job_id": "a1", "video_path": "/inputs/b2/video.mov"},  # another job's folder
            {"job_id": "a1", "video_path": "/inputs/a1/../b2/video.mov"},
            {"job_id": "a1", "video_path": "/jobs/a1/status.json"},
            {"job_id": "a1", "video_url": "http://insecure/video.mov"},
            {"job_id": "a1", "video_url": f"http://{HOST}/video.mov"},
            {"job_id": "a1", "video_url": URL, "result_upload": {"results_json_url": UP["results_json_url"]}},
            "not a dict",
        ]
        for body in cases:
            code, out = js.start_job(self.root, body, spawn, allowed_hosts=HOSTS)
            self.assertEqual(code, 400, body)
            self.assertEqual(out["error"]["code"], "bad_request")
        self.assertEqual(spawn.calls, [])


class StatusTests(VolumeCase):
    def test_status_write_is_atomic_and_public_view_hides_internals(self):
        st = js.new_status("a1", {"video_url": URL}, 1.0)
        js.write_status(self.root, "a1", st)
        self.assertFalse((self.root / "jobs" / "a1" / "status.json.tmp").exists())
        js.update_status(self.root, "a1", state="running", step="3d", timings={"frames": 12.5})
        st = js.read_status(self.root, "a1")
        self.assertEqual(st["timings"], {"frames": 12.5})
        self.assertEqual(js.public_status(st), {"job_id": "a1", "state": "running", "step": "3d", "done": False,
                                                "error": None, "review_skipped": False,
                                                "cost_estimate_usd": None})

    def test_exception_text_stays_internal(self):
        js.write_status(self.root, "a1", js.new_status("a1", {"video_path": "/inputs/a1/video.mov"}, 1.0))
        js.update_status(self.root, "a1", **js.scan_failed("walls", "walls: RuntimeError: CUDA OOM in /root/x.py"))
        st = js.read_status(self.root, "a1")
        self.assertIn("CUDA", st["internal_error"])
        public = json.dumps(js.public_status(st))
        self.assertNotIn("CUDA", public)
        self.assertNotIn("RuntimeError", public)
        self.assertEqual(js.public_status(st)["error"]["message"], "The scan stopped during step 'walls'.")

    def test_ended_job_is_never_moved_back_to_a_running_state(self):
        for ended in js.TERMINAL_STATES:
            js.write_status(self.root, "a1", {**js.new_status("a1", {}, 1.0), "state": ended, "step": "walls"})
            for state in ("queued", "running"):
                out = js.update_status(self.root, "a1", state=state, step="review", timings={"walls": 3.0})
                self.assertEqual((out["state"], out["step"]), (ended, "walls"))
                st = js.read_status(self.root, "a1")
                self.assertEqual((st["state"], st["step"]), (ended, "walls"), (ended, state))
                self.assertNotIn("walls", st["timings"])
        # Terminal-to-terminal writes and writes that don't change the state still go through.
        js.write_status(self.root, "a1", {**js.new_status("a1", {}, 1.0), "state": "cancelled"})
        self.assertEqual(js.update_status(self.root, "a1", function_call_id="fc-2")["function_call_id"], "fc-2")
        self.assertEqual(js.update_status(self.root, "a1", **js.scan_failed("walls", "x"))["state"], "error")

    def test_read_missing_status(self):
        self.assertIsNone(js.read_status(self.root, "nope"))

    def test_steps_match_the_app(self):
        self.assertEqual(js.STEPS, ("frames", "3d", "walls", "furniture", "review", "cleanup", "done"))


class RelaunchTests(VolumeCase):
    def queued(self, created_at=100.0, call_id=None):
        st = js.new_status("a1", {"video_path": "/inputs/a1/video.mov"}, created_at)
        st["function_call_id"] = call_id
        return js.write_status(self.root, "a1", st)

    def test_status_poll_relaunches_a_lost_launch_once_stale(self):
        spawn = FakeSpawner()
        st = self.queued()
        self.assertIs(js.relaunch_if_lost(self.root, "a1", st, spawn, now=150.0), st)  # not stale yet
        self.assertEqual(spawn.calls, [])
        out = js.relaunch_if_lost(self.root, "a1", st, spawn, now=100.0 + js.STALE_SECONDS + 1)
        self.assertEqual(spawn.calls, [("a1", {"video_path": "/inputs/a1/video.mov"})])
        self.assertEqual(out["function_call_id"], "fc-1")
        # Recorded: the next poll does not launch again.
        js.relaunch_if_lost(self.root, "a1", js.read_status(self.root, "a1"), spawn, now=1000.0)
        self.assertEqual(len(spawn.calls), 1)

    def test_launched_running_and_ended_jobs_are_never_relaunched(self):
        spawn = FakeSpawner()
        js.relaunch_if_lost(self.root, "a1", self.queued(call_id="fc-0"), spawn, now=1000.0)
        for state in ("running", "done", "error", "cancelled"):
            js.relaunch_if_lost(self.root, "a1", {**self.queued(), "state": state}, spawn, now=1000.0)
        self.assertEqual(spawn.calls, [])


class CancelTests(VolumeCase):
    def test_cancel_stops_the_call_and_marks_cancelled(self):
        cancelled = []
        js.write_status(self.root, "a1", {**js.new_status("a1", {"video_url": URL}, 1.0), "state": "running",
                                          "function_call_id": "fc-9"})
        code, body = js.cancel_job(self.root, "a1", cancelled.append, now=5.0)
        self.assertEqual((code, body["state"], body["error"]["code"]), (200, "cancelled", "cancelled"))
        self.assertEqual(cancelled, ["fc-9"])
        st = js.read_status(self.root, "a1")
        self.assertEqual(st["state"], "cancelled")
        self.assertNotIn("request", st)
        self.assertFalse(js.needs_relaunch(st, 10_000.0))
        # Idempotent; ended jobs are left alone.
        self.assertEqual(js.cancel_job(self.root, "a1", cancelled.append)[0], 200)
        self.assertEqual(cancelled, ["fc-9"])
        js.write_status(self.root, "b2", {**js.new_status("b2", {}, 1.0), "state": "done", "done": True})
        self.assertEqual(js.cancel_job(self.root, "b2", cancelled.append)[1]["state"], "done")
        self.assertEqual(cancelled, ["fc-9"])

    def test_cancel_queued_without_call_and_unknown_jobs(self):
        cancelled = []
        js.write_status(self.root, "a1", js.new_status("a1", {"video_path": "/inputs/a1/video.mov"}, 1.0))
        self.assertEqual(js.cancel_job(self.root, "a1", cancelled.append)[1]["state"], "cancelled")
        self.assertEqual(cancelled, [])
        self.assertEqual(js.cancel_job(self.root, "nope", cancelled.append)[0], 404)
        self.assertEqual(js.cancel_job(self.root, "../x", cancelled.append)[0], 400)


class NoRedirectTests(unittest.TestCase):
    def test_redirects_are_not_followed(self):
        import http.server
        import threading
        import urllib.error

        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                if self.path == "/start":
                    self.send_response(302)
                    self.send_header("Location", "/elsewhere")
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"ok")

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                js.open_no_redirect(f"http://127.0.0.1:{srv.server_port}/start", timeout=5)
            self.assertEqual(ctx.exception.code, 302)
            self.assertEqual(hits, ["/start"])
        finally:
            srv.shutdown()
            srv.server_close()


class ReconcileTests(unittest.TestCase):
    running = {"state": "running", "step": "walls", "function_call_id": "fc-1"}

    def test_still_running_is_left_alone(self):
        self.assertIsNone(js.reconcile(self.running, "running"))

    def test_finished_with_result_becomes_done(self):
        self.assertEqual(js.reconcile(self.running, "finished", result_exists=True),
                         {"state": "done", "step": "done", "done": True, "error": None})

    def test_finished_with_result_but_failed_upload_is_not_done(self):
        ch = js.reconcile(self.running, "finished", result_exists=True, upload_error="result_upload on reconcile: HTTPError")
        self.assertEqual((ch["state"], ch["error"]["code"], ch["error"]["retryable"]), ("error", "upload_failed", True))
        self.assertEqual(ch["internal_error"], "result_upload on reconcile: HTTPError")
        self.assertNotIn("HTTPError", ch["error"]["message"])

    def test_finished_without_result_becomes_error(self):
        ch = js.reconcile(self.running, "finished")
        self.assertEqual(ch["state"], "error")
        self.assertEqual(ch["error"]["code"], "scan_failed")
        self.assertIn("walls", ch["error"]["message"])

    def test_failed_call_becomes_error_with_internal_reason_kept_private(self):
        ch = js.reconcile(self.running, "failed", "MemoryError: OOM")
        self.assertEqual((ch["state"], ch["error"]["message"], ch["error"]["retryable"]),
                         ("error", "The scan stopped during step 'walls'.", True))
        self.assertEqual(ch["internal_error"], "MemoryError: OOM")

    def test_terminal_states_are_never_changed(self):
        for state in ("done", "error"):
            self.assertIsNone(js.reconcile({"state": state}, "failed", "x"))


class ValidationTests(unittest.TestCase):
    def probe(self, duration, codec="video"):
        return json.dumps({"format": {"duration": str(duration)}, "streams": [{"codec_type": codec}]})

    def test_video_only_args(self):
        args = js.video_only_args("/io/inputs/j/video.mov", "/tmp/in/video.mov")
        self.assertEqual(args[0], "ffmpeg")
        self.assertEqual(args[args.index("-i") + 1], "/io/inputs/j/video.mov")
        self.assertEqual(args[args.index("-map") + 1], "0:v:0")  # first video stream only
        self.assertEqual(args[args.index("-c") + 1], "copy")  # no re-encode
        for flag in ("-an", "-sn", "-dn", "-y"):
            self.assertIn(flag, args)
        self.assertEqual(args[-1], "/tmp/in/video.mov")

    def test_parse_ffprobe(self):
        self.assertEqual(js.parse_ffprobe(self.probe(61.3)), (61.3, True))
        self.assertEqual(js.parse_ffprobe(self.probe(61.3, "audio")), (61.3, False))
        self.assertEqual(js.parse_ffprobe(""), (None, False))
        self.assertEqual(js.parse_ffprobe("garbage"), (None, False))
        stream_only = json.dumps({"format": {}, "streams": [{"codec_type": "video", "duration": "45.0"}]})
        self.assertEqual(js.parse_ffprobe(stream_only), (45.0, True))

    def test_check_video(self):
        ok = js.check_video(True, 400_000_000, 60.0, True, True)
        self.assertIsNone(ok)
        self.assertIsNone(js.check_video(True, js.MAX_BYTES, 30.0, True, True))
        self.assertEqual(js.MAX_BYTES, 1610612736)  # the API's upload limit (1.5 GiB)
        self.assertIsNone(js.check_video(True, 1, 120.0, True, True))
        for args, words in [((False, None, None, False, False), "not found"),
                            ((True, js.MAX_BYTES + 1, 60.0, True, True), "1.51 GB; the limit is 1.5 GB"),
                            ((True, 10, 60.0, False, True), "could not be read"),
                            ((True, 10, 60.0, True, False), "could not be read"),
                            ((True, 10, None, True, True), "length"),
                            ((True, 10, 29.0, True, True), "at least 30"),
                            ((True, 10, 121.0, True, True), "at most 2 minutes")]:
            err = js.check_video(*args)
            self.assertEqual(err["code"], "invalid_video", args)
            self.assertIn(words, err["message"])
            self.assertFalse(err["retryable"])

    def test_video_ext_from_url(self):
        self.assertEqual(js.video_ext_from_url(URL), ".mov")
        self.assertEqual(js.video_ext_from_url("https://x/a/clip.MP4?sig=.exe"), ".mp4")
        self.assertEqual(js.video_ext_from_url("https://x/a/blob?sig=1"), ".mov")


class AuthTests(unittest.TestCase):
    def test_bearer(self):
        self.assertTrue(js.bearer_ok("Bearer s3cret", "s3cret"))
        self.assertTrue(js.bearer_ok("bearer s3cret", "s3cret"))
        self.assertFalse(js.bearer_ok("Bearer wrong", "s3cret"))
        self.assertFalse(js.bearer_ok("s3cret", "s3cret"))
        self.assertFalse(js.bearer_ok(None, "s3cret"))
        self.assertFalse(js.bearer_ok("Bearer ", ""))  # an unset key never matches
        self.assertFalse(js.bearer_ok("Basic s3cret", "s3cret"))

    def test_claim_staleness(self):
        self.assertFalse(js.claim_is_stale(100.0, 150.0))
        self.assertTrue(js.claim_is_stale(100.0, 100.0 + js.STALE_SECONDS + 1))
        self.assertTrue(js.claim_is_stale(None, 0.0))


if __name__ == "__main__":
    unittest.main()
