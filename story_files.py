"""Linked shot documents. Publish the manifest last so multi-shot edits are atomic."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
from typing import NamedTuple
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


def _stamp(path):
    stat = path.stat()
    return stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size, stat.st_ino


class _Document(NamedTuple):
    stamp: tuple | None
    digest: bytes
    shot: dict


class LinkedCache:
    """Private to a locked Store. Never expose mutable cached shots to editors."""
    def __init__(self):
        self.entries: dict[str, _Document] = {}
        self.raw = None

    def unchanged(self, path):
        return (self.raw == path.read_bytes() and
                all(_stamp(path.parent / link) == entry.stamp
                    for link, entry in self.entries.items()))


def read(path, cache=None):
    raw = path.read_bytes()
    data = json.loads(raw)
    if data["version"] != 2:
        raise ValueError("请先离线迁移故事库")
    digest = hashlib.sha256(raw)
    entries = {}
    for act in data["acts"]:
        shots = []
        for link in act["shots"]:
            entry = cache.entries.get(link) if cache else None
            if not entry or _stamp(path.parent / link) != entry.stamp:
                src = inside(path.parent, link)
                stamp = _stamp(src) if cache else None
                content = src.read_bytes()
                entry = _Document(stamp, hashlib.sha256(content).digest(), json.loads(content))
            entries[link] = entry
            digest.update(entry.digest)
            shots.append(deepcopy(entry.shot) if cache else entry.shot)
        act["shots"] = shots
    if cache:
        cache.entries, cache.raw = entries, raw
    return data, raw, digest.hexdigest()


def write(path, data, cache=None, before_publish=None):
    previous = {entry.shot["id"]: (link, entry) for link, entry in cache.entries.items()} if cache else {}
    entries = {}
    acts = []
    for act in data["acts"]:
        links = []
        for shot in act["shots"]:
            old = previous.get(shot["id"])
            if old and old[1].shot == shot:
                link, entry = old
                links.append(link)
                entries[link] = entry
                continue
            content = encoded(shot)
            name = hashlib.sha256(content).hexdigest()
            link = f"shots/{shot['id']}/{name}.json"
            dst = inside(path.parent, link)
            if not dst.exists() or dst.read_bytes() != content:
                atomic(dst, content)
            if cache:
                entries[link] = _Document(_stamp(dst), bytes.fromhex(name), deepcopy(shot))
            links.append(link)
        acts.append({**act, "shots": links})
    raw = encoded({**data, "acts": acts})
    if before_publish:
        before_publish()
    atomic(path, raw)
    if cache:
        cache.entries, cache.raw = entries, raw
        digest = hashlib.sha256(raw)
        for entry in entries.values():
            digest.update(entry.digest)
        return digest.hexdigest()


def new_story(preamble=""):
    return {"version": 2, "overview": "", "acts": [], "anchors": [],
            "unassigned": [], "anchor_preamble": preamble, "next_anchor": 1}


def image_record(src, source):
    return {"id": uuid4().hex, "src": src, "source": source, "layout": {}}
