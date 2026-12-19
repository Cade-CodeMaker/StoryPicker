"""Story-local comic pages. Only selected source images may be rendered."""
import base64
import hashlib
import io
import json
import tempfile
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps
import lettering


class Changed(Exception):
    pass


SIZES = {"3:4": (1800, 2400), "2:3": (1800, 2700), "9:16": (1440, 2560), "A4": (2480, 3508)}


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, allow_nan=False).encode()).hexdigest()


def sources(store):
    data, _ = store._read_story()
    shots = {}
    for n, act in enumerate(data["acts"], 1):
        for i, shot in enumerate(act["shots"], 1):
            code = shot["id"]
            info = shots[code] = dict(code=code, label=f"A{n}P{i}", title=shot["title"],
                                      act=act["id"], form=shot.get("form"), file=None, items=[])
            src = next((c for c in shot["candidates"] if c["id"] == shot["selected"]), None)
            if not src:
                continue
            path = store.images_dir / Path(src["src"]).name
            try:
                stat = path.stat()
                with Image.open(path) as im:
                    w, h = im.size
                    if im.getexif().get(274) in (5, 6, 7, 8):
                        w, h = h, w
            except OSError:
                continue
            items = lettering.combine(shot["dialogue"], src["layout"], dict(w=w, h=h))
            info.update(file=path.name, w=w, h=h, items=items,
                        version=digest([src["id"], path.name, stat.st_mtime_ns, stat.st_size,
                                        items, info["label"], act["id"]]))
    return shots


def number(value, low, high, integer=False):
    if type(value) not in (int, float) or not low <= value <= high or (integer and type(value) != int):
        raise ValueError("漫画排版参数超出范围")
    return value


def validate(page):
    if not isinstance(page, dict) or page.get("size") not in SIZES:
        raise ValueError("页面尺寸无效")
    number(page["border"], 0, 24, True)
    cells = page["cells"]
    if not isinstance(cells, list) or not 1 <= len(cells) <= 6:
        raise ValueError("分格数量无效")
    for c in cells:
        x, y, w, h = c["rect"]
        for v in x, y, c["x"], c["y"]:
            number(v, 0, 1)
        number(w, .05, 1)
        number(h, .015, 1)
        if x+w > 1.000001 or y+h > 1.000001 or c["fit"] not in ("contain", "cover"):
            raise ValueError("分格超出页面或模式无效")
        number(c["zoom"], 1, 4)
        if not isinstance(c["code"], str) or not isinstance(c["overrides"], dict):
            raise ValueError("镜头引用无效")


def clamp(v, maximum=1):
    return max(0, min(v, maximum))


def compose(store, page, shots, *, draw=True, text=True):
    validate(page)
    width, height = SIZES[page["size"]]
    paper = "black" if page.get("dark") else "white"
    canvas = Image.new("RGB", (width, height), paper) if draw else None
    issues, warnings, bubbles = [], [], []
    for index, cell in enumerate(page["cells"], 1):
        bubbles.append([])
        x, y, w, h = cell["rect"]
        x, y, w, h = round(x*width), round(y*height), round(w*width), round(h*height)
        shot = shots.get(cell["code"])
        if not shot or not shot["file"]:
            issues.append(f"第 {index} 格缺少定稿")
            if draw:
                ImageDraw.Draw(canvas).rectangle((x, y, x+w-1, y+h-1), "#cbd1da")
            continue
        iw, ih = shot["w"], shot["h"]
        fit = min if cell["fit"] == "contain" else max
        scale = fit(w/iw, h/ih) * cell["zoom"]
        rw, rh = iw*scale, ih*scale
        dx, dy = (w-rw)*cell["x"], (h-rh)*cell["y"]
        if scale > 1.6 or min(1, w/rw)*min(1, h/rh) < .65:
            warnings.append(f"第 {index} 格放大或裁剪较多")
        tile = None
        if draw:
            with Image.open(store._lettering_image(shot["file"])) as src:
                original = ImageOps.exif_transpose(src).convert("RGBA")
                # Inverse mapping limits memory to the visible area even at 4x zoom.
                tile = original.transform((w, h), Image.Transform.AFFINE,
                    (1/scale, 0, -dx/scale, 0, 1/scale, -dy/scale),
                    Image.Resampling.BICUBIC, fillcolor=paper)
        items = []
        for item in shot["items"]:
            box = item["box"]
            bw, bh = min(1, box["w"]*rw/w), min(1, box["h"]*rh/h)
            mapped = dict(x=clamp((dx+rw*box["x"])/w, 1-bw),
                          y=clamp((dy+rh*box["y"])/h, 1-bh), w=bw, h=bh)
            tail = item["tail"]
            if tail:
                tail = dict(x=clamp((dx+tail["x"]*rw)/w), y=clamp((dy+tail["y"]*rh)/h))
            override = cell["overrides"].get(item["id"], {})
            current = dict(item, box=mapped, tail=tail,
                           fontSizePx=page.get("fontSize") or max(8, min(512, round(item["fontSizePx"]*scale))))
            current.update({k: override[k] for k in ("box", "tail", "fontId", "style", "fontSizePx") if k in override})
            items.append(current)
        items = lettering.validate(items)
        bubbles[-1] = items
        if items and text:
            try:
                _, overflow = lettering.draw_items(tile, items, w, h)
                if overflow:
                    issues.append(f"第 {index} 格对白溢出，请扩大气泡或缩小字号")
            except (ValueError, OSError) as exc:
                issues.append(f"第 {index} 格字体异常 {exc}")
        if draw:
            if page["border"]:
                ImageDraw.Draw(tile).rectangle((0, 0, w-1, h-1), outline="black", width=page["border"])
            canvas.paste(tile, (x, y), tile)
    return canvas, dict(issues=issues, warnings=warnings, bubbles=bubbles)


def export(store, pages, shots, fmt, text):
    if not pages or any(not p.get("final") for p in pages):
        raise ValueError("请先确认所有待导出页面")
    if fmt not in ("png", "jpg", "cbz", "pdf", "strip"):
        raise ValueError("导出格式无效")
    root = store.exports_root / "comic"
    root.mkdir(parents=True, exist_ok=True)
    dest = root / (datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6])
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        folder = Path(tmp) / "pages"
        folder.mkdir()
        strip = None
        offset = part = 0
        for i, page in enumerate(pages, 1):
            image, result = compose(store, page, shots, text=text)
            if result["issues"]:
                raise ValueError(f"第 {i} 页 " + "、".join(result["issues"]))
            if fmt == "strip":
                # Split only between pages to bound memory on long stories.
                height = round(image.height * 1536 / image.width)
                image = image.resize((1536, height), Image.Resampling.LANCZOS)
                if strip is None or offset + height > strip.height:
                    if strip is not None:
                        strip.crop((0, 0, 1536, offset)).save(folder / f"{part:03}.png")
                    strip = Image.new("RGB", (1536, 16000))
                    offset = 0
                    part += 1
                strip.paste(image, (0, offset))
                offset += height
                if i == len(pages):
                    strip.crop((0, 0, 1536, offset)).save(folder / f"{part:03}.png")
            elif fmt == "pdf":
                image.save(folder / "comic.pdf", append=i > 1, resolution=300, quality=95)
            elif fmt == "cbz":
                with zipfile.ZipFile(folder / "comic.cbz", "a") as out, out.open(f"{i:03}.png", "w") as stream:
                    image.save(stream, "PNG")
            else:
                image.save(folder / f"{i:03}.{fmt}", quality=95)
        folder.rename(dest)
    return {"path": str(dest), "count": len(pages)}


def request(store, action, body, write):
    path = store.dir / "comic" / "book.json"
    with store.lock:
        pages = json.loads(path.read_text(encoding="utf8")) if path.exists() else []
        shots = sources(store)
        revision = digest(pages)
        for page in pages:
            if any(c["code"] and c.get("version") != shots.get(c["code"], {}).get("version")
                   for c in page["cells"]):
                page.update(final=False, review=True)
        if action == "load":
            return dict(pages=pages, revision=revision, shots=list(shots.values()),
                        sizes=SIZES, fonts=lettering.font_options())
        if action == "preview":
            img, result = compose(store, body["page"], shots, text=body.get("text", True))
            img.thumbnail((1500, 1800))
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=93)
            return dict(result, image=base64.b64encode(buf.getvalue()).decode())
        if revision != body.get("revision"):
            raise Changed("漫画已在其他窗口修改，请刷新后重试")
        if action == "export":
            return export(store, pages, shots, body["format"], body.get("text", True))
        new = body["pages"]
        if not isinstance(new, list):
            raise ValueError("页面列表无效")
        existing = {c["code"] for p in pages for c in p["cells"]}
        for page in new:
            validate(page)
            for cell in page["cells"]:
                code = cell["code"]
                if not code:
                    continue
                shot = shots.get(code)
                if not shot or not shot["file"]:
                    if code not in existing or page.get("final"):
                        raise ValueError("只能使用已定稿镜头")
                elif cell.get("version") != shot["version"]:
                    raise Changed("定稿或对白已变化，请重新载入检查")
            if page.get("final") and page not in pages:
                _, result = compose(store, page, shots, draw=False)
                if result["issues"]:
                    raise ValueError("、".join(result["issues"]))
        write(path, new)
        return {"revision": digest(new)}
