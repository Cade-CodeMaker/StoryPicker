"""Lay out and composite per-image dialogue in source-image pixels."""

from functools import lru_cache
from io import BytesIO
import math
import os
from pathlib import Path
import unicodedata

from PIL import Image, ImageDraw, ImageFont, ImageOps


MAX_DIALOGUE = 80
MAX_TEXT = 2000
MIN_FONT_SIZE = 8
MAX_FONT_SIZE = 512
NO_LINE_START = "，。、；：？！）》】」』〕〉％…,.!?;:)]}”’"
NO_LINE_END = "（《【「『〔〈([{“‘"


@lru_cache(maxsize=1)
def fonts():
    windows = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    noto = Path("/usr/share/fonts/opentype/noto")
    mac = Path("/System/Library/Fonts")
    candidates = {
        "sans": ("中文黑体", (windows / "msyh.ttc", mac / "PingFang.ttc",
                             noto / "NotoSansCJK-Regular.ttc")),
        "bold": ("中文粗体", (windows / "msyhbd.ttc",
                             noto / "NotoSansCJK-Bold.ttc")),
        "serif": ("中文宋体", (windows / "simsun.ttc", mac / "Songti.ttc",
                              noto / "NotoSerifCJK-Regular.ttc")),
        "kai": ("中文楷体", (windows / "simkai.ttf", mac / "STKaiti.ttc")),
    }
    available = {}
    for key, (label, paths) in candidates.items():
        for path in paths:
            if path.is_file():
                # The Linux Noto collections use face 2 for Simplified Chinese.
                available[key] = (label, path, 2 if path.parent == noto else 0)
                break
    return available


def font_options():
    return [{"id": key, "label": label} for key, (label, _, _) in fonts().items()]


@lru_cache(maxsize=32)
def load_font(font_id):
    entry = fonts().get(font_id)
    if entry is None:
        raise ValueError(f"当前设备没有安装对白字体「{font_id}」，请选择可用字体")
    _, path, index = entry
    # Cache the bytes rather than shared FreeType instances across HTTP threads.
    return path.read_bytes(), index


def _fraction(data, key):
    value = data.get(key)
    if type(value) not in (int, float) or not 0 <= value <= 1:
        raise ValueError("对白框和尾巴的坐标必须在 0 到 1 之间")
    return value


def validate_dialogue(items, *, allow_empty_text=False):
    if not isinstance(items, list) or len(items) > MAX_DIALOGUE:
        raise ValueError(f"每张图最多可保存 {MAX_DIALOGUE} 段对白")
    seen = set()
    result = []
    for index, item in enumerate(items, 1):
        if not isinstance(item, dict):
            raise ValueError(f"第 {index} 段对白格式无效")
        key = item.get("id")
        if not isinstance(key, str) or not key or len(key) > 80 or key in seen:
            raise ValueError(f"第 {index} 段对白的编号无效或重复")
        seen.add(key)
        content = item.get("text")
        if (not isinstance(content, str) or len(content) > MAX_TEXT
                or any(unicodedata.category(char) == "Cs" for char in content)):
            raise ValueError(f"第 {index} 段对白必须是有效文字，最多 {MAX_TEXT} 字")
        if not allow_empty_text and not content.strip():
            raise ValueError(f"请填写或删除第 {index} 段空白对白")
        result.append({"id": key, "text": content.replace("\r\n", "\n").replace("\r", "\n")})
    return result


def validate(items, *, allow_empty_text=False):
    dialogue = validate_dialogue(items, allow_empty_text=allow_empty_text)
    result = []
    for index, (item, line) in enumerate(zip(items, dialogue), 1):
        font_id, size = item.get("fontId"), item.get("fontSizePx")
        if not isinstance(font_id, str) or not font_id or len(font_id) > 32:
            raise ValueError(f"第 {index} 段对白的字体无效")
        if type(size) is not int or not MIN_FONT_SIZE <= size <= MAX_FONT_SIZE:
            raise ValueError(f"第 {index} 段对白字号须为 {MIN_FONT_SIZE}–{MAX_FONT_SIZE} 像素的整数")
        box = item.get("box")
        if not isinstance(box, dict):
            raise ValueError(f"缺少第 {index} 段对白的位置")
        box = {name: _fraction(box, name) for name in ("x", "y", "w", "h")}
        if (min(box["w"], box["h"]) <= 0 or box["x"] + box["w"] > 1.000001
                or box["y"] + box["h"] > 1.000001):
            raise ValueError(f"第 {index} 段对白框超出图片范围")
        style, tail = item.get("style"), item.get("tail")
        if style not in ("rounded", "text-only"):
            raise ValueError(f"第 {index} 段对白的气泡样式无效")
        if tail is not None:
            if not isinstance(tail, dict):
                raise ValueError(f"第 {index} 段对白的尾巴位置无效")
            tail = {name: _fraction(tail, name) for name in ("x", "y")}
        result.append({
            **line,
            "fontId": font_id, "fontSizePx": size, "box": box, "style": style,
            "tail": tail if style == "rounded" else None,
        })
    return result


def combine(dialogue, layouts, image):
    """Fill unplaced dialogue with per-image starting positions."""
    size = min(image.get("w") or 1024, image.get("h") or 1024)
    default_font = next(iter(fonts()), "sans")
    rows = max(5, (len(dialogue) + 1) // 2)
    row_height = .95 / rows
    items = []
    for index, line in enumerate(dialogue):
        layout = layouts.get(line["id"])
        if layout is None:
            column, row = divmod(index, rows)
            layout = {
                "fontId": default_font,
                "fontSizePx": min(MAX_FONT_SIZE, max(MIN_FONT_SIZE, round(size * .035))),
                "style": "rounded", "tail": None,
                "box": {"x": .05 + column * .47, "y": .04 + row * row_height,
                        "w": .43, "h": row_height * 17 / 19},
            }
        items.append({**layout, **line})
    return items


def _width(font, text):
    left, _, right, _ = font.getbbox(text, anchor="ls")
    return right - left


def _can_break(before, after):
    if after in NO_LINE_START or before in NO_LINE_END or unicodedata.combining(after):
        return False
    return not (before.isascii() and after.isascii() and before.isalnum() and after.isalnum())


def _wrap(font, text, width):
    lines = []
    for paragraph in text.split("\n"):
        remaining = paragraph.strip()
        if not remaining:
            lines.append("")
        while remaining:
            fit = 1
            while fit < len(remaining) and _width(font, remaining[:fit + 1].rstrip()) <= width:
                fit += 1
            cut = fit
            if fit < len(remaining):
                for index in range(fit, 0, -1):
                    if _can_break(remaining[index - 1], remaining[index]):
                        cut = index
                        break
                else:
                    # Keep closing punctuation with its glyph even in an exceptionally narrow box.
                    while cut < len(remaining) and remaining[cut] in NO_LINE_START:
                        cut += 1
            lines.append(remaining[:cut].rstrip())
            remaining = remaining[cut:].lstrip()
    return lines


def _tail_points(box, tip, stroke, radius):
    x, y, right, bottom = box
    tx, ty = tip
    if x <= tx <= right and y <= ty <= bottom:
        return None
    cx, cy = (x + right) / 2, (y + bottom) / 2
    dx, dy = tx - cx, ty - cy
    if abs(dx) / (right - x) > abs(dy) / (bottom - y):
        side = right if dx > 0 else x
        middle = cy + dy * (side - cx) / dx
        half = min(max(4, stroke * 3), (bottom - y - 2 * radius) / 4)
        middle = min(max(middle, y + radius + half), bottom - radius - half)
        return [(side - math.copysign(stroke + 1, dx), middle - half),
                tip, (side - math.copysign(stroke + 1, dx), middle + half)]
    side = bottom if dy > 0 else y
    middle = cx + dx * (side - cy) / dy
    half = min(max(4, stroke * 3), (right - x - 2 * radius) / 4)
    middle = min(max(middle, x + radius + half), right - radius - half)
    return [(middle - half, side - math.copysign(stroke + 1, dy)),
            tip, (middle + half, side - math.copysign(stroke + 1, dy))]


def _bubble(draw, bounds, tip, size):
    x, y, right, bottom = bounds
    if min(right - x, bottom - y) < 4:
        draw.rectangle(bounds, fill="white", outline="#191919")
        return
    stroke = max(1, min(round(size / 16), (right - x) // 4, (bottom - y) // 4))
    radius = min(round(size * .55), (right - x) // 3, (bottom - y) // 3)
    tail = _tail_points(bounds, tip, stroke, radius) if tip else None
    # Draw the fill across the join and outline only the two exposed tail edges.
    draw.rounded_rectangle(bounds, radius, fill="white", outline="#191919", width=stroke)
    if tail:
        draw.polygon(tail, fill="white")
        draw.line(tail, fill="#191919", width=stroke, joint="curve")


def render(path, items, *, measure_only=False):
    """Return the composite and IDs of text boxes that do not fit."""
    with Image.open(path) as source:
        if measure_only:
            width, height = source.size
            if source.getexif().get(274) in (5, 6, 7, 8):
                width, height = height, width
            image = None
        else:
            image = ImageOps.exif_transpose(source).convert("RGBA")
            width, height = image.size
    return draw_items(image, items, width, height)


def draw_items(image, items, width, height):
    """Draw on an RGBA image, or measure only if image is None."""
    overflow = []
    draw = ImageDraw.Draw(image) if image is not None else None
    render_fonts = {}
    for item in items:
        if not item["text"].strip():
            continue
        box, size, tail = item["box"], item["fontSizePx"], item["tail"]
        x, y = min(width - 1, round(box["x"] * width)), min(height - 1, round(box["y"] * height))
        right = max(x + 1, min(width, round((box["x"] + box["w"]) * width)))
        bottom = max(y + 1, min(height, round((box["y"] + box["h"]) * height)))
        padding = max(2, round(size * .36)) if item["style"] == "rounded" else 0
        bounds = (x, y, right - 1, bottom - 1)
        tip = (tail["x"] * (width - 1), tail["y"] * (height - 1)) if tail else None
        if draw is not None and item["style"] == "rounded":
            _bubble(draw, bounds, tip, size)
        inner_width, inner_height = right - x - 2 * padding, bottom - y - 2 * padding
        if min(inner_width, inner_height) <= 0:
            overflow.append(item["id"])
            continue
        font_key = item["fontId"], size
        if font_key not in render_fonts:
            data, index = load_font(item["fontId"])
            render_fonts[font_key] = ImageFont.truetype(BytesIO(data), size, index=index)
        font = render_fonts[font_key]
        lines = _wrap(font, item["text"], inner_width)
        glyphs = [font.getbbox(line, anchor="ls") for line in lines]
        ascent, descent = font.getmetrics()
        line_height = max(ascent + descent, round(size * 1.2))
        top = min(-ascent, min(glyph[1] + i * line_height for i, glyph in enumerate(glyphs)))
        end = max((len(lines) - 1) * line_height + descent,
                  max(glyph[3] + i * line_height for i, glyph in enumerate(glyphs)))
        if end - top > inner_height or any(r - l > inner_width for l, _, r, _ in glyphs):
            overflow.append(item["id"])
        if image is None:
            continue
        # Draw into a local box so draft overflows cannot cover neighboring panels.
        text_layer = Image.new("RGBA", (inner_width, inner_height))
        text_draw = ImageDraw.Draw(text_layer)
        baseline = max(0, (inner_height - (end - top)) // 2) - top
        for line, (left, _, right_edge, _) in zip(lines, glyphs):
            start = max(0, (inner_width - (right_edge - left)) // 2) - left
            text_draw.text((start, baseline), line, fill="#191919", font=font, anchor="ls")
            baseline += line_height
            if baseline - ascent >= inner_height:
                break
        image.alpha_composite(text_layer, (x + padding, y + padding))
    return image, overflow
