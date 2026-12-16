#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""故事台账编辑客户端（给 AI agent / 脚本调用）。

所有写操作通过本地 Story Picker 服务完成。幕和镜头的 ID 与顺序独立维护，
数据备份和外部改动检查由服务端负责。
服务没开时会自动拉起（--no-open，不会弹浏览器）。

故事用于 --story <id> 指定；省略时用 library.json 里的 default_story。
每个故事都有自己的 structure.json、shots/、anchors/、images/、exports/。

Python API:
    import sys; sys.path.insert(0, r"D:\\coding\\aigc-lab\\story_picker")
    import story_edit as se

    se.list_stories()
    se.create_story("雨夜便利店")
    se.list_panels("story-01")
    se.get_panel("SHOT_ID", "story-01")
    se.edit_prompt("SHOT_ID", "新的提示词", "story-01")
    se.add_panel(after="SHOT_ID", title="新画面", prompt="...", story="story-01")
    se.delete_panel("SHOT_ID", "story-01")
    se.list_anchors("story-01")
    se.add_anchor("雨夜街道", "The alley ...", story="story-01")

命令行:
    python story_edit.py stories
    python story_edit.py new-story "雨夜便利店"
    python story_edit.py rename-story story-02 "新标题"
    python story_edit.py archive-story story-02
    python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json --dry-run
    python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json

    python story_edit.py list --story story-01
    python story_edit.py show SHOT_ID --story story-01
    python story_edit.py edit SHOT_ID --prompt "..." --story story-01
    python story_edit.py edit SHOT_ID --stdin --story story-01 < prompt.txt
    python story_edit.py add --after SHOT_ID --title "新画面" --prompt "..." --story story-01
    python story_edit.py delete SHOT_ID --story story-01
    python story_edit.py rescan --story story-01

    python story_edit.py comfy-init --image stories/story-01/images/ComfyUI_00125_.png --profile native --label 原生
    python story_edit.py comfy-init --image stories/comic-style-lab/images/MOSS_00006_.png --profile fast --label 加速
    python story_edit.py comfy
    python story_edit.py generate SHOT_ID --story story-01
    python story_edit.py generate SHOT_ID --profile fast --story story-01
    python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01
    python story_edit.py generate SHOT_ID --count 4 --story story-01
    python story_edit.py generate SHOT_ID --width 1024 --height 512 --story story-01
    python story_edit.py jobs --story story-01

    python story_edit.py anchors --story story-01
    python story_edit.py anchor 3 --story story-01
    python story_edit.py anchor-add --title "雨夜街道" --stdin --story story-01 < body.txt
    python story_edit.py anchor-edit 3 --title "新标题" --story story-01
    python story_edit.py anchor-delete 3 --force --story story-01

环境变量:
    STORY_PICKER_LIBRARY   项目根目录（默认本文件所在目录）
    STORY_PICKER_URL       指定服务地址（默认自动发现）
    STORY_EDIT_NO_AUTOSTART=1  服务没开时只报错，不自动启动
    STORY_PICKER_TIMEOUT   HTTP 超时秒数（默认 120）

所有命令输出 UTF-8 JSON；失败时 {"ok": false, "error": "..."} 且退出码 1。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SERVER = HERE / "server.py"

HEALTH_TIMEOUT = 0.6
START_TIMEOUT = 40.0
HTTP_TIMEOUT = float(os.environ.get("STORY_PICKER_TIMEOUT", "120"))
DEFAULT_COMFY_URL = "http://127.0.0.1:18188"


class StoryEditError(RuntimeError):
    """调用失败：参数不对、服务连不上、或 structure.json 被占用等。"""


# --------------------------------------------------------------------------- #
# 项目 / 服务发现 / 自动启动
# --------------------------------------------------------------------------- #

def library_root() -> Path:
    raw = os.environ.get("STORY_PICKER_LIBRARY", "").strip()
    return Path(raw).resolve() if raw else HERE


def library_config() -> dict:
    path = library_root() / "library.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _norm(path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _health(base: str, timeout: float = HEALTH_TIMEOUT) -> dict | None:
    try:
        with urllib.request.urlopen(base.rstrip("/") + "/api/health", timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def _is_our_server(health: dict | None) -> bool:
    return bool(
        health
        and health.get("app") == "story-picker"
        and _norm(health.get("library", "")) == _norm(library_root())
    )


def _ports() -> range:
    try:
        start = int(library_config().get("port") or 8790)
    except Exception:
        start = 8790
    return range(start, start + 10)


def find_server() -> str | None:
    """找一个正在运行、且管理同一个故事库的服务地址。"""
    env_url = os.environ.get("STORY_PICKER_URL", "").strip()
    if env_url:
        base = env_url.rstrip("/")
        health = _health(base)
        if not health:
            raise StoryEditError(f"STORY_PICKER_URL 连不上：{base}")
        if health.get("app") != "story-picker":
            raise StoryEditError(f"STORY_PICKER_URL 不是 Story Picker 服务：{base}")
        if not _is_our_server(health):
            raise StoryEditError(
                f"服务管理的是 {health.get('library')}，不是 {library_root()}；请换 --library 或 --url"
            )
        return base
    for port in _ports():
        base = f"http://127.0.0.1:{port}"
        if _is_our_server(_health(base)):
            return base
    return None


def _start_server():
    if not SERVER.is_file():
        raise StoryEditError(f"找不到服务脚本：{SERVER}")
    cmd = [sys.executable, str(SERVER), "--library", str(library_root()), "--no-open"]
    kwargs = {
        "cwd": str(SERVER.parent),
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(cmd, **kwargs)


def _start_lock() -> Path:
    """跨进程启动锁，避免多个 agent 同时拉起两个服务实例。"""
    key = hashlib.sha1(_norm(library_root()).encode("utf-8")).hexdigest()[:12]
    lock = Path(tempfile.gettempdir()) / f"story_edit_start_{key}.lock"
    deadline = time.time() + START_TIMEOUT
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.close(fd)
            return lock
        except FileExistsError:
            try:
                if time.time() - lock.stat().st_mtime > 90:
                    lock.unlink(missing_ok=True)
                    continue
            except OSError:
                continue
            if time.time() > deadline:
                raise StoryEditError("等待其他进程启动 Story Picker 超时")
            time.sleep(0.1)


_base_cache: str | None = None


def ensure_server() -> str:
    """返回可用服务地址；没开时按需启动（可用 STORY_EDIT_NO_AUTOSTART=1 禁用）。"""
    global _base_cache
    if _base_cache and _is_our_server(_health(_base_cache)):
        return _base_cache
    _base_cache = None

    base = find_server()
    if base:
        _base_cache = base
        return base

    if os.environ.get("STORY_EDIT_NO_AUTOSTART") == "1":
        raise StoryEditError(
            "Story Picker 服务未启动。先运行 story_picker/server.py，"
            "或去掉 STORY_EDIT_NO_AUTOSTART"
        )

    lock = _start_lock()
    try:
        base = find_server()
        if base:
            _base_cache = base
            return base
        _start_server()
        deadline = time.time() + START_TIMEOUT
        while time.time() < deadline:
            base = find_server()
            if base:
                _base_cache = base
                return base
            time.sleep(0.25)
        raise StoryEditError("Story Picker 启动超时，请手动运行 story_picker/server.py 看看报错")
    finally:
        lock.unlink(missing_ok=True)


def _default_story() -> str:
    sid = library_config().get("default_story")
    if sid:
        return str(sid)
    base = ensure_server()
    status, payload = _request("GET", "/api/library", None, base)
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    stories = payload.get("stories") or []
    if not stories:
        raise StoryEditError("还没有故事，先运行 new-story 创建一个")
    return stories[0]["id"]


def _story_id(story: str | None) -> str:
    return str(story or _default_story())


def _story_path(story: str | None, sub: str = "") -> str:
    sid = _story_id(story)
    return f"/api/stories/{urllib.parse.quote(sid, safe='')}{sub}"


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #

def _request(method: str, path: str, body: dict | None, base: str) -> tuple[int, dict]:
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(base.rstrip("/") + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
            raw = r.read()
            return r.status, json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            payload = {"error": raw.decode("utf-8", "replace")}
        return e.code, payload
    except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
        raise StoryEditError(f"连不上 Story Picker 服务：{e}") from e


def _call(sub: str, body: dict, story: str | None = None, retry: bool = True) -> dict:
    """POST 一次；遇到 409 时先 rescan 再重试一次。"""
    base = ensure_server()
    path = _story_path(story, sub)
    status, payload = _request("POST", path, body, base)
    if status == 409 and retry:
        _request("POST", _story_path(story, "/rescan"), {}, base)
        status, payload = _request("POST", path, body, base)
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _patch(sub: str, body: dict, story: str | None = None) -> dict:
    base = ensure_server()
    status, payload = _request("PATCH", _story_path(story, sub), body, base)
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _delete(sub: str, story: str | None = None) -> dict:
    base = ensure_server()
    status, payload = _request("DELETE", _story_path(story, sub), None, base)
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _get(sub: str = "", story: str | None = None) -> dict:
    base = ensure_server()
    path = _story_path(story, sub) if sub or story else "/api/library"
    status, payload = _request("GET", path, None, base)
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _get_root(path: str) -> dict:
    status, payload = _request("GET", path, None, ensure_server())
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _post_root(path: str, body: dict) -> dict:
    status, payload = _request("POST", path, body, ensure_server())
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def _api_state(story: str | None = None) -> dict:
    return _get("/state", story)


# --------------------------------------------------------------------------- #
# 故事库
# --------------------------------------------------------------------------- #

def library_info() -> dict:
    status, payload = _request("GET", "/api/library", None, ensure_server())
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload


def list_stories() -> list[dict]:
    return library_info().get("stories") or []


def create_story(title: str, story_id: str | None = None) -> dict:
    title = (title or "").strip()
    if not title:
        raise StoryEditError("故事标题不能为空")
    body = {"title": title}
    if story_id:
        body["id"] = story_id
    status, payload = _request("POST", "/api/stories", body, ensure_server())
    if status >= 400:
        raise StoryEditError(payload.get("error") or f"HTTP {status}")
    return payload["story"]


def rename_story(story: str, title: str) -> dict:
    return _patch("", {"title": title}, story)


def archive_story(story: str) -> dict:
    return _delete("", story)


def copy_story(source: str, title: str, style: dict,
               story_id: str | None = None, dry_run: bool = False) -> dict:
    """复制故事并替换画风；style 至少包含 name 和 prompt。"""
    body = {
        "source": source,
        "title": title,
        "style": style,
        "dry_run": dry_run,
    }
    if story_id:
        body["id"] = story_id
    return _post_root("/api/stories/copy", body)


# --------------------------------------------------------------------------- #
# 镜头
# --------------------------------------------------------------------------- #

def _panel_view(s: dict, with_prompt: bool = True, with_detail: bool = False) -> dict:
    out = {
        "code": s["code"],
        "label": s["label"],
        "act_id": s["act_id"],
        "title": s["title"],
        "act": s["act"],
        "form": s["form"],
        "size": s["size"],
        "status": s["status"],
        "image_count": len(s.get("images") or []),
        "picked": s.get("picked"),
    }
    if with_detail:
        out["anchor_links"] = s["anchor_links"]
        out["story"] = s.get("story", "")
        out["notes"] = s.get("notes", "")
    if with_prompt:
        out["prompt"] = s.get("prompt", "")
    return out


def state(story: str | None = None) -> dict:
    """原始服务状态（包含所有镜头、图片、未匹配分组）。一般用 list/get 就够。"""
    return _api_state(story)


def list_panels(story: str | None = None, act: str | None = None, search: str | None = None,
                with_prompt: bool = False) -> list[dict]:
    """按文件顺序列出镜头。默认不含完整提示词，避免一次返回太长。"""
    shots = _api_state(story)["shots"]
    q = (search or "").strip().lower()
    out = []
    for s in shots:
        if act and s["act_id"] != act:
            continue
        if q and q not in f"{s['code']} {s['label']} {s['title']} {s['story']}".lower():
            continue
        out.append(_panel_view(s, with_prompt=with_prompt, with_detail=False))
    return out


def get_panel(code: str, story: str | None = None) -> dict:
    """取单个镜头：完整提示词、故事、备注，以及候选图文件名。"""
    for s in _api_state(story)["shots"]:
        if s["code"] == code:
            out = _panel_view(s, with_prompt=True, with_detail=True)
            out["images"] = [
                {"file": i["file"], "seed": i.get("seed"), "w": i.get("w"), "h": i.get("h")}
                for i in s.get("images") or []
            ]
            return out
    raise StoryEditError(f"镜头不存在：{code}")


def edit_prompt(code: str, prompt: str, story: str | None = None) -> dict:
    """改一个镜头的提示词（只动 ```text 块，其余字节不变）。"""
    if not prompt or not prompt.strip():
        raise StoryEditError("提示词不能为空")
    res = _call("/prompt", {"code": code, "prompt": prompt}, story)
    return {"code": code, "backup": res.get("backup")}


def add_panel(after: str | None = None, *, title: str = "新画面", prompt: str = "",
              story_text: str = "", notes: str = "", form: str | None = None,
              size: str | None = None, style: str | None = None,
              role: str | None = None, status: str = "候选",
              story: str | None = None, act_id: str | None = None,
              index: int | None = None) -> dict:
    """在 after 之后插入一格 P；after=None 表示接在最后一格后面。

    画风/角色/尺寸默认继承 after 那一格；提示词可以直接在这里写好。
    """
    panel = {"title": title, "status": status}
    if prompt:
        panel["prompt"] = prompt
    if story_text:
        panel["story"] = story_text
    if notes:
        panel["notes"] = notes
    for key, value in (("form", form), ("size", size), ("style", style), ("role", role)):
        if value:
            panel[key] = value
    res = _call("/add-shot", {"after": after, "panel": panel, "act_id": act_id, "index": index}, story)
    return {
        "new_code": res.get("new_code"),
        "backup": res.get("backup"),
    }


def delete_panel(code: str, story: str | None = None) -> dict:
    """删除指定 ID 的镜头。"""
    res = _call("/delete-shot", {"code": code}, story)
    return {
        "deleted": code,
        "backup": res.get("backup"),
    }


def rescan(story: str | None = None) -> dict:
    """重新读取 structure.json 和图片目录。"""
    res = _call("/rescan", {}, story)
    return {"stats": res.get("stats", {})}


def list_acts(story: str | None = None) -> list[dict]:
    return _api_state(story)["acts"]


def change_structure(action: str, body: dict, story: str | None = None) -> dict:
    result = _call(f"/{action}", body, story)
    return {"acts": result["acts"], "backup": result["backup"]}


def assign(files: list[str], code: str | None = None, story: str | None = None) -> dict:
    """把图片归入某个镜头；code=None 表示移回未匹配。"""
    res = _call("/assign", {"files": list(files), "code": code}, story)
    return {"stats": res.get("stats", {})}


def pick(code: str, file: str, story: str | None = None) -> dict:
    """给镜头设定稿图。"""
    res = _call("/pick", {"code": code, "file": file}, story)
    return {"stats": res.get("stats", {})}


def export(story: str | None = None, *, include_lettering: bool = False) -> dict:
    """导出全部定稿到 stories/<id>/exports/final。"""
    return _call("/export", {"include_lettering": include_lettering}, story)


# --------------------------------------------------------------------------- #
# ComfyUI 生图
# --------------------------------------------------------------------------- #

def comfy_info() -> dict:
    """生图配置 + ComfyUI 在线状态。"""
    return _get_root("/api/comfy")


def comfy_init(image: str, url: str | None = None, name: str | None = None,
               node: str | None = None, key: str | None = None,
               profile: str | None = None, label: str | None = None,
               description: str | None = None) -> dict:
    """从一张 ComfyUI 旧图提取 API workflow，写入 comfy/<name>.json 并更新 library.json。"""
    body = {"image": image}
    for k, v in (("url", url), ("name", name), ("node", node), ("key", key),
                 ("profile", profile), ("label", label), ("description", description)):
        if v:
            body[k] = v
    return _post_root("/api/comfy/init", body)


def generate(code: str, story: str | None = None, count: int = 1,
             seed: int | None = None, width: int | None = None,
             height: int | None = None, profile: str | None = None) -> dict:
    """把镜头提交给 ComfyUI 生图；立即返回任务快照，图完成后落到 images/。

    width/height 只覆盖本次生图尺寸，不写回 structure.json；Layout 镜头不允许覆盖。
    """
    body = {"code": code, "count": count}
    if seed is not None:
        body["seed"] = seed
    if width is not None:
        body["width"] = width
    if height is not None:
        body["height"] = height
    if profile:
        body["profile"] = profile
    res = _call("/generate", body, story)
    return res.get("job") or res


def generate_batch(codes: list[str], story: str | None = None, count: int = 1,
                   seed: int | None = None, profile: str | None = None) -> dict:
    """批量提交多个镜头；已有活动任务的镜头也会正常提交。"""
    body = {"codes": list(codes), "count": count}
    if seed is not None:
        body["seed"] = seed
    if profile:
        body["profile"] = profile
    return _call("/generate-batch", body, story)


def generation_jobs(story: str | None = None) -> list[dict]:
    """列出当前服务进程里的生图任务（含排队/运行中/已完成）。"""
    return _get("/jobs", story).get("jobs") or []


# --------------------------------------------------------------------------- #
# 锚点
# --------------------------------------------------------------------------- #

def list_anchors(story: str | None = None) -> dict:
    return _get("/anchors", story)


def get_anchor(num: int, story: str | None = None) -> dict:
    data = list_anchors(story)
    for sec in data.get("sections") or []:
        if sec["num"] == int(num):
            return sec
    raise StoryEditError(f"锚点不存在：§{num}")


def add_anchor(title: str, body: str = "", after: int | None = None,
               story: str | None = None) -> dict:
    return _call("/anchors", {"title": title, "body": body, "after": after}, story)


def edit_anchor(num: int, title: str | None = None, body: str | None = None,
                story: str | None = None) -> dict:
    payload = {}
    if title is not None:
        payload["title"] = title
    if body is not None:
        payload["body"] = body
    if not payload:
        raise StoryEditError("至少要改 title 或 body")
    return _patch(f"/anchors/{int(num)}", payload, story)


def delete_anchor(num: int, force: bool = False, story: str | None = None) -> dict:
    suffix = f"/anchors/{int(num)}" + ("?force=1" if force else "")
    return _delete(suffix, story)


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def _add_story(sp: argparse.ArgumentParser):
    sp.add_argument("--story", default=None, help="故事 ID（默认 library.json 的 default_story）")


def _read_text(args, required: bool, what: str) -> str:
    sources = [args.prompt is not None if hasattr(args, "prompt") else False,
               bool(getattr(args, "prompt_file", None)),
               bool(getattr(args, "stdin", False))]
    if sum(sources) > 1:
        raise StoryEditError(f"--{what} / --{what}-file / --stdin 只能选一个")
    if getattr(args, "prompt", None) is not None:
        return args.prompt
    if getattr(args, "prompt_file", None):
        return Path(args.prompt_file).read_text(encoding="utf-8")
    if getattr(args, "stdin", False):
        return sys.stdin.read()
    if required:
        raise StoryEditError(f"缺少内容：用 --{what}、--{what}-file 或 --stdin")
    return ""


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="管理故事库与 structure.json（走本地 Story Picker 服务）")
    p.add_argument("--library", default=None, help="项目根目录（默认本文件所在目录）")
    p.add_argument("--url", default=None, help="服务地址（默认自动发现）")
    p.add_argument("--no-autostart", action="store_true", help="服务没开时不自动启动")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("stories", help="列出故事")
    sp = sub.add_parser("new-story", help="创建故事")
    sp.add_argument("title")
    sp.add_argument("--id", default=None, help="自定义故事 ID（小写字母/数字/连字符）")
    sp = sub.add_parser("rename-story", help="重命名故事标题")
    sp.add_argument("story")
    sp.add_argument("title")
    sp = sub.add_parser("archive-story", help="归档故事（移到 stories/_trash/）")
    sp.add_argument("story")
    sp = sub.add_parser("copy-story", help="复制故事并替换画风")
    sp.add_argument("--from", dest="source", required=True, help="源故事 ID")
    sp.add_argument("--title", required=True, help="新故事标题")
    sp.add_argument("--id", default=None, help="新故事 ID（省略自动生成）")
    sp.add_argument("--style-file", default=None,
                    help="画风 JSON 文件（name / prompt / description / shot_ref / global_row / anchor_title / anchor_body / anchor_num）")
    sp.add_argument("--style-name", default=None, help="画风中文名（可替代 style-file 里的 name）")
    sp.add_argument("--style-prompt", default=None, help="英文画风提示词（可替代 style-file 里的 prompt）")
    sp.add_argument("--style-description", default=None, help="中文说明（可替代 style-file 里的 description）")
    sp.add_argument("--dry-run", action="store_true", help="只预览替换报告，不创建故事")

    sp = sub.add_parser("acts", help="按顺序列出幕及其 ID")
    _add_story(sp)
    sp = sub.add_parser("add-act", help="新增幕")
    _add_story(sp)
    sp.add_argument("title")
    sp.add_argument("--index", type=int)
    sp = sub.add_parser("update-act", help="重命名幕")
    _add_story(sp)
    sp.add_argument("act_id")
    sp.add_argument("title")
    sp = sub.add_parser("move-act", help="移动幕")
    _add_story(sp)
    sp.add_argument("act_id")
    sp.add_argument("index", type=int, help="从零开始的目标位置")
    sp = sub.add_parser("delete-act", help="删除空幕")
    _add_story(sp)
    sp.add_argument("act_id")
    sp = sub.add_parser("move-shot", help="移动镜头到指定幕")
    _add_story(sp)
    sp.add_argument("code")
    sp.add_argument("act_id")
    sp.add_argument("--index", type=int, help="从零开始的目标位置，默认末尾")
    sp = sub.add_parser("update-shot", help="更新镜头字段")
    _add_story(sp)
    sp.add_argument("code")
    sp.add_argument("--panel-file", required=True, help="包含待更新字段的 UTF-8 JSON 文件")

    sp = sub.add_parser("list", help="列出镜头（默认不含提示词）")
    _add_story(sp)
    sp.add_argument("--act", default=None, help="按幕 ID 筛选")
    sp.add_argument("--search", default=None, help="按编号/标题/故事搜索")
    sp.add_argument("--prompts", action="store_true", help="输出完整提示词")

    sp = sub.add_parser("show", help="看单个 P 的全部内容")
    _add_story(sp)
    sp.add_argument("code")

    sp = sub.add_parser("edit", help="改提示词")
    _add_story(sp)
    sp.add_argument("code")
    sp.add_argument("--prompt", default=None)
    sp.add_argument("--prompt-file", default=None)
    sp.add_argument("--stdin", action="store_true")

    sp = sub.add_parser("add", help="新增一格 P")
    _add_story(sp)
    sp.add_argument("--after", default=None, help="插在这一格后面；省略则接在最后一格后")
    sp.add_argument("--act", default=None, help="目标幕 ID")
    sp.add_argument("--index", type=int, help="从零开始的插入位置")
    sp.add_argument("--title", default="新画面")
    sp.add_argument("--prompt", default=None)
    sp.add_argument("--prompt-file", default=None)
    sp.add_argument("--stdin", action="store_true")
    sp.add_argument("--story-text", default="")
    sp.add_argument("--notes", default="")
    sp.add_argument("--form", default=None, choices=["Caption", "Layout"])
    sp.add_argument("--size", default=None)
    sp.add_argument("--style", default=None)
    sp.add_argument("--role", default=None)
    sp.add_argument("--status", default="候选")

    sp = sub.add_parser("delete", help="按 ID 删除镜头")
    _add_story(sp)
    sp.add_argument("code")

    sp = sub.add_parser("rescan", help="重新扫描故事结构和图片")
    _add_story(sp)
    sp = sub.add_parser("generate", help="把一个镜头提交给 ComfyUI 生图")
    sp.add_argument("code")
    sp.add_argument("--count", type=int, default=1, help="一次生成几张（默认 1）")
    sp.add_argument("--seed", type=int, default=None, help="固定 seed；省略则随机")
    sp.add_argument("--width", type=int, default=None, help="只覆盖本次生图宽度（不写回结构）")
    sp.add_argument("--height", type=int, default=None, help="只覆盖本次生图高度（不写回结构）")
    sp.add_argument("--profile", default=None, help="工作流 profile，例如 native / fast；省略用默认")
    _add_story(sp)
    sp = sub.add_parser("generate-batch", help="批量提交多个镜头生图")
    sp.add_argument("codes", nargs="+", help="稳定镜头 ID，从 list 获取")
    sp.add_argument("--count", type=int, default=1, help="每个镜头生成几张（默认 1）")
    sp.add_argument("--seed", type=int, default=None, help="起始 seed；每个镜头依次偏移")
    sp.add_argument("--profile", default=None, help="工作流 profile，例如 native / fast；省略用默认")
    _add_story(sp)
    sp = sub.add_parser("jobs", help="查看生图任务")
    _add_story(sp)
    sp = sub.add_parser("comfy", help="查看生图配置和 ComfyUI 状态")
    sp = sub.add_parser("comfy-init", help="从一张 ComfyUI 旧图提取工作流模板")
    sp.add_argument("--image", required=True, help="story images/ 下的一张 PNG（相对项目根或绝对路径）")
    sp.add_argument("--comfy-url", default=None, help=f"ComfyUI 地址（默认沿用配置或 {DEFAULT_COMFY_URL}）")
    sp.add_argument("--name", default=None, help="模板文件名，写入 comfy/<name>.json（默认同 profile）")
    sp.add_argument("--profile", default=None, help="工作流 profile ID，例如 native / fast")
    sp.add_argument("--label", default=None, help="工作流显示名，例如 原生 / 加速")
    sp.add_argument("--description", default=None, help="工作流说明（可选）")
    sp.add_argument("--node", default=None, help="手动指定提示词节点编号")
    sp.add_argument("--key", default=None, help="手动指定提示词输入字段名")

    sp = sub.add_parser("pick", help="设定稿图")
    _add_story(sp)
    sp.add_argument("code")
    sp.add_argument("file")

    sp = sub.add_parser("assign", help="把图片归入镜头；省略 --code 表示移回未匹配")
    _add_story(sp)
    sp.add_argument("files", nargs="+")
    sp.add_argument("--code", default=None)

    sp = sub.add_parser("export", help="导出定稿")
    _add_story(sp)
    sp.add_argument("--include-lettering", action="store_true", help="渲染已保存的对白")

    sp = sub.add_parser("anchors", help="列出锚点")
    _add_story(sp)
    sp.add_argument("--full", action="store_true", help="包含正文")

    sp = sub.add_parser("anchor", help="看单个锚点")
    _add_story(sp)
    sp.add_argument("num", type=int)

    sp = sub.add_parser("anchor-add", help="新增锚点（编号自动取 max+1）")
    _add_story(sp)
    sp.add_argument("--title", required=True)
    sp.add_argument("--prompt", dest="prompt", default=None, help="锚点正文")
    sp.add_argument("--prompt-file", dest="prompt_file", default=None)
    sp.add_argument("--stdin", action="store_true")
    sp.add_argument("--after", type=int, default=None, help="插在某个锚点后面")

    sp = sub.add_parser("anchor-edit", help="编辑锚点标题 / 正文")
    _add_story(sp)
    sp.add_argument("num", type=int)
    sp.add_argument("--title", default=None)
    sp.add_argument("--prompt", dest="prompt", default=None, help="新正文")
    sp.add_argument("--prompt-file", dest="prompt_file", default=None)
    sp.add_argument("--stdin", action="store_true")

    sp = sub.add_parser("anchor-delete", help="删除锚点")
    _add_story(sp)
    sp.add_argument("num", type=int)
    sp.add_argument("--force", action="store_true", help="即使仍被镜头引用也删除")

    return p


def _emit(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    args = _build_parser().parse_args(argv)
    if args.library:
        os.environ["STORY_PICKER_LIBRARY"] = str(Path(args.library).resolve())
    if args.url:
        os.environ["STORY_PICKER_URL"] = args.url
    if args.no_autostart:
        os.environ["STORY_EDIT_NO_AUTOSTART"] = "1"

    story = getattr(args, "story", None)

    try:
        if args.cmd == "stories":
            stories = list_stories()
            _emit({"ok": True, "count": len(stories), "stories": stories})
        elif args.cmd == "new-story":
            meta = create_story(args.title, args.id)
            _emit({"ok": True, "story": meta})
        elif args.cmd == "rename-story":
            _emit({"ok": True, "story": rename_story(args.story, args.title)})
        elif args.cmd == "archive-story":
            _emit({"ok": True, **archive_story(args.story)})
        elif args.cmd == "copy-story":
            style = {}
            if args.style_file:
                style = json.loads(Path(args.style_file).read_text(encoding="utf-8"))
                if isinstance(style, dict) and isinstance(style.get("style"), dict):
                    style = style["style"]
            if args.style_name:
                style["name"] = args.style_name
            if args.style_prompt:
                style["prompt"] = args.style_prompt
            if args.style_description:
                style["description"] = args.style_description
            _emit(copy_story(args.source, args.title, style, args.id, args.dry_run))
        elif args.cmd == "acts":
            _emit({"ok": True, "acts": list_acts(story)})
        elif args.cmd in {"add-act", "update-act", "move-act", "delete-act", "move-shot", "update-shot"}:
            body = {key: getattr(args, key) for key in ("act_id", "code", "index", "title")
                    if hasattr(args, key)}
            if args.cmd == "update-shot":
                body["panel"] = json.loads(Path(args.panel_file).read_text(encoding="utf-8"))
                if "anchor_links" in body["panel"]:
                    body["anchor_links"] = body["panel"].pop("anchor_links")
            _emit({"ok": True, **change_structure(args.cmd, body, story)})
        elif args.cmd == "list":
            panels = list_panels(story, act=args.act, search=args.search, with_prompt=args.prompts)
            _emit({"ok": True, "story": _story_id(story), "count": len(panels), "panels": panels})
        elif args.cmd == "show":
            _emit({"ok": True, "story": _story_id(story), "panel": get_panel(args.code, story)})
        elif args.cmd == "edit":
            prompt = _read_text(args, required=True, what="prompt")
            _emit({"ok": True, **edit_prompt(args.code, prompt, story)})
        elif args.cmd == "add":
            prompt = _read_text(args, required=False, what="prompt")
            _emit({"ok": True, **add_panel(
                args.after, title=args.title, prompt=prompt,
                story_text=args.story_text, notes=args.notes, form=args.form,
                size=args.size, style=args.style, role=args.role,
                status=args.status, story=story, act_id=args.act, index=args.index,
            )})
        elif args.cmd == "delete":
            _emit({"ok": True, **delete_panel(args.code, story)})
        elif args.cmd == "rescan":
            _emit({"ok": True, **rescan(story)})
        elif args.cmd == "generate":
            _emit({"ok": True, "story": _story_id(story), "job": generate(
                args.code, story, args.count, args.seed, args.width, args.height,
                args.profile,
            )})
        elif args.cmd == "generate-batch":
            _emit({"ok": True, "story": _story_id(story), **generate_batch(
                args.codes, story, args.count, args.seed, args.profile
            )})
        elif args.cmd == "jobs":
            _emit({"ok": True, "story": _story_id(story), "jobs": generation_jobs(story)})
        elif args.cmd == "comfy":
            _emit({"ok": True, "comfy": comfy_info()})
        elif args.cmd == "comfy-init":
            _emit({"ok": True, **comfy_init(
                args.image, args.comfy_url, args.name, args.node, args.key,
                args.profile, args.label, args.description,
            )})
        elif args.cmd == "pick":
            _emit({"ok": True, **pick(args.code, args.file, story)})
        elif args.cmd == "assign":
            _emit({"ok": True, **assign(args.files, args.code, story)})
        elif args.cmd == "export":
            _emit({"ok": True, **export(story, include_lettering=args.include_lettering)})
        elif args.cmd == "anchors":
            data = list_anchors(story)
            sections = data.get("sections") or []
            if not args.full:
                sections = [
                    {k: v for k, v in s.items() if k not in ("body", "blocks")}
                    for s in sections
                ]
            _emit({
                "ok": True,
                "story": _story_id(story),
                "file": data.get("file"),
                "preamble": data.get("preamble", ""),
                "count": len(sections),
                "sections": sections,
            })
        elif args.cmd == "anchor":
            _emit({"ok": True, "story": _story_id(story), "anchor": get_anchor(args.num, story)})
        elif args.cmd == "anchor-add":
            body = _read_text(args, required=False, what="prompt")
            _emit({"ok": True, "story": _story_id(story), "anchor": add_anchor(
                args.title, body, args.after, story
            )})
        elif args.cmd == "anchor-edit":
            body = None
            if args.prompt is not None or args.prompt_file or args.stdin:
                body = _read_text(args, required=False, what="prompt")
            _emit({"ok": True, "story": _story_id(story), "anchor": edit_anchor(
                args.num, args.title, body, story
            )})
        elif args.cmd == "anchor-delete":
            _emit({"ok": True, "story": _story_id(story), "anchor": delete_anchor(
                args.num, args.force, story
            )})
        return 0
    except (StoryEditError, OSError, ValueError) as e:
        _emit({"ok": False, "error": str(e)})
        return 1
    except Exception as e:  # 兜底：agent 也能拿到结构化错误
        _emit({"ok": False, "error": f"{type(e).__name__}: {e}"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
