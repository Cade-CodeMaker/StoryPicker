#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Story Picker - 多故事本地工作台。

- 一个服务管理 stories/ 下的全部故事；
- 每个故事有自己的 structure.json、prompt-anchors.md、images/、exports/、.state/；
- 通用知识在 knowledge/，只读。

用法:
    python server.py
    python server.py --library . --port 8790 --no-open
"""

from __future__ import annotations

import story_structure as structure

import argparse
import copy
import hashlib
import http.client
import json
import os
import random
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
import webbrowser
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath, PureWindowsPath

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    sys.exit("缺少 Pillow，请先运行: pip install pillow")

BASE = Path(__file__).resolve().parent
WEB_DIR = BASE / "web"
MISSING = object()
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")


class StoryChanged(Exception):
    """structure.json 在服务器上次扫描后被外部改过。"""


class AnchorsChanged(Exception):
    """prompt-anchors.md 在服务器上次读取后被外部改过。"""


ANCHOR_RE = re.compile(r"^## (\d+)\.\s*(.+?)\s*$", re.M)
ANCHOR_BLOCK_RE = re.compile(r"```(?:text)?\n(.*?)\n```", re.S)
ANCHOR_REF_RE = re.compile(r"§\s*(\d+)")

# --------------------------------------------------------------------------- #
# structure.json
# --------------------------------------------------------------------------- #


def norm_ws(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def find_contained(text: str, shots: list[dict]) -> dict | None:
    t = norm_ws(text)
    if not t:
        return None
    hits = [s for s in shots if s["prompt"] and norm_ws(s["prompt"]) in t]
    if not hits:
        return None
    hits.sort(key=lambda s: len(s["prompt"]), reverse=True)
    return hits[0]


# --------------------------------------------------------------------------- #
# PNG metadata
# --------------------------------------------------------------------------- #


def walk_strings(obj, acc: list[str], min_len: int = 120):
    if isinstance(obj, str):
        if len(obj) >= min_len:
            acc.append(obj)
    elif isinstance(obj, dict):
        for v in obj.values():
            walk_strings(v, acc, min_len)
    elif isinstance(obj, list):
        for v in obj:
            walk_strings(v, acc, min_len)


def _node_seed(node: dict, nodes: dict):
    ins = node.get("inputs") or {}
    for key in ("seed", "noise_seed"):
        v = ins.get(key)
        if isinstance(v, int):
            return v
        if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str):
            src = nodes.get(v[0])
            if isinstance(src, dict):
                src_ins = src.get("inputs") or {}
                for k2 in ("seed", "noise_seed"):
                    v2 = src_ins.get(k2)
                    if isinstance(v2, int):
                        return v2
    return None


def find_seed(obj):
    if not isinstance(obj, dict):
        return None
    nodes = {k: v for k, v in obj.items() if isinstance(v, dict) and "class_type" in v}
    for node in nodes.values():
        if node.get("class_type") in ("KSampler", "KSamplerAdvanced", "SamplerCustom", "RandomNoise"):
            s = _node_seed(node, nodes)
            if s is not None:
                return s
    for node in nodes.values():
        if "seed" in (node.get("class_type") or "").lower():
            s = _node_seed(node, nodes)
            if s is not None:
                return s
    return None


def workflow_source(workflow, templates: dict) -> str:
    """仅在图片工作流与某个模板唯一匹配时推断来源。"""
    if not isinstance(workflow, dict):
        return "未知"
    matches = []
    for label, template in templates.items():
        expected = template.get("workflow")
        if not isinstance(expected, dict) or set(workflow) != set(expected):
            continue
        ignored = defaultdict(set)
        for target in (template.get("prompt"), template.get("seed")):
            if isinstance(target, dict) and target.get("node") is not None and target.get("key"):
                ignored[str(target["node"])].add(target["key"])
        size = template.get("size") or {}
        if isinstance(size, dict) and size.get("node") is not None:
            ignored[str(size["node"])].update(size[k] for k in ("width", "height", "batch") if size.get(k))
        def same_node(nid):
            actual, wanted = workflow[nid], expected[nid]
            if not isinstance(actual, dict) or not isinstance(wanted, dict):
                return False
            if actual.get("class_type") != wanted.get("class_type"):
                return False
            if wanted.get("class_type") == "CR Prompt Text":
                ignored[nid].add("prompt")
            a, b = actual.get("inputs"), wanted.get("inputs")
            if not isinstance(a, dict) or not isinstance(b, dict):
                return False
            return {k: v for k, v in a.items() if k not in ignored[nid]} == {
                k: v for k, v in b.items() if k not in ignored[nid]
            }
        if all(same_node(nid) for nid in expected):
            matches.append(label)
    return matches[0] if len(matches) == 1 else "未知"


def read_png_meta(path: Path) -> dict:
    texts: list[str] = []
    seed = None
    try:
        with Image.open(path) as im:
            size = im.size
            raw = im.info.get("prompt")
    except Exception:
        return {"texts": [], "seed": None, "size": [0, 0], "mtime": 0, "workflow": None}
    data = None
    if raw:
        try:
            data = json.loads(raw)
        except Exception:
            data = None
        if isinstance(data, (dict, list)):
            walk_strings(data, texts)
            seed = find_seed(data)
    bad_prefix = ("<|im_start|>", "worst quality", "low quality", "blurry", "masterpiece,")
    texts = [t for t in texts if not t.lower().startswith(bad_prefix)]
    return {
        "texts": texts,
        "seed": seed,
        "size": [size[0], size[1]],
        "mtime": path.stat().st_mtime,
        "workflow": data if isinstance(data, dict) else None,
    }


def choose_prompt(texts: list[str], shots: list[dict]) -> dict:
    best = None
    for t in texts:
        a = norm_ws(t)
        if not a:
            continue
        shot = find_contained(a, shots)
        rank = (1 if shot else 0, len(a))
        if best is None or rank > best[0]:
            best = (rank, a, shot)
    if not best:
        return {"prompt": "", "matched": None}
    _, prompt, shot = best
    return {"prompt": prompt, "matched": shot["code"] if shot else None}


def _load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _write_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _write_text_bytes(path: Path, text: str, crlf: bool):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = text.replace("\n", "\r\n").encode("utf-8") if crlf else text.encode("utf-8")
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


# --------------------------------------------------------------------------- #
# 复制故事 / 画风替换
# --------------------------------------------------------------------------- #

STYLE_ROW_RE = re.compile(r"^\| 画风 \|.*$", re.M)
STYLE_COUPLING_TERMS = (
    "comic page",
    "thick black ink",
    "narrow white gutters",
    "dynamic diagonal action lines",
)


def _iter_layout_strings(obj, path: str = "$"):
    if isinstance(obj, str):
        yield path, obj
    elif isinstance(obj, dict):
        for key, value in obj.items():
            yield from _iter_layout_strings(value, f"{path}.{key}")
    elif isinstance(obj, list):
        for i, value in enumerate(obj):
            yield from _iter_layout_strings(value, f"{path}[{i}]")


def style_prompt_text(shot: dict) -> str:
    """取一个镜头里承载画风的那段文本：Caption 取正文，Layout 取 summary.caption。"""
    prompt = shot.get("raw_prompt") or shot.get("prompt") or ""
    if not shot.get("is_layout"):
        return prompt
    try:
        obj = json.loads(prompt)
    except Exception:
        try:
            obj = json.loads(shot.get("prompt") or "")
        except Exception:
            return ""
    summary = obj.get("summary") if isinstance(obj, dict) else None
    if isinstance(summary, dict) and isinstance(summary.get("caption"), str):
        return summary["caption"]
    for _, value in _iter_layout_strings(obj):
        if len(value) >= 40:
            return value
    return ""


def _common_prefix(strings: list[str]) -> str:
    if not strings:
        return ""
    prefix = strings[0]
    for value in strings[1:]:
        i = 0
        while i < min(len(prefix), len(value)) and prefix[i] == value[i]:
            i += 1
        prefix = prefix[:i]
        if not prefix:
            break
    return prefix


def _trim_style_prefix(prefix: str) -> str:
    prefix = prefix.rstrip("\r\n")
    if not prefix:
        return ""
    if len(prefix) > 500:
        cut = prefix[:500]
        marks = list(re.finditer(r"[.!?](?=\s|$)", cut))
        if marks:
            cut = cut[: marks[-1].end()]
        prefix = cut
    if prefix and not prefix[-1].isspace() and prefix[-1] not in ".!?;,":
        cut = max(prefix.rfind(" "), prefix.rfind("\n"))
        if cut > 8:
            prefix = prefix[: cut + 1]
    return prefix


def _style_shot_strings(shots: list[dict]) -> list[str]:
    return [text for text in (style_prompt_text(s) for s in shots) if text]


def collect_style_prefixes(shots: list[dict], anchors_text: str,
                           explicit=None, anchor_num: int | None = None) -> list[dict]:
    """收集旧画风前缀。默认从所有提示词的公共前缀里取，不依赖锚点文本。"""
    strings = _style_shot_strings(shots)
    candidates: list[str] = []
    if explicit:
        values = [explicit] if isinstance(explicit, str) else list(explicit)
        for value in values:
            value = str(value).replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
            if value:
                candidates.append(value)
    common = _trim_style_prefix(_common_prefix(strings))
    if len(common) >= 8:
        candidates.append(common)
    if anchors_text and anchor_num is not None:
        region = _anchor_region(anchors_text, anchor_num)
        if region:
            m, end = region
            blocks = ANCHOR_BLOCK_RE.findall(anchors_text[m.start():end])
            if blocks and len(blocks[0]) >= 8:
                candidates.append(blocks[0].strip("\n"))

    seen = set()
    out = []
    for value in candidates:
        if not value or value in seen:
            continue
        seen.add(value)
        matched = sum(
            1 for text in strings
            if text.startswith(value) or text.lstrip().startswith(value)
        )
        if matched:
            out.append({"text": value, "length": len(value), "matched": matched})
    out.sort(key=lambda item: item["length"], reverse=True)
    return out


def _strip_leading_style(text: str, prefixes: list[str], new_prefix: str):
    lead = text[: len(text) - len(text.lstrip())]
    body = text[len(lead):]
    for prefix in prefixes:
        if body.startswith(prefix):
            rest = body[len(prefix):].lstrip()
            if rest:
                return lead + new_prefix + rest, prefix
            return lead + new_prefix.rstrip(), prefix
    return None, None


def _replace_layout_style(text: str, prefixes: list[str], new_prefix: str):
    try:
        obj = json.loads(text)
    except Exception as e:
        return None, {"error": f"JSON 解析失败：{e}"}
    stats = {"changed": 0, "non_leading": 0}

    def walk(node):
        if isinstance(node, str):
            new_value, _ = _strip_leading_style(node, prefixes, new_prefix)
            if new_value is not None:
                stats["changed"] += 1
                return new_value
            if any(prefix in node for prefix in prefixes):
                stats["non_leading"] += 1
            return node
        if isinstance(node, dict):
            return {key: walk(value) for key, value in node.items()}
        if isinstance(node, list):
            return [walk(value) for value in node]
        return node

    new_obj = walk(obj)
    if not stats["changed"]:
        return None, {**stats, "error": "Layout 里没有找到开头处的旧画风前缀"}
    return json.dumps(new_obj, ensure_ascii=False, separators=(",", ": ")), stats


def replace_story_prompts(shots: list[dict], prefixes: list[str], new_prefix: str) -> dict:
    caption = {"total": 0, "replaced": 0, "anomalies": []}
    layout = {"total": 0, "replaced": 0, "strings_changed": 0,
              "json_valid": 0, "non_leading": 0, "anomalies": []}
    for shot in shots:
        content = shot["raw_prompt"]
        if shot["form"] == "Layout":
            layout["total"] += 1
            new_content, info = _replace_layout_style(content, prefixes, new_prefix)
            if new_content is None:
                layout["anomalies"].append({"code": shot["id"], "reason": info.get("error", "")})
                continue
            json.loads(new_content)
            layout["replaced"] += 1
            layout["json_valid"] += 1
            layout["strings_changed"] += info.get("changed", 0)
            layout["non_leading"] += info.get("non_leading", 0)
        else:
            caption["total"] += 1
            new_content, _ = _strip_leading_style(content, prefixes, new_prefix)
            if new_content is None:
                caption["anomalies"].append({"code": shot["id"], "reason": "镜头没有检测到旧画风前缀"})
                continue
            caption["replaced"] += 1
        shot["raw_prompt"] = new_content
    return {"caption_prompts": caption, "layout_prompts": layout}


def replace_global_style_row(story_text: str, row: str) -> tuple[str, dict]:
    m = STYLE_ROW_RE.search(story_text)
    if m:
        before = m.group(0)
        return (
            story_text[: m.start()] + row + story_text[m.end():],
            {"found": True, "inserted": False, "before": before, "after": row},
        )
    header = re.search(r"^\| 项 \| 约定 \|\s*\n\|[-| :]+\|\s*$", story_text, re.M)
    if header:
        pos = header.end()
        return (
            story_text[:pos] + "\n" + row + story_text[pos:],
            {"found": False, "inserted": True, "before": "", "after": row},
        )
    return story_text, {"found": False, "inserted": False, "before": "", "after": row}


def replace_h1_title(text: str, title: str, suffix: str) -> tuple[str, bool]:
    parts = text.split("\n", 1)
    if re.fullmatch(r"# .+?" + re.escape(suffix), parts[0].strip()):
        parts[0] = f"# {title}{suffix}"
        return "\n".join(parts), True
    return text, False


def _anchor_region(anchors_text: str, num: int):
    matches = list(ANCHOR_RE.finditer(anchors_text))
    for i, m in enumerate(matches):
        if int(m.group(1)) == num:
            end = matches[i + 1].start() if i + 1 < len(matches) else len(anchors_text)
            return m, end
    return None


def find_style_anchor(anchors_text: str, style_values: list[str],
                      explicit_num: int | None = None) -> tuple[int | None, str | None]:
    if explicit_num is not None:
        region = _anchor_region(anchors_text, int(explicit_num))
        if not region:
            raise ValueError(f"锚点 §{int(explicit_num)} 不存在")
        return int(explicit_num), region[0].group(2).strip()

    refs = []
    for value in style_values:
        refs.extend(int(n) for n in ANCHOR_REF_RE.findall(value))
    if refs:
        from collections import Counter
        num = Counter(refs).most_common(1)[0][0]
        region = _anchor_region(anchors_text, num)
        if region:
            return num, region[0].group(2).strip()

    matches = list(ANCHOR_RE.finditer(anchors_text))
    titled = [
        (int(m.group(1)), m.group(2).strip())
        for m in matches
        if re.search(r"画风|style", m.group(2), re.I)
    ]
    if titled:
        titled.sort(key=lambda item: item[0])
        return titled[0]
    return None, None


def other_style_anchors(anchors_text: str, exclude_num: int | None) -> list[dict]:
    out = []
    for m in ANCHOR_RE.finditer(anchors_text):
        num = int(m.group(1))
        title = m.group(2).strip()
        if exclude_num is not None and num == exclude_num:
            continue
        if re.search(r"画风|style|强化|Layout 写法", title, re.I):
            out.append({"num": num, "title": title})
    return out


def build_style_anchor_body(style: dict) -> str:
    body = (style.get("anchor_body") or "").strip("\n")
    if body:
        body = re.sub(r"\n\s*-{3,}\s*$", "", body).rstrip("\n")
        return body
    parts = []
    description = (style.get("description") or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
    if description.strip():
        parts.append(description.strip("\n"))
    parts.append("```text\n" + style["prompt"] + "\n```")
    parts.append("> 放在正向内容最前；不要再叠加任何画风形容词、媒介补充或质量词。")
    return "\n\n".join(parts)


def replace_or_create_style_anchor(anchors_text: str, num: int | None,
                                   title: str, body: str) -> tuple[str, dict]:
    if num is not None:
        region = _anchor_region(anchors_text, num)
        if region:
            m, end = region
            matches = list(ANCHOR_RE.finditer(anchors_text))
            index = next(i for i, x in enumerate(matches) if int(x.group(1)) == num)
            seg = anchors_text[m.start():end]
            has_sep = bool(re.search(r"\n-{3,}\s*$", seg))
            new_seg = f"## {num}. {title}\n\n{body}\n\n"
            if has_sep or index + 1 < len(matches):
                new_seg += "---\n\n"
            return (
                anchors_text[: m.start()] + new_seg + anchors_text[end:],
                {"action": "replace", "num": num, "title": title,
                 "old_title": m.group(2).strip()},
            )

    nums = [int(m.group(1)) for m in ANCHOR_RE.finditer(anchors_text)]
    num = max(nums) + 1 if nums else 1
    base = anchors_text.rstrip("\n")
    if base and not re.search(r"-{3,}\s*$", base):
        base += "\n\n---"
    new_text = (base + "\n\n" if base else "") + f"## {num}. {title}\n\n{body}\n\n---\n"
    return new_text, {"action": "create", "num": num, "title": title, "old_title": None}


# --------------------------------------------------------------------------- #
# anchors: 每个故事自己的 prompt-anchors.md
# --------------------------------------------------------------------------- #


class AnchorStore:
    def __init__(self, store: "Store"):
        self.store = store
        self.path = store.anchors_path
        self.backup_dir = store.backup_dir
        self.hash: str | None = None

    # -- read --------------------------------------------------------------- #

    def _normalize(self, raw: bytes):
        text = raw.decode("utf-8")
        crlf = "\r\n" in text
        return text.replace("\r\n", "\n").replace("\r", "\n"), crlf

    def _parse_text(self, text: str) -> dict:
        matches = list(ANCHOR_RE.finditer(text))
        preamble = (text[: matches[0].start()] if matches else text).strip("\n")
        preamble = re.sub(r"\n*-{3,}\s*$", "", preamble).rstrip("\n")
        sections = []
        for i, m in enumerate(matches):
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            body = text[m.end():end].lstrip("\n").rstrip("\n")
            # 章节之间的 --- 属于分隔符，不放进正文
            body = re.sub(r"\n*-{3,}\s*$", "", body).rstrip("\n")
            sections.append(
                {
                    "num": int(m.group(1)),
                    "title": m.group(2).strip(),
                    "body": body,
                    "blocks": ANCHOR_BLOCK_RE.findall(body),
                }
            )
        refs = self._refs()
        for s in sections:
            codes = refs.get(s["num"], [])
            s["ref_codes"] = codes
            s["ref_count"] = len(codes)
        return {
            "file": str(self.path),
            "hash": self.hash,
            "preamble": preamble,
            "sections": sections,
        }

    def _refs(self) -> dict[int, list[str]]:
        out = defaultdict(list)
        for shot in structure.shots(structure.load(self.store.story_path)):
            fields = [shot[k] for k in ("style", "role", "story", "notes", "raw_prompt")]
            fields.extend(shot.get("details", {}).values())
            for num in dict.fromkeys(ANCHOR_REF_RE.findall("\n".join(fields))):
                out[int(num)].append(shot["code"])
        return dict(out)

    def load(self) -> dict:
        with self.store.lock:
            raw = self.path.read_bytes()
            self.hash = hashlib.sha1(raw).hexdigest()
            text, _ = self._normalize(raw)
            return self._parse_text(text)

    # -- write -------------------------------------------------------------- #

    def _read_for_write(self):
        raw = self.path.read_bytes()
        digest = hashlib.sha1(raw).hexdigest()
        if self.hash and digest != self.hash:
            raise AnchorsChanged("prompt-anchors.md 已在外部修改，请先刷新再编辑")
        text, crlf = self._normalize(raw)
        return text, crlf, raw

    def _backup(self, raw: bytes) -> Path:
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        dst = self.backup_dir / f"anchors-{stamp}.md"
        n = 1
        while dst.exists():
            dst = self.backup_dir / f"anchors-{stamp}-{n}.md"
            n += 1
        dst.write_bytes(raw)
        old = sorted(self.backup_dir.glob("anchors-*.md"), key=lambda p: p.stat().st_mtime, reverse=True)
        for p in old[20:]:
            try:
                p.unlink()
            except OSError:
                pass
        return dst

    def _write(self, text: str, crlf: bool, before: bytes) -> Path:
        backup = self._backup(before)
        out = text.replace("\n", "\r\n") if crlf else text
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            with open(tmp, "w", encoding="utf-8", newline="") as f:
                f.write(out)
            os.replace(tmp, self.path)
        except PermissionError:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise ValueError("prompt-anchors.md 被其他程序占用，请关闭编辑器后重试")
        self.hash = hashlib.sha1(out.encode("utf-8")).hexdigest()
        self.store.touch_meta()
        return backup

    @staticmethod
    def _region(md: str, num: int):
        matches = list(ANCHOR_RE.finditer(md))
        for i, m in enumerate(matches):
            if int(m.group(1)) == num:
                end = matches[i + 1].start() if i + 1 < len(matches) else len(md)
                return m, end, (int(m.group(1)), m.group(2).strip())
        return None

    def update(self, num: int, title: str | None = None, body: str | None = None) -> dict:
        with self.store.lock:
            text, crlf, raw = self._read_for_write()
            found = self._region(text, num)
            if not found:
                raise ValueError(f"锚点 §{num} 不存在")
            m, end, (_, old_title) = found
            segment = text[m.end():end]
            new_title = (title if title is not None else old_title).strip()
            if not new_title:
                raise ValueError("锚点标题不能为空")
            if body is None:
                new_body = re.sub(r"\n*-{3,}\s*$", "", segment.lstrip("\n").rstrip("\n")).rstrip("\n")
            else:
                new_body = body.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
            is_last = end == len(text)
            has_rule = bool(re.search(r"\n\s*-{3,}\s*$", segment))
            section = f"## {num}. {new_title}\n\n{new_body.strip()}\n"
            if has_rule:
                section += "\n---\n"
            if not is_last:
                section += "\n"
            new_text = text[: m.start()] + section + text[end:]
            backup = self._write(new_text, crlf, raw)
            return {**self._parse_text(new_text), "backup": str(backup)}

    def create(self, title: str, body: str = "", after: int | None = None) -> dict:
        title = (title or "").strip()
        if not title:
            raise ValueError("锚点标题不能为空")
        with self.store.lock:
            text, crlf, raw = self._read_for_write()
            nums = [int(m.group(1)) for m in ANCHOR_RE.finditer(text)]
            num = max(nums) + 1 if nums else 1
            if num in nums:
                raise ValueError(f"锚点 §{num} 已存在")
            body = (body or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")
            if not body.strip():
                body = "（待填）"
            block = f"## {num}. {title}\n\n{body}\n\n---\n"
            if after is not None:
                found = self._region(text, after)
                if not found:
                    raise ValueError(f"锚点 §{after} 不存在")
                insert_at = found[1]
                before = text[:insert_at].rstrip("\n")
                if before and not before.endswith("---"):
                    before += "\n\n---"
                suffix = text[insert_at:].lstrip("\n")
                new_text = before + "\n\n" + block + (("\n" + suffix) if suffix else "\n")
            else:
                before = text.rstrip("\n")
                if before and not before.endswith("---"):
                    before += "\n\n---"
                new_text = (before + "\n\n" if before else "") + block + "\n"
            backup = self._write(new_text, crlf, raw)
            return {**self._parse_text(new_text), "backup": str(backup), "num": num}

    def delete(self, num: int, force: bool = False) -> dict:
        with self.store.lock:
            text, crlf, raw = self._read_for_write()
            found = self._region(text, num)
            if not found:
                raise ValueError(f"锚点 §{num} 不存在")
            refs = self._refs().get(num, [])
            if refs and not force:
                raise ValueError(
                    f"锚点 §{num} 仍被 {len(refs)} 个镜头引用：{', '.join(refs)}；确认删除请加 force"
                )
            m, end, _ = found
            left = text[: m.start()].rstrip("\n")
            right = text[end:].lstrip("\n")
            if left and right:
                if not left.endswith("---"):
                    left += "\n\n---"
                new_text = left + "\n\n" + right
            else:
                new_text = (left + "\n\n" + right).strip("\n") + "\n"
            backup = self._write(new_text, crlf, raw)
            return {**self._parse_text(new_text), "backup": str(backup)}


# --------------------------------------------------------------------------- #
# store: 一个故事
# --------------------------------------------------------------------------- #


class Store:
    def __init__(self, library: "Library", meta: dict):
        self.library = library
        self.meta = meta
        self.id = meta["id"]
        self.dir = library.story_dir(self.id)
        self.story_path = self.dir / "structure.json"
        self.anchors_path = self.dir / (meta.get("anchors_file") or "prompt-anchors.md")
        self.images_dir = self.dir / (meta.get("images") or "images")
        self.exports_root = self.dir / (meta.get("exports") or "exports")
        self.export_dir = self.exports_root / "final"
        self.state_dir = self.dir / ".state"
        self.state_path = self.state_dir / "picks.json"
        self.cache_dir = self.state_dir / "cache"
        self.cache_path = self.cache_dir / "meta_cache_v2.json"
        self.backup_dir = self.state_dir / "backups"
        self.meta_path = self.dir / "story.json"
        self.lock = threading.RLock()
        self.story_hash = None
        self.payload = None
        self.meta_cache = _load_json(self.cache_path, {})
        self.saved = _load_json(self.state_path, {"assignments": {}, "picks": {}})
        self.saved.setdefault("assignments", {})
        self.saved.setdefault("picks", {})
        self.saved.setdefault("auto_assignments", {})
        self.anchors = AnchorStore(self)

    def touch_meta(self):
        self.meta["updated_at"] = _now()
        _write_json(self.meta_path, self.meta)

    def paths(self) -> dict:
        return {
            "story": str(self.story_path),
            "anchors": str(self.anchors_path),
            "images": str(self.images_dir),
            "export": str(self.export_dir),
            "state": str(self.state_dir),
        }

    def save(self):
        self.saved["updated_at"] = _now()
        _write_json(self.state_path, self.saved)

    def _meta_key(self, p: Path) -> str:
        st = p.stat()
        return f"{p.name}|{st.st_mtime_ns}|{st.st_size}"

    def thumb_path(self, name: str) -> Path:
        st = (self.images_dir / name).stat()
        key = hashlib.sha1(f"{name}|{st.st_mtime_ns}|{st.st_size}".encode()).hexdigest()[:20]
        return self.cache_dir / "thumbs" / f"{key}.webp"

    def scan(self) -> dict:
        with self.lock:
            raw = self.story_path.read_bytes()
            self.story_hash = hashlib.sha1(raw).hexdigest()
            data = structure.validate(json.loads(raw))
            shots = structure.shots(data)
            valid_codes = {s["code"] for s in shots}
            self.images_dir.mkdir(parents=True, exist_ok=True)
            files = sorted(
                [p for p in self.images_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS],
                key=lambda p: p.name.lower(),
            )
            by_code = defaultdict(list)
            groups = {}
            meta_cache = {}
            auto_count = 0
            manual_count = 0
            auto_assignments = self.saved["auto_assignments"]
            added_assignments = False
            templates = {}
            for pid, label in (("native", "原生"), ("fast", "加速")):
                try:
                    templates[label] = self.library.load_comfy_template(pid)
                except (ComfyError, OSError, ValueError):
                    pass

            for p in files:
                key = self._meta_key(p)
                meta = self.meta_cache.get(key)
                if not meta or "workflow" not in meta:
                    meta = read_png_meta(p)
                    meta["name"] = p.name
                meta_cache[key] = meta

                chosen = choose_prompt(meta["texts"], shots)
                img = {
                    "file": p.name,
                    "w": meta["size"][0],
                    "h": meta["size"][1],
                    "seed": meta["seed"],
                    "source": workflow_source(meta.get("workflow"), templates),
                    "mtime": meta["mtime"],
                    "embedded": chosen["prompt"],
                    "contained": bool(chosen["matched"]),
                }

                override = self.saved["assignments"].get(p.name, MISSING)
                auto = auto_assignments.get(p.name)
                if override is MISSING and p.name not in auto_assignments and chosen["matched"]:
                    auto = auto_assignments[p.name] = chosen["matched"]
                    added_assignments = True
                code = override if override is not MISSING else auto
                if code in valid_codes:
                    manual = override not in (MISSING, None)
                    img["attached"] = "manual" if manual else "auto"
                    if manual:
                        manual_count += 1
                    else:
                        auto_count += 1
                    by_code[code].append(img)
                else:
                    img["attached"] = None
                    gid = hashlib.sha1((chosen["prompt"] or p.name).encode("utf-8")).hexdigest()[:12]
                    g = groups.setdefault(gid, {"id": gid, "prompt": chosen["prompt"], "files": []})
                    g["files"].append(img)

            for g in groups.values():
                g["files"].sort(key=lambda x: (x["mtime"], x["file"]))

            out_shots = []
            for s in shots:
                imgs = sorted(by_code.get(s["code"], []), key=lambda x: (x["mtime"], x["file"]))
                picked = self.saved["picks"].get(s["code"])
                if picked and not any(i["file"] == picked for i in imgs):
                    picked = None
                out_shots.append({**s, "images": imgs, "picked": picked})

            group_list = sorted(groups.values(), key=lambda g: (-len(g["files"]), g["files"][0]["file"]))
            attached = auto_count + manual_count
            picked_count = sum(1 for s in out_shots if s["picked"])
            try:
                anchor_count = len(ANCHOR_RE.findall(self.anchors_path.read_text(encoding="utf-8")))
            except Exception:
                anchor_count = 0
            self.payload = {
                "story": self.meta,
                "story_path": str(self.story_path),
                "images_dir": str(self.images_dir),
                "paths": self.paths(),
                "acts": structure.acts(data),
                "shots": out_shots,
                "groups": group_list,
                "stats": {
                    "shots": len(out_shots),
                    "images": len(files),
                    "auto": auto_count,
                    "manual": manual_count,
                    "attached": attached,
                    "unmatched": len(files) - attached,
                    "picked": picked_count,
                    "anchors": anchor_count,
                },
                "generated_at": time.time(),
            }
            self.meta_cache = meta_cache
            if added_assignments:
                self.save()
            _write_json(self.cache_path, meta_cache)
            return self.payload

    def get(self) -> dict:
        if self.payload is None:
            return self.scan()
        return self.payload

    def assign(self, files: list[str], code: str | None) -> dict:
        if code is not None and not any(s["code"] == code for s in self.get()["shots"]):
            raise ValueError("镜头不存在")
        existing = {p.name for p in self.images_dir.iterdir() if p.is_file()}
        with self.lock:
            for f in files:
                if f not in existing:
                    continue
                self.saved["assignments"][f] = code
                for c, picked in list(self.saved["picks"].items()):
                    if picked == f and c != code:
                        del self.saved["picks"][c]
            self.save()
            self.touch_meta()
        return self.scan()

    def pick(self, code: str, file: str) -> dict:
        if not (self.images_dir / file).is_file():
            raise ValueError("图片不存在")
        payload = self.get()
        shot = next((s for s in payload["shots"] if s["code"] == code), None)
        if shot is None:
            raise ValueError("镜头不存在")
        with self.lock:
            if not any(i["file"] == file for i in shot["images"]):
                self.saved["assignments"][file] = code
            self.saved["picks"][code] = file
            self.save()
            self.touch_meta()
        return self.scan()

    def _read_story(self):
        raw = self.story_path.read_bytes()
        if self.story_hash and hashlib.sha1(raw).hexdigest() != self.story_hash:
            raise StoryChanged("structure.json 已被外部修改，请重新扫描")
        return structure.validate(json.loads(raw)), raw

    def _commit_structure(self, data, raw):
        structure.validate(data)
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        backup = self.backup_dir / f"structure-{time.time_ns()}.json"
        backup.write_bytes(raw)
        _write_json(self.story_path, data)
        self.touch_meta()
        return backup

    def change_structure(self, action, body):
        with self.lock:
            data, raw = self._read_story()
            code = body.get("code")
            act_id = body.get("act_id")
            index = body.get("index")
            new_code = None
            if action == "add-act":
                structure.insert_act(data, body.get("title", ""), index)
            elif action == "update-act":
                structure.update_act(data, act_id, body.get("title", ""))
            elif action == "move-act":
                structure.move_act(data, act_id, index)
            elif action == "delete-act":
                structure.delete_act(data, act_id)
            elif action == "move-shot":
                structure.move_shot(data, code, act_id, index)
            elif action == "update-shot":
                _, shot = structure.find_shot(data, code)
                shot.update(self._shot_fields(body.get("panel", {}), shot))
            elif action == "add-shot":
                after = body.get("after")
                defaults = self.meta.get("defaults") or {}
                if after:
                    act, anchor = structure.find_shot(data, after)
                    if act_id is not None and act_id != act["id"]:
                        raise ValueError("插入位置不属于指定的幕")
                    if index is not None:
                        raise ValueError("请选择一种插入位置")
                    act_id = act["id"]
                    index = act["shots"].index(anchor) + 1
                    defaults = {k: anchor[k] for k in ("style", "role", "size", "form")
                                if anchor.get(k)}
                elif act_id is None:
                    act = data["acts"][-1] if data["acts"] else structure.insert_act(data, "新幕")
                    act_id = act["id"]
                panel = self._shot_fields(body.get("panel") or {}, defaults, creating=True)
                new_code = structure.insert_shot(data, act_id, panel, index)["id"]
            elif action == "delete-shot":
                saved = self._delete_structure_shot(data, code)
            else:
                raise ValueError("未知结构操作")
            backup = self._commit_structure(data, raw)
            if action == "delete-shot":
                try:
                    _write_json(self.state_path, saved)
                except OSError:
                    _write_text_bytes(self.story_path, raw.decode("utf-8"), False)
                    raise
                self.saved = saved
            state = self.scan()
            state["backup"] = str(backup)
            if new_code is not None:
                state["new_code"] = new_code
            return state

    def _delete_structure_shot(self, data, code):
        structure.delete_shot(data, code)
        shot = next(s for s in self.get()["shots"] if s["code"] == code)
        saved = copy.deepcopy(self.saved)
        for image in shot["images"]:
            saved["assignments"][image["file"]] = None
        saved["assignments"] = {
            name: None if target == code else target for name, target in saved["assignments"].items()
        }
        saved["picks"].pop(code, None)
        saved["auto_assignments"] = {
            name: target for name, target in saved["auto_assignments"].items() if target != code
        }
        saved["updated_at"] = _now()
        return saved

    @staticmethod
    def _shot_fields(panel, existing, creating=False):
        allowed = ("title", "story", "notes", "size", "status", "style", "role", "form")
        if not isinstance(panel, dict) or any(key not in (*allowed, "prompt") for key in panel):
            raise ValueError("镜头字段无效")
        defaults = {"title": "新画面", "story": "", "notes": "", "size": "1536×1024",
                    "status": "候选", "style": "", "role": "", "form": "Caption"}
        fields = {k: str(panel.get(k, existing.get(k, defaults[k]))).strip() for k in allowed}
        prompt = panel.get("prompt", existing.get("raw_prompt", ""))
        if not isinstance(prompt, str):
            raise ValueError("提示词必须是文本")
        prompt = prompt.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
        if not fields["title"]:
            raise ValueError("镜头标题不能为空")
        if "form" not in panel and ("prompt" in panel or creating):
            fields["form"] = "Layout" if prompt.lstrip().startswith("{") else "Caption"
        if creating and not prompt.strip() and "form" not in panel:
            fields["form"] = "Caption"
        if fields["form"] not in ("Caption", "Layout"):
            raise ValueError("形式只能是 Caption 或 Layout")
        if fields["form"] == "Layout":
            try:
                if not isinstance(json.loads(prompt), dict):
                    raise ValueError()
            except ValueError:
                raise ValueError("Layout 提示词必须是 JSON 对象") from None
        elif prompt.lstrip().startswith("{"):
            raise ValueError("Layout 提示词需要 Layout 形式")
        fields["raw_prompt"] = prompt
        return fields

    def set_prompt(self, code, prompt):
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("提示词不能为空")
        return self.change_structure("update-shot", {"code": code, "panel": {"prompt": prompt}})

    def export(self) -> dict:
        with self.lock:
            picks = [(shot, shot["picked"]) for shot in self.get()["shots"] if shot["picked"]]
            if not picks:
                raise ValueError("还没有定稿图")
            final_dir = self.export_dir
            final_dir.mkdir(parents=True, exist_ok=True)
            previous_names = {item["copied_to"] for item in self.export_info()["manifest"]
                              if "copied_to" in item}

            with tempfile.TemporaryDirectory(dir=final_dir) as temp_dir:
                staging = Path(temp_dir)
                manifest = []
                for shot, file in picks:
                    src = self.images_dir / file
                    dst = staging / f"{shot['code']}__{file}"
                    shutil.copy2(src, dst)
                    img = next((i for i in shot["images"] if i["file"] == file), {})
                    manifest.append(
                        {
                            "story": self.id,
                            "code": shot["code"],
                            "title": shot["title"],
                            "form": shot["form"],
                            "size": shot["size"],
                            "status": shot["status"],
                            "file": file,
                            "copied_to": dst.name,
                            "label": shot["label"],
                            "seed": img.get("seed"),
                            "source": img.get("source", "未知"),
                            "width": img.get("w"),
                            "height": img.get("h"),
                            "prompt": shot["prompt"],
                            "embedded_prompt": img.get("embedded", ""),
                        }
                    )
                lines = [
                    f"# {self.meta.get('title') or self.id} · 定稿清单",
                    "",
                    f"导出时间：{_now()}",
                    "",
                    "| 镜头 | 标题 | 定稿文件 | 尺寸 |",
                    "|---|---|---|---|",
                ]
                for m in manifest:
                    lines.append(f"| {m['code']} | {m['title']} | `{m['file']}` | {m['size']} |")
                (staging / "选图清单.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
                _write_json(staging / "manifest.json", manifest)
                current_names = {item["copied_to"] for item in manifest}
                for name in sorted(current_names):
                    os.replace(staging / name, final_dir / name)
                os.replace(staging / "选图清单.md", final_dir / "选图清单.md")
                os.replace(staging / "manifest.json", final_dir / "manifest.json")

            for name in previous_names - current_names:
                old = final_dir / name
                if old.is_file():
                    old.unlink()
            return {
                "dir": str(final_dir),
                "count": len(manifest),
                "manifest": str(final_dir / "manifest.json"),
            }

    def export_info(self) -> dict:
        final_dir = self.export_dir
        saved = _load_json(final_dir / "manifest.json", [])
        manifest = []
        for item in saved if isinstance(saved, list) else []:
            if not isinstance(item, dict):
                continue
            copied_to = item.get("copied_to")
            item.pop("copied_to", None)
            if isinstance(copied_to, str) and copied_to:
                # Earlier exports stored an absolute path from the exporting device.
                windows_path = PureWindowsPath(copied_to)
                name = windows_path.name if windows_path.is_absolute() else PurePosixPath(copied_to).name
                if name and name != ".." and Path(name).name == name:
                    item["copied_to"] = name
            manifest.append(item)
        return {"dir": str(final_dir), "count": len(manifest), "manifest": manifest}


# --------------------------------------------------------------------------- #
# ComfyUI 生图
# --------------------------------------------------------------------------- #

COMFY_DEFAULT_URL = "http://127.0.0.1:18188"
COMFY_TEMPLATE_DEFAULT = "comfy/workflow.json"
SEED_MAX = 2 ** 53 - 1


class ComfyError(Exception):
    """ComfyUI 不可用、模板不对，或执行失败。"""


def parse_size(text: str) -> tuple[int, int] | None:
    m = re.search(r"(\d+)\s*[×xX*]\s*(\d+)", text or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def _comfy_error_text(payload) -> str:
    if not isinstance(payload, dict):
        return ""
    err = payload.get("error")
    parts = []
    if isinstance(err, dict):
        msg = err.get("message") or err.get("type")
        if msg:
            parts.append(str(msg))
    elif err:
        parts.append(str(err))
    for nid, ne in (payload.get("node_errors") or {}).items():
        if not isinstance(ne, dict):
            continue
        for e in ne.get("errors") or []:
            msg = e.get("message") or e.get("details") or e.get("type")
            if msg:
                parts.append(f"节点 {nid}（{ne.get('class_type') or '?'}）：{msg}")
    return "；".join(dict.fromkeys(parts))


def _history_images(entry: dict) -> list[dict]:
    out = []
    for node_out in (entry.get("outputs") or {}).values():
        if not isinstance(node_out, dict):
            continue
        for im in node_out.get("images") or []:
            if isinstance(im, dict) and im.get("filename"):
                if (im.get("type") or "output") == "output":
                    out.append(im)
    return out


def _execution_error(status: dict) -> str | None:
    for item in status.get("messages") or []:
        if not isinstance(item, list) or len(item) < 2:
            continue
        if item[0] == "execution_error" and isinstance(item[1], dict):
            d = item[1]
            msg = d.get("exception_message") or d.get("exception_type") or "ComfyUI 执行出错"
            node = d.get("node_id")
            return f"节点 {node}：{msg}" if node else str(msg)
    if status.get("status_str") and status.get("status_str") != "success":
        return str(status.get("status_str"))
    return None


class ComfyClient:
    """直连 ComfyUI。

    不用 urllib：Python 3.10 的 urllib 会给每个请求加 `Connection: close`，
    部分端口映射/反代遇到这个头会直接断连；http.client 不主动加，行为稳定。
    """

    def __init__(self, base: str, timeout: float = 30):
        self.base = (base or COMFY_DEFAULT_URL).rstrip("/")
        split = urllib.parse.urlsplit(self.base)
        if split.scheme not in ("http", "https") or not split.hostname:
            raise ComfyError(f"ComfyUI 地址不合法：{self.base}")
        self.https = split.scheme == "https"
        self.host = split.hostname
        self.port = split.port or (443 if self.https else 80)
        self.base_path = split.path.rstrip("/")
        self.timeout = timeout
        self.client_id = uuid.uuid4().hex

    def _open(self, path: str, payload=None, timeout: float | None = None):
        body = None
        headers = {}
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        cls = http.client.HTTPSConnection if self.https else http.client.HTTPConnection
        conn = cls(self.host, self.port, timeout=timeout or self.timeout)
        try:
            conn.request(
                "POST" if body is not None else "GET",
                self.base_path + path, body=body, headers=headers,
            )
            return conn, conn.getresponse()
        except TimeoutError as e:
            conn.close()
            raise ComfyError(f"ComfyUI 超时（{self.base}）") from e
        except (OSError, http.client.HTTPException) as e:
            conn.close()
            raise ComfyError(f"连不上 ComfyUI（{self.base}）：{e}") from e

    def _read(self, conn, resp, what: str = "ComfyUI") -> bytes:
        try:
            raw = resp.read()
            status = resp.status
        except (TimeoutError, OSError, http.client.HTTPException) as e:
            raise ComfyError(f"{what} 读取响应失败：{e}") from e
        finally:
            conn.close()
        if status >= 400:
            detail = ""
            try:
                detail = _comfy_error_text(json.loads(raw))
            except Exception:
                detail = raw.decode("utf-8", "replace")[:400]
            raise ComfyError(detail or f"HTTP {status}")
        return raw

    def request(self, path: str, payload=None, timeout: float | None = None) -> dict:
        conn, resp = self._open(path, payload, timeout)
        raw = self._read(conn, resp)
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except Exception as e:
            raise ComfyError(f"ComfyUI 返回值不是 JSON：{raw[:200]!r}") from e

    def health(self) -> dict:
        data = self.request("/system_stats", timeout=3)
        system = data.get("system") or {}
        return {
            "online": True,
            "version": system.get("comfyui_version"),
            "devices": [
                {"name": d.get("name"), "vram_total": d.get("vram_total"), "vram_free": d.get("vram_free")}
                for d in (data.get("devices") or []) if isinstance(d, dict)
            ],
        }

    def submit(self, workflow: dict) -> str:
        data = self.request("/prompt", {"prompt": workflow, "client_id": self.client_id})
        pid = data.get("prompt_id")
        if not pid:
            raise ComfyError(_comfy_error_text(data) or "ComfyUI 没有返回 prompt_id")
        return str(pid)

    def queue(self) -> tuple[list[str], list[str]]:
        data = self.request("/queue", timeout=4)

        def ids(items):
            return [
                str(item[1]) for item in (items or [])
                if isinstance(item, list) and len(item) > 1 and isinstance(item[1], str)
            ]

        return ids(data.get("queue_running")), ids(data.get("queue_pending"))

    def history(self, prompt_id: str) -> dict:
        data = self.request(f"/history/{urllib.parse.quote(prompt_id)}", timeout=6)
        entry = data.get(prompt_id)
        return entry if isinstance(entry, dict) else {}

    def fetch(self, image: dict) -> bytes:
        qs = urllib.parse.urlencode({
            "filename": image.get("filename") or "",
            "subfolder": image.get("subfolder") or "",
            "type": image.get("type") or "output",
        })
        conn, resp = self._open("/view?" + qs, timeout=90)
        return self._read(conn, resp, "ComfyUI 图片")


def _workflow_nodes(workflow: dict) -> dict[str, dict]:
    return {
        str(k): v for k, v in workflow.items()
        if isinstance(v, dict) and v.get("class_type")
    }


def find_prompt_target(workflow: dict, shots: list[dict]) -> dict | None:
    """找存放正面提示词的节点：优先与台账提示词精确相等的文本。"""
    best = None
    for nid, node in _workflow_nodes(workflow).items():
        for key, value in (node.get("inputs") or {}).items():
            if not isinstance(value, str) or len(value.strip()) < 40:
                continue
            text = norm_ws(value)
            hit = next((s for s in shots if s.get("prompt") and s["prompt"] in text), None)
            if not hit:
                continue
            score = (1 if text == hit["prompt"] else 0, len(hit["prompt"]))
            if best is None or score > best[0]:
                best = (score, {"node": nid, "key": key})
    if best:
        return best[1]

    # 兜底：最长的、不像负面提示词的文本
    bad = ("worst quality", "low quality", "blurry", "watermark", "bad anatomy")
    longest = None
    for nid, node in _workflow_nodes(workflow).items():
        for key, value in (node.get("inputs") or {}).items():
            if not isinstance(value, str):
                continue
            low = value.strip().lower()
            if len(low) < 120 or any(low.startswith(b) for b in bad):
                continue
            if longest is None or len(value) > longest[0]:
                longest = (len(value), {"node": nid, "key": key})
    return longest[1] if longest else None


def find_size_target(workflow: dict, width: int, height: int) -> dict | None:
    exact, latent = [], []
    for nid, node in _workflow_nodes(workflow).items():
        ins = node.get("inputs") or {}
        if not isinstance(ins.get("width"), int) or not isinstance(ins.get("height"), int):
            continue
        target = {"node": nid, "width": "width", "height": "height"}
        if "batch_size" in ins:
            target["batch"] = "batch_size"
        wh = (ins["width"], ins["height"])
        ctype = (node.get("class_type") or "").lower()
        if wh in ((width, height), (height, width)):
            exact.append(target)
        elif "latent" in ctype or "empty" in ctype:
            latent.append(target)
    exact.sort(key=lambda t: 0 if t.get("batch") else 1)
    return (exact or latent or [None])[0]


def find_seed_target(workflow: dict) -> dict | None:
    nodes = _workflow_nodes(workflow)

    def seed_of(nid: str) -> dict | None:
        ins = (nodes.get(nid) or {}).get("inputs") or {}
        for key in ("seed", "noise_seed"):
            value = ins.get(key)
            if isinstance(value, int):
                return {"node": nid, "key": key}
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str):
                src_ins = (nodes.get(value[0]) or {}).get("inputs") or {}
                for k2 in ("seed", "noise_seed"):
                    if isinstance(src_ins.get(k2), int):
                        return {"node": value[0], "key": k2}
        return None

    for nid, node in nodes.items():
        if node.get("class_type") in ("KSampler", "KSamplerAdvanced", "SamplerCustom", "RandomNoise"):
            target = seed_of(nid)
            if target:
                return target
    for nid, node in nodes.items():
        if "seed" in (node.get("class_type") or "").lower():
            target = seed_of(nid)
            if target:
                return target
    for nid in nodes:
        target = seed_of(nid)
        if target:
            return target
    return None


def extract_comfy_template(library_root: Path, image: Path,
                           node: str | None = None, key: str | None = None) -> dict:
    """从 ComfyUI 输出的 PNG 里抽出 API workflow 和三个注入点。"""
    story_dir = None
    for parent in image.parents:
        if (parent / "story.json").is_file():
            story_dir = parent
            break
    shots: list[dict] = []
    if story_dir is not None:
        shots = structure.shots(structure.load(story_dir / "structure.json"))

    try:
        with Image.open(image) as im:
            width, height = im.size
            raw = im.info.get("prompt")
    except Exception as e:
        raise ValueError(f"读不了这张图：{e}") from e
    if not raw:
        raise ValueError("这张 PNG 没有内嵌 ComfyUI workflow（prompt 元数据）")
    try:
        workflow = json.loads(raw)
    except Exception as e:
        raise ValueError(f"内嵌 workflow 不是合法 JSON：{e}") from e
    if not isinstance(workflow, dict):
        raise ValueError("内嵌 workflow 格式不对")

    if node:
        nid = str(node)
        ins = ((workflow.get(nid) or {}).get("inputs") or {})
        choose = key if key and isinstance(ins.get(key), str) else None
        if choose is None:
            strings = [(len(v), k) for k, v in ins.items() if isinstance(v, str)]
            if not strings:
                raise ValueError(f"节点 {nid} 里没有文本输入")
            choose = max(strings)[1]
        prompt_target = {"node": nid, "key": choose}
    else:
        prompt_target = find_prompt_target(workflow, shots)
    if not prompt_target:
        raise ValueError("没能定位提示词节点；请用 --node 指定节点编号")
    size_target = find_size_target(workflow, width, height)
    seed_target = find_seed_target(workflow)

    return {
        "version": 1,
        "source_image": str(image.relative_to(library_root)).replace("\\", "/"),
        "created_at": _now(),
        "image_size": [width, height],
        "prompt": prompt_target,
        "size": size_target,
        "seed": seed_target,
        "workflow": workflow,
    }


def inject_workflow(template: dict, prompt: str, size: tuple[int, int] | None,
                    seed: int, batch: int = 1) -> dict:
    workflow = copy.deepcopy(template.get("workflow") or {})
    if not isinstance(workflow, dict):
        raise ComfyError("生图模板里的 workflow 不是对象")

    def node_at(spec: dict, what: str) -> dict:
        node = workflow.get(str(spec.get("node")))
        if not isinstance(node, dict):
            raise ComfyError(f"生图模板缺少{what}节点；请重新运行 comfy-init")
        node.setdefault("inputs", {})
        return node

    target = template.get("prompt") or {}
    if not target:
        raise ComfyError("生图模板没有提示词节点；请重新运行 comfy-init")
    node_at(target, "提示词")["inputs"][target.get("key") or "prompt"] = prompt

    size_target = template.get("size")
    if size and size_target:
        node = node_at(size_target, "尺寸")
        node["inputs"][size_target.get("width") or "width"] = size[0]
        node["inputs"][size_target.get("height") or "height"] = size[1]
        if batch > 1 and size_target.get("batch"):
            node["inputs"][size_target["batch"]] = batch

    seed_target = template.get("seed")
    if seed_target:
        node_at(seed_target, "seed")["inputs"][seed_target.get("key") or "seed"] = seed

    return workflow


# --------------------------------------------------------------------------- #
# library: 故事列表与创建/归档
# --------------------------------------------------------------------------- #


ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,40}$")
RESERVED_IDS = {"_trash", "trash", ".", ".."}


class Library:
    def __init__(self, root: Path):
        self.root = root.resolve()
        cfg_path = self.root / "library.json"
        self.config = _load_json(cfg_path, {})
        self.config_path = cfg_path
        self.stories_dir = (self.root / (self.config.get("stories_dir") or "stories")).resolve()
        self.knowledge_dir = (self.root / (self.config.get("knowledge_dir") or "knowledge")).resolve()
        self.templates_dir = (self.root / (self.config.get("templates_dir") or "templates")).resolve()
        self.default_story = self.config.get("default_story") or None
        self.port = int(self.config.get("port") or 8790)
        self.lock = threading.RLock()
        self.stores: dict[str, Store] = {}
        self.stories_dir.mkdir(parents=True, exist_ok=True)
        self.jobs: dict[str, dict] = {}
        self.jobs_lock = threading.Lock()
        self._template_cache = {}

    # -- ComfyUI 配置 / 模板 ------------------------------------------------ #

    def comfy_config(self) -> dict:
        cfg = self.config.get("comfy")
        if not isinstance(cfg, dict):
            cfg = {}
        try:
            timeout = int(cfg.get("timeout") or 900)
        except (TypeError, ValueError):
            timeout = 900

        raw_profiles = cfg.get("profiles")
        if not isinstance(raw_profiles, dict) or not raw_profiles:
            raw_profiles = {"native": {"label": "原生", "template": COMFY_TEMPLATE_DEFAULT}}
        profiles = {}
        for pid, spec in raw_profiles.items():
            if not isinstance(spec, dict):
                continue
            pid = str(pid)
            profiles[pid] = {
                "id": pid,
                "label": str(spec.get("label") or pid),
                "template": str(spec.get("template") or COMFY_TEMPLATE_DEFAULT),
                "description": str(spec.get("description") or ""),
            }
        default = str(cfg.get("default_profile") or "")
        if default not in profiles:
            default = next(iter(profiles), "")
        return {
            "url": str(cfg.get("url") or COMFY_DEFAULT_URL).rstrip("/"),
            "timeout": timeout,
            "default_profile": default,
            "profiles": profiles,
        }

    def set_comfy_port(self, port: int) -> dict:
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("端口必须是 1 到 65535 之间的整数")
        with self.lock:
            cfg = self.config.get("comfy")
            if not isinstance(cfg, dict):
                cfg = {}
            parsed = urllib.parse.urlsplit(self.comfy_config()["url"])
            host = parsed.hostname
            if parsed.scheme not in ("http", "https") or not host:
                raise ValueError("请先在 library.json 中设置有效的 ComfyUI 地址")
            if ":" in host:
                host = f"[{host}]"
            userinfo, separator, _ = parsed.netloc.rpartition("@")
            url = parsed._replace(netloc=f"{userinfo}{separator}{host}:{port}").geturl()
            updated = {**self.config, "comfy": {**cfg, "url": url}}
            _write_json(self.config_path, updated)
            self.config = updated
        return self.comfy_info()

    def get_comfy_profile(self, profile: str | None = None) -> dict:
        cfg = self.comfy_config()
        pid = str(profile or cfg["default_profile"] or "").strip()
        spec = cfg["profiles"].get(pid)
        if not spec:
            names = "、".join(
                f"{p['id']}（{p['label']}）" for p in cfg["profiles"].values()
            ) or "无"
            raise ComfyError(f"生图工作流不存在：{pid or '(空)'}；可用：{names}")
        return spec

    def load_comfy_template(self, profile: str | None = None) -> dict:
        spec = self.get_comfy_profile(profile)
        path = (self.root / spec["template"]).resolve()
        if self.root not in path.parents:
            raise ComfyError(f"工作流「{spec['label']}」的模板路径越界")
        try:
            st = path.stat()
        except OSError:
            raise ComfyError(
                f"工作流「{spec['label']}」还没有模板：先运行 "
                f"python story_edit.py comfy-init --image <一张 ComfyUI 旧图> --profile {spec['id']}"
            ) from None
        key = (str(path), st.st_mtime_ns, st.st_size)
        cached = self._template_cache.get(str(path))
        if cached and cached[0] == key:
            return cached[1]
        data = _load_json(path, None)
        if not isinstance(data, dict) or not isinstance(data.get("workflow"), dict):
            raise ComfyError(f"工作流「{spec['label']}」的模板格式不对；请重新运行 comfy-init")
        self._template_cache[str(path)] = (key, data)
        return data

    def comfy_info(self) -> dict:
        cfg = self.comfy_config()
        out = {
            "configured": False,
            "url": cfg["url"],
            "online": False,
            "error": None,
            "health_error": None,
            "default_profile": cfg["default_profile"],
            "profiles": [],
        }
        for pid, spec in cfg["profiles"].items():
            item = {
                "id": pid,
                "label": spec["label"],
                "template": spec["template"],
                "description": spec["description"],
                "default": pid == cfg["default_profile"],
                "configured": False,
                "error": None,
                "source_image": None,
                "prompt": None,
                "size": None,
                "seed": None,
                "batch": False,
            }
            try:
                tpl = self.load_comfy_template(pid)
                item.update(
                    configured=True,
                    source_image=tpl.get("source_image"),
                    prompt=tpl.get("prompt"),
                    size=tpl.get("size"),
                    seed=tpl.get("seed"),
                    batch=bool((tpl.get("size") or {}).get("batch")),
                )
                out["configured"] = True
            except Exception as e:
                item["error"] = str(e)
            out["profiles"].append(item)

        if not out["configured"]:
            errors = [p["error"] for p in out["profiles"] if p.get("error")]
            out["error"] = errors[0] if errors else "还没有配置生图工作流"

        default_item = next(
            (p for p in out["profiles"] if p["id"] == cfg["default_profile"]), None
        )
        if default_item:
            out["template"] = default_item["template"]
            out["source_image"] = default_item["source_image"]
            out["prompt"] = default_item["prompt"]
            out["size"] = default_item["size"]
            out["seed"] = default_item["seed"]
            out["batch"] = default_item["batch"]
        try:
            client = ComfyClient(cfg["url"])
            out.update(client.health())
            running, pending = client.queue()
            out.update(queue_running=len(running), queue_pending=len(pending))
        except Exception as e:
            out["health_error"] = str(e)
        return out

    def init_comfy_template(self, image: str, url: str | None = None,
                            name: str | None = None, node: str | None = None,
                            key: str | None = None, profile: str | None = None,
                            label: str | None = None, description: str | None = None) -> dict:
        if not image:
            raise ValueError("缺少 image")
        path = Path(image)
        path = (path if path.is_absolute() else self.root / path).resolve()
        if self.root not in path.parents:
            raise ValueError("图片必须在本项目目录内")
        if not path.is_file():
            raise ValueError(f"图片不存在：{image}")
        profile_id = (profile or name or "native").strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,31}", profile_id):
            raise ValueError("工作流 profile 只能用小写字母、数字和连字符，最多 32 位")

        tpl = extract_comfy_template(self.root, path, node, key)
        tpl["name"] = safe_name(name or profile_id) or profile_id
        rel = f"comfy/{tpl['name']}.json"
        _write_json(self.root / rel, tpl)

        with self.lock:
            cfg = self.config.get("comfy")
            if not isinstance(cfg, dict):
                cfg = {}
            profiles = cfg.get("profiles")
            if not isinstance(profiles, dict):
                profiles = {}
            old = profiles.get(profile_id) or {}
            default_label = {"native": "原生", "fast": "加速"}.get(profile_id, profile_id)
            profiles[profile_id] = {
                "label": (label or default_label).strip(),
                "template": rel,
            }
            if description:
                profiles[profile_id]["description"] = str(description).strip()
            elif old.get("description"):
                profiles[profile_id]["description"] = old["description"]
            cfg["profiles"] = profiles
            default = cfg.get("default_profile")
            if default not in profiles:
                default = "native" if "native" in profiles else profile_id
            cfg["default_profile"] = default
            cfg["url"] = (url or cfg.get("url") or COMFY_DEFAULT_URL).rstrip("/")
            cfg.setdefault("timeout", 900)
            self.config["comfy"] = cfg
            self._save_config()
            self._template_cache = {}
        return {
            "profile": profile_id,
            "template": rel,
            "prompt": tpl["prompt"],
            "size": tpl["size"],
            "seed": tpl["seed"],
            "image_size": tpl["image_size"],
            "comfy": self.comfy_info(),
        }

    # -- 生成任务 ----------------------------------------------------------- #

    def _job_view_locked(self, job: dict) -> dict:
        out = {k: copy.deepcopy(v) for k, v in job.items() if k != "prompt"}
        start = job.get("started_at") or job.get("created_at") or time.time()
        out["elapsed"] = round((job.get("finished_at") or time.time()) - start, 1)
        return out

    def _job_view(self, job: dict) -> dict:
        with self.jobs_lock:
            return self._job_view_locked(job)

    def jobs_for(self, sid: str) -> list[dict]:
        with self.jobs_lock:
            jobs = [j for j in self.jobs.values() if j.get("story") == sid]
            jobs.sort(key=lambda j: j.get("created_at") or 0, reverse=True)
            return [self._job_view_locked(j) for j in jobs]

    def get_job(self, sid: str, job_id: str) -> dict | None:
        with self.jobs_lock:
            job = self.jobs.get(job_id)
            if not job or job.get("story") != sid:
                return None
            return self._job_view_locked(job)

    def _prune_jobs_locked(self):
        if len(self.jobs) <= 200:
            return
        for jid, job in list(self.jobs.items()):
            if job.get("status") in ("done", "error"):
                del self.jobs[jid]
                if len(self.jobs) <= 150:
                    break

    def generate(self, sid: str, code: str, count: int = 1, seed: int | None = None,
                 width: int | None = None, height: int | None = None,
                 profile: str | None = None) -> dict:
        store = self.get(sid)
        payload = store.scan()
        shot = next((s for s in payload["shots"] if s["code"] == code), None)
        if shot is None:
            raise ValueError(f"镜头不存在：{code}")
        if not (shot.get("prompt") or "").strip():
            raise ValueError(f"{code} 的提示词为空")

        override = None
        if width is not None or height is not None:
            try:
                w, h = int(width), int(height)
            except (TypeError, ValueError):
                raise ValueError("尺寸必须是两个整数")
            if shot.get("is_layout"):
                raise ValueError("Layout 镜头的尺寸由 JSON 决定，不能单独指定")
            if not (8 <= w <= 8192 and 8 <= h <= 8192):
                raise ValueError("尺寸超出范围（8–8192）")
            if w % 8 or h % 8:
                raise ValueError("宽高必须是 8 的倍数")
            override = (w, h)

        profile_spec = self.get_comfy_profile(profile)
        tpl = self.load_comfy_template(profile_spec["id"])
        size = override or parse_size(shot.get("size") or "")
        if size is None and tpl.get("size"):
            node = (tpl.get("workflow") or {}).get(str(tpl["size"].get("node"))) or {}
            ins = node.get("inputs") or {}
            w = ins.get(tpl["size"].get("width") or "width")
            h = ins.get(tpl["size"].get("height") or "height")
            if isinstance(w, int) and isinstance(h, int):
                size = (w, h)
        try:
            count = max(1, int(count or 1))
        except (TypeError, ValueError):
            count = 1
        if seed is not None:
            try:
                seed = int(seed) % SEED_MAX
            except (TypeError, ValueError):
                seed = None

        cfg = self.comfy_config()
        ComfyClient(cfg["url"]).health()  # 快速失败，避免提交一个注定失败的任务

        return self._start_generation_job(
            store, shot, cfg, tpl, profile_spec,
            size, count, seed, override, None,
        )

    def generate_batch(self, sid: str, codes: list[str], count: int = 1,
                       seed: int | None = None,
                       profile: str | None = None) -> dict:
        """一次提交多个镜头。"""
        store = self.get(sid)
        payload = store.scan()
        by_code = {s["code"]: s for s in payload["shots"]}
        if isinstance(codes, str):
            codes = [codes]
        wanted = []
        for code in codes or []:
            code = str(code).strip()
            if code and code not in wanted:
                wanted.append(code)
        if not wanted:
            raise ValueError("没有选择镜头")

        profile_spec = self.get_comfy_profile(profile)
        tpl = self.load_comfy_template(profile_spec["id"])
        cfg = self.comfy_config()
        try:
            count = max(1, int(count or 1))
        except (TypeError, ValueError):
            count = 1
        base_seed = None
        if seed is not None:
            try:
                base_seed = int(seed) % SEED_MAX
            except (TypeError, ValueError):
                base_seed = None

        ComfyClient(cfg["url"]).health()

        template_size = None
        if tpl.get("size"):
            node = (tpl.get("workflow") or {}).get(str(tpl["size"].get("node"))) or {}
            ins = node.get("inputs") or {}
            w = ins.get(tpl["size"].get("width") or "width")
            h = ins.get(tpl["size"].get("height") or "height")
            if isinstance(w, int) and isinstance(h, int):
                template_size = (w, h)

        batch_id = uuid.uuid4().hex[:12]
        jobs = []
        errors = []
        for index, code in enumerate(wanted):
            shot = by_code.get(code)
            if shot is None:
                errors.append({"code": code, "error": "镜头不存在"})
                continue
            if not (shot.get("prompt") or "").strip():
                errors.append({"code": code, "error": "提示词为空"})
                continue
            size = parse_size(shot.get("size") or "") or template_size
            job_seed = None
            if base_seed is not None:
                job_seed = (base_seed + index) % SEED_MAX or 1
            jobs.append(self._start_generation_job(
                store, shot, cfg, tpl, profile_spec,
                size, count, job_seed, False,
                {"id": batch_id, "index": index, "total": len(wanted)},
            ))

        result = {
            "ok": True,
            "profile": profile_spec["id"],
            "profile_label": profile_spec["label"],
            "batch_id": batch_id,
            "jobs": jobs,
            "errors": errors,
        }
        if not jobs:
            result["error"] = "；".join(
                f"{item['code']}: {item['error']}" for item in errors
            ) or "没有可提交的镜头"
        return result

    def _start_generation_job(self, store: Store, shot: dict, cfg: dict,
                              tpl: dict, profile_spec: dict, size, count: int,
                              seed: int | None, override: bool,
                              batch: dict | None) -> dict:
        now = time.time()
        job = {
            "id": uuid.uuid4().hex[:12],
            "story": store.id,
            "code": shot["code"],
            "title": shot.get("title") or shot["code"],
            "status": "queued",
            "created_at": now,
            "started_at": None,
            "finished_at": None,
            "seed": seed,
            "size": list(size) if size else None,
            "size_override": bool(override),
            "profile": profile_spec["id"],
            "profile_label": profile_spec["label"],
            "count": count,
            "batch_id": (batch or {}).get("id"),
            "batch_index": (batch or {}).get("index"),
            "batch_total": (batch or {}).get("total"),
            "prompt_ids": [],
            "files": [],
            "error": None,
            "warning": None,
            "prompt": shot["prompt"],
        }
        with self.jobs_lock:
            self.jobs[job["id"]] = job
            self._prune_jobs_locked()
            view = self._job_view_locked(job)
        threading.Thread(
            target=self._run_job, args=(job, store, shot, cfg, tpl),
            name=f"comfy-{job['id']}", daemon=True,
        ).start()
        return view

    def _wait_for(self, client: ComfyClient, job: dict, prompt_id: str, timeout: float) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            entry = client.history(prompt_id)
            if entry:
                status = entry.get("status") or {}
                if status.get("status_str") == "error":
                    raise ComfyError(_execution_error(status) or "ComfyUI 执行失败")
                return entry
            try:
                running, pending = client.queue()
                with self.jobs_lock:
                    if prompt_id in running:
                        job["status"] = "running"
                    elif prompt_id in pending:
                        job["status"] = "queued"
                        deadline = time.time() + timeout
            except ComfyError:
                pass
            time.sleep(0.8)
        raise ComfyError(f"等待 ComfyUI 超时（{int(timeout)} 秒）")

    def _save_generated(self, store: Store, code: str, seed: int,
                        data: bytes, source_name: str | None) -> str:
        if not data or len(data) < 100:
            raise ComfyError("ComfyUI 返回的图片是空的")
        ext = Path(source_name or "").suffix.lower()
        if ext not in IMAGE_EXTS:
            ext = ".png"
        path = store.images_dir / f"{code}_{seed}{ext}"
        n = 2
        while path.exists():
            path = store.images_dir / f"{code}_{seed}-{n}{ext}"
            n += 1
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
        return path.name

    def _run_job(self, job: dict, store: Store, shot: dict, cfg: dict, tpl: dict):
        def set_status(status: str):
            with self.jobs_lock:
                job["status"] = status

        client = ComfyClient(cfg["url"])
        try:
            with self.jobs_lock:
                job["started_at"] = time.time()
            size = tuple(job["size"]) if job.get("size") else None
            timeout = float(cfg.get("timeout") or 900)
            batchable = bool((tpl.get("size") or {}).get("batch"))
            count = int(job.get("count") or 1)
            rng = random.SystemRandom()
            if job.get("seed") is not None:
                base_seed = int(job["seed"])
            else:
                base_seed = rng.randrange(1, SEED_MAX)
            if batchable:
                runs = [(base_seed, count)]
            else:
                runs = [((base_seed + i) % SEED_MAX or 1, 1) for i in range(count)]
            with self.jobs_lock:
                job["seed"] = runs[0][0]

            for run_seed, run_count in runs:
                set_status("queued")
                workflow = inject_workflow(tpl, shot["prompt"], size, run_seed, run_count)
                prompt_id = client.submit(workflow)
                with self.jobs_lock:
                    job["prompt_ids"].append(prompt_id)
                entry = self._wait_for(client, job, prompt_id, timeout)
                images = _history_images(entry)
                if not images:
                    raise ComfyError("ComfyUI 执行完成，但没有输出图片（检查模板里是否有 SaveImage）")
                set_status("fetching")
                for image in images:
                    data = client.fetch(image)
                    with store.lock:
                        name = self._save_generated(store, job["code"], run_seed, data, image.get("filename"))
                        if any(shot["code"] == job["code"] for shot in store.get()["shots"]):
                            store.saved["auto_assignments"][name] = job["code"]
                        else:
                            store.saved["assignments"][name] = None
                        store.save()
                    with self.jobs_lock:
                        job["files"].append(name)

            payload = store.scan()
            shot_now = next((s for s in payload["shots"] if s["code"] == job["code"]), None)
            matched = {i["file"] for i in (shot_now or {}).get("images") or []}
            if job["files"] and not (set(job["files"]) & matched):
                job["warning"] = "图片已保存，但没能按提示词自动匹配到镜头；请检查模板是否把提示词写进了输出 PNG"
            set_status("done")
        except ComfyError as e:
            job["error"] = str(e)
            if job["files"]:
                job["error"] += f"（已保存 {len(job['files'])} 张）"
        except Exception as e:
            job["error"] = f"{type(e).__name__}: {e}"
        finally:
            with self.jobs_lock:
                job["finished_at"] = time.time()
                if job["status"] != "done":
                    job["status"] = "error"
            if job["files"]:
                try:
                    store.scan()
                except Exception:
                    pass

    def public_health(self) -> dict:
        return {
            "ok": True,
            "app": "story-picker",
            "library": str(self.root),
            "default_story": self.default_story,
            "stories": [s["id"] for s in self.list()],
        }

    def _save_config(self):
        _write_json(self.config_path, self.config)

    def _story_ids(self) -> list[str]:
        out = []
        if not self.stories_dir.is_dir():
            return out
        for p in sorted(self.stories_dir.iterdir(), key=lambda x: x.name.lower()):
            if not p.is_dir() or p.name.startswith("_") or p.name.startswith("."):
                continue
            if (p / "story.json").is_file() and (p / "structure.json").is_file():
                out.append(p.name)
        return out

    def story_dir(self, sid: str) -> Path:
        if not ID_RE.fullmatch(sid or "") or sid in RESERVED_IDS:
            raise ValueError(f"非法故事 ID：{sid}")
        p = (self.stories_dir / sid).resolve()
        if self.stories_dir not in p.parents:
            raise ValueError("故事路径越界")
        return p

    def _load_meta(self, sid: str) -> dict:
        d = self.story_dir(sid)
        path = d / "story.json"
        meta = _load_json(path, None)
        if not isinstance(meta, dict):
            meta = {}
        meta.setdefault("version", 1)
        meta["id"] = sid
        meta.setdefault("title", sid)
        meta.setdefault("created_at", time.strftime("%Y-%m-%d"))
        meta.setdefault("updated_at", meta["created_at"])
        meta.setdefault("images", "images")
        meta.setdefault("anchors_file", "prompt-anchors.md")
        meta.setdefault("exports", "exports")
        meta.setdefault("cover", "")
        meta.setdefault("defaults", {"form": "Caption", "size": "1536×1024"})
        if not path.is_file():
            _write_json(path, meta)
        return meta

    def get(self, sid: str) -> Store:
        with self.lock:
            store = self.stores.get(sid)
            if store is None:
                meta = self._load_meta(sid)
                store = Store(self, meta)
                self.stores[sid] = store
            return store

    def _light_stats(self, sid: str) -> dict:
        d = self.story_dir(sid)
        meta = _load_json(d / "story.json", {}) or {}
        story_path = d / "structure.json"
        images_dir = d / (meta.get("images") or "images")
        picks = _load_json(d / ".state" / "picks.json", {}) or {}
        shots = 0
        try:
            shots = sum(len(act["shots"]) for act in structure.load(story_path)["acts"])
        except Exception:
            pass
        images = 0
        try:
            images = sum(1 for p in images_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS)
        except Exception:
            pass
        picked = len(picks.get("picks") or {}) if isinstance(picks, dict) else 0
        anchors = 0
        try:
            anchors_path = d / (meta.get("anchors_file") or "prompt-anchors.md")
            anchors = len(ANCHOR_RE.findall(anchors_path.read_text(encoding="utf-8")))
        except Exception:
            pass
        return {"shots": shots, "images": images, "picked": picked, "anchors": anchors}

    def list(self) -> list[dict]:
        out = []
        for sid in self._story_ids():
            try:
                meta = self._load_meta(sid)
                stats = self._light_stats(sid)
            except Exception:
                continue
            out.append(
                {
                    "id": sid,
                    "title": meta.get("title") or sid,
                    "cover": meta.get("cover") or "",
                    "created_at": meta.get("created_at"),
                    "updated_at": meta.get("updated_at"),
                    **stats,
                }
            )
        out.sort(key=lambda x: (x.get("updated_at") or "", x["id"]), reverse=True)
        return out

    def _new_id(self, wanted: str | None) -> str:
        if wanted:
            wanted = wanted.strip().lower()
            if not ID_RE.fullmatch(wanted) or wanted in RESERVED_IDS:
                raise ValueError("故事 ID 只能用小写字母、数字和连字符，2-41 位")
            if (self.stories_dir / wanted).exists():
                raise ValueError(f"故事 ID 已存在：{wanted}")
            return wanted
        base = "story-" + time.strftime("%Y%m%d-%H%M%S")
        sid = base
        n = 2
        while (self.stories_dir / sid).exists():
            sid = f"{base}-{n}"
            n += 1
        return sid

    def create(self, title: str, sid: str | None = None) -> dict:
        title = (title or "").strip()
        if not title:
            raise ValueError("故事标题不能为空")
        with self.lock:
            sid = self._new_id(sid)
            d = self.story_dir(sid)
            (d / "images").mkdir(parents=True, exist_ok=False)
            (d / ".state" / "backups").mkdir(parents=True, exist_ok=True)

            _write_json(d / "structure.json", {"version": 1, "overview": "", "acts": []})
            for name in ("prompt-anchors.md",):
                tpl = self.templates_dir / "story" / name
                if tpl.is_file():
                    text = tpl.read_text(encoding="utf-8").replace("{{TITLE}}", title)
                else:
                    text = f"# {title}\n"
                (d / name).write_text(text, encoding="utf-8", newline="")

            meta = {
                "version": 1,
                "id": sid,
                "title": title,
                "created_at": time.strftime("%Y-%m-%d"),
                "updated_at": _now(),
                "images": "images",
                "anchors_file": "prompt-anchors.md",
                "exports": "exports",
                "cover": "",
                "defaults": {"form": "Caption", "size": "1536×1024"},
            }
            _write_json(d / "story.json", meta)
            if not self.default_story:
                self.default_story = sid
                self.config["default_story"] = sid
                self._save_config()
            return meta

    def copy_story(self, source: str, title: str, style: dict | None = None,
                   sid: str | None = None, dry_run: bool = False) -> dict:
        """复制故事并替换画风；dry_run=True 只返回报告，不写文件。"""
        title = (title or "").strip()
        if not title:
            raise ValueError("新故事标题不能为空")
        source = (source or "").strip()
        if not source:
            raise ValueError("源故事不能为空")
        style = style if isinstance(style, dict) else {}
        name = (style.get("name") or "").strip()
        prompt = (style.get("prompt") or "").strip()
        if not name:
            raise ValueError("画风名不能为空")
        if not prompt:
            raise ValueError("英文画风提示词不能为空")
        if "\n" in prompt or "\r" in prompt:
            raise ValueError("英文画风提示词必须是一行")
        if "```" in prompt:
            raise ValueError("英文画风提示词里不能包含 ```")
        if any(ch in name for ch in "\r\n|"):
            raise ValueError("画风名不能包含换行或 |")
        new_prefix = prompt + " "
        description = (style.get("description") or "").replace("\r\n", "\n").replace("\r", "\n").strip("\n")

        source_store = self.get(source)
        target_id = (sid or "").strip().lower()
        if target_id and source_store.id == target_id:
            raise ValueError("新故事 ID 不能和源故事相同")
        if target_id:
            if not ID_RE.fullmatch(target_id) or target_id in RESERVED_IDS:
                raise ValueError("故事 ID 只能用小写字母、数字和连字符，2-41 位")
            if (self.stories_dir / target_id).exists():
                raise ValueError(f"故事 ID 已存在：{target_id}")

        data = structure.load(source_store.story_path)
        story_text = data["overview"]
        raw_anchors = source_store.anchors_path.read_bytes() if source_store.anchors_path.is_file() else b""
        anchors_text_raw = raw_anchors.decode("utf-8")
        anchors_crlf = "\r\n" in anchors_text_raw
        anchors_text = anchors_text_raw.replace("\r\n", "\n").replace("\r", "\n")
        shots = structure.shots(data)
        if not shots:
            raise ValueError("源故事没有镜头")
        style_values = [shot["style"] for shot in shots if shot["style"]]
        anchor_num, old_anchor_title = find_style_anchor(
            anchors_text, style_values, style.get("anchor_num")
        )
        prefixes = collect_style_prefixes(
            shots, anchors_text, style.get("old_prefixes"), anchor_num
        )
        if not prefixes:
            raise ValueError("没能检测到旧画风前缀；请在 style.old_prefixes 里显式提供")
        prefix_texts = [item["text"] for item in prefixes]

        anchor_title = (style.get("anchor_title") or f"画风：{name}").strip()
        if "\n" in anchor_title or "\r" in anchor_title:
            raise ValueError("锚点标题不能包含换行")
        anchor_body = build_style_anchor_body(style)
        if not anchor_body.strip():
            raise ValueError("锚点正文不能为空")
        if anchor_body.lstrip().startswith("## "):
            raise ValueError("锚点正文不能以 ## 开头")
        shot_ref = (style.get("shot_ref") or "").strip()
        if not shot_ref:
            shot_ref = f"§{anchor_num} {name}" if anchor_num is not None else name
        if "\n" in shot_ref or "\r" in shot_ref:
            raise ValueError("镜头画风引用不能包含换行")
        global_row = (style.get("global_row") or "").strip()
        if not global_row:
            global_row = f"| 画风 | {shot_ref}：中性 Layout，不叠加画风强化 |"
        global_row = global_row.replace("\r", "").replace("\n", " ")
        if not global_row.startswith("|"):
            global_row = f"| 画风 | {global_row.lstrip('| ').rstrip('| ')} |"
        if not global_row.endswith("|"):
            global_row += " |"

        new_anchors, anchor_info = replace_or_create_style_anchor(
            anchors_text, anchor_num, anchor_title, anchor_body
        )
        anchor_num = anchor_info["num"]
        if not style.get("shot_ref"):
            shot_ref = f"§{anchor_num} {name}"
        if not style.get("global_row"):
            global_row = f"| 画风 | {shot_ref}（多格 Layout 可追加画风强化） |"
        new_story, row_stats = replace_global_style_row(story_text, global_row)
        new_story, story_h1 = replace_h1_title(new_story, title, " · 故事提示词台账")
        data["overview"] = new_story
        new_anchors, anchors_h1 = replace_h1_title(new_anchors, title, " · 提示词锚点")

        entries = [shot for act in data["acts"] for shot in act["shots"]]
        prompt_stats = replace_story_prompts(entries, prefix_texts, new_prefix)
        missing = [shot["id"] for shot in entries if not shot["style"]]
        field_stats = {"existing": len(entries) - len(missing), "inserted": len(missing), "missing": missing}
        for shot in entries:
            shot["style"] = shot_ref
        new_shots = structure.shots(data)
        new_content = new_story + "\n".join(shot["raw_prompt"] for shot in entries)
        old_in_story = sum(new_content.count(p) for p in prefix_texts)
        old_in_anchors = sum(new_anchors.count(p) for p in prefix_texts)
        other_anchors = other_style_anchors(anchors_text, anchor_info["num"])
        strong_terms = {
            term: new_content.lower().count(term.lower()) + new_anchors.lower().count(term.lower())
            for term in STYLE_COUPLING_TERMS
        }
        strong_terms = {k: v for k, v in strong_terms.items() if v}

        warnings = []
        anomalies = (
            prompt_stats["caption_prompts"]["anomalies"]
            + prompt_stats["layout_prompts"]["anomalies"]
        )
        if anomalies:
            warnings.append(f"有 {len(anomalies)} 个镜头没能自动替换，见 anomalies")
        if old_in_story or old_in_anchors:
            warnings.append(
                f"替换后仍有旧画风文本残留：story {old_in_story} 处 / anchors {old_in_anchors} 处"
            )
        if not row_stats["found"] and not row_stats["inserted"]:
            warnings.append("没找到全局约定表，画风行未更新")
        if other_anchors:
            names = "、".join(f"§{a['num']} {a['title']}" for a in other_anchors)
            warnings.append(f"源故事还有其它画风相关锚点未替换：{names}")
        if prompt_stats["layout_prompts"]["non_leading"]:
            warnings.append("Layout JSON 里有不在开头的旧画风文本，未自动替换")
        if sum(strong_terms.values()) > 2 or other_anchors:
            detail = "、".join(f"{k} ×{v}" for k, v in strong_terms.items())
            if detail:
                warnings.append(f"Layout/锚点里仍有漫画强耦合措辞（{detail}），建议复核")
        if prompt and prompt[-1] not in ".!?。！？":
            warnings.append("英文画风提示词没有句末标点，建议以句号结尾")
        if len(set(style_values)) > 1:
            warnings.append("源故事镜头的画风字段不统一，已全部改为新引用")
        prefix_variants = prefixes[0]["matched"] < max(p["matched"] for p in prefixes)
        if prefix_variants:
            warnings.append("部分镜头只匹配到较短的旧画风前缀，可能残留旧画风尾巴，建议复核这些镜头")

        report = {
            "source": source,
            "source_title": source_store.meta.get("title") or source,
            "target": {"id": target_id or None, "title": title},
            "style": {
                "name": name,
                "prompt": prompt,
                "description": description,
                "shot_ref": shot_ref,
                "anchor_num": anchor_num,
            },
            "old_prefixes": prefixes,
            "prefix_variants": prefix_variants,
            "caption_prompts": prompt_stats["caption_prompts"],
            "layout_prompts": prompt_stats["layout_prompts"],
            "shot_style_fields": {
                "total": len(shots),
                "replaced": field_stats["existing"],
                "inserted": field_stats["inserted"],
                "missing": field_stats["missing"],
            },
            "global_row": row_stats,
            "anchor": {**anchor_info, "old_title": old_anchor_title},
            "h1_updated": {"overview": story_h1, "anchors_md": anchors_h1},
            "other_style_anchors": other_anchors,
            "leftovers": {"story": old_in_story, "anchors": old_in_anchors},
            "strong_terms": strong_terms,
            "warnings": warnings,
            "preview": {
                "code": shots[0]["code"],
                "before": (shots[0].get("raw_prompt") or shots[0].get("prompt") or "")[:240],
                "after": (new_shots[0].get("raw_prompt") or new_shots[0].get("prompt") or "")[:240],
            },
        }

        if dry_run:
            return {"ok": True, "dry_run": True, "report": report, "story": None}

        new_sid = self._new_id(sid)
        d = self.story_dir(new_sid)
        created = False
        try:
            d.mkdir(parents=True, exist_ok=False)
            created = True
            (d / "images").mkdir()
            (d / ".state" / "backups").mkdir(parents=True)
            _write_json(d / "structure.json", data)
            _write_text_bytes(d / "prompt-anchors.md", new_anchors, anchors_crlf)
            meta = {
                "version": 1,
                "id": new_sid,
                "title": title,
                "created_at": time.strftime("%Y-%m-%d"),
                "updated_at": _now(),
                "images": "images",
                "anchors_file": "prompt-anchors.md",
                "exports": "exports",
                "cover": "",
                "defaults": source_store.meta.get("defaults")
                or {"form": "Caption", "size": "1536×1024"},
                "style": {
                    "name": name,
                    "prompt": prompt,
                    "description": description,
                    "shot_ref": shot_ref,
                    "anchor_num": anchor_num,
                    "copied_from": source,
                },
                "copied_from": source,
            }
            _write_json(d / "story.json", meta)
        except Exception:
            if created:
                shutil.rmtree(d, ignore_errors=True)
            raise

        with self.lock:
            if not self.default_story:
                self.default_story = new_sid
                self.config["default_story"] = new_sid
                self._save_config()
        report["target"] = {"id": new_sid, "title": title}
        return {"ok": True, "dry_run": False, "report": report, "story": meta}

    def update(self, sid: str, title: str | None = None) -> dict:
        with self.lock:
            meta = self._load_meta(sid)
            if title is not None:
                title = title.strip()
                if not title:
                    raise ValueError("故事标题不能为空")
                meta["title"] = title
            meta["updated_at"] = _now()
            _write_json(self.story_dir(sid) / "story.json", meta)
            if sid in self.stores:
                self.stores[sid].meta = meta
            return meta

    def archive(self, sid: str) -> dict:
        with self.lock:
            ids = self._story_ids()
            if sid not in ids:
                raise ValueError("故事不存在")
            if len(ids) <= 1:
                raise ValueError("至少保留一个故事，不能归档最后一个")
            d = self.story_dir(sid)
            trash = self.stories_dir / "_trash"
            trash.mkdir(parents=True, exist_ok=True)
            dst = trash / f"{sid}-{time.strftime('%Y%m%d-%H%M%S')}"
            shutil.move(str(d), str(dst))
            self.stores.pop(sid, None)
            if self.default_story == sid:
                remaining = self._story_ids()
                self.default_story = remaining[0] if remaining else None
                self.config["default_story"] = self.default_story
                self._save_config()
            return {"ok": True, "archived_to": str(dst), "default_story": self.default_story}

    # -- knowledge ---------------------------------------------------------- #

    def knowledge_list(self) -> list[dict]:
        out = []
        if not self.knowledge_dir.is_dir():
            return out
        for p in sorted(self.knowledge_dir.rglob("*"), key=lambda x: str(x).lower()):
            if not p.is_file() or p.name.startswith("."):
                continue
            rel = p.relative_to(self.knowledge_dir).as_posix()
            if "__pycache__" in rel:
                continue
            st = p.stat()
            out.append({"path": rel, "name": p.name, "size": st.st_size, "mtime": st.st_mtime})
        return out

    def knowledge_read(self, rel: str) -> dict:
        rel = (rel or "").replace("\\", "/").lstrip("/")
        p = (self.knowledge_dir / rel).resolve()
        if p != self.knowledge_dir and self.knowledge_dir not in p.parents:
            raise ValueError("路径越界")
        if not p.is_file():
            raise ValueError("文件不存在")
        if p.stat().st_size > 2 * 1024 * 1024:
            raise ValueError("文件超过 2 MB，请直接用编辑器打开")
        try:
            content = p.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            raise ValueError("不是 UTF-8 文本文件")
        return {"path": rel, "content": content, "size": p.stat().st_size, "mtime": p.stat().st_mtime}


# --------------------------------------------------------------------------- #
# http
# --------------------------------------------------------------------------- #

STORY_ROUTE_RE = re.compile(r"^/api/stories/([^/]+)(/.*)?$")


def safe_name(name: str) -> str | None:
    name = urllib.parse.unquote(name)
    if not name or name != Path(name).name or name.startswith("."):
        return None
    return name


def make_thumb(src: Path, dst: Path):
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(f".{uuid.uuid4().hex}.tmp")
    try:
        with Image.open(src) as im:
            im = im.convert("RGB")
            im.thumbnail((560, 560), Image.LANCZOS)
            im.save(tmp, "WEBP", quality=82, method=4)
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


class LocalHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = os.name != "nt"
    daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    server_version = "StoryPicker/2.0"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: bytes, ctype: str, cache: str | None = None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if cache:
            self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, obj, code: int = 200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw or b"{}")

    def _library(self) -> Library:
        return self.server.library  # type: ignore[attr-defined]

    @staticmethod
    def _route(path: str):
        m = STORY_ROUTE_RE.match(path)
        if not m:
            return None, None
        return urllib.parse.unquote(m.group(1)), (m.group(2) or "")

    def _serve_web(self, path: str) -> bool:
        if path not in ("/", "/index.html", "/app.js", "/style.css"):
            return False
        name = "index.html" if path == "/" else path.lstrip("/")
        f = WEB_DIR / name
        if not f.is_file():
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return True
        ctype = {
            "html": "text/html; charset=utf-8",
            "js": "text/javascript; charset=utf-8",
            "css": "text/css; charset=utf-8",
        }[f.suffix.lstrip(".")]
        self._send(200, f.read_bytes(), ctype, "no-cache")
        return True

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        qs = urllib.parse.parse_qs(parsed.query)
        library = self._library()

        if self._serve_web(path):
            return

        if path == "/api/health":
            return self._json({**library.public_health(), "port": self.server.server_address[1]})

        if path == "/api/library":
            return self._json({
                "library": str(library.root),
                "default_story": library.default_story,
                "stories": library.list(),
            })

        if path == "/api/comfy":
            return self._json(library.comfy_info())

        if path == "/api/knowledge":
            return self._json({"dir": str(library.knowledge_dir), "files": library.knowledge_list()})

        if path == "/api/knowledge/file":
            rel = (qs.get("path") or [""])[0]
            try:
                return self._json(library.knowledge_read(rel))
            except ValueError as e:
                return self._json({"error": str(e)}, 404 if "不存在" in str(e) else 400)

        sid, sub = self._route(path)
        if sid is None:
            return self._send(404, b"not found", "text/plain; charset=utf-8")
        try:
            store = library.get(sid)
        except ValueError as e:
            return self._json({"error": str(e)}, 404)

        try:
            if sub in ("", "/"):
                return self._json({**store.meta, "stats": library._light_stats(sid), "paths": store.paths()})
            if sub == "/state":
                return self._json(store.get())
            if sub == "/jobs":
                return self._json({"jobs": library.jobs_for(sid)})
            m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]+)", sub)
            if m:
                job = library.get_job(sid, m.group(1))
                if job is None:
                    return self._json({"error": "任务不存在"}, 404)
                return self._json({"job": job})
            if sub == "/export":
                return self._json(store.export_info())
            if sub == "/anchors":
                return self._json(store.anchors.load())
            if sub.startswith("/thumb/"):
                name = safe_name(sub[len("/thumb/"):])
                if not name:
                    return self._json({"error": "bad name"}, 400)
                src = store.images_dir / name
                if not src.is_file():
                    return self._json({"error": "not found"}, 404)
                dst = store.thumb_path(name)
                if not dst.is_file():
                    try:
                        make_thumb(src, dst)
                    except Exception as e:
                        return self._json({"error": f"thumbnail failed: {e}"}, 500)
                return self._send(200, dst.read_bytes(), "image/webp", "public, max-age=604800")
            if sub.startswith("/image/"):
                name = safe_name(sub[len("/image/"):])
                if not name:
                    return self._json({"error": "bad name"}, 400)
                src = store.images_dir / name
                if not src.is_file():
                    return self._json({"error": "not found"}, 404)
                ctype = "image/png" if src.suffix.lower() == ".png" else "image/jpeg"
                return self._send(200, src.read_bytes(), ctype, "public, max-age=3600")
        except (StoryChanged, AnchorsChanged) as e:
            return self._json({"error": str(e)}, 409)
        except ComfyError as e:
            return self._json({"error": str(e)}, 502)
        except ValueError as e:
            return self._json({"error": str(e)}, 400)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

        return self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        library = self._library()
        try:
            body = self._body()
        except Exception:
            return self._json({"error": "bad json"}, 400)

        try:
            if path == "/api/stories":
                meta = library.create(body.get("title") or "", body.get("id"))
                return self._json({"ok": True, "story": meta})
            if path == "/api/stories/copy":
                return self._json(library.copy_story(
                    body.get("source") or "",
                    body.get("title") or "",
                    body.get("style") or {},
                    body.get("id"),
                    bool(body.get("dry_run")),
                ))
            if path == "/api/comfy/init":
                return self._json({"ok": True, **library.init_comfy_template(
                    body.get("image") or "", body.get("url"), body.get("name"),
                    body.get("node"), body.get("key"), body.get("profile"),
                    body.get("label"), body.get("description"),
                )})
            if path == "/api/knowledge/reveal":
                return self._json(self._reveal(library.knowledge_dir))

            sid, sub = self._route(path)
            if sid is None:
                return self._json({"error": "not found"}, 404)
            store = library.get(sid)

            if sub == "/assign":
                files = body.get("files") or ([body["file"]] if body.get("file") else [])
                return self._json(store.assign(files, body.get("code")))
            if sub == "/pick":
                return self._json(store.pick(body["code"], body["file"]))
            if sub == "/prompt":
                return self._json(store.set_prompt(body["code"], body.get("prompt", "")))
            if sub in {"/add-shot", "/update-shot", "/move-shot", "/delete-shot",
                       "/add-act", "/update-act", "/move-act", "/delete-act"}:
                return self._json(store.change_structure(sub[1:], body))
            if sub == "/rescan":
                return self._json(store.scan())
            if sub == "/generate":
                job = library.generate(
                    sid, body.get("code") or "",
                    body.get("count", 1), body.get("seed"),
                    body.get("width"), body.get("height"),
                    body.get("profile"),
                )
                return self._json({"job": job}, 202)
            if sub == "/generate-batch":
                result = library.generate_batch(
                    sid, body.get("codes") or [],
                    body.get("count", 1), body.get("seed"),
                    body.get("profile"),
                )
                return self._json(result, 202 if result["jobs"] else 400)
            if sub == "/export":
                return self._json(store.export())
            if sub == "/reveal":
                target = store.export_dir
                target.mkdir(parents=True, exist_ok=True)
                return self._json(self._reveal(target))
            if sub == "/anchors":
                return self._json(store.anchors.create(
                    body.get("title") or "", body.get("body") or "", body.get("after")
                ))
            return self._json({"error": "not found"}, 404)
        except KeyError as e:
            return self._json({"error": f"missing field: {e}"}, 400)
        except (StoryChanged, AnchorsChanged) as e:
            return self._json({"error": str(e)}, 409)
        except ComfyError as e:
            return self._json({"error": str(e)}, 502)
        except ValueError as e:
            return self._json({"error": str(e)}, 400)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    def do_PATCH(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        library = self._library()
        try:
            body = self._body()
        except Exception:
            return self._json({"error": "bad json"}, 400)

        try:
            if path == "/api/comfy":
                if not isinstance(body, dict):
                    raise ValueError("请求必须包含端口号")
                return self._json(library.set_comfy_port(body.get("port")))
            sid, sub = self._route(path)
            if sid is None:
                return self._json({"error": "not found"}, 404)
            if sub in ("", "/"):
                return self._json(library.update(sid, body.get("title")))
            m = re.fullmatch(r"/anchors/(\d+)", sub)
            if m:
                store = library.get(sid)
                return self._json(store.anchors.update(int(m.group(1)), body.get("title"), body.get("body")))
            return self._json({"error": "not found"}, 404)
        except (StoryChanged, AnchorsChanged) as e:
            return self._json({"error": str(e)}, 409)
        except ValueError as e:
            return self._json({"error": str(e)}, 400)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        qs = urllib.parse.parse_qs(parsed.query)
        library = self._library()
        try:
            sid, sub = self._route(path)
            if sid is None:
                return self._json({"error": "not found"}, 404)
            if sub in ("", "/"):
                return self._json(library.archive(sid))
            m = re.fullmatch(r"/anchors/(\d+)", sub)
            if m:
                force = (qs.get("force") or ["0"])[0] in ("1", "true", "yes")
                return self._json(library.get(sid).anchors.delete(int(m.group(1)), force))
            return self._json({"error": "not found"}, 404)
        except (StoryChanged, AnchorsChanged) as e:
            return self._json({"error": str(e)}, 409)
        except ValueError as e:
            return self._json({"error": str(e)}, 400)
        except Exception as e:
            return self._json({"error": str(e)}, 500)

    @staticmethod
    def _reveal(target: Path) -> dict:
        target.mkdir(parents=True, exist_ok=True)
        if sys.platform == "win32":
            os.startfile(str(target))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            os.system(f'open "{target}"')
        else:
            os.system(f'xdg-open "{target}"')
        return {"ok": True, "dir": str(target)}


# --------------------------------------------------------------------------- #
# startup
# --------------------------------------------------------------------------- #


def pregenerate_thumbs(store: Store):
    try:
        payload = store.get()
        names = []
        for s in payload["shots"]:
            names.extend(i["file"] for i in s["images"])
        for g in payload["groups"]:
            names.extend(i["file"] for i in g["files"])
        for name in names:
            src = store.images_dir / name
            if not src.is_file():
                continue
            dst = store.thumb_path(name)
            if not dst.is_file():
                make_thumb(src, dst)
    except Exception:
        pass


def find_existing(library_root: Path, start_port: int) -> str | None:
    key = os.path.normcase(str(library_root.resolve()))
    for port in range(start_port, start_port + 10):
        base = f"http://127.0.0.1:{port}"
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=0.4) as r:
                health = json.loads(r.read().decode("utf-8"))
        except Exception:
            continue
        if health.get("app") != "story-picker":
            continue
        if os.path.normcase(str(health.get("library", ""))) == key:
            return base
    return None


def main():
    ap = argparse.ArgumentParser(description="Story Picker（多故事）")
    ap.add_argument("--library", default=str(BASE), help="包含 library.json 的项目根目录")
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--no-open", action="store_true")
    args = ap.parse_args()

    root = Path(args.library).resolve()
    if not (root / "library.json").is_file():
        sys.exit(f"找不到 library.json：{root}")
    library = Library(root)
    start_port = args.port or library.port

    existing = find_existing(library.root, start_port)
    if existing:
        print(f"已有实例在运行：{existing}")
        if not args.no_open:
            webbrowser.open(existing + "/")
        return

    stories = library.list()
    print(f"故事库：{library.root}")
    print(f"共 {len(stories)} 个故事：" + "、".join(s["id"] for s in stories))

    if library.default_story and any(s["id"] == library.default_story for s in stories):
        try:
            store = library.get(library.default_story)
            t0 = time.time()
            payload = store.scan()
            st = payload["stats"]
            print(
                f"默认故事 {store.id}：{st['shots']} 镜 / {st['images']} 图，"
                f"已定稿 {st['picked']}（{time.time()-t0:.1f}s）"
            )
            threading.Thread(target=pregenerate_thumbs, args=(store,), daemon=True).start()
        except Exception as e:
            print(f"默认故事扫描失败：{e}")

    httpd = None
    for port in range(start_port, start_port + 10):
        try:
            httpd = LocalHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    if httpd is None:
        sys.exit("没有可用端口")

    httpd.library = library  # type: ignore[attr-defined]
    url = f"http://127.0.0.1:{port}/"
    print(f"Story Picker 已启动: {url}")
    print("按 Ctrl+C 停止。")
    if not args.no_open:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()
