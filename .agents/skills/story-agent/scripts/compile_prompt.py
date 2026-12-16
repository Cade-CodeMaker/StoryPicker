#!/usr/bin/env python3
"""Compile a MOSS-Image prompt draft into a ready-to-paste positive prompt.

Two draft shapes are accepted:

  Caption draft
      {"caption": "..."}
      -> the plain caption string

  Layout draft
      {
        "width": 1024,
        "height": 1024,
        "bbox_coord_space": "abs",
        "bbox_format": "xyxy",
        "summary": {"caption": "..."},
        "items": [{"label": "...", "caption": "...", "bbox": [x0,y0,x1,y1]}]
      }
      -> one physical line of compact JSON with abs_centralized / yxyx
         integer boxes and no width/height fields.

Usage:
    python compile_prompt.py draft.json
    python compile_prompt.py draft.json --output prompt.txt
"""

import argparse
import json
import math
import sys
from pathlib import Path


class DraftError(Exception):
    """A problem with the draft that the author must fix."""


ROOT_KEYS = {
    "width",
    "height",
    "bbox_coord_space",
    "bbox_format",
    "summary",
    "items",
}
SUMMARY_REQUIRED = {"caption"}
SUMMARY_OPTIONAL = {"meta", "palette", "canvas"}
ITEM_REQUIRED = {"label", "caption", "bbox"}
ITEM_OPTIONAL = {"text", "tags", "palette"}
LABELS = {"character", "object", "text"}
CANVAS_VALUES = {"single", "multi_panel", "collage"}


def _reject_duplicates(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise DraftError("duplicate JSON key: {!r}".format(key))
        obj[key] = value
    return obj


def _reject_constant(token):
    raise DraftError("invalid JSON number: {}".format(token))


def load_draft(path):
    try:
        text = Path(path).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise DraftError("cannot read draft: {}".format(exc))
    try:
        return json.loads(
            text,
            object_pairs_hook=_reject_duplicates,
            parse_constant=_reject_constant,
        )
    except json.JSONDecodeError as exc:
        raise DraftError(
            "invalid JSON at line {}, column {}: {}".format(
                exc.lineno, exc.colno, exc.msg
            )
        )


def _check_keys(obj, required, optional, where):
    keys = set(obj)
    missing = sorted(required - keys)
    extra = sorted(keys - required - optional)
    if missing:
        raise DraftError("{} is missing: {}".format(where, ", ".join(missing)))
    if extra:
        raise DraftError("{} has unsupported field(s): {}".format(where, ", ".join(extra)))


def _as_int(value, where):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise DraftError("{} must be an integer".format(where))
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise DraftError("{} must be an integer".format(where))
        value = int(value)
    return value


def _as_number(value, where):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise DraftError("{} must be a number".format(where))
    if isinstance(value, float) and not math.isfinite(value):
        raise DraftError("{} must be a finite number".format(where))
    return value


def _as_nonempty_string(value, where):
    if not isinstance(value, str) or not value.strip():
        raise DraftError("{} must be a non-empty string".format(where))
    return value


def _as_string_list(value, where):
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise DraftError("{} must be an array of strings".format(where))
    return list(value)


def _validate_summary(summary):
    if not isinstance(summary, dict):
        raise DraftError("summary must be an object")
    _check_keys(summary, SUMMARY_REQUIRED, SUMMARY_OPTIONAL, "summary")

    out = {"caption": _as_nonempty_string(summary["caption"], "summary.caption")}
    if "meta" in summary:
        out["meta"] = _as_string_list(summary["meta"], "summary.meta")
    if "palette" in summary:
        out["palette"] = _as_string_list(summary["palette"], "summary.palette")
    if "canvas" in summary:
        canvas = summary["canvas"]
        if canvas not in CANVAS_VALUES:
            raise DraftError(
                "summary.canvas must be one of: {}".format(
                    ", ".join(sorted(CANVAS_VALUES))
                )
            )
        out["canvas"] = canvas
    return out


def _convert_bbox(bbox, width, height, where):
    if not isinstance(bbox, list) or len(bbox) != 4:
        raise DraftError("{} must be an array of four numbers".format(where))

    values = [_as_number(v, "{}[{}]".format(where, i)) for i, v in enumerate(bbox)]
    x0, y0, x1, y1 = values

    if width > 16 and height > 16 and max(abs(v) for v in values) <= 1.0:
        raise DraftError(
            "{} looks normalized (all values <= 1); use actual pixels, "
            "for example [x0*width, y0*height, x1*width, y1*height]".format(where)
        )

    if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
        raise DraftError(
            "{} is out of bounds or has no area: [{}]; canvas is {}x{} and "
            "each box needs 0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height".format(
                where, ", ".join(str(v) for v in values), width, height
            )
        )

    # Enclose fractional pixel edges before converting to centered coordinates.
    x0i, y0i = math.floor(x0), math.floor(y0)
    x1i, y1i = math.ceil(x1), math.ceil(y1)
    if x0i < 0 or y0i < 0 or x1i > width or y1i > height:
        raise DraftError("{} rounds outside the canvas".format(where))

    half_w, half_h = width // 2, height // 2
    return [y0i - half_h, x0i - half_w, y1i - half_h, x1i - half_w]


def _validate_item(item, index, width, height):
    where = "items[{}]".format(index)
    if not isinstance(item, dict):
        raise DraftError("{} must be an object".format(where))
    _check_keys(item, ITEM_REQUIRED, ITEM_OPTIONAL, where)

    label = item["label"]
    if label not in LABELS:
        raise DraftError(
            "{} label must be one of: {}".format(where, ", ".join(sorted(LABELS)))
        )

    out = {
        "label": label,
        "caption": _as_nonempty_string(item["caption"], where + ".caption"),
        "bbox": _convert_bbox(item["bbox"], width, height, where + ".bbox"),
    }

    if label == "text":
        out["text"] = _as_nonempty_string(item.get("text"), where + ".text")
    elif "text" in item:
        raise DraftError(
            "{}: 'text' is only allowed when label is 'text'".format(where)
        )

    if "tags" in item:
        out["tags"] = _as_string_list(item["tags"], where + ".tags")
    if "palette" in item:
        out["palette"] = _as_string_list(item["palette"], where + ".palette")
    return out


def compile_layout(draft):
    if not isinstance(draft, dict):
        raise DraftError("layout draft must be a JSON object")
    _check_keys(draft, ROOT_KEYS, set(), "draft")

    width = _as_int(draft["width"], "width")
    height = _as_int(draft["height"], "height")
    if width <= 0 or width % 16 != 0:
        raise DraftError("width must be a positive multiple of 16, got {}".format(width))
    if height <= 0 or height % 16 != 0:
        raise DraftError("height must be a positive multiple of 16, got {}".format(height))

    if draft["bbox_coord_space"] != "abs":
        raise DraftError(
            "bbox_coord_space must be 'abs' in a draft; "
            "'{}' looks like final output, not an editable draft".format(
                draft["bbox_coord_space"]
            )
        )
    if draft["bbox_format"] != "xyxy":
        raise DraftError(
            "bbox_format must be 'xyxy' in a draft; "
            "'{}' looks like final output, not an editable draft".format(
                draft["bbox_format"]
            )
        )

    summary = _validate_summary(draft["summary"])

    items = draft["items"]
    if not isinstance(items, list) or not items:
        raise DraftError("items must be a non-empty array")

    compiled_items = [
        _validate_item(item, index, width, height)
        for index, item in enumerate(items)
    ]

    final = {
        "summary": summary,
        "items": compiled_items,
        "bbox_coord_space": "abs_centralized",
        "bbox_format": "yxyx",
    }
    return json.dumps(final, ensure_ascii=False, separators=(",", ":")), (width, height)


def compile_caption(draft):
    if not isinstance(draft, dict) or set(draft) != {"caption"}:
        raise DraftError("caption draft must contain exactly one field: 'caption'")
    return _as_nonempty_string(draft["caption"], "caption"), None


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Compile a MOSS-Image caption or Layout draft into a prompt."
    )
    parser.add_argument("draft", help="path to the draft JSON file")
    parser.add_argument(
        "-o",
        "--output",
        help="write the prompt to this file instead of stdout",
    )
    args = parser.parse_args(argv)

    try:
        draft = load_draft(args.draft)
        if isinstance(draft, dict) and set(draft) == {"caption"}:
            result, size = compile_caption(draft)
            kind = "caption"
        else:
            result, size = compile_layout(draft)
            kind = "layout"
    except DraftError as exc:
        print("error: {}".format(exc), file=sys.stderr)
        return 1

    try:
        if args.output:
            with open(args.output, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(result + "\n")
            print("wrote {} prompt to {}".format(kind, args.output), file=sys.stderr)
        else:
            sys.stdout.write(result + "\n")
    except OSError as exc:
        print("error: cannot write output: {}".format(exc), file=sys.stderr)
        return 1

    if size is not None:
        print(
            "image size {}x{}: state this outside the prompt".format(*size),
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, OSError):
        pass
    sys.exit(main())
