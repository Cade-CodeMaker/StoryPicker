import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

from PIL import Image, ImageChops, ImageFont

import lettering
import server


class LetteringTest(unittest.TestCase):
    def test_chinese_line_break_and_manual_break(self):
        fonts = lettering.font_options()
        if not fonts:
            self.skipTest("No supported Chinese font installed")
        data, index = lettering.load_font(fonts[0]["id"])
        font = ImageFont.truetype(io.BytesIO(data), 30, index=index)
        text = "别出声。\n门外有人。"
        width = lettering._width(font, "别出声")
        lines = lettering._wrap(font, text, width)
        self.assertEqual("".join(lines), text.replace("\n", ""))
        self.assertTrue(all(not line.startswith("。") for line in lines))
        self.assertEqual(lettering._wrap(font, text, 400), text.splitlines())

    def test_shot_dialogue_round_trip_and_batch_export(self):
        with tempfile.TemporaryDirectory(dir=".") as temporary:
            library = server.Library(Path(temporary))
            library.create("Lettering", "demo")
            store = library.get("demo")
            act = store.change_structure("add-act", {"title": "Opening"})["acts"][0]["id"]

            def add_image(file, color, shot=None, picked=True):
                if shot is None:
                    shot = store.change_structure("add-shot", {"act_id": act, "panel": {
                        "title": file, "prompt": file,
                    }})["new_code"]
                Image.new("RGB", (640, 420), color).save(store.images_dir / file)
                store.assign([file], shot)
                if picked:
                    store.pick(shot, file)
                return shot

            def call(path, body=None, expected=200):
                handler = server.Handler.__new__(server.Handler)
                handler.path = "/api/stories/demo" + path
                handler.server = SimpleNamespace(library=library)
                content = json.dumps(body).encode()
                handler.headers = {"Content-Length": str(len(content))}
                handler.rfile = io.BytesIO(content)
                responses = []
                handler._json = lambda data, code=200: responses.append((code, data))
                handler._send = lambda code, data, *args: responses.append((code, data))
                (handler.do_GET if body is None else handler.do_POST)()
                response, result = responses[0]
                self.assertEqual(response, expected, result if isinstance(result, dict) else path)
                return result

            file = "漫画 %+1.jpg"
            original_shot = add_image(file, "#aabbcc")
            other_shot = add_image("plain.png", "#888888")
            unpicked = add_image("unpicked.png", "#cccccc", picked=False)
            alternative = "alternate.png"
            add_image(alternative, "#ddbbcc", original_shot, picked=False)
            shot_path = f"/lettering?code={original_shot}"
            image_path = f"/lettering?file={quote(file)}"
            other_path = f"/lettering?file={alternative}"
            initial = call(image_path)
            if not initial["fonts"]:
                self.skipTest("No supported Chinese font installed")
            source_bytes = (store.images_dir / file).read_bytes()
            font_ids = [font["id"] for font in initial["fonts"]]
            items = [
                {"id": "first", "text": "别出声。\n门外有人。", "fontId": font_ids[0],
                 "fontSizePx": 25, "style": "rounded", "tail": {"x": .3, "y": .54},
                 "box": {"x": .05, "y": .07, "w": .45, "h": .34}},
                {"id": "second", "text": "谁？", "fontId": font_ids[-1],
                 "fontSizePx": 38, "style": "text-only", "tail": None,
                 "box": {"x": .55, "y": .49, "w": .35, "h": .35}},
            ]
            draft = call(shot_path)
            dialogue = [{"id": item["id"], "text": item["text"]} for item in items]
            call("/lettering", {"code": original_shot, "items": dialogue, "revision": draft["revision"]})
            raw_check = call("/export-check")
            self.assertEqual(raw_check["picked"], 2)
            self.assertEqual([issue["code"] for issue in raw_check["issues"]], [unpicked])
            preflight = call("/export-check?lettering=1")
            self.assertEqual(preflight["lettered"], 1)
            self.assertEqual([issue["itemId"] for issue in preflight["issues"]
                              if issue["kind"] == "default_layout"], ["first", "second"])
            self.assertEqual(call("/dialogue-overview")["shots"][original_shot]["laid_out"], [])
            self.assertEqual([item["text"] for item in call(other_path)["items"]],
                             [item["text"] for item in items])
            variant = call(other_path)
            variant["items"][0]["box"]["x"] = .45
            variant["items"][0]["fontSizePx"] = 18
            call("/lettering", {"file": alternative, "items": variant["items"], "revision": variant["revision"]})
            variant_before = call(other_path)

            original = call(image_path)
            items[0]["text"] = "别出声。\n外面有人。"
            body = {"file": file, "items": items, "revision": original["revision"]}
            preview = call("/lettering/preview", body)
            self.assertEqual(preview["overflow"], [])
            self.assertEqual(call(shot_path)["items"], dialogue)
            saved = call("/lettering", body)
            self.assertEqual(call(image_path)["items"], items)
            self.assertCountEqual(call("/dialogue-overview")["shots"][original_shot]["laid_out"],
                                  [file, alternative])
            self.assertEqual(call(shot_path)["items"][0]["text"], items[0]["text"])
            variant_after = call(other_path)
            self.assertEqual(variant_after["items"][0]["text"], items[0]["text"])
            self.assertEqual(variant_after["items"][0]["box"], variant_before["items"][0]["box"])
            self.assertEqual(variant_after["items"][0]["fontSizePx"], 18)
            call("/lettering", body, expected=409)
            call("/lettering", {"file": alternative, "items": variant_before["items"],
                                "revision": variant_before["revision"]}, expected=409)
            self.assertEqual(server.Library(Path(temporary)).get("demo").get_lettering(file)["items"], items)
            on_disk = server.structure.find_shot(server.structure.load(store.story_path), original_shot)[1]
            self.assertNotIn("text", next(r for r in on_disk["candidates"] if Path(r["src"]).name == file)["layout"]["first"])
            self.assertNotIn("box", on_disk["dialogue"][0])

            store.assign([alternative], other_shot)
            self.assertEqual(call(other_path)["items"], [])
            call("/lettering", {"file": alternative, "items": variant_after["items"],
                                "revision": variant_after["revision"]}, expected=409)
            self.assertEqual(call(shot_path)["items"][0]["text"], items[0]["text"])
            store.assign([alternative], original_shot)
            self.assertEqual(call(other_path)["items"], variant_after["items"])

            self.assertEqual(call("/export", {"include_lettering": True})["lettered_count"], 1)
            manifest = call("/export")["manifest"]
            exports = {item["file"]: item for item in manifest}
            lettered = exports[file]
            self.assertEqual(lettered["code"], original_shot)
            self.assertTrue(lettered["lettered"])
            self.assertTrue(lettered["copied_to"].endswith(".png"))
            self.assertEqual((store.export_dir / exports["plain.png"]["copied_to"]).read_bytes(),
                             (store.images_dir / "plain.png").read_bytes())
            output = call(f"/export-image/{quote(lettered['copied_to'])}")
            with (Image.open(io.BytesIO(base64.b64decode(preview["png"]))) as preview_image,
                  Image.open(io.BytesIO(output)) as export_image,
                  Image.open(io.BytesIO(source_bytes)) as source_image):
                self.assertEqual(export_image.size, (640, 420))
                self.assertIsNone(ImageChops.difference(preview_image, export_image).convert("RGB").getbbox())
                self.assertIsNotNone(ImageChops.difference(source_image, export_image.convert("RGB")).getbbox())
            self.assertEqual((store.images_dir / file).read_bytes(), source_bytes)

            items[0]["box"]["h"] = .00001
            body["revision"] = saved["revision"]
            self.assertEqual(call("/lettering/preview", body)["overflow"], ["first"])
            updated = call("/lettering", body)
            variant = call(other_path)
            broken = [dict(item) for item in variant["items"]]
            broken[1]["fontId"] = "missing-font-for-test"
            call("/lettering", {"file": alternative, "items": broken, "revision": variant["revision"]})
            second_shot_image = call("/lettering?file=plain.png")
            broken[1]["id"] = "new"
            call("/lettering", {"file": "plain.png", "items": [broken[1]],
                                "revision": second_shot_image["revision"]})
            blockers = [issue for issue in call("/export-check?lettering=1")["issues"] if issue["blocking"]]
            self.assertEqual([(issue["code"], issue["kind"], issue["itemId"]) for issue in blockers],
                             [(original_shot, "overflow", "first"), (other_shot, "missing_font", "new")])
            self.assertEqual(call(image_path)["revision"], updated["revision"])
            call("/export", {"include_lettering": True}, expected=400)
            self.assertEqual(call("/export")["manifest"], manifest)
            self.assertEqual(call(f"/export-image/{quote(lettered['copied_to'])}"), output)

            current_shot = call(shot_path)
            reversed_dialogue = list(reversed(current_shot["items"]))
            reordered = call("/lettering", {"code": original_shot, "items": reversed_dialogue,
                                            "revision": current_shot["revision"]})
            self.assertEqual([item["id"] for item in call(other_path)["items"]], ["second", "first"])
            self.assertEqual(call(other_path)["items"][1]["box"], variant_after["items"][0]["box"])
            call("/lettering", {"code": original_shot, "items": [], "revision": reordered["revision"]})
            self.assertEqual(call(image_path)["items"], [])
            self.assertEqual(call(other_path)["items"], [])
            self.assertEqual(call("/export", {})["lettered_count"], 0)
            self.assertFalse((store.export_dir / lettered["copied_to"]).exists())
            self.assertEqual((store.export_dir / f"{original_shot}__{file}").read_bytes(), source_bytes)
