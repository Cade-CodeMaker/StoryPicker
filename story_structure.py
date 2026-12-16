"""故事中的幕与镜头：身份稳定，列表顺序就是显示顺序。"""

import json
import story_files
import re
from uuid import uuid4


def load(path):
    return validate(story_files.read(path)[0])


def caption_wrapper_text(raw_prompt):
    """Return the caption body when raw_prompt uses the {"caption": "..."} wrapper."""
    if not isinstance(raw_prompt, str):
        return None
    try:
        obj = json.loads(raw_prompt)
    except (TypeError, ValueError):
        return None
    if not isinstance(obj, dict) or len(obj) != 1:
        return None
    caption = obj.get("caption")
    return caption if isinstance(caption, str) else None


def caption_prompt_text(raw_prompt):
    """Return the caption text used for display and generation."""
    wrapper = caption_wrapper_text(raw_prompt)
    return wrapper if wrapper is not None else raw_prompt


def caption_view(raw_prompt):
    """Normalize horizontal whitespace while keeping reasonable paragraph breaks."""
    text = caption_prompt_text(raw_prompt).replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t\f\v]+", " ", line).strip() for line in text.split("\n")]
    return "\n".join(lines).strip()


def shots(data):
    result = []
    for i, act in enumerate(data["acts"], 1):
        for j, shot in enumerate(act["shots"], 1):
            raw_prompt = shot["raw_prompt"]
            prompt = (raw_prompt.strip()
                      if shot["form"] == "Layout" else caption_view(raw_prompt))
            result.append({**shot, "code": shot["id"], "act_id": act["id"],
                           "act": act["title"], "label": f"A{i}P{j}",
                           "prompt": prompt, "is_layout": shot["form"] == "Layout"})
    return result


def acts(data):
    return [{**{k: v for k, v in act.items() if k != "shots"},
             "position": i, "shot_count": len(act["shots"])}
            for i, act in enumerate(data["acts"], 1)]


def new_id(kind):
    return f"{kind}-{uuid4().hex}"


def validate(data):
    if not isinstance(data, dict) or not isinstance(data.get("acts"), list):
        raise ValueError("故事结构缺少幕列表")
    ids = set()
    links = {a["src"] for a in data["anchors"]}
    image_ids = set()
    sources = set()

    def check_images(records):
        for record in records:
            if record["id"] in image_ids or record["src"] in sources:
                raise ValueError("候选图片的 ID 或文件链接重复")
            image_ids.add(record["id"])
            sources.add(record["src"])

    check_images(data["unassigned"])
    for act in data["acts"]:
        if not isinstance(act, dict) or not isinstance(act.get("shots"), list):
            raise ValueError("幕结构无效")
        for item in [act, *act["shots"]]:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]:
                raise ValueError("幕或镜头缺少 ID")
            if item["id"] in ids:
                raise ValueError("幕或镜头 ID 重复")
            ids.add(item["id"])
            if not isinstance(item.get("title"), str) or not item["title"].strip():
                raise ValueError("幕或镜头缺少标题")
        for shot in act["shots"]:
            if shot.get("form") not in ("Caption", "Layout") or not isinstance(shot.get("raw_prompt"), str):
                raise ValueError("镜头形式或提示词无效")
            if not set(shot["anchor_links"]).issubset(links):
                raise ValueError(f"镜头 {shot['id']} 有无效锚点链接")
            check_images(shot["candidates"])
            if shot["selected"] is not None and not any(r["id"] == shot["selected"] for r in shot["candidates"]):
                raise ValueError(f"镜头 {shot['id']} 的定稿图片不存在")
    return data


def find_act(data, act_id):
    return next((a for a in data["acts"] if a["id"] == act_id), None)


def find_shot(data, shot_id):
    for act in data["acts"]:
        for shot in act["shots"]:
            if shot["id"] == shot_id:
                return act, shot
    raise ValueError("镜头不存在")


def insert_act(data, title, index=None):
    title = title.strip() if isinstance(title, str) else ""
    if not title:
        raise ValueError("幕名称不能为空")
    act = {"id": new_id("act"), "title": title, "shots": []}
    data["acts"].insert(_index(index, len(data["acts"])), act)
    return act


def update_act(data, act_id, title):
    act = find_act(data, act_id)
    if act is None:
        raise ValueError("幕不存在")
    title = title.strip() if isinstance(title, str) else ""
    if not title:
        raise ValueError("幕名称不能为空")
    act["title"] = title


def delete_act(data, act_id):
    act = find_act(data, act_id)
    if act is None:
        raise ValueError("幕不存在")
    if act["shots"]:
        raise ValueError("请先移动或删除幕中的镜头")
    data["acts"].remove(act)


def _index(index, length):
    if index is None:
        return length
    if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index <= length:
        raise ValueError("排序位置无效")
    return index


def move_act(data, act_id, index):
    act = find_act(data, act_id)
    if act is None:
        raise ValueError("幕不存在")
    index = _index(index, len(data["acts"]) - 1)
    data["acts"].remove(act)
    data["acts"].insert(index, act)


def insert_shot(data, act_id, fields, index=None):
    act = find_act(data, act_id)
    if act is None:
        raise ValueError("幕不存在")
    shot = {"candidates": [], "selected": None, "dialogue": [], "anchor_links": [], **fields, "id": new_id("shot")}
    act["shots"].insert(_index(index, len(act["shots"])), shot)
    return shot


def move_shot(data, shot_id, target_act_id, index):
    source, shot = find_shot(data, shot_id)
    target = find_act(data, target_act_id)
    if target is None:
        raise ValueError("目标幕不存在")
    max_index = len(target["shots"]) - (source is target)
    index = _index(index, max_index)
    source["shots"].remove(shot)
    target["shots"].insert(index, shot)


def delete_shot(data, shot_id):
    act, shot = find_shot(data, shot_id)
    act["shots"].remove(shot)
    return shot
