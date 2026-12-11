import tempfile
from types import SimpleNamespace
import unittest
from pathlib import Path
from unittest.mock import patch

import server


class GenerationQueueTest(unittest.TestCase):
    def test_repeated_single_and_batch_submissions_are_queued(self):
        with tempfile.TemporaryDirectory(dir=".") as directory:
            library = server.Library(Path(directory))
            library.create("Queue", "queue")
            store = library.get("queue")
            store.scan()
            shot = store.change_structure("add-shot", {"panel": {"prompt": "A test scene."}})["new_code"]
            template = {"workflow": {}, "size": None}
            profile = {"id": "native", "label": "原生"}
            with patch.object(library, "get_comfy_profile", return_value=profile), \
                 patch.object(library, "load_comfy_template", return_value=template), \
                 patch.object(server.ComfyClient, "health"), \
                 patch.object(server.threading.Thread, "start"):
                first = library.generate("queue", shot, count=9)
                second = library.generate("queue", shot)
                batch = library.generate_batch("queue", [shot], count=10)
            self.assertEqual(first["count"], 9)
            self.assertEqual(second["status"], "queued")
            self.assertEqual(batch["jobs"][0]["count"], 10)
            self.assertEqual(len(library.jobs_for("queue")), 3)
            self.assertFalse(batch["errors"])

    def test_comfy_port_is_saved_and_checked_without_changing_other_settings(self):
        with tempfile.TemporaryDirectory(dir=".") as directory:
            root = Path(directory)
            config = {
                "port": 8790,
                "comfy": {
                    "url": "http://127.0.0.1:18188",
                    "timeout": 900,
                    "profiles": {"native": {"label": "原生", "template": "comfy/workflow.json"}},
                },
            }
            server._write_json(root / "library.json", config)
            library = server.Library(root)
            handler = server.Handler.__new__(server.Handler)
            handler.path = "/api/comfy"
            handler.server = SimpleNamespace(library=library)
            handler._json = lambda data, code=200: (code, data)

            def request(client, route, timeout):
                self.assertIn(client.base, ("http://127.0.0.1:8188", "http://127.0.0.1:8189"))
                if client.base.endswith(":8189"):
                    raise server.ComfyError("连接失败")
                return {"/system_stats": {"system": {}}, "/queue": {}}[route]

            with patch.object(server.ComfyClient, "request", autospec=True, side_effect=request) as check:
                handler._body = lambda: {"port": 8188}
                code, info = handler.do_PATCH()
                self.assertEqual(code, 200)
                self.assertEqual(info["url"], "http://127.0.0.1:8188")
                self.assertTrue(info["online"])
                self.assertEqual(check.call_count, 2)
                config["comfy"]["url"] = info["url"]
                self.assertEqual(server.Library(root).config, config)

                for invalid in (0, 65536, 8188.5, "8188", True, None):
                    with self.subTest(port=invalid):
                        handler._body = lambda: {"port": invalid}
                        self.assertEqual(handler.do_PATCH()[0], 400)
                self.assertEqual(check.call_count, 2)
                self.assertEqual(server.Library(root).config, config)

                handler._body = lambda: {"port": 8189}
                code, info = handler.do_PATCH()
                self.assertEqual(code, 200)
                self.assertFalse(info["online"])
                self.assertEqual(info["health_error"], "连接失败")
                self.assertEqual(server.Library(root).comfy_config()["url"], "http://127.0.0.1:8189")


if __name__ == "__main__":
    unittest.main()
