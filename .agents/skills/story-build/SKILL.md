---
name: story-build
description: 使用故事工作台管理故事、幕、分镜、提示词锚点、候选图、定稿和导出。用户要求在 story_picker 中续写、改镜头或调整分镜顺序时使用。
---

# Story Build

项目在 D:\coding\aigc-lab\story_picker。先读项目的 OPERATE.md，再进入用户指定的故事。若项目路径不同，在用户指定目录找 library.json 和 OPERATE.md。

1. 用 python story_edit.py stories 查故事 ID。用 acts --story STORY_ID 和 list --story STORY_ID 查幕、镜头、顺序及其稳定 ID。
2. 用户用「第几幕」「第几张」描述位置时，先根据当前列表解析位置，再用该项的 ID 操作。幕 ID 形如 act-…，镜头的 code 形如 shot-…。A2P3 仅是显示位置。
3. 写镜头前，用 show SHOT_ID --story STORY_ID 查看目标及前后镜头，再读相关锚点。长提示词用 UTF-8 文件和 --prompt-file。
4. 通过 CLI 写入。用 add --act ACT_ID --index 0 或 add --after SHOT_ID 插入，edit SHOT_ID 改提示词，update-shot SHOT_ID --panel-file fields.json 改资料。用 move-shot SHOT_ID ACT_ID --index 0 移动镜头，用 move-act ACT_ID 0 调整幕的顺序。其他操作见 OPERATE.md。位置参数从零开始。删除幕之前先移动或删除其中镜头。
5. 用 acts、list、show 验证顺序和内容，用 anchors 检查引用。移动后核对原镜头 ID、候选图与定稿。报告实际变更及显示位置。

structure.json 保存幕与镜头。通过 CLI 或 HTTP 接口更新。锚点继续存放在 prompt-anchors.md 中，章节编号独立维护。遇到 409 时先 rescan，再确认目标仍符合用户意图。

遵循 OPERATE.md 的锚点和提示词规范。未获用户授权时不要启动生图、改平台代码或手动改动 images、exports、.state。

## 提示词写法：锚点按画面裁剪（2026-11-29 验证）

写提示词前先决定画面里每个角色**实际可见到哪里**（全身 / 髋部以上 / 腰以上 / 只露手 / 只露脸），只拼接落在画幅内的锚点段落；看不到的段落整段不写。

- 用正向裁切句说明范围：`the frame cropping him at the hip so only his upper body, arms and hands are in the picture`、`Camera ... cropped at the male lead's hip`。
- 不要用否定句描述被裁掉的部位（`feet not visible`、`no slippers`、`don't draw ...`）；被隐藏的词仍可能被模型抓去生成。
- 不重写锚点正文，只做“本次不拼接”；可见部位仍用锚点原文。
- 只露上半身就删掉裤脚、鞋袜、腿部描述；只露手就只写手/前臂/袖口，不写脸和身体。
- 其他角色的防污染句要保留：例如女角色1 赤脚时写 `her feet are completely bare, with no footwear of any kind`，防止被裁掉的男主拖鞋挪到她脚上。

P30 实例：男主是裁到髋部的双人镜。删除 `to the ankle`、`his feet`、`white house slippers`，加 `cropped at the male lead's hip`；女角色1 的 `bare feet, no footwear` 保留。效果通过。

### 只露局部时必须删掉身份句与名字 tag（2026-12-07 验证）

画面只到腰以下时，`souryuu_asuka_langley` 这类名字 tag 和整句身份（双马尾、蓝眼、脸型）会把脸拉进画面，出现“裙底和脸叠在同一张”的错误。只露局部时：

- 删掉名字 tag、身份句、眼睛/脸/头发描述，也删掉画外衣装（上衣、开衫、挎包）。
- 身体只用 `a body` / `the thighs` / `her calves` 指代；锚点里带 `her` 的放置句改用无人称版（见美漫实验 §21 / §22 备注）。
- 裁切仍用正向句：`the frame is cropped close behind the hips, so the picture fills with the skirt hem, the bound legs and the white-socked feet`。

### 趴伏、贴地姿态要写清接地关系（2026-12-07 验证）

hogtie、趴地、跪伏这类姿态，只写“低机位 + 抬起”模型会画成站立，还会让裙子盖到小腿。必须写清：

- **哪个部位压在地面承重**：`the fronts of two bent thighs are pressed flat against the carpet and carry the weight`。
- **衣物堆在哪、离开哪里**：`the skirt is bunched up at her waist and its hem lies folded over her lower back, well clear of the calves`。
- **地面投影**：`the long soft shadow of her bound body onto the carpet`，影子贴地最能纠正重心。
- 构图仍难时改走**低机位背影三分之四视角**，把上半身、背后反绑的手臂和后脑勺一起带进画面，用身体纵深感替代“悬空局部特写”。A3P45 用这个方案修掉了裙子/大腿错位。
