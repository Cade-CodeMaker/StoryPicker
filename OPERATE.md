# OPERATE.md · 故事内容创作操作手册

> 给操作本项目的 AI：**只读这一份文档**，再按文档指定的数据文件读取当前故事，就可以开始内容创作。
> 本文只讲“怎么创作、怎么改、怎么验证”，不讲平台开发和内部架构。
> `README.md` / `CLAUDE.md` 是给平台开发者看的；做内容创作时不需要读。

---

## 0. 一分钟上手

在包含 `library.json` 和 `story_edit.py` 的项目根目录运行以下命令，查看故事列表和默认故事。

```bat
python story_edit.py stories
python story_edit.py list --story story-01
```

看某一格的全部内容：

```bat
python story_edit.py show SHOT_ID --story story-01
```

服务没开时，`story_edit.py` 会自动在后台拉起，不需要手动启动。所有命令输出 UTF-8 JSON。

如果你没有终端权限：不要假装执行，也不要让用户手改 `structure.json`。输出完整的 `story_edit.py` 命令、需要写入的 UTF-8 文件内容，以及预期返回，交给用户执行。

**开始创作前必须再读三个数据文件：**

1. `stories/<id>/story.json`：故事的默认形式和尺寸。
2. `stories/<id>/structure.json`：故事概览、幕和镜头。用 acts、list 和 show 获取实时顺序及目标镜头。
3. `stories/<id>/anchors/`：当前故事所有可复用锚点。

本文第 4.5 节已给出必须遵守的浓缩规则；需要更细的词库、Layout 示例或修改表时，再查阅 `knowledge/MOSS二次元提示词模板.md`。

---

## 1. 硬规则

1. **只做内容创作。** 改 `server.py`、`web/`、`story_edit.py` 属于平台开发，用户没有明确要求时不要改。
2. **在当前项目内操作。** 故事和通用知识分别保存在 `stories/` 和 `knowledge/`。
3. **通过 `story_edit.py` 修改故事数据。** 接口管理稳定 ID、顺序、备份和 409 冲突保护。
4. **用稳定 ID 指定幕和镜头。** 网页按当前顺序计算显示编号，锚点编号独立维护。
5. **不直接改 `.state/`、`images/`、`exports/`。** 这些是状态或派生产物。
6. **锚点正文原样复用，不改写同义句。** 改写会让发色、衣装、场景细节逐张漂移。画面需要出现文字时，允许按 §4.5 的画面文字规则删掉会抑制文字的 `no lettering` 半句，其余仍原样复用。
7. **提示词里不要出现 `§N`、尺寸、形式、生成参数、质量词。** `§N` 只出现在大纲、故事内容或备注里。
8. **一格只写一个动作瞬间。** 不要把“捆完 + 塞嘴 + 蒙布”塞进同一格。
9. **所有角色均为成年人。** 不加入未成年角色，不把现实人物写进性场景，不把虚构情节写成现实行为指南。
10. **图片可以网页内直接生成，也可以外部放入。** 已配置 ComfyUI 时用网页「开始生图」或 `generate`；模板没配、想手动调参时，再把 ComfyUI 输出放进 `images/`。
11. **遇到 409 先 `rescan` 再重试。** 说明 md 在服务上次扫描后被外部改过，不要强行覆盖。

---

## 2. 项目里有什么

| 路径 | 作用 | 内容创作时怎么用 |
|---|---|---|
| `library.json` | 故事库配置 | 看 `default_story`；通常不用改 |
| `stories/<id>/story.json` | 故事元数据 | 看默认形式和尺寸；改标题用 CLI |
| `stories/<id>/structure.json` | 故事台账，**真源** | 读概览、幕和镜头 |
| `stories/<id>/anchors/` | 本故事锚点库，**真源** | 找身份、衣装、场景、道具的原文 |
| `stories/<id>/images/` | 候选图 | ComfyUI 输出放这里；不要手动改名 |
| `stories/<id>/exports/final/` | 定稿导出区 | 由 `export` 生成，不要手改 |
| `stories/<id>/.state/` | 选择、缓存、备份 | 不要手改；备份可查看 |
| `knowledge/MOSS二次元提示词模板.md` | 通用写词规范 | 写提示词时查阅 |
| `.agents/skills/story-agent/scripts/compile_prompt.py` | Layout 草稿编译器 | 写 Layout 时用 |
| `story_edit.py` | 唯一操作接口 | 所有内容操作都通过它 |

### 当前故事

```bat
python story_edit.py stories
```

输出里的 `default_story` 是默认故事。以后所有命令都建议显式带 `--story <id>`，避免操作错故事。

---

## 3. 数据模型

### 3.1 `story.json`

```json
{
  "id": "story-01",
  "title": "故事 1",
  "images": "images",
  "exports": "exports",
  "defaults": { "form": "Caption", "size": "1536×1024" }
}
```

- `defaults.form` / `defaults.size` 是新镜头的默认值。
- 实际镜头可以单独覆盖形式和尺寸。
- `style`（可选）：复制故事时写入的画风元数据（`name / prompt / description / shot_ref / anchor_num / copied_from`）。它不是生成的唯一真源；生成时实际用的是每张提示词最前面的英文画风句。
- 不要手动改 `id`；标题用 `rename-story`。

### 3.2 幕、镜头与排序


每个故事的 structure.json 保存幕，以及各幕依次引用的镜头文件。镜头文件存放在 shots/，其中包含提示词、对白、锚点链接、候选图和定稿选择。
幕 ID 形如 act-…，镜头 ID 形如 shot-…。接口字段 code 和 CLI 的镜头参数均使用镜头 ID。
界面的 A2P3 表示第 2 幕第 3 个镜头。移动或插入会更新显示编号。镜头 ID、候选图归属和定稿保持稳定。

### 3.3 锚点文件

`anchors/` 每个 Markdown 文件保存一个锚点。`structure.json` 维护展示编号和文件链接。镜头资料中的 `anchor_links` 数组存储相对于故事根目录的链接，可以在网页编辑镜头资料时勾选。正文中的编号是创作文本。

**用 CLI 给镜头关联锚点**

1. 运行 `python story_edit.py anchors --story STORY_ID`，从目标条目复制 `sections[].src`。同一个编号在不同故事里可以代表不同内容，请使用当前故事返回的路径。
2. 运行 `python story_edit.py show SHOT_ID --story STORY_ID`，读取 `panel.anchor_links`。新增镜头时用 `add` 返回的 `new_code` 作为 `SHOT_ID`。
3. 将编辑后的**完整列表**写入 UTF-8 文件 `links.json`。例如，若要保留第一个链接并添加第二个，且查询返回了下列路径，文件内容为：

   ```json
   {"anchor_links": ["anchors/anchor-2.md", "anchors/anchor-4.md"]}
   ```

4. 运行 `python story_edit.py update-shot SHOT_ID --panel-file links.json --story STORY_ID`。再用 `show` 核对镜头链接，或用 `anchor NUM` 加相同的 `--story` 查看该锚点的 `ref_codes`。

省略 `anchor_links` 会保留原引用，传入 `[]` 会清空该镜头的引用。建立链接后，按创作需要把锚点里的英文原文写进提示词；关联操作本身不会改写提示词。

### 3.4 图片归属

生成图片直接关联提交任务的镜头。外部图片可在未分配列表中归入镜头。`assign` 可以改归属，`pick` 决定定稿。提示词修改不会改变已有的图片归属。

---

## 4. 内容创作原则

### 4.1 先故事，后提示词

每一格先写清楚三件事：

1. **这一格发生什么**：一个动作瞬间，不是一段剧情。
2. **观众要读到什么**：表情、接触、道具状态、空间关系，选一个主目标。
3. **和前后格怎么接**：衣装、道具、伤痕、时间、机位、人物朝向是否连续。

`### 故事内容` 用中文写创作意图；`### 提示词` 用英文写可见画面。不要把中文梗概直接翻成英文，也不要把提示词写成剧情摘要。

### 4.2 一格一刻

- 一个画面只承载一个动作或一个表情变化。
- 连续动作拆成多格：走近 → 伸手 → 接触 → 反应。
- 关键受力点、接触点、道具状态要能被看见。
- 不要把“开始 + 过程 + 结果”塞进同一格。

### 4.3 连续性检查

写新格前，至少读目标格前后各一格，检查：

- **衣装状态**：西装/背心/赤膊、靴上/脱靴、丝袜是否还在。
- **道具状态**：胶带卷在哪、白包在哪、绿布是否已取出、门是否开着。
- **人物朝向**：谁背对谁、谁朝哪边看、左右关系是否延续。
- **场景**：同一场戏不重复开全景；用墙角、门框、家具、光线延续地点感。
- **时间与光**：室外日光、室内窗光、夜晚城市光是否一致。
- **伤痕/汗水/凌乱程度**：是否随剧情推进，而不是每格重置。

### 4.4 锚点复用

- 身份、衣装、场景、道具优先从 `anchors/` 取原文。
- **原样拼接**，不改写同义句，不省略关键颜色/形状词。
- 名字 tag 不承担识别；必须带身份描述句。
- 衣装变体只替换衣装槽位；身份句不动。
- 场景锚点通常配一条光照句，一起使用。
- 道具只写一件，写明来源和状态；不要让同一件道具在画面里变成两件。
- 需要新可复用元素时，先加锚点，再在镜头里使用。

### 4.5 提示词写作（MOSS 浓缩规则）

默认英文；用户明确要求中文时才写中文。普通 Caption 允许合理分段；Layout 的最终提示词仍是一行 JSON。Caption 可直接用纯文本；需要 JSON 形式传入时可用 `{"caption":"..."}`，工作台会按 Caption 识别，展示和生成时取其中的 `caption` 文本。

1. **画风首句**：有画风锚点时，第一句使用画风锚点原文，例如 `American Comic Book Style.`，不叠加其他画风词、媒介词、质量词；没有画风锚点时按用户指定 → 表现方式 → 题材默认确定。
2. **角色**：每个角色独立主语，写身份、衣装、动作、视线；多人不要把属性串在一起。
3. **动作**：固定一个瞬间；写清哪只手、接触哪个部位、身体朝向、支撑/悬空、共享道具只一件。
4. **镜头**：先决定看什么（脸/动作/环境），再写景别、机位、观看方向、主体占比；全身动作给头脚留边。
5. **空间**：前景/中景/远景、遮挡、引导线、接触面；不要只写“电影感、广角”。
6. **光影**：光源位置 → 照亮的面 → 阴影方向 → 反射/填充；一个主光足够，不要堆 `cinematic lighting`。
7. **细节**：焦点处写具体结构（发束、袖口、手指包覆、金属接缝），远景简化；不要把所有材质都写成亮油。
8. **纯净输出**：不写质量词、评分、画师、负向词、采样器、步数、CFG、尺寸、形式、锚点编号。
9. **修改**：每次返回完整提示词，不只给替换片段；保留已认可的身份、衣装、画风、剧情、镜头和光源。

字数不是目标；可执行的可见描述才是。不要为了“更精致”堆无关装饰。

### 4.6 Caption 还是 Layout

- **默认 Caption**：单格、一个动作、一个表情、普通对话、普通场景。
- **Layout**：需要严格左右占位、人物不能互相挡脸、留文字区、多格漫画、悬浮细节窗格时。
- **不要因为提示词长、细节多、想要电影感就自动切 Layout。**
- Layout 的最终提示词是一行 JSON：
  - 根字段只有 `summary`、`items`、`bbox_coord_space: "abs_centralized"`、`bbox_format: "yxyx"`。
  - 不含 `width` / `height`；尺寸写在镜头元数据里。
  - `items` 扁平，`label` 只能是 `character` / `object` / `text`。
  - 框用整数中心坐标；不要手算，优先用编译器：

```bat
python .agents\skills\story-agent\scripts\compile_prompt.py draft.json --output prompt.txt
```

- 多格中同一角色跨格出现，每格重述身份，并在 `summary` 写明“同一人出现 N 次，不是 N 个人”。
- 悬浮窗格只露需要的部分；普通裁切优先用正向裁切句，悬浮窗格需要明确排除画外部分时可写 `no head, no face`，避免模型补出整个人。

#### 多图 Layout 的中性写法（2026-11-15 验证）

多图 Layout 只负责排布。`comic page`、`sequential art`、`panel borders`、`gutter`、`ink`、`speech balloons`、`lettering`、`dynamic diagonal action lines`，以及 `meta` 里的 `comic page` / `sequential art`，都可能被模型当成画风指令，把原本的 §2 画风带成美漫页。

要保持原画风：

- 画风句仍然只用 §2 原文，不要同时拼 §12。
- 多格时默认写 `summary.canvas: "multi_panel"`；可选的 `meta` 仍建议省略，避免把漫画媒介标签带进画风。
- 把 `panel` 改成 `image area`：`four separate rectangular image areas`、`top image area`、`bottom-left image area`、`bottom-middle image area`、`bottom-right image area`。
- 间隔写 `plain white space between them`，不写 `panel borders` / `gutter` / `ink`。
- 每个区域加 `one image area only, with no extra view inserted`，防止模型把一格拆成两格。
- 读序用普通语言，例如 `view the top image first, then the bottom three from left to right`。
- `summary`、`items`、`bbox_coord_space: "abs_centralized"`、`bbox_format: "yxyx"` 照常保留。

> 这组写法已在 C1P24 上验证：人物、丝袜颜色和画风都回到 §2 原锚定。需要刻意做美漫强化页时再用 §12，两者不要混用。

### 4.7 备注与状态

- `状态` 用：`候选` / `已采用` / `已废弃`。
- 出图后把问题写进 `### 备注`：哪张图、什么问题、下一版改什么。
- 验收通过后改成 `已采用（YYYY-MM-DD 验收）`，并在备注里留结论。
- 被替代的旧方案标 `已废弃`，不要直接删历史说明。

---

## 5. 标准工作流

### 第 0 步：读状态

```bat
python story_edit.py stories
python story_edit.py list --story story-01
python story_edit.py show SHOT_ID --story story-01
```

同时读：

- `stories/story-01/story.json`
- `stories/story-01/structure.json`（概览与镜头）
- `stories/story-01/anchors/`（相关锚点全文）

### 第 1 步：规划这一格

在内部确认：

- 编号位置：插在哪一格之后；不要自己算新编号。
- 标题、故事内容、形式、尺寸、状态。
- 用哪些锚点：身份、衣装、场景、道具、光照。
- 这一格的主目标（表情/动作/空间）。
- 与前后格的连续性。

### 第 2 步：需要新锚点就先加

```bat
python story_edit.py anchor-add --title "新锚点名" --prompt-file body.txt --story story-01
```

- `body.txt` 是 UTF-8；正文里用 text 代码块包住可复用英文。
- 服务自动分配新编号。
- 加完用 `python story_edit.py anchor <num> --story story-01` 确认。

### 第 3 步：新增镜头

```bat
python story_edit.py add ^
  --after SHOT_ID ^
  --title "新画面" ^
  --story-text "中文故事内容" ^
  --prompt-file prompt.txt ^
  --notes "（待填）" ^
  --form Caption ^
  --size 1536×1024 ^
  --status 候选 ^
  --story story-01
```

> 以上是 cmd 的多行写法；PowerShell / Bash 请把整条命令写成一行，或使用 `--prompt-file` / `--stdin`。

说明：

- 不传 `--after` 表示接在最后一格之后。
- 不传 `--form` / `--size` / `--style` / `--role` 时，继承 `--after` 那一格。
- `--prompt` 适合短提示词；长提示词用 `--prompt-file` 或 `--stdin`，避免 Windows 命令行转义问题。
- Layout JSON 以 `{` 开头时会自动识别为 `Layout`；`{"caption":"..."}` 包装会自动识别为 Caption；也可以显式传 `--form Layout` 或 `--form Caption`。

### 第 4 步：生成图片并重新扫描

已配置 ComfyUI 时可以直接生成（默认 1 张，完成后自动落盘并关联目标镜头）：

```bat
python story_edit.py generate SHOT_ID --story story-01
python story_edit.py generate SHOT_ID --profile fast --story story-01
python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01
python story_edit.py generate SHOT_ID --width 1024 --height 512 --story story-01
python story_edit.py jobs --story story-01
```

`generate` / `generate-batch` 只提交任务、立即返回；`jobs` 查看排队/运行/完成。网页镜头页的「开始生图」等价；勾选左侧镜头后点「生成所选」是批量入口。

- 已有活动任务的镜头仍可继续提交，批量任务完成后给一条汇总。
- 批量每个镜头用自己的台账尺寸；批量不提供逐镜头尺寸覆盖。
- 工作流用网页顶栏「工作流」选择（`原生 / 加速`），命令行用 `--profile native/fast`。两套工作流都按当前台账提示词、镜头尺寸和随机 seed 注入，出图后直接记录所属镜头。

非 Layout 镜头可以用 `--width/--height` 或网页尺寸菜单临时换比例；**只覆盖本次生图，不写回 structure.json**。Layout 镜头尺寸由 JSON 决定，不能覆盖。

外部工具生成的图片放进 `stories/<id>/images/` 后：

```bat
python story_edit.py rescan --story story-01
python story_edit.py show SHOT_ID --story story-01
```

看 `image_count` 和 `picked`。如果图没有匹配上，先确认提示词是否与生成时一致；不要用模糊匹配强行归类。

### 第 5 步：定稿

```bat
python story_edit.py pick SHOT_ID ComfyUI_00123_.png --story story-01
```

如果图片进了错误的镜头：

```bat
python story_edit.py assign ComfyUI_00123_.png --code SHOT_ID --story story-01
```

移回未匹配：

```bat
python story_edit.py assign ComfyUI_00123_.png --story story-01
```

### 第 6 步：根据出图结果改提示词

```bat
python story_edit.py show SHOT_ID --story story-01
python story_edit.py edit SHOT_ID --prompt-file new-prompt.txt --story story-01
```

- 每次给完整提示词，不要只给替换片段。
- 保留已经认可的身份、衣装、画风、镜头和光源，只改出问题的那一部分。
- 修改后旧图可能变成未匹配；重新生成或手动归入。
- 备注里记录“v2 改了什么、为什么”。

### 第 7 步：导出

```bat
python story_edit.py export --story story-01
```

输出：

- `stories/story-01/exports/final/CxPx__原文件名.png`
- `manifest.json`
- `选图清单.md`

导出前确认定稿数量正确；没有定稿会报错。

---

## 6. 命令速查


先运行 acts 和 list 获取实际 ID，再替换下列命令里的 ACT_ID 和 SHOT_ID。位置参数从 0 开始。

    python story_edit.py acts --story story-01
    python story_edit.py list --story story-01 --act ACT_ID
    python story_edit.py add-act "新幕" --story story-01
    python story_edit.py update-act ACT_ID "新名称" --story story-01
    python story_edit.py move-act ACT_ID 0 --story story-01
    python story_edit.py add --act ACT_ID --index 0 --title "新镜头" --prompt-file p.txt --story story-01
    python story_edit.py show SHOT_ID --story story-01
    python story_edit.py update-shot SHOT_ID --panel-file fields.json --story story-01
    python story_edit.py move-shot SHOT_ID ACT_ID --index 0 --story story-01
    python story_edit.py delete SHOT_ID --story story-01
    python story_edit.py delete-act ACT_ID --story story-01

add 也接受 --after SHOT_ID。新增后从 new_code 获取镜头 ID。幕为空时可以删除。删除镜头会清除定稿，该镜头图片回到未匹配。
update-shot 接收 UTF-8 JSON 对象，只更新提供的字段。可用字段为 title、story、notes、size、status、style、role、form、prompt。


所有故事级命令都建议带 `--story <id>`。

| 目的 | 命令 |
|---|---|
| 列出故事 | `python story_edit.py stories` |
| 新建故事 | `python story_edit.py new-story "标题" --id my-story` |
| 复制故事并换画风 | `python story_edit.py copy-story --from story-01 --title "标题" --style-file style.json [--dry-run]` |
| 改故事标题 | `python story_edit.py rename-story story-01 "新标题"` |
| 归档故事 | `python story_edit.py archive-story story-01` |
| 列出镜头 | `python story_edit.py list --story story-01` |
| 按幕/搜索 | `python story_edit.py list --story story-01 --act ACT_ID --search "胶带"` |
| 看单格 | `python story_edit.py show SHOT_ID --story story-01` |
| 改提示词 | `python story_edit.py edit SHOT_ID --prompt-file p.txt --story story-01` |
| 新增镜头 | `python story_edit.py add --after SHOT_ID --title "标题" --prompt-file p.txt --story-text "中文" --story story-01` |
| 批量生图 | `python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01` |
| 删除镜头 | `python story_edit.py delete SHOT_ID --story story-01` |
| 重新扫描 | `python story_edit.py rescan --story story-01` |
| 设定稿 | `python story_edit.py pick SHOT_ID 文件名.png --story story-01` |
| 改归属 | `python story_edit.py assign 文件名.png --code SHOT_ID --story story-01` |
| 移回未匹配 | `python story_edit.py assign 文件名.png --story story-01` |
| 导出 | `python story_edit.py export --story story-01` |
| 列出锚点 | `python story_edit.py anchors --story story-01` |
| 看单个锚点 | `python story_edit.py anchor 4 --story story-01` |
| 新增锚点 | `python story_edit.py anchor-add --title "标题" --prompt-file a.txt --story story-01` |
| 改锚点 | `python story_edit.py anchor-edit 4 --title "新标题" --prompt-file a.txt --story story-01` |
| 删锚点 | `python story_edit.py anchor-delete 4 --force --story story-01` |

查看完整参数：

```bat
python story_edit.py --help
python story_edit.py add --help
python story_edit.py anchor-edit --help
```

### 输出怎么读

- `{"ok": true, ...}`：成功。
- `new_code`：新增镜头的稳定 ID。
- `backup`：写入前的备份路径。
- `ref_count` / `ref_codes`：锚点被多少镜头引用、具体哪些镜头。
- `{"ok": false, "error": "..."}`：失败；退出码 1。

### 409

说明 `structure.json` 或 `anchors/` 在服务上次扫描后被外部改过。

```bat
python story_edit.py rescan --story story-01
```

然后重试。不要绕过 409 直接覆盖。

---

## 7. 任务配方

### 配方 A：续写下一格

1. `list` 查最后一格的 ID。
2. 读大纲和最后一格，确认下一格要承载的剧情。
3. 需要新锚点先 `anchor-add`。
4. `add`（不传 `--after` 表示追加）。
5. 按 §3.3 把本镜头使用的锚点写入 `anchor_links`，用 `show` 检查标题、链接和提示词，再用 `list` 确认位置。

> 新增后用 list 检查排序，再用 new_code 对应的稳定 ID 查看镜头。

### 配方 B：重写一格提示词

1. `show` 取旧提示词、故事内容、备注。
2. 读前后格和相关锚点。
3. 写完整新提示词到 UTF-8 文件。
4. `edit --prompt-file`。
5. `show` 确认；在 `### 备注` 里记录版本和改动原因（备注修改见配方 E）。
6. 如旧图不再匹配，重新生成或 `assign`。

### 配方 C：修正衣装连续性

1. 读锚点里对应衣装变体（A/B/B′）和上一格的实际描述。
2. 确认当前状态：靴上还是脱靴、西装还是背心、丝袜是否还在。
3. 只替换衣装槽位，身份句原样保留。
4. `edit` 后检查前后格，避免上一格已经脱靴、下一格又穿回。

### 配方 D：新增锚点

1. 先确认它真的跨多格复用；一次性描述不要进锚点。
2. 写正文：中文说明 + text 代码块英文原文；变体写清替换条件。
3. `anchor-add --title ... --prompt-file ...`。
4. 将该锚点的 `src` 加入目标镜头的 `anchor_links`（见 §3.3），在提示词中粘贴需要的英文原文。
5. `anchors` 确认 `ref_count`。

### 配方 E：修改镜头资料和排序

使用 update-shot SHOT_ID --panel-file fields.json 修改指定字段。使用 move-shot SHOT_ID ACT_ID --index 0 移到目标幕第一格。
操作后用 list 和 show 检查显示顺序与镜头内容。

### 配方 F：新建故事

```bat
python story_edit.py new-story "新故事标题" --id my-story
python story_edit.py list --story my-story
python story_edit.py add --title "第一格" --story-text "开场" --prompt-file p.txt --story my-story
```

- 新故事初始化为空结构。可以先创建幕，也可以直接用 `add` 建立首幕和第一个镜头。
- 故事 ID 只能用小写字母、数字、连字符，创建后不改。
- 标题可随时 `rename-story`。

### 配方 F2：复制故事并换画风

用于同一套角色、场景和分镜，换一种画风重新出一版。**先准备画风，再复制**；复制本身是确定性的文本替换，不需要 AI。

需要三个输入：

1. **画风中文名**（必需）：例如“现代日式动画（犬夜叉参考）”。
2. **英文画风提示词**（必需）：一行，放在每张提示词最前面，不要质量词、不要叠多个画风。
3. **中文说明**（建议）：只写进画风锚点，不参与生成。

```bat
python story_edit.py copy-story ^
  --from story-01 ^
  --title "犬夜叉·实验" ^
  --id inuyasha-lab ^
  --style-file style.json ^
  --dry-run
```

`style.json`：

```json
{
  "name": "现代日式动画（犬夜叉参考）",
  "prompt": "Modern Japanese anime illustration style with clean linework, layered cel shading and bright, natural colors.",
  "description": "参考《犬夜叉》TV 动画；避免厚涂、写实皮肤和胶片感。Layout 使用中性写法。"
}
```

- 先看 `--dry-run` 报告的 `caption_prompts` / `layout_prompts` / `leftovers` / `warnings`，再去掉 `--dry-run` 正式创建。
- 工具会替换所有提示词里的旧画风前缀、镜头 `**画风**` 字段、全局约定行、画风锚点；新故事从 0 张图开始。
- **常规故事（如 story-01）**：画风是第一句、Layout 中性，可以干净替换。
- **画风强化故事（如 comic-style-lab）**：报告会警告 Layout 强耦合措辞和其它未替换的画风锚点；复制后必须人工复核这些 Layout。
- 不要复制旧 `images/`、`exports/`、`.state/`；旧图属于旧画风。

### 配方 G：删除镜头

先用 show SHOT_ID 确认目标，再运行 delete SHOT_ID。该镜头的图片回到未匹配。其余镜头的 ID 和定稿保持稳定。

### 配方 H：删除锚点

```bat
python story_edit.py anchors --story story-01
python story_edit.py anchor 4 --story story-01
python story_edit.py anchor-delete 4 --story story-01
```

- 如果 `ref_count > 0`，接口会拒绝；确认要删才加 `--force`。
- 删除后编号不重排；`§5` 仍然是 `§5`，不会变成 `§4`。
- 强制删除会从所有相关镜头的 `anchor_links` 中解除该链接。已复制进提示词的英文原文和备注里的编号仍然保留。

---

## 8. 交付前检查

对每一格：

- [ ] 通过 CLI 确认镜头 ID、所在幕和显示位置。
- [ ] 标题、故事内容、提示词、备注四块齐全。
- [ ] `故事内容` 是中文创作意图，不是提示词翻译。
- [ ] 普通 Caption 可合理分段；Layout 是一行合法 JSON。
- [ ] 有画风锚点时，第一句是画风锚点原文。
- [ ] 身份句、衣装句、场景句、道具句来自锚点原文，没有同义改写。
- [ ] 没有 `§N`、尺寸、形式、质量词、评分、画师、负向词、生成参数。
- [ ] 一个动作瞬间；前后格衣装/道具/朝向/光线连续。
- [ ] `show` 能返回正确内容；`list` 计数正确。
- [ ] 图片匹配或已手动归入；定稿选择正确。
- [ ] 备注记录了出图问题和下一版方向。

对整个故事：

- [ ] `python story_edit.py stories` 统计正常。
- [ ] `python story_edit.py anchors --story <id>` 无意外未引用锚点。
- [ ] `python story_edit.py export --story <id>` 成功，manifest 数量等于定稿数。
- [ ] 没有手动改动 `.state/`、`images/`、`exports/`。

---

## 9. 故障处理

| 现象 | 原因 | 处理 |
|---|---|---|
| 409 | 故事结构或锚点被外部改过 | `rescan` 后重新确认目标 |
| `镜头不存在` | 镜头 ID 错误或已删除 | `list` 查稳定 ID |
| `锚点不存在` | 编号写错 | `anchors` 重新确认 |
| 锚点删除被拒 | 镜头的 `anchor_links` 仍包含该文件 | 查看 `ref_codes` 并更新对应镜头，或确认后 `--force` |
| Layout 报“不是合法 JSON” | 有换行/注释/尾逗号/中文引号 | 用编译器生成一行 JSON |
| 图全部未匹配 | 提示词改过，图是旧版 | 重新生成，或手动 `assign` |
| `image_count` 为 0 | 图片没放进 `images/` 或文件名不对 | 放图后 `rescan` |
| `export` 报“还没有定稿图” | 没有 `pick` | 先选题 |
| 服务起不来 | 端口被占用/`library.json` 路径不对 | 看 `python story_edit.py --help`，或手动 `python server.py --no-open` |
| 命令输出乱码 | 终端编码不是 UTF-8 | 用 `PYTHONIOENCODING=utf-8` 或在 PowerShell 里设置 UTF-8 |

---

## 10. story-01 锚点速查

幕、镜头和定稿状态用 `acts`、`list` 和 `show` 查看。

| § | 用途 |
|---|---|
| 1 | 绿色传送门（核心 + 配套光照） |
| 2 | 画风：`American Comic Book Style.` |
| 3 | 男主身份 + 常态紫西装 + 室内白拖鞋补充 |
| 4 | 男主衣装变体 A（赤膊居家）/ B（黑背心 + 土黄裤） |
| 5 | 女主身份 + 衣装 A 居家 / B 靴上 / B′ 脱靴 |
| 6 | 男主座驾：银灰 Panamera |
| 7 | 形式选择：Caption / Layout / 多格 / 悬浮格 |
| 8 | 男主大平层客厅 + 配套光照 |
| 9 | 书房电脑三件套 |
| 10 | 海边小屋外景 / 内景 / 光照 / 机位轴线 |
| 11 | 第二幕道具：白包、银色胶带、裤袜团、绿布、硅胶棒 |

### 写作时的默认组合

- 画风：先放 §2 原文。
- 男主：§3 身份 + §4 对应衣装。
- 女主：§5 身份 + §5 对应衣装（A/B/B′ 只选一个）。
- 室内大平层：§8 场景 + 配套光照。
- 海边小屋：§10 外景或内景 + 光照；同一场戏不重复开全景。
- 传送门：§1 核心 + 配套光照，按场景填空；不要把首次使用的姿势一起搬走。
- 道具：§6 / §9 / §11 原文；一件道具只写一件。

---

## 11. 最后一句

**先用 `story_edit.py` 读，再用 `story_edit.py` 写；写完用 `show` / `list` / `anchors` 验证。**
不要凭记忆写编号、不要凭记忆抄锚点、不要手改编号和分隔符。
