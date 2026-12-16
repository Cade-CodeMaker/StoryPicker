import tempfile
import unittest
from pathlib import Path

import server
import story_structure


class LinkedFileTest(unittest.TestCase):
    def test_explicit_anchor_survives_text_edits_and_forced_delete(self):
        with tempfile.TemporaryDirectory(dir=".") as temporary:
            library = server.Library(Path(temporary))
            library.create("Links", "links")
            store = library.get("links")
            anchor = store.anchors.create("Night", "City lights")["sections"][0]
            layout = '{"reference": "§999", "caption": "City lights"}'
            code = store.change_structure("add-shot", {
                "panel": {"prompt": layout}, "anchor_links": [anchor["src"]]
            })["new_code"]
            store.anchors.update(anchor["num"], "Evening", "Changed")
            section = store.anchors.load()["sections"][0]
            self.assertEqual(section["src"], anchor["src"])
            self.assertEqual(section["ref_codes"], [code])
            self.assertEqual((store.dir / section["src"]).read_text("utf8"), "# Evening\n\nChanged")
            with self.assertRaises(ValueError):
                store.anchors.delete(anchor["num"])
            store.anchors.delete(anchor["num"], force=True)
            data = story_structure.load(store.story_path)
            _, shot = story_structure.find_shot(data, code)
            self.assertEqual(shot["anchor_links"], [])
            self.assertEqual(shot["raw_prompt"], layout)
