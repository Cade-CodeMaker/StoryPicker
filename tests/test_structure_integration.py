import json
import io
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from PIL import Image
from PIL.PngImagePlugin import PngInfo

import server


class StructureIntegrationTest(unittest.TestCase):
    def test_move_keeps_image_assignment_pick_and_export(self):
        with tempfile.TemporaryDirectory(dir=".") as temp:
            library = server.Library(Path(temp))
            library.create("Demo", "demo")
            store = library.get("demo")
            def call(path, body=None, status=200):
                handler = server.Handler.__new__(server.Handler)
                handler.path = "/api/stories/demo" + path
                handler.server = SimpleNamespace(library=library)
                content = json.dumps(body).encode()
                handler.rfile = io.BytesIO(content)
                handler.headers = {"Content-Length": str(len(content))}
                responses = []
                handler._json = lambda data, code=200: responses.append((code, data))
                (handler.do_GET if body is None else handler.do_POST)()
                actual, data = responses[0]
                self.assertEqual(actual, status, path)
                return data

            first = call("/add-act", {"title": "Same title"})["acts"][0]["id"]
            second = call("/add-act", {"title": "Same title"})["acts"][1]["id"]
            prompt = "A lighthouse on a remote island in the early morning. " * 5
            shot = call("/add-shot", {"act_id": first, "panel": {
                "title": "Lighthouse", "prompt": prompt, "style": "§1"}})["new_code"]
            png_info = PngInfo()
            png_info.add_text("prompt", json.dumps({"text": prompt}))
            Image.new("RGB", (8, 8)).save(store.images_dir / "candidate.png", pnginfo=png_info)
            call("/rescan", {})
            call("/pick", {"code": shot, "file": "candidate.png"})
            call("/move-shot", {"code": shot, "act_id": second, "index": 0})
            call("/move-act", {"act_id": second, "index": 0})
            call("/update-act", {"act_id": second, "title": "Island"})
            call("/update-shot", {"code": shot, "panel": {"prompt": "A revised landscape."}})
            result = call("/state")["shots"][0]
            self.assertEqual((result["id"], result["label"], result["act_id"]), (shot, "A1P1", second))
            self.assertEqual(result["picked"], "candidate.png")
            call("/export", {})
            exported = json.loads((store.export_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(exported[0]["code"], shot)
            self.assertEqual(exported[0]["copied_to"], f"{shot}__candidate.png")
            dialogue = [{"id": "speech", "text": "A light on the island."}]
            revision = store.get_lettering(code=shot)["revision"]
            store.save_lettering(dialogue, revision, code=shot)
            clone = library.copy_story("demo", "Copy", {
                "name": "A new style", "prompt": "Watercolor.",
                "old_prefixes": ["A revised"],
            }, sid="demo-copy")
            clone_store = library.get(clone["story"]["id"])
            clone_state = clone_store.scan()
            self.assertEqual(clone_state["shots"][0]["label"], "A1P1")
            self.assertTrue(clone_state["shots"][0]["prompt"].startswith("Watercolor."))
            self.assertEqual(clone_state["stats"]["images"], 0)
            self.assertEqual(clone_store.get_lettering(code=shot)["items"], dialogue)
            call("/update-shot", {"code": "C1P1", "panel": {"title": "Invalid"}}, status=400)
            call("/delete-act", {"act_id": first})
            call("/delete-shot", {"code": shot})
            self.assertEqual(call("/state")["stats"]["unmatched"], 1)

    def test_caption_wrapper_is_caption_and_survives_style_copy(self):
        with tempfile.TemporaryDirectory(dir=".") as temp:
            library = server.Library(Path(temp))
            library.create("Demo", "demo")
            store = library.get("demo")
            act = store.change_structure("add-act", {"title": "Act"})["acts"][0]["id"]
            raw = json.dumps({"caption": "First line. Body one.\n\nBody two."}, ensure_ascii=False)
            state = store.change_structure("add-shot", {
                "act_id": act,
                "panel": {"title": "Wrapped", "prompt": raw},
            })
            shot = state["shots"][0]
            self.assertEqual(shot["form"], "Caption")
            self.assertEqual(shot["prompt"], "First line. Body one.\n\nBody two.")
            self.assertEqual(json.loads(shot["raw_prompt"]), json.loads(raw))
            store.change_structure("add-shot", {
                "act_id": act,
                "panel": {"title": "Wrapped 2", "prompt": json.dumps(
                    {"caption": "First line. Beta three."}, ensure_ascii=False)},
            })
            clone = library.copy_story("demo", "Copy", {
                "name": "Style", "prompt": "Watercolor.", "old_prefixes": ["First line."],
            }, sid="demo-copy")
            cloned = library.get(clone["story"]["id"]).scan()["shots"][0]
            self.assertEqual(cloned["form"], "Caption")
            self.assertEqual(cloned["prompt"], "Watercolor. Body one.\n\nBody two.")
            self.assertEqual(json.loads(cloned["raw_prompt"])["caption"],
                             "Watercolor. Body one.\n\nBody two.")

    def test_move_between_libraries_rebuilds_cache_and_export(self):
        with tempfile.TemporaryDirectory(dir=".") as temp:
            source = server.Library(Path(temp) / "source")
            source.create("Demo", "demo")
            original = source.get("demo")
            act = original.change_structure("add-act", {"title": "Opening"})["acts"][0]["id"]
            shot = original.change_structure("add-shot", {"act_id": act, "panel": {
                "title": "Lighthouse", "prompt": "A lighthouse.",
            }})["new_code"]
            image = original.images_dir / "candidate.png"
            Image.new("RGB", (8, 8)).save(image)
            original.assign([image.name], shot)
            original.pick(shot, image.name)

            target = server.Library(Path(temp) / "destination")
            story_dir = target.story_dir("demo")
            story_dir.mkdir()
            for name in ("story.json", "structure.json"):
                dest = story_dir / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(original.dir / name, dest)
            shutil.copytree(original.dir / "shots", story_dir / "shots")
            shutil.copytree(original.dir / "anchors", story_dir / "anchors")
            shutil.copytree(original.images_dir, story_dir / "images")
            self.assertEqual([story["id"] for story in target.list()], ["demo"])

            moved = target.get("demo")
            self.assertFalse(moved.cache_dir.exists())
            self.assertFalse(moved.export_dir.exists())
            selection = moved.get()["shots"][0]
            self.assertEqual(selection["picked"], image.name)
            self.assertEqual(selection["images"][0]["attached"], "manual")
            self.assertTrue(moved.cache_path.is_file())
            server.pregenerate_thumbs(moved)
            self.assertTrue(moved.thumb_path(image.name).is_file())

            meta_before = moved.meta_path.read_bytes()
            moved.export()
            self.assertEqual(moved.meta_path.read_bytes(), meta_before)
            [entry] = moved.export_info()["manifest"]
            self.assertEqual(entry["copied_to"], f"{shot}__candidate.png")
            self.assertEqual((moved.export_dir / entry["copied_to"]).read_bytes(),
                             image.read_bytes())

            obsolete = moved.export_dir / "obsolete.png"
            obsolete.write_bytes(b"old export")
            server._write_json(moved.export_dir / "manifest.json", [
                entry, {"copied_to": r"C:\previous-device\exports\final\obsolete.png"},
            ])
            moved.export()
            self.assertFalse(obsolete.exists())
            self.assertEqual(moved.export_info()["manifest"], [entry])

    def test_imported_empty_story_recreates_missing_image_directory(self):
        with tempfile.TemporaryDirectory(dir=".") as temp:
            library = server.Library(Path(temp))
            library.create("Empty", "empty")
            store = library.get("empty")
            store.images_dir.rmdir()
            self.assertEqual(store.get()["stats"]["images"], 0)
            self.assertTrue(store.images_dir.is_dir())
            self.assertFalse(store.export_dir.exists())
