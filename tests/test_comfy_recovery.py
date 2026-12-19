import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

import server


def output(*names):
    return {"status": {"status_str": "success"},
            "outputs": {"1": {"images": [{"filename": n} for n in names]}}}


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.lib = server.Library(self.path)
        self.lib.create("Queue", "demo")
        self.store = self.lib.get("demo")
        self.code = self.store.change_structure("add-shot", {"panel": {"prompt": "secret scene"}})["new_code"]
        self.cfg = self.lib.comfy_config()
        self.client = Mock(base=self.cfg["url"])
        self.client.queue.return_value = ([], [])
        self.client.submit.return_value = "prompt-one"
        self.client.history.return_value = output("one.png")
        buf = io.BytesIO()
        Image.new("RGB", (128, 128), "blue").save(buf, "PNG")
        self.image = buf.getvalue()
        self.client.fetch.return_value = self.image
        for p in (patch.object(server, "ComfyClient", return_value=self.client),
                  patch.object(server, "inject_workflow", return_value={}),
                  patch.object(server.threading.Thread, "start", lambda t: t.run())):
            p.start()
            self.addCleanup(p.stop)
        timer = patch.object(server.time, "sleep")
        self.sleep = timer.start()
        self.addCleanup(timer.stop)

    def generate(self, count=1):
        self.lib._start_generation_job(self.store, {"code": self.code, "prompt": "secret scene"},
            self.cfg, {"size": {"batch": True}}, {"id": "fast", "label": "Fast"}, None,
            count, 123, False, None)
        return self.lib.jobs_for("demo")[0]

    def test_transient_history_and_download(self):
        self.client.history.side_effect = [server.ComfyTransient("timeout")]*4 + [output("one.png")]
        self.client.fetch.side_effect = [server.ComfyTransient("busy"), self.image]
        states = []
        self.sleep.side_effect = lambda delay: states.append((self.lib.jobs_for("demo")[0]["status"], delay))
        job = self.generate()
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(states, [("reconnecting", s) for s in (2, 4, 8, 15, 2)])
        self.client.submit.assert_called_once()
        self.assertEqual(len(job["files"]), 1)
        self.assertNotIn("secret scene", self.lib._jobs_path("demo").read_text(encoding="utf8"))

    def test_submission_unknown_not_replayed(self):
        self.client.submit.side_effect = server.ComfyTransient("timeout")
        job = self.generate()
        self.assertFalse(job["can_recover"])
        self.assertIn("提交结果不明", job["error"])
        self.client.submit.assert_called_once()

    def test_partial_download_and_manual_recovery_after_restart(self):
        self.client.history.return_value = output("one.png", "two.png")
        self.client.fetch.side_effect = [self.image] + [server.ComfyTransient("busy")]*4
        job = self.generate(2)
        self.assertTrue(job["can_recover"])
        self.assertEqual(len(job["files"]), 1)
        self.assertEqual(self.client.fetch.call_count, 5)
        self.client.fetch.reset_mock(side_effect=True)
        self.client.submit.reset_mock()
        lib = server.Library(self.path)
        handler = server.Handler.__new__(server.Handler)
        handler.path = "/api/stories/demo/jobs/" + job["id"] + "/recover"
        handler.server = SimpleNamespace(library=lib)
        handler._body = lambda: {}
        handler._json = lambda data, code=200: (code, data)
        self.assertEqual(handler.do_POST()[0], 202)
        done = lib.get_job("demo", job["id"])
        self.assertEqual(done["status"], "done", done["error"])
        self.assertEqual(len(done["files"]), 2)
        self.assertEqual(len(lib.get("demo").get()["shots"][0]["images"]), 2)
        self.assertEqual(handler.do_POST()[0], 400)
        self.client.fetch.assert_called_once_with({"filename": "two.png"})
        self.client.submit.assert_not_called()

    def test_restart_and_missing_history(self):
        job = self.generate()
        job.update(status="running", completed_runs=0, files=[], run_offset=0)
        server._write_json(self.lib._jobs_path("demo"), [job])
        self.client.reset_mock()
        lib = server.Library(self.path)
        self.assertTrue(lib.jobs_for("demo")[0]["can_recover"])
        self.client.history.assert_not_called()
        self.client.history.return_value = {}
        lib.recover_job("demo", job["id"])
        self.assertIn("未找到", lib.get_job("demo", job["id"])["error"])
        self.client.submit.assert_not_called()
        self.client.fetch.assert_not_called()

    def test_queue_coalescing_and_pending(self):
        self.client.queue.side_effect = [([], ["a", "b"]), (["a"], [])]
        now = [100.]
        self.sleep.side_effect = lambda seconds: now.__setitem__(0, now[0]+seconds)
        with patch.object(server.time, "monotonic", side_effect=lambda: now[0]):
            self.lib._wait_for(self.client, {}, "a", 15)
            self.lib._wait_for(self.client, {}, "b", 15)
        self.assertEqual(self.client.queue.call_count, 2)
        self.assertEqual(self.client.history.call_count, 2)
        self.sleep.assert_called_once_with(5)

    def test_deadline_and_execution_error(self):
        now = [10.]
        self.client.history.side_effect = server.ComfyTransient("busy")
        self.sleep.side_effect = lambda seconds: now.__setitem__(0, now[0]+seconds)
        with patch.object(server.time, "monotonic", side_effect=lambda: now[0]):
            with self.assertRaisesRegex(server.ComfyError, "等待 ComfyUI 结果超时"):
                self.lib._wait_for(self.client, {}, "a", 7)
        self.assertEqual(now[0], 17.)
        self.client.history.side_effect = None
        self.client.history.return_value = {"status": {"status_str": "error",
            "messages": [["execution_error", {"exception_message": "out of memory"}]]}}
        with self.assertRaisesRegex(server.ComfyError, "out of memory"):
            self.lib._wait_for(self.client, {}, "a", 15)


class ComfyHttpTest(unittest.TestCase):
    def test_actual_timeout_is_classified_by_stage(self):
        client = server.ComfyClient("http://127.0.0.1:18188")
        with patch.object(server.http.client.HTTPConnection, "request", side_effect=TimeoutError):
            with self.assertRaisesRegex(server.ComfyTransient, "查询生成结果.*20 秒"):
                client.history("id")
            with self.assertRaisesRegex(server.ComfyTransient, "提交任务.*60 秒"):
                client.submit({})
