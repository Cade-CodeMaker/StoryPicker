"""Linked shot documents. Publish the manifest last so multi-shot edits are atomic."""
import hashlib
import json
import os
from pathlib import Path
from uuid import uuid4


def encoded(data):
    return json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")


def inside(root, link):
    if not isinstance(link, str) or not link or Path(link).drive or "\\" in link:
        raise ValueError(f"无效的故事文件链接 {link}")
    path = (root / link).resolve()
    if Path(link).is_absolute() or not path.is_relative_to(root.resolve()):
        raise ValueError(f"无效的故事文件链接 {link}")
    return path


def atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        tmp.write_bytes(content)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read(path):
    raw = path.read_bytes()
    data = json.loads(raw)
    if data["version"] != 2:
        raise ValueError("请先离线迁移故事库")
    digest = hashlib.sha256(raw)
    for act in data["acts"]:
        shots = []
        for link in act["shots"]:
            content = inside(path.parent, link).read_bytes()
            digest.update(hashlib.sha256(content).digest())
            shots.append(json.loads(content))
        act["shots"] = shots
    return data, raw, digest.hexdigest()


def write(path, data):
    acts = []
    for act in data["acts"]:
        links = []
        for shot in act["shots"]:
            content = encoded(shot)
            name = hashlib.sha256(content).hexdigest()
            link = f"shots/{shot['id']}/{name}.json"
            dst = inside(path.parent, link)
            if not dst.exists() or dst.read_bytes() != content:
                atomic(dst, content)
            links.append(link)
        acts.append({**act, "shots": links})
    atomic(path, encoded({**data, "acts": acts}))


def new_story(preamble=""):
    return {"version": 2, "overview": "", "acts": [], "anchors": [],
            "unassigned": [], "anchor_preamble": preamble, "next_anchor": 1}


def image_record(src, source):
    return {"id": uuid4().hex, "src": src, "source": source, "layout": {}}
