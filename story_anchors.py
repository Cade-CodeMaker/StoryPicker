"""Story-local Markdown anchors with explicit references from shot documents."""
import hashlib
import re
import time
from uuid import uuid4

from story_files import atomic, inside


class AnchorsChanged(Exception):
    pass


def document(title, body):
    title = title.strip()
    if not title or "\n" in title or "\r" in title:
        raise ValueError("锚点标题必须是单行文本")
    return f"# {title}\n\n{body}".encode("utf-8")


def sections(root, data):
    result = []
    for anchor in data["anchors"]:
        text = inside(root, anchor["src"]).read_text(encoding="utf-8")
        title, _, body = text.partition("\n")
        if not title.startswith("# "):
            raise ValueError(f"锚点文件缺少标题 {anchor['src']}")
        result.append({**anchor, "title": title[2:].strip(), "body": body.removeprefix("\n")})
    return result


class AnchorStore:
    def __init__(self, store):
        self.store = store
        self.hash = None

    def _view(self, data):
        entries = sections(self.store.dir, data)
        digest = hashlib.sha256()
        for entry in entries:
            digest.update(repr(entry).encode())
            refs = [s["id"] for a in data["acts"] for s in a["shots"]
                    if entry["src"] in s["anchor_links"]]
            entry.update(ref_codes=refs, ref_count=len(refs),
                         blocks=re.findall(r"```(?:text)?\n(.*?)\n```", entry["body"], re.S))
        return {"sections": entries, "preamble": data["anchor_preamble"],
                "file": str(self.store.anchors_path), "hash": digest.hexdigest()}

    def load(self):
        with self.store.lock:
            data, _ = self.store._read_story()
            view = self._view(data)
            self.hash = view["hash"]
            return view

    def _edit(self):
        data, raw = self.store._read_story()
        view = self._view(data)
        if self.hash and self.hash != view["hash"]:
            raise AnchorsChanged("锚点已修改，请刷新后再编辑")
        return data, raw, view["sections"]

    @staticmethod
    def _find(entries, num):
        for entry in entries:
            if entry["num"] == num:
                return entry
        raise ValueError(f"锚点 §{num} 不存在")

    def update(self, num, title=None, body=None):
        with self.store.lock:
            _, _, entries = self._edit()
            entry = self._find(entries, num)
            path = inside(self.store.dir, entry["src"])
            content = document(entry["title"] if title is None else title,
                               entry["body"] if body is None else body)
            backup = self.store.backup_dir / f"anchor-{time.time_ns()}.md"
            atomic(backup, path.read_bytes())
            atomic(path, content)
            self.store.touch_meta()
            return {**self.load(), "backup": str(backup)}

    def create(self, title, body="", after=None):
        with self.store.lock:
            data, raw, entries = self._edit()
            index = len(entries) if after is None else entries.index(self._find(entries, after)) + 1
            num = data["next_anchor"]
            src = f"anchors/{uuid4().hex}.md"
            atomic(inside(self.store.dir, src), document(title, body or "（待填）"))
            data["anchors"].insert(index, {"num": num, "src": src})
            data["next_anchor"] += 1
            backup = self.store._commit_structure(data, raw)
            return {**self.load(), "num": num, "backup": str(backup)}

    def delete(self, num, force=False):
        with self.store.lock:
            data, raw, entries = self._edit()
            entry = self._find(entries, num)
            if entry["ref_codes"] and not force:
                raise ValueError("锚点仍被镜头引用")
            src = entry["src"]
            for act in data["acts"]:
                for shot in act["shots"]:
                    if src in shot["anchor_links"]:
                        shot["anchor_links"].remove(src)
            data["anchors"] = [a for a in data["anchors"] if a["src"] != src]
            backup = self.store._commit_structure(data, raw)
            return {**self.load(), "backup": str(backup)}
