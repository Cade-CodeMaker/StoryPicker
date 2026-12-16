---
name: story-agent
description: Story Picker 的唯一内容创作技能。用于管理故事、幕、镜头、锚点、候选图、定稿和导出，也用于按 MOSS-Image 规范编写和修改 Caption、Tag、Layout 提示词、编译 Layout 坐标。处理故事分镜、镜头改写、提示词扩写或出图时使用。
---

# Story Agent

本技能包含 Story Picker 工作台操作与 MOSS-Image 提示词写法。项目根目录是包含 `library.json` 和 `story_edit.py` 的目录；本文件位于 `.agents/skills/story-agent/`，项目根是本文件向上三级。命令从项目根目录运行。

先读项目根目录的 [OPERATE.md](../../../OPERATE.md)，再读当前故事的 `story.json`、`structure.json` 与 `anchors/`。完整通用模板见 [knowledge/MOSS二次元提示词模板.md](../../../knowledge/MOSS二次元提示词模板.md)；Layout 细则见 [references/layout.md](references/layout.md)，编译器是 [scripts/compile_prompt.py](scripts/compile_prompt.py)。

## 1. 工作台操作

### 1.1 约束

- 故事数据在 `stories/<id>/`：`structure.json` 是幕与镜头顺序的真源，镜头内容和候选图在 `shots/`，独立锚点在 `anchors/`，候选图在 `images/`，导出在 `exports/final/`，状态和备份在 `.state/`。
- 所有故事写操作走 `story_edit.py`；不要直接改 `structure.json`、`images/`、`exports/` 或 `.state/`。用户没有明确要求时不要改平台代码。
- 幕和镜头用稳定 ID（`act-…`、`shot-…`）操作。界面的 A2P3 只是当前显示位置；移动后重新用 `list` 读取。锚点编号独立维护。
- 写操作遇到 409 时先运行 `rescan --story STORY_ID`，再确认目标仍符合用户意图后重试，不要强行覆盖。
- 生图、改平台代码、手动改动图片或导出目录需要用户明确授权；普通提示词写作本身不自动生图。
- 没有终端权限时，不要假装执行，也不要让用户手改 `structure.json`；输出完整的 `story_edit.py` 命令、UTF-8 文件内容和预期返回。

### 1.2 读状态

```bat
python story_edit.py stories
python story_edit.py acts --story STORY_ID
python story_edit.py list --story STORY_ID
python story_edit.py show SHOT_ID --story STORY_ID
python story_edit.py anchors --story STORY_ID
```

同时读 `stories/<id>/story.json`、`structure.json` 和相关锚点全文。用户用「第几幕」「第几张」描述位置时，先按当前列表解析，再用该项 ID 操作。

### 1.3 规划与修改

写新格前先确认：编号位置、标题、故事内容、形式（Caption / Layout）、尺寸、状态、引用的锚点、主视觉目标和前后格连续性。

- 新锚点：
  ```bat
  python story_edit.py anchor-add --title "新锚点名" --prompt-file body.txt --story STORY_ID
  python story_edit.py anchor <num> --story STORY_ID
  ```
  `body.txt` 用 UTF-8，正文里用 `text` 代码块包住可复用英文；新编号由服务分配。
- 新增镜头：
  ```bat
  python story_edit.py add --after SHOT_ID --title "新画面" --story-text "中文内容" --prompt-file prompt.txt --form Caption --size 1536×1024 --status 候选 --story STORY_ID
  python story_edit.py add --act ACT_ID --index 0 --title "新画面" --prompt-file prompt.txt --story STORY_ID
  ```
  `--after` 省略时接在最后一格后；不传 `--form/--size/--style/--role` 时继承参考镜头。长提示词优先用 UTF-8 文件或 `--stdin`，避免命令行转义问题。
- 修改与排序：
  ```bat
  python story_edit.py edit SHOT_ID --prompt-file new-prompt.txt --story STORY_ID
  python story_edit.py update-shot SHOT_ID --panel-file fields.json --story STORY_ID
  python story_edit.py move-shot SHOT_ID ACT_ID --index 0 --story STORY_ID
  python story_edit.py add-act "新幕" --story STORY_ID
  python story_edit.py update-act ACT_ID "新名称" --story STORY_ID
  python story_edit.py move-act ACT_ID 0 --story STORY_ID
  python story_edit.py delete SHOT_ID --story STORY_ID
  python story_edit.py delete-act ACT_ID --story STORY_ID
  ```
  `update-shot` 只更新提供的字段，可用 `title/story/notes/size/status/style/role/form/prompt`。位置参数从 0 开始；删除幕前先移动或删除其中的镜头。

### 1.4 锚点关联

1. `anchors --story STORY_ID` 返回的条目里有 `sections[].src`；从当前故事取路径。
2. `show SHOT_ID --story STORY_ID` 读取现有 `panel.anchor_links`，写入编辑后的完整列表到 UTF-8 文件：
   ```json
   {"anchor_links": ["anchors/anchor-2.md", "anchors/anchor-4.md"]}
   ```
3. `python story_edit.py update-shot SHOT_ID --panel-file links.json --story STORY_ID`，再用 `show` 或 `anchor <num>` 核对。`anchor_links` 才是引用关系；正文里的 `§N` 只供人阅读，不建立关联。省略该字段保留原引用，传 `[]` 清空。

### 1.5 生成、选图与导出

只有用户要求生图时才执行：

```bat
python story_edit.py generate SHOT_ID --story STORY_ID
python story_edit.py generate SHOT_ID --profile fast --width 1024 --height 512 --story STORY_ID
python story_edit.py generate-batch SHOT_ID SHOT_ID --profile fast --story STORY_ID
python story_edit.py jobs --story STORY_ID
```

`generate` 只提交任务；完成后图片自动落盘并关联目标镜头。已有活动任务时仍可提交。批量任务每个镜头用自己的台账尺寸，不接收逐镜头尺寸覆盖。非 Layout 镜头的 `--width/--height` 只覆盖本次生图，不写回 `structure.json`；Layout 尺寸由 JSON 决定。

外部图片放入 `stories/<id>/images/` 后运行 `rescan --story STORY_ID`，确认 `image_count` 和匹配结果；不要强行模糊归类。

```bat
python story_edit.py rescan --story STORY_ID
python story_edit.py pick SHOT_ID FILE.png --story STORY_ID
python story_edit.py assign FILE.png --code SHOT_ID --story STORY_ID
python story_edit.py export --story STORY_ID
```

修改提示词后旧图可能变成未匹配；重新生成或手动归入。导出前确认定稿数量，`export` 会生成 `exports/final/`、`manifest.json` 和 `选图清单.md`。

### 1.6 完成前验证

用 `acts`、`list`、`show` 验证顺序和内容，用 `anchors` 检查引用；移动后核对原镜头 ID、候选图和定稿。报告实际变更和显示位置。完整命令、任务配方和故障处理见 [OPERATE.md](../../../OPERATE.md)。

## 2. 提示词写作

### 2.1 交付物

用户明确要 Caption、Tag 或 Layout 时照办。未指定时，普通人像、场景、姿势和角色创作默认 Caption；有明确坐标框、指定区域排版、多处独立文字、海报或漫画分格时用 Layout。画面细节多、提示词长、想要电影感、角色知名或动作复杂，都不自动等于 Layout。

| 交付物 | 给模型的内容 | 其他信息 |
|---|---|---|
| Caption | 连贯纯文本，可合理分段 | 必要说明放正文外 |
| Tag | 逗号分隔的有效内容词 | 不加权重、分角色或区域扩展语法 |
| Layout | 单行紧凑 JSON | 出图尺寸写在提示词外，保留可编辑草稿 |

工作台镜头的 `form` 只有 `Caption` 和 `Layout`。Tag 仅作为独立纯文本交付，不写入工作台镜头形式。Caption 可直接用纯文本；需要 JSON 形式传入时可用 `{"caption":"..."}`，工作台会按 Caption 识别，展示和生成时取其中的 `caption` 文本。Layout 最终 JSON 仍必须以 `summary` 和 `items` 标识。

### 2.2 语言与纯净输出

- 默认英文；用户明确要求中文时只写中文，要求双语时给两份各自完整、语义一致的独立版本。
- JSON 字段名和枚举始终用英文；`caption`、`text` 等自然语言值按所选语言写。
- 图片里真正出现的字保留用户给定的原文、大小写、标点和换行；判断是画面文字还是创作说明。
- 角色名、作品名可保留有辨识度的原名或别名，不把整段描述写成中英重复。
- 不自动加入质量词、评分、画师名、`@artist`、负向提示词、采样器、步数、CFG、模型路径或解释文字；也不通过 `meta`、`tags`、`palette` 绕过。
- 不自动生成标题、署名或广告文案；用户明确要求印字时才写。不擅自改变角色年龄、性别、体型；角色表现以用户明确要求为准，所有角色按成年人处理。

### 2.3 画风首句

画风按以下顺序确定：**有画风锚点时优先使用锚点原文；没有锚点时按用户指定的画风或参考图 → 用户要求的表现方式 → 根据题材补充默认方案**。参考图只转写可见画风；不建立或强制套用画风库，不自动抽取画师或工作室。

- 画风写成一句独立的话，放在提示词最前面，只写整体视觉表现。用户明确指定的画师、导演或工作室名称可保留在这句里。
- **Caption**：第一句是画风句，后接角色、衣装、动作、构图、场景与光影。
- **Layout**：画风句是 `summary.caption` 第一句；不新增 `style` 字段，不在各 item 重复。
- **Tag**：画风句放在标签串之前。
- **仅改画风**：只替换首句，后面的身份、衣装、动作、构图、光源和 Layout 框保持。

有画风锚点时，第一句使用锚点原文，不叠加其他画风词、媒介词或质量词。正文中的环境光照、材质和空间描述继续保留，画风首句不代替它们。

### 2.4 需求解析

内部建立这张表，不要求用户填表，也不把规划写进正向输出。

| 项目 | 保留/明确 | 未指定时 |
|---|---|---|
| 主体 | 人数、角色名或原创身份、物种、不可改特征 | 依题意选择，避免无关路人 |
| 动作 | 当前一刻谁做什么、作用于谁或何物 | 选一个可读动作，不列连续剧情 |
| 外貌 | 发型发色、眼睛、标志物、必要体型差 | 只补有辨识度的细节 |
| 服装 | 指定衣装、主色、结构与道具关系 | 与场景、动作匹配 |
| 镜头 | 景别、机位、观看方向、主体占比 | 按看脸、看动作或看世界选主目标 |
| 环境 | 地点、近中远景、接触面、道具 | 原创时补具体场所；极简需求保持简洁 |
| 美术 | 媒介、主色、主光、阴影、材质 | 选相容方案，不叠加所有炫光 |
| 可见文字 | 真正印出的文字、载体、位置、换行 | 无印字需求不自创标题、署名、广告 |
| 格式/语言 | Caption/Tag/Layout，英文/中文/双语 | Caption + 英文 |
| 尺寸 | 指定尺寸或宽高比 | 有 Layout 必须落实；无依据通常 1024×1024 |

用户已给的硬约束优先。只有缺失项会实质改变任务时才澄清；普通发型、背景小道具和相容光照可自行补全。指定 1000×1500 等非 16 倍数尺寸时，指出冲突并给出邻近可用尺寸，不能静默改掉。精确人数时区分主角和背景人群；镜面倒影、画中人、屏幕里的人要明确性质。多人用独立主语绑定属性，共享道具只写一件。画面左右按观众看图方向；需要自身左右时写 `her anatomical right hand`。不杜撰事实性事件规格、作品名或缺乏依据的复杂服饰设定。

### 2.5 画面组织顺序

1. **焦点与镜头**：先定观众看脸、动作、人物互动还是环境，再选景别、机位、方向和主体大小。用近大远小、遮挡、台阶或梁柱说明空间；全身动作给头和脚留边。固定区域才用 Layout。
2. **动作与接触**：固定一个时刻，确认身体朝向、支撑或悬空、近手远手做什么、接触哪个部件。道具写状态（书开还是合、钥匙在指间还是掌心、伞撑开还是收拢、剑入鞘还是挥动）。镜面区分真人、镜中实例和相机位置。
3. **光影与材质**：写光源位置与方向、照亮的具体表面、保留的阴影、必要的反射和填充。需要看表情时给面部可读的明暗层次；织物、金属、玻璃分别写反应，不把每处画成亮油。
4. **细节**：把“精致、细节拉满”改成与题材有关的可见细节，如眼神、发束交叠、衣装结构、握持接触或关键道具；次要区域保留结构，远景适当简化。
5. **删冲突与重复**：检查取景能否容纳动作、道具是否重复、左右和支撑是否一致、光影有无互相抵消；删除空泛质量词、重复风格句和无关细节。

身体、脸和视线分开描述：背对相机可以越肩回望看见侧脸；单人未指定视线时按事件选择，不机械直视镜头；多人以互动对象为准。

### 2.6 Caption

写连贯自然语言：第一句画风，随后主体与动作、相关外貌、场景、镜头/构图、光线、材质、配色和情绪。普通 Caption 允许合理分段；没有必须全小写、必须一行、自然语言只能放末尾的规则。专有名词和可见文字的大小写不能为迁就标签习惯而改。

需要 JSON 存储时写 `{"caption":"..."}`；实际给模型的文本是其中的 `caption` 值。不要为了“看起来结构化”往 Caption 里加坐标或 Layout 字段。

### 2.7 Tag

推荐顺序：**可选的具体媒介 Meta → Character → Series → General**。本模板移除 Quality、Score、Artist，年份不默认补。人数、外貌、衣装和动作归入实际内容。

Tag 可做紧凑的身份/外貌锚点，自然语言补交互与空间；不要同一内容重复两遍。不引入其他模型的括号权重、`BREAK`、分角色扩展指令或区域扩展语法；普通括号可用于角色别名。

### 2.8 Layout

Layout 的完整字段、坐标、拆项、多格和编译细则见 [references/layout.md](references/layout.md)；写草稿前先读它。核心规则：

- **画布**：宽高为 16 的正整数倍，与最终图像一致；只给比例时选相容尺寸（16:9 可用 2048×1152），无依据通常 1024×1024。尺寸写在提示词外，不写进 `summary.caption` 或最终 JSON。
- **草稿**：UTF-8 JSON，根字段仅 `width`、`height`、`bbox_coord_space="abs"`、`bbox_format="xyxy"`、`summary`、`items`。`items` 扁平，`label` 只能是 `character`、`object` 或 `text`；每项有非空 `caption` 和四坐标 `bbox`，`text` 项还必须有非空 `text`。可选 `tags`/`palette` 只补该项特征。不要加 `style`、`id`、`children`、`parent`、`panels`、`panel_id`、`elements`、`negative_prompt` 等字段。
- **坐标**：草稿框 `[x_min,y_min,x_max,y_max]`，以画布左上角为原点的真实像素，满足 `0≤x0<x1≤W`、`0≤y0<y1≤H`。不用百分比、归一化坐标或格内局部坐标；文字在招牌或漫画格内也用全图坐标。
- **编译**：草稿另存文件，先读 [references/layout.md](references/layout.md)，再从项目根目录运行：
  ```powershell
  python .agents/skills/story-agent/scripts/compile_prompt.py draft.json --output prompt.txt
  ```
  读回结果，核对主体、原文、几何和画布；校验失败就改草稿重跑，不要绕过检查，也不手写居中 JSON 冒充编译结果。
- **交付**：最终只含 `summary`、`items`、`bbox_coord_space="abs_centralized"`、`bbox_format="yxyx"`，整数中心坐标，一行紧凑 JSON，不含 `width`/`height`。画风仍是 `summary.caption` 第一句。
- **拆项**：每个需要独立位置的完整人物一个 `character`，不为同一人的“脸”和“身体”各建一项；独立杯子、行李箱、招牌用 `object`；真正印字用 `text`，`text` 字段保存原文，`caption` 描述字体倾向、层级、颜色和载体。框是占位标注，不是画边框、分格线或贴纸。
- **多格**：`summary.canvas` 默认写 `multi_panel`；需要实际格框时在 summary 描述读序和边界，用 `object` 表示每格可见背景，再在全图坐标布置人物与对白。同一角色跨格重复出现时重述身份。可选 `meta` 不作为必需字段。

### 2.9 画面文字与裁切

需要画面里出现指定文字（短信、纸条、告示、屏幕文案、书页、时间戳）时：

```text
a single line of small pale message text on the dark band across the lower part of the screen,
reading "你的女人在我手上" exactly as written, plain sans-serif characters, evenly spaced and centred
```

- 引号内一个字不多、一个不少，不加空格与换行；标点写在引号内；中文以外同法（`reading "KEEP OUT" exactly as written`）。
- 整段提示词里不能留 `no lettering`、`no text`、`no speech balloons`、`no captions` 这类会阻止写字的否定词；画风句带这些时，把那一小段裁掉，例如保留 `American Comic Book Style. ... high-contrast inked shadows.`，删除结尾的 `single illustration, no speech balloons and no lettering.`。这是对锚点原文的唯一最小裁剪例外，其他锚点正文仍原样复用。
- 不要写 UI 图标、电量、聊天气泡尾；只写文字本身，否则屏幕会被画成一堆假界面。出图后逐字核对，缺笔画就缩短文字或加 `large clear characters` 重出。

裁切与局部画面：

- 写提示词前先决定画面里每个角色**实际可见到哪里**（全身 / 髋部以上 / 腰以上 / 只露手 / 只露脸），只拼接落在画幅内的锚点段落；看不到的段落整段不写。
- 普通镜头和锚点裁切用正向裁切句：`the frame cropping him at the hip so only his upper body, arms and hands are in the picture`、`Camera ... cropped at the male lead's hip`。不要用否定句描述被裁掉的部位（`feet not visible`、`no slippers`、`don't draw ...`）。
- 不重写锚点正文，只做“本次不拼接”；可见部位仍用锚点原文。只露上半身就删掉裤脚、鞋袜、腿部描述；只露手就只写手/前臂/袖口，不写脸和身体。
- 其他角色的防污染句要保留，例如女角色1 赤脚时写 `her feet are completely bare, with no footwear of any kind`，防止被裁掉的男主拖鞋挪到她脚上。
- 画面只到腰以下时，删掉名字 tag、身份句、眼睛/脸/头发描述和画外衣装（上衣、开衫、挎包）；身体只用 `a body` / `the thighs` / `her calves` 指代，锚点里带 `her` 的放置句改用无人称版。
- 悬浮细节窗格只露需要的部分时，可按场景使用排除句，例如切手时写 `no head, no face`（与正向裁切句并存，按具体画面选择）。
- 趴伏、贴地、跪伏这类姿态要写清接地关系：哪个部位压在地面承重（`the fronts of two bent thighs are pressed flat against the carpet and carry the weight`）、衣物堆在哪（`the skirt is bunched up at her waist and its hem lies folded over her lower back, well clear of the calves`）、地面投影（`the long soft shadow of her bound body onto the carpet`）。构图仍难时改走低机位背影三分之四视角，用身体纵深感替代“悬空局部特写”。
- 让屏幕或照片里出现前面某一格：改用 Layout，`items` 三条——手机本体（`object`）、屏幕里的照片（`object`，正文原样照搬那一格提示词）、屏幕下方文案（`text`）。抄来的正文只删拍照者本人那一句和相机句里提到他的分句；画风句按上面的文字规则裁掉 `no lettering` 半句；文案的 `caption` 与 `text` 按上面的双引号规则写。

### 2.10 修改提示词

每次修改都输出完整可用提示词，不只给替换片段。保留用户已认可的身份、衣装、画风、剧情、镜头、配色和光源，只改受影响部分；仅改画风时只换首句并完整返回后文；Layout 只改必要描述和框，重新检查坐标并重编译。

| 问题 | 优先调整 |
|---|---|
| 人物太大、环境不足 | 改主目标、景别、机位、主体大小，给远景留空间 |
| 脸平、背景抢眼 | 主光落到脸部，保留有形状的面部/颈部阴影，降低背景竞争 |
| 角色混淆 | 核对作品、名字/别名、形态、衣装与辨识锚点 |
| 多人串色串衣 | 独立主语绑定属性，必要时用独立人物框 |
| 手与武器脱离 | 明确哪只手握哪个部件、受力与遮挡，减少冲突动作 |
| 共享物体变多件 | 所有描述指向同一件；整理重复的 object |
| 全身动作裁脚 | 调整景别和主体大小，为头、手、脚与道具留边 |
| 镜像混乱 | 明确镜面、真人朝向、可见镜像和相机位置，简化遮挡 |
| 字区拥挤 | 增加字区和留白，分清标题/正文/小字，不擅自删文案 |
| 画面繁杂 | 减少次要装饰、特效和重复细节，保留焦点附近结构 |

不要用增加质量形容词替代问题定位。改写提示词只能明确意图，不能保证其他区域完全不变；Layout 不是局部编辑工具。

### 2.11 输出前检查

1. **语言与交付**：默认英文；指定中文或双语时正确切换；Caption 可分段，Layout 是一行 JSON。
2. **画风**：只有一条独立首句；有画风锚点时使用原文。
3. **身份与实例**：名字、作品、形态、衣装、锚点一致；人数、镜像、屏幕人物、跨格重复实例不混淆。
4. **归属与接触**：每人属性有独立主语；手部、道具、支撑/悬空、身体方向与视线相容。
5. **镜头与空间**：景别、机位、主体大小、透视、遮挡和留边相容；一个主视觉目标清楚。
6. **光影与细节**：光源和作用面有因果，材质反应有区别，焦点与远景有层次。
7. **文字**：只生成用户要求印出的内容，原文、大小写、标点和换行保留，字区能容纳文字。
8. **纯净输出**：无自动质量 tag、评分、画师、标题、署名、流程注释或生成参数。
9. **Layout**：字段枚举正确，items 扁平，框面积为正且不越界，描述与框一致，text 项完整；最终是一行 `abs_centralized`/`yxyx` 整数框 JSON，不含尺寸字段。

冲突判断限定同一对象、同一部位、同一瞬间。身体背向但越肩回望合理，一人坐一人站合理，第一人称看见对面全身合理；单镜头全脸大特写与完整全身、同一只手同时张掌与握拳、同一物体同时打开与合上，则需选一个状态或明确分格。

## 3. References

| 文件 | 何时读 |
|---|---|
| [OPERATE.md](../../../OPERATE.md) | 完整工作台命令、任务配方、故障处理 |
| [knowledge/MOSS二次元提示词模板.md](../../../knowledge/MOSS二次元提示词模板.md) | 完整词库、海报/漫画配方、双语示例和英文执行指令 |
| [references/layout.md](references/layout.md) | 写 Layout 草稿前 |
| [scripts/compile_prompt.py](scripts/compile_prompt.py) | 编译 Layout 草稿 |
