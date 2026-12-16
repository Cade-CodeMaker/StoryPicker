"""Offline conversion of the original story library. Run without --apply for a preview."""
import argparse
import copy
import hashlib
import json
import re
import shutil
import tempfile
from pathlib import Path

import story_files
import story_structure
from story_anchors import document, sections

HEADER = re.compile(r"^## (\d+)\.\s*(.+?)\s*$", re.M)
REFERENCE = re.compile(r"§\s*(\d+)")
EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


def load(path, default=None):
    return json.loads(path.read_bytes()) if path.exists() else default


def convert(root, stage):
    meta = load(root / "story.json")
    original = load(root / "structure.json")
    data = copy.deepcopy(original)
    md = (root / meta["anchors_file"]).read_text(encoding="utf-8")
    matches = list(HEADER.finditer(md))
    def trim(text):
        return re.sub(r"\n*-{3,}\s*$", "", text.strip("\n")).rstrip("\n")
    data.update(version=2, unassigned=[], anchor_preamble=trim(md[:matches[0].start()] if matches else md), anchors=[])
    anchors = {}
    for index, m in enumerate(matches):
        num = int(m[1])
        if num in anchors:
            raise ValueError(f"{root.name} 重复锚点 {num}")
        link = f"anchors/anchor-{num}.md"
        anchors[num] = link
        body = trim(md[m.end():matches[index+1].start() if index+1 < len(matches) else len(md)])
        story_files.atomic(stage / link, document(m[2], body))
        data["anchors"].append({"src": link, "num": num})
    data["next_anchor"] = max(anchors, default=0) + 1
    state = load(root / ".state/picks.json", {})
    lettering = load(root / ".state/shot-dialogue.json", {})
    owners = {**state.get("auto_assignments", {}), **state.get("assignments", {})}
    shots = {}
    missing_refs = set()
    for act in data["acts"]:
        for shot in act["shots"]:
            code = shot["id"]
            shots[code] = shot
            fields = [shot.get(k, "") for k in ("style", "role", "story", "notes", "raw_prompt")]
            fields.extend(shot.get("details", {}).values())
            nums = list(dict.fromkeys(map(int, REFERENCE.findall("\n".join(fields)))))
            missing_refs.update(n for n in nums if n not in anchors)
            shot.update(candidates=[], selected=None, anchor_links=[anchors[n] for n in nums if n in anchors],
                        dialogue=lettering.get(code, {}).get("dialogue", []))
    if set(lettering) - set(shots):
        raise ValueError(f"{root.name} 有对白指向不存在的镜头")
    files = [p for p in (root / meta["images"]).iterdir() if p.is_file()
             and p.name.startswith("shot-") and p.suffix.lower() in EXTENSIONS]
    attached = 0
    for file in files:
        owner = owners.get(file.name)
        record = story_files.image_record(file.relative_to(root).as_posix(),
                                          "manual" if file.name in state.get("assignments", {}) else "auto")
        if owner is None:
            data["unassigned"].append(record)
            continue
        shot = shots[owner]
        record["layout"] = lettering.get(owner, {}).get("images", {}).get(file.name, {})
        shot["candidates"].append(record)
        if state.get("picks", {}).get(owner) == file.name:
            shot["selected"] = record["id"]
        attached += 1
    story_files.write(stage / "structure.json", data)
    reread = story_structure.load(stage / "structure.json")
    if reread != data or len(sections(stage, reread)) != len(anchors):
        raise ValueError("新文件回读校验失败")
    restored = {Path(r["src"]).name: s["id"] for a in reread["acts"] for s in a["shots"] for r in s["candidates"]}
    if any(restored.get(f.name) != owners.get(f.name) for f in files):
        raise ValueError("图片归属发生变化")
    names = {f.name for f in files}
    selected = {s["id"]: Path(r["src"]).name for a in reread["acts"] for s in a["shots"]
                for r in s["candidates"] if r["id"] == s["selected"]}
    if selected != {k: v for k, v in state.get("picks", {}).items() if v in names}:
        raise ValueError("定稿与镜头归属冲突")
    for code, entry in lettering.items():
        layouts = {Path(r["src"]).name: r["layout"] for r in shots[code]["candidates"]}
        if any(layouts.get(name) != layout for name, layout in entry["images"].items() if name in names):
            raise ValueError(f"{code} 排版与图片归属冲突")
    for a in original["acts"]:
        for s in a["shots"]:
            if s["raw_prompt"] != shots[s["id"]]["raw_prompt"]:
                raise ValueError("提示词发生变化")
    print(f"{root.name}: {len(shots)} shots, {len(anchors)} anchors, {attached}/{len(files)} images assigned"
          + (f", unresolved original references {sorted(missing_refs)}" if missing_refs else ""))
    return [root / name for name in ("story.json", "structure.json", meta["anchors_file"],
            ".state/picks.json", ".state/shot-dialogue.json") if (root / name).exists()]


def migrate(library, apply):
    with tempfile.TemporaryDirectory(dir=library) as temporary:
        plans = []
        for manifest in sorted(library.glob("*/story.json")):
            root = manifest.parent
            if load(root / "structure.json")["version"] == 2:
                continue
            stage = Path(temporary) / root.name
            sources = convert(root, stage)
            plans.append((root, stage, {p: hashlib.sha256(p.read_bytes()).digest() for p in sources}))
        if not apply:
            return
        for root, stage, hashes in plans:
            if any(hashlib.sha256(p.read_bytes()).digest() != digest for p, digest in hashes.items()):
                raise ValueError(f"{root.name} 在预检后发生变化")
            for path in stage.rglob("*"):
                if path.is_file() and path.name != "structure.json":
                    dest = root / path.relative_to(stage)
                    if dest.exists() and dest.read_bytes() != path.read_bytes():
                        raise ValueError(f"目标文件已存在 {dest}")
            backup = root / ".state/backups/before-linked-files"
            for path in hashes:
                dest = backup / path.relative_to(root)
                dest.parent.mkdir(parents=True, exist_ok=True)
                if not dest.exists():
                    shutil.copy2(path, dest)
            for path in stage.rglob("*"):
                if path.is_file() and path.name != "structure.json":
                    story_files.atomic(root / path.relative_to(stage), path.read_bytes())
            story_files.atomic(root / "structure.json", (stage / "structure.json").read_bytes())
            meta = load(root / "story.json")
            meta.pop("anchors_file", None)
            story_files.atomic(root / "story.json", story_files.encoded(meta))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    base = Path(__file__).resolve().parent
    migrate(base / load(base / "library.json")["stories_dir"], args.apply)
