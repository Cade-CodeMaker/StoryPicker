import base64
import io
import tempfile
import unittest
import zipfile
from pathlib import Path

from PIL import Image

import comic
import server


def demo(root):
    library = server.Library(root)
    library.create("Demo", "demo")
    store = library.get("demo")
    act = store.change_structure("add-act", {"title": "Opening"})["acts"][0]["id"]
    for i, color in enumerate(["#b94633", "#236679", "#203660", "#6e9464"]):
        code = store.change_structure("add-shot", {"act_id": act, "panel": {
            "title": f"测试镜头 {i}", "prompt": str(i),
        }})["new_code"]
        name = f"{i}.png"
        Image.new("RGB", (900, 600) if i < 2 else (600, 900), color).save(store.images_dir / name)
        store.assign([name], code)
        if i < 3:
            store.pick(code, name)
        if not i and comic.lettering.fonts():
            rev = store.get_lettering(code=code)["revision"]
            store.save_lettering([{"id": "line", "text": "下班了。"}], rev, code=code)
    return store


class ComicTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(tmp.cleanup)
        self.store = demo(Path(tmp.name))
        data = self.call("load")
        self.shots = data["shots"]
        self.rev = data["revision"]
        self.page = dict(size="3:4", border=4, final=True, cells=[
            dict(code=s["code"], version=s["version"], rect=[0, i/2, 1, .5],
                 fit="cover", x=.5, y=.5, zoom=1, overrides={})
            for i, s in enumerate(self.shots[:2])])

    def call(self, action, **body):
        return comic.request(self.store, action, body, server._write_json)

    def test_preview_and_export(self):
        result = self.call("preview", page=self.page)
        self.assertFalse(result["issues"])
        with Image.open(io.BytesIO(base64.b64decode(result["image"]))) as img:
            self.assertEqual(img.size, (1350, 1800))
        rev = self.call("save", pages=[self.page], revision=self.rev)["revision"]
        with self.assertRaises(comic.Changed):
            self.call("save", pages=[], revision=self.rev)
        for fmt in ["png", "jpg", "pdf", "cbz"]:
            folder = Path(self.call("export", revision=rev, format=fmt)["path"])
            file, = folder.iterdir()
            if fmt == "cbz":
                with zipfile.ZipFile(file) as z:
                    self.assertEqual(z.namelist(), ["001.png"])
            elif fmt == "pdf":
                self.assertTrue(file.read_bytes().startswith(b"%PDF"))
            else:
                with Image.open(file) as img:
                    self.assertEqual(img.size, (1800, 2400))
                    self.assertGreater(img.getpixel((900, 600))[0], 170)
                    self.assertLess(img.getpixel((900, 1800))[0], 60)
        self.assertFalse(self.store.export_dir.exists())

    def test_stale_and_unpicked(self):
        rev = self.call("save", pages=[self.page], revision=self.rev)["revision"]
        code = self.shots[0]["code"]
        self.store.save_lettering([dict(id="other", text="新对白")],
                                  self.store.get_lettering(code=code)["revision"], code=code)
        self.assertFalse(self.call("load")["pages"][0]["final"])
        with self.assertRaises(ValueError):
            self.call("export", revision=rev, format="png")
        self.page["cells"][0]["code"] = self.shots[-1]["code"]
        with self.assertRaises(ValueError):
            self.call("save", pages=[self.page], revision=rev)

    def test_overflow(self):
        if not self.shots[0]["items"]:
            self.skipTest("No font")
        self.page["cells"][0]["overrides"]["line"] = {"fontSizePx": 512}
        with self.assertRaisesRegex(ValueError, "溢出"):
            self.call("save", pages=[self.page], revision=self.rev)

    def test_strip_and_multipage_pdf(self):
        rev = self.call("save", pages=[self.page, self.page], revision=self.rev)["revision"]
        folder = Path(self.call("export", revision=rev, format="strip", text=False)["path"])
        with Image.open(folder / "001.png") as img:
            self.assertEqual(img.size, (1536, 4096))
        pdf = Path(self.call("export", revision=rev, format="pdf")["path"]) / "comic.pdf"
        self.assertIn(b"/Count 2", pdf.read_bytes())
