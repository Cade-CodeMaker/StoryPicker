import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import server
import story_files


class IncrementalStoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        library = server.Library(Path(tmp.name))
        library.create("Demo", "demo")
        self.store = library.get("demo")
        self.codes = [self.store.change_structure("add-shot", {
            "panel": {"title": title, "prompt": "same prompt"},
        })["new_code"] for title in ("first", "second")]
        self.act = self.store.get()["acts"][0]["id"]

    def links(self):
        return json.loads(self.store.story_path.read_bytes())["acts"][0]["shots"]

    def move(self):
        return self.store.edit("move-shot", dict(code=self.codes[1], act_id=self.act, index=0,
                                                 _base=self.store.payload["revision"]))

    def test_move_reuses_links_and_never_opens_shot_or_image_files(self):
        links = self.links()
        with patch.object(self.store, "_index_images", side_effect=AssertionError), \
             patch.object(self.store.matcher, "choose", side_effect=AssertionError), \
             patch.object(story_files, "inside", side_effect=AssertionError):
            delta = self.move()
        self.assertEqual(self.links(), links[::-1])
        self.assertEqual(delta["shots"], [{"id": self.codes[1], "label": "A1P1"},
                                          {"id": self.codes[0], "label": "A1P2"}])
        self.assertNotIn("groups", delta)
        self.assertTrue(Path(delta["backup"]).is_file())
        self.assertNotIn("backup", self.store.get())

    def test_external_edit_is_not_overwritten_and_reload_reuses_other_shots(self):
        store = self.store
        data = story_files.read(store.story_path)[0]
        data["acts"][0]["shots"][0]["title"] = "external"
        story_files.write(store.story_path, data)
        with self.assertRaises(server.StoryChanged):
            self.move()
        self.assertEqual(store.get()["shots"][0]["title"], "external")
        path = store.dir / self.links()[0]
        shot = json.loads(path.read_bytes())
        shot["title"] = "in-place edit"
        path.write_bytes(story_files.encoded(shot))
        with patch.object(story_files, "inside", wraps=story_files.inside) as resolve:
            self.assertEqual(store.get()["shots"][0]["title"], "in-place edit")
            self.assertEqual(resolve.call_count, 1)

    def test_failed_publish_keeps_previous_snapshot(self):
        before = self.store.get()
        with patch.object(story_files, "atomic", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.move()
        self.assertIs(self.store.get(), before)
        self.assertEqual(self.store.get()["shots"][0]["code"], self.codes[0])

    def test_matching_ties_assignment_and_deletion_without_rescan(self):
        store = self.store
        name = "candidate.png"
        Image.new("RGB", (8, 8)).save(store.images_dir / name)
        meta = server.read_png_meta(store.images_dir / name)
        meta["texts"] = ["prefix same  prompt"]
        with patch.object(server, "read_png_meta", return_value=meta):
            state = store.scan()
        self.assertEqual(state["groups"][0]["suggested"], self.codes[0])
        with patch.object(store, "scan", side_effect=AssertionError), \
             patch.object(server, "read_png_meta", side_effect=AssertionError):
            self.move()
            self.assertEqual(store.get()["groups"][0]["suggested"], self.codes[1])
            state = store.pick(self.codes[1], name)
            image = server.compact_state(state)["shots"][0]["images"][0]
            self.assertNotIn("generation", image)
            self.assertEqual(store.details[name]["embedded"], "prefix same prompt")
            store.set_prompt(self.codes[0], "unrelated")
            state = store.change_structure("delete-shot", {"code": self.codes[1]})
            self.assertIsNone(state["groups"][0]["suggested"])
            self.assertEqual(state["stats"]["picked"], 0)
            self.assertEqual(state["stats"]["unmatched"], 1)
        with patch.object(server, "_write_json", side_effect=AssertionError):
            self.assertEqual(store.scan()["groups"], state["groups"])

    def test_new_file_only_indexes_itself_and_stale_base_returns_complete_state(self):
        store = self.store
        for name in ("a.png", "b.png"):
            Image.new("RGB", (8, 8)).save(store.images_dir / name)
            with patch.object(server, "read_png_meta", wraps=server.read_png_meta) as read:
                state = store.edit("pick", dict(code=self.codes[0], file=name, _base="old"))
                self.assertNotIn("base", state)
                self.assertIn("groups", state)
                self.assertEqual(state["shots"][0]["picked"], name)
                read.assert_called_once_with(store.images_dir / name)
        with patch.object(server, "read_png_meta", side_effect=AssertionError):
            self.assertEqual(store.get(check_images=True)["stats"]["images"], 2)
