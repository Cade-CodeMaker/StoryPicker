# 故事工作台

把故事台账 `structure.json` 里的镜头提示词，和 ComfyUI 生成的多张候选图配对，人工挑出每个镜头的**定稿图**；同时管理**多个故事**、每个故事自己的**锚点库**和**导出区**。

纯本地运行：Python 标准库 + Pillow，无数据库、无前端构建、无 npm 依赖。

> 内容创作的 Agent 入口是唯一标准技能 [.agents/skills/story-agent/SKILL.md](.agents/skills/story-agent/SKILL.md)（根目录 [SKILL.md](SKILL.md) 仅保留兼容入口），操作手册见 [OPERATE.md](OPERATE.md)。`README.md` 主要面向平台开发与运维。

## 启动

在项目根目录安装 Pillow，然后双击 `run.bat`，或运行以下命令。

```bat
python -m pip install Pillow
python server.py
```

默认打开 `http://127.0.0.1:8790/`（端口取自 `library.json`）。端口被占用时自动往后找 10 个；如果同一个故事库已有实例在跑，会直接复用并打开它，不会起第二个写文件的进程。

```bat
python server.py --library . --port 8790 --no-open
```

## 目录结构

```
story_picker\                     # 唯一项目根
├─ library.json                   # 故事库配置（故事目录、知识目录、默认故事、端口、ComfyUI）
├─ server.py                      # HTTP 服务 + 文件写回 + ComfyUI 生图
├─ story_edit.py                  # 给 agent / 命令行用的客户端
├─ .agents\skills\story-agent\     # 唯一 Agent Skill（操作 + 提示词写作）
│  ├─ SKILL.md
│  ├─ references\layout.md
│  └─ scripts\compile_prompt.py
├─ comfy\                         # 从旧图提取的 API workflow 模板（comfy-init 生成）
├─ knowledge\                     # 通用知识（跨故事，只读）
│  ├─ README.md
│  └─ MOSS二次元提示词模板.md
├─ stories\
│  ├─ story-01\                   # 一个故事 = 一个自包含目录
│  │  ├─ story.json               # 元数据（标题、文件名、默认尺寸）
│  │  ├─ structure.json                 # 幕、镜头和提示词
│  │  ├─ anchors/                 # 独立 Markdown 锚点
│  │  ├─ shots/                   # 镜头文件及其历史版本
│  │  ├─ images\                  # 候选图
│  │  ├─ exports\final\           # 本故事导出区
│  │  └─ .state\                  # 缩略图缓存、编辑备份
│  └─ _trash\                     # 归档的故事
├─ templates\story\               # 新建故事的骨架
└─ web\                           # 前端（index.html / app.js / style.css）
```

**故事目录可以按原 ID 整体迁移。** 换设备时需要复制的文件见「数据与备份」。标题保存在 `story.json`，目录名是稳定的故事 ID。

`structure.json` 链接每个镜头的当前 JSON 文件。所有链接相对于故事根目录。编辑镜头时先写新版本，再切换清单；历史清单与历史镜头文件可一起用于恢复。

旧版故事库可在服务关闭时运行 `python migrate_story_files.py` 预检，再运行 `python migrate_story_files.py --apply`。工具处理全部镜头、对白、锚点，以及文件名以 `shot-` 开头的图片关系。原始清单和状态文件备份在各故事的 `.state/backups/before-linked-files/`。

## 界面

### 顶栏

- 左侧：故事下拉 + 「管理」。选择故事会打开或切换到下方对应的故事标签页；可新建、复制（换画风）、改名、归档故事，改名只改标题，不动文件夹。
- 中间：当前故事的镜头、图片、定稿和锚点统计。
- 右侧：ComfyUI 连接与工作流、生成队列、重新扫描、定稿目录和导出入口。

### 工作区标签页

- **按镜头**：可按编号、标题和镜头进度筛选。右侧是提示词、候选图、定稿状态和生图入口。候选图大图支持连续审图。
- **对白**：按镜头列出已保存的台词，可直接编辑文字或打开定稿图的排版。和「按镜头」共用左侧搜索和进度筛选。
- **未匹配**：图片尚未指定归属时，按提示词分组显示；选一个目标镜头「归入」。
- **锚点**：左侧锚点章节列表（编号、标题、引用数、搜索），右侧正文；可新增、编辑、删除、复制。
- **漫画排版** 支持将已定稿的镜头拼成漫画页、调整气泡、连续阅读和导出。
- **导出**：检查当前定稿和对白，查看上次导出的实际图片。
- **知识库**：只读浏览 `knowledge/` 下的通用文件，可复制路径、打开目录。

### 故事标签栏

顶栏下方是应用内的故事标签栏。选择故事下拉会打开对应标签页；如果这个故事的标签页已经打开，就只切换过去，不会重复开。每个故事标签页独立保留自己的**内部标签页、选中镜头、搜索/筛选和滚动位置**，来回切换不会丢。

- 点标签切换故事，点标签上的 `×` 关闭；至少保留一个标签页。
- 同一个浏览器再次打开工作台时，会恢复上次打开的故事标签、当前故事及各故事的浏览位置。已有的浏览器标签页各自保留自己的工作区。
- 打开带明确地址的链接（如 `#/story-01/anchors`）时，优先进入链接指定的故事和页面。

## 图片归属

生成完成后，服务把图片相对路径和稳定 ID 写入所属镜头文件。外部导入的图片出现在未分配列表，按内嵌提示词分组，可整组归入镜头。修改提示词保持已有归属和定稿选择。

## 在网页里直接生图（ComfyUI）

镜头页右上角的「开始生图」会把当前台账提示词和镜头尺寸直接提交给 ComfyUI，完成后自动下载图片、写进 `images/`，并把候选图链接写入这个镜头。**不会自动定稿**，仍然由你从候选里挑。

### 一次性配置

不用手写节点编号。先找一张 **ComfyUI 生成、内嵌了 workflow 的 PNG**（`images/` 里的旧图就行），然后：

```bat
python story_edit.py comfy-init --image stories\story-01\images\ComfyUI_00125_.png --profile native --label 原生
```

它会：

- 从 PNG 的 `prompt` 元数据里取出完整 API workflow；
- 自动定位 **提示词节点**（与台账提示词精确匹配的文本）、**尺寸节点**（width/height 与图片尺寸一致的 latent）、**seed 节点**；
- 写到 `comfy/workflow.json`，并注册为 `native` 工作流 profile。

### 多工作流（原生 / 加速）

`library.json` 的 `comfy.profiles` 可以同时登记多套 ComfyUI 工作流。比如再接入一套 8 步加速工作流：

```bat
python story_edit.py comfy-init ^
  --image stories\comic-style-lab\images\MOSS_00006_.png ^
  --profile fast --label 加速 --name workflow-fast ^
  --description "8 步 + MOSS DMD LoRA"
```

```json
"comfy": {
  "url": "http://127.0.0.1:18188",
  "timeout": 900,
  "default_profile": "native",
  "profiles": {
    "native": { "label": "原生", "template": "comfy/workflow.json" },
    "fast": { "label": "加速", "template": "comfy/workflow-fast.json", "description": "8 步 + MOSS DMD LoRA" }
  }
}
```

- 顶栏「工作流」选择框切换 `原生 / 加速`，选择存在浏览器 `localStorage`（key：`story-picker-comfy-profile`），刷新和切换故事都保留。
- 每次生图都会带 `profile`；`GET /api/comfy` 返回所有 profile 及其模板、是否可用。
- 某个 profile 的模板缺失时，选择框里会标「未配置」并禁用。
- 命令行：`python story_edit.py generate SHOT_ID --profile fast --story story-01`；批量用 `generate-batch SHOT_ID SHOT_ID SHOT_ID`。
- 两套工作流共用提示词节点/尺寸/seed 的注入逻辑，但节点编号可以不同；`comfy-init` 会各自检测。

点击顶栏的 **ComfyUI 端口**，输入端口号并选「保存并检测」。例如 ComfyUI 与故事工作台装在同一台设备上，且监听默认端口 `8188`，填 `8188` 即可。设置会写入 `library.json` 并立即检测连接。需要修改主机时，在 `library.json` 中修改 `comfy.url`。

之后重启 `server.py`（同一故事库已有实例在跑时会复用旧进程，需先关掉）。工作流改了（换模型、改采样器、加节点）就用对应的 `--profile <id>` 重新跑一次 `comfy-init`。

### 选择生图尺寸

**非 Layout 镜头**的尺寸是可变的：

- 点镜头标题栏的尺寸 chip（带 `▾`），或「开始生图」右侧的 `▾`，打开本次尺寸菜单。
- 预设：`1024×512`、`512×1024`、`1024×1024`、`1024×1536`、`1536×1024`；下方输入框可以直接填自定义 `宽×高`。
- 选预设或确认自定义后**立即开始生图**。尺寸只覆盖这一次提交，**structure.json 的 `**尺寸**` 字段不变**。
- 宽高需为 8 的倍数、范围 8–8192；Layout 镜头的尺寸由 JSON 决定，不显示尺寸菜单。

主按钮「开始生图」始终使用台账尺寸；旁边的 `▾` 用于选别的尺寸。

### 行为

- 每个镜头一次默认生成 1 张；`--count` / API 的 `count` 可一次多张（模板的 latent 有 `batch_size` 时一次跑完）。
- 使用顶栏「工作流」当前选中的 profile；任务状态里会显示 `原生` / `加速`。
- 默认尺寸取该镜头 `**尺寸**` 字段；seed 随机，文件名 `CxPx_<seed>.png`。
- 提示词在提交前会从 `structure.json` 现读，不用先手动复制。
- 生成任务共享同一 ComfyUI 地址的队列查询。排队时每 5 秒检查一次，运行时约每 2 秒查询结果。确认排队的时间不计入 `comfy.timeout`（默认 900 秒）。单次提交、队列、历史、取图的网络超时分别为 60、10、20、120 秒。
- 查询历史时遇到短暂断连或服务繁忙，任务显示「连接恢复中」，依次等待 2、4、8 秒，之后每隔 15 秒重试，直至等待期限。取图异常最多额外重试 3 次。提交请求未获确认时不会自动重发，请先核实 ComfyUI 队列，避免重复生成。
- 生成任务在后台线程执行，页面刷新后仍会显示还在跑的任务；完成后自动刷新候选图。

### 批量生图

- 左侧每个镜头行前有复选框，可多选。「选择当前结果」只切换筛选结果中的选择，「选择全故事」切换整个故事的选择。
- 每幕标题旁的复选框可全选或取消本幕的所有镜头，包含筛选隐藏的镜头。横杠表示该幕只选了一部分镜头。
- 选好后点侧栏「生成所选」，按当前工作流 profile 批量提交；每个镜头使用自己的台账尺寸。
- 当前选择有未显示的镜头时，提交前会显示隐藏数量并要求确认。
- 已有生成任务的镜头仍可继续提交；全部完成后弹一条汇总：「批量生成完成：N 成功 / M 失败」。
- 切换故事会清空当前选择；清除按钮只清选择，不影响已提交任务。
- 批量提交不会改变当前正在查看的镜头。
- 打开「生成队列」查看当前故事的任务。失败任务已有任务 ID 时，点击「重新获取结果」会向原 ComfyUI 查询已提交的任务，只补取尚未保存的输出。原服务的历史记录和输出文件需要仍然存在。若中途换过端口，请先切回原地址。「重新生成」会用当前提示词提交新任务，消耗算力。
- 队列记录保存到故事的 `.state/generation-jobs.json`，不保存提示词正文。服务重启后中断的任务标为失败，等待手动找回。已完成记录超过 200 条时在后续提交中保留最近 150 条。清理记录不会删除候选图。

### 连续审图

打开镜头的任一候选图。用缩略图条或方向键切换，「并排对比」固定当前图并打开相邻图。可切换原图尺寸并同步滚动，或切换到带已保存对白的画面。「定稿并继续」保存当前选择并定位后续第一个已有候选图的未定稿镜头。

```bat
python story_edit.py comfy                              :: 查看配置 + 在线状态
python story_edit.py generate SHOT_ID --story story-01     :: 命令行生图（默认 profile）
python story_edit.py generate SHOT_ID --profile fast --story story-01
python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01
python story_edit.py generate SHOT_ID --count 4 --story story-01
python story_edit.py jobs --story story-01              :: 查看任务
```

## 幕、镜头与排序


每个故事的幕和镜头保存在 structure.json。幕列表和每幕的镜头列表决定显示顺序。
幕 ID 形如 act-…，镜头 ID 形如 shot-…。接口字段 code 和 CLI 的镜头参数均使用镜头 ID。
界面的 A2P3 表示第 2 幕第 3 个镜头。移动或插入会更新显示编号。镜头 ID、候选图归属和定稿保持稳定。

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

## 复制故事并换画风

「管理」→ 某个故事行上的「复制」打开向导。用于同一套角色、场景和分镜，换一种画风重新出一版。

需要准备：

- **画风中文名**（必需）：用于镜头 `**画风**`、全局约定表、锚点标题和 UI。
- **英文画风提示词**（必需）：一行，会原样放在每张图提示词最前面。
- **中文说明**（建议）：只写进画风锚点，供人和内容 AI 阅读，不参与生成。

工具会自动：

- 复制 `structure.json`、镜头对白文本和锚点文件；新故事从 0 张图开始，不复制原图、导出、选图记录或单图排版。
- 从源故事检测旧画风前缀（Caption 和 Layout `summary.caption` 都算），不依赖锚点文本；
- 替换所有 Caption 提示词和 Layout JSON 字符串里的旧前缀；
- 更新所有镜头 `**画风**` 字段、全局约定表里的画风行；
- 替换已有画风锚点，或新建一个；锚点编号不变；
- 返回预览报告：替换数量、Layout JSON 合法性、旧画风残留和警告。

适用边界：

- **常规故事（如 `story-01`）**：画风是每张提示词的第一句、Layout 用中性写法，替换是干净且可验证的。
- **画风强化故事（如 `comic-style-lab`）**：Layout 和锚点里有漫画强耦合措辞，工具会警告并列出未替换的其它画风锚点；复制后需要人工复核 Layout。
- 工具不改写 Layout 的结构和措辞；需要新的分格写法时手工编辑。

命令行：

```bat
python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json --dry-run
python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json
```

`style.json`：

```json
{
  "name": "现代日式动画（犬夜叉参考）",
  "prompt": "Modern Japanese anime illustration style with clean linework, layered cel shading and bright, natural colors.",
  "description": "参考《犬夜叉》TV 动画；避免厚涂、写实皮肤和胶片感。Layout 使用中性写法。"
}
```

只有 `name` 和 `prompt` 必需。可选字段：`shot_ref`、`global_row`、`anchor_title`、`anchor_body`、`anchor_num`、`old_prefixes`。`--dry-run` 只返回报告，不创建目录。

Python API：

```python
se.copy_story("story-01", "犬夜叉·实验", style, story_id="inuyasha-lab", dry_run=True)
```

新故事的 `story.json` 会写入 `style` 元数据（`name / prompt / description / shot_ref / anchor_num / copied_from`），方便以后继续复制或审计。

## 锚点

每个锚点是 `anchors/` 下的一份 Markdown 文件。第一行是标题，其余内容为正文。在「编辑镜头资料」中勾选引用。引用统计和删除检查读取镜头文件里的 `anchor_links`。强制删除会同时解除相关镜头的引用。

## 给漫画图加对白

在「按镜头」中点「编辑镜头对白」，即可为当前镜头录入有顺序的对白列表。打开某张候选图的大图，点「编辑对白与排版」，可以预览和排版；在这里新增、删除、重排或修改对白文本，保存后同样会更新所属镜头。

- 候选图使用镜头的同一套文字，各自保存字体、字号、样式、气泡位置和尾巴。未调整过的段落会获得初始排版。按原图像素设置字号，换行可以手动输入。图上已有空白气泡时，选「纯文字」。
- 拖动定位框来移动对白，拖右下角调整文字区大小。开启「显示尾巴」后，拖圆点指向说话人。「查看成图」可隐藏编辑控件。
- 点击「保存对白」。排不下的段落会标出，保存后仍可继续调整。导出含对白版本时，需要先解决定稿图上的溢出。
- 可以切到原图尺寸检查，撤销或重做对白和排版操作，也可将字体、字号和气泡样式应用到另一段对白。
- 提示词、锚点和对白都支持 Ctrl+S 提交。本机浏览器会保留未提交的草稿，重新打开该编辑器时，如果对应的已保存内容版本仍匹配，会恢复草稿。
- 字体列表取自运行服务的设备。迁移到另一台设备时，保留 `shots/` 并确认对应字体可用，避免影响排版。

## 漫画排版

1. 在「按镜头」里选定图片。至少一镜定稿后，在「漫画排版」点「自动分页」，选择故事或单幕、节奏和画布。确认缩略图后追加草稿。分页会在换幕、未定稿和已使用的镜头处断开。已有内部分格的 Layout 镜头默认独占一页。
2. 也可以新建空页，从底部拖入定稿图。点左侧缩略图切页，拖动缩略图调整顺序。自动分页只追加新页，补齐早期缺镜后请检查页序。
3. 右侧切换模板、调整边距和行高。拖动格间分隔线调整行高，拖动画面调整裁剪。选「完整显示」保留原构图。「统一字号」设为 0 时继承镜头字号并按图片缩放。页面中的气泡可以拖动，单独修改字号、字体、尺寸和尾巴。修改「镜头对白」会同步影响引用该镜头的页面。
4. 页面自动保存到故事的 `comic/book.json`。使用「阅读预览」查看单页、双页或连续效果，点击预览图返回对应页。显示对白并解决缺图、缺字库和对白溢出后点「本页定稿」。换图或改对白后，受影响的页面需要重新检查、定稿。
5. 「导出漫画」要求已编排的所有页面都已定稿。支持逐页 PNG、JPG、PDF、CBZ 和条漫 PNG，可关闭对白。条漫按 1536 像素宽拼接，在 16000 像素高度以内按整页分段。每次导出在 `exports/comic/` 新建独立目录。原始单镜头导出入口仍为「导出定稿」。

## 导出定稿

点右上角「导出定稿」进入检查页。先选是否包含已保存的对白。缺字体、对白溢出等问题可以直接定位，修改保存后自动重新检查。未选定稿和仍使用初始排版会列为提醒。确认后点页面上的「导出定稿」。

- 复制到 `stories/<id>/exports/final/`
- 勾选「包含已保存的对白」后，有对白的定稿按原图分辨率导出为 PNG，其余定稿直接复制。网页「导出」页展示实际导出文件。CLI 对应选项为 `export --include-lettering`。
- 文件名使用 `镜头ID__原文件名`
- 生成 `manifest.json` 和 `选图清单.md`。清单中的 `copied_to` 是相对于清单所在目录的文件名，可随导出目录一起复制。

「定稿目录」按钮直接打开这个文件夹。

## 给 AI agent 的接口

`story_edit.py` 是项目级客户端：所有写操作都请求本服务，不会另写一套 md 逻辑。服务没开时会按 `library.json` 自动在后台拉起，多个 agent 同时调用也不会启动两个实例。

### Python

在项目根目录运行以下 Python 示例。

```python
import story_edit as se

se.list_stories()                              # 故事列表 + 轻量统计
se.create_story("新故事")                       # 可传 story_id="my-story"
se.rename_story("story-01", "新标题")
se.list_panels(story="story-01")               # 概览（默认不含长提示词）
se.get_panel("SHOT_ID", story="story-01")
se.edit_prompt("SHOT_ID", "新的提示词", story="story-01")
se.add_panel(after="SHOT_ID", title="新画面", prompt="...", story="story-01")
se.delete_panel("SHOT_ID", story="story-01")

se.list_anchors(story="story-01")
se.get_anchor(4, story="story-01")
se.add_anchor("新锚点", body="...", story="story-01")
se.edit_anchor(4, title="新标题", body="...", story="story-01")
se.delete_anchor(4, force=True, story="story-01")

se.copy_story("story-01", "犬夜叉·实验", {
    "name": "现代日式动画（犬夜叉参考）",
    "prompt": "Modern Japanese anime illustration style with clean linework, layered cel shading and bright, natural colors.",
    "description": "参考《犬夜叉》TV 动画……",
}, story_id="inuyasha-lab", dry_run=True)

se.comfy_info()                                # 生图配置 + 在线状态
se.comfy_init("stories/story-01/images/ComfyUI_00125_.png")
se.generate("SHOT_ID", story="story-01")          # 提交后立即返回任务快照
se.generate("SHOT_ID", story="story-01", width=1024, height=512)  # 只覆盖本次尺寸
se.generate("SHOT_ID", story="story-01", profile="fast")          # 用加速工作流
se.generate_batch(["SHOT_ID", "SHOT_ID", "SHOT_ID"], story="story-01", profile="fast")
se.generation_jobs(story="story-01")           # 轮询排队/运行/完成
```

省略 `story=` 时使用 `library.json` 的 `default_story`。

### 命令行

```bat
python story_edit.py stories
python story_edit.py new-story "新故事" --id my-story
python story_edit.py rename-story story-01 "新标题"
python story_edit.py archive-story story-01
python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json --dry-run
python story_edit.py copy-story --from story-01 --title "犬夜叉·实验" --style-file style.json

python story_edit.py list --story story-01
python story_edit.py show SHOT_ID --story story-01
python story_edit.py edit SHOT_ID --story story-01 --prompt "..."
python story_edit.py edit SHOT_ID --story story-01 --stdin < prompt.txt
python story_edit.py add --after SHOT_ID --story story-01 --title "新画面" --prompt "..."
python story_edit.py delete SHOT_ID --story story-01
python story_edit.py rescan --story story-01
python story_edit.py pick SHOT_ID ComfyUI_00072_.png --story story-01
python story_edit.py assign ComfyUI_00072_.png --code SHOT_ID --story story-01
python story_edit.py export --story story-01

python story_edit.py comfy-init --image stories\story-01\images\ComfyUI_00125_.png --profile native --label 原生
python story_edit.py comfy-init --image stories\comic-style-lab\images\MOSS_00006_.png --profile fast --label 加速
python story_edit.py comfy
python story_edit.py generate SHOT_ID --story story-01
python story_edit.py generate SHOT_ID --profile fast --story story-01
python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01
python story_edit.py generate SHOT_ID --count 4 --seed 123 --story story-01
python story_edit.py generate SHOT_ID --width 1024 --height 512 --story story-01
python story_edit.py jobs --story story-01

python story_edit.py anchors --story story-01
python story_edit.py anchor 4 --story story-01
python story_edit.py anchor-add --title "新锚点" --prompt "..." --story story-01
python story_edit.py anchor-edit 4 --title "新标题" --story story-01
python story_edit.py anchor-delete 4 --force --story story-01
```

- 服务发现：`--url` > `STORY_PICKER_URL` > 自动扫描 `127.0.0.1:8790-8799` 中同一个 library 根目录的实例。
- `--no-autostart` / `STORY_EDIT_NO_AUTOSTART=1` 可禁止自动启动服务。
- 直接改过 md 后再调用，客户端遇到 409 会自动「重新扫描 → 重试」，不覆盖外部改动。
- 输出 UTF-8 JSON：成功 `{"ok": true, ...}`，失败 `{"ok": false, "error": "..."}`，退出码 1。

## HTTP 接口

GET /api/stories/{story_id}/state 返回有序的 acts 和 shots。acts 项包含 id、title、position、shot_count，shots 项包含 id、code、act_id、label。id 和 code 是同一个稳定镜头 ID，label 是随顺序变化的显示编号。

下列写入接口使用 POST，路径前缀为 /api/stories/{story_id}。index 从零开始，指的是操作完成后的目标位置。结构写入返回更新后的状态以及备份路径，新增镜头另返回 new_code。

| 路径 | JSON 请求字段 |
|---|---|
| /add-act | title，index 可选 |
| /update-act | act_id、title |
| /move-act | act_id、index |
| /delete-act | act_id，要求为空幕 |
| /add-shot | panel 可选。act_id 和 index 直接指定位置，或用 after 指定前一个镜头 ID |
| /update-shot | code、panel，panel 只包含要修改的字段 |
| /move-shot | code、act_id，index 可选，省略则移至目标幕末尾 |
| /delete-shot | code |

panel 字段包括 title、story、notes、size、status、style、role、form 和 prompt。
提示词、生成、选图和归入接口也使用稳定镜头 ID，批量生成的 codes 是镜头 ID 数组。

所有故事级接口都以 `/api/stories/<id>` 开头。

工作台首次打开时建立图片索引，日常编辑复用索引。移动镜头只更新清单中的引用顺序，保留备份和外部修改检查。外部工具增删图片后，重新打开故事会检查图片目录。原地替换图片、修改工作流模板或需要强制校验全部镜头时，可点击「重新扫描」。

默认接口仍返回完整状态。工作台使用以下可选参数减少传输量。

- `GET /api/library?compact=1` 只读取故事信息和清单计数，打开故事管理器时再获取完整统计。
- `GET /api/stories/<id>/state?compact=1` 省略每张图的生成参数和内嵌文本。附加 `known=<revision>` 时，版本未变会返回 `{"unchanged":true}`。
- 镜头、幕、提示词、归入和定稿写入请求可携带 `_base`，值为客户端当前的 `revision`。响应含 `base` 时，按返回的列表顺序、按 ID 合并每行字段，缺省的列表沿用原列表。响应不含 `base` 时使用完整快照替换本地状态。`_base` 只用于选择响应格式。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `{ok, app, library, stories, default_story, port}` |
| GET | `/api/library` | 故事列表 + 轻量统计 |
| GET | `/api/comfy` | 工作流 profiles、各模板注入点、ComfyUI 在线状态与队列长度 |
| PATCH | `/api/comfy` | 保存 `{"port": 8188}` 并返回新的连接状态 |
| POST | `/api/comfy/init` | `{image, comfy_url?, name?, node?, key?, profile?, label?, description?}` 从旧图提取并注册 workflow |
| POST | `/api/stories` | `{title, id?}` 新建 |
| POST | `/api/stories/copy` | `{source, title, id?, dry_run?, style: {name, prompt, description?, ...}}` 复制故事并换画风 |
| GET | `/api/stories/<id>` | 元数据 + 完整统计 + 路径 |
| PATCH | `/api/stories/<id>` | `{title}` 改名 |
| DELETE | `/api/stories/<id>` | 归档到 `stories/_trash/` |
| GET | `/api/stories/<id>/state` | 镜头、图片、分组、统计 |
| GET | `/api/stories/<id>/image-details?file=<文件名>` | 单张图的生成参数与内嵌提示词 |
| POST | `/api/stories/<id>/assign` | `{files, code}`，`code: null` 移出 |
| POST | `/api/stories/<id>/pick` | `{code, file}` 设定稿 |
| POST | `/api/stories/<id>/prompt` | `{code, prompt}` 写回提示词 |
| POST | `/api/stories/<id>/add-shot` | `{after, panel}` 新增 P |
| POST | `/api/stories/<id>/delete-shot` | `{code}` 删除镜头 |
| POST | `/api/stories/<id>/rescan` | 重新扫描 |
| POST | `/api/stories/<id>/generate` | `{code, count?, seed?, width?, height?, profile?}` 提交生图，返回 202 + 任务快照；width/height 只覆盖本次 |
| POST | `/api/stories/<id>/generate-batch` | `{codes, count?, seed?, profile?}` 批量提交，允许同一镜头有多个活动任务，返回 `{jobs, errors, batch_id}` |
| GET | `/api/stories/<id>/jobs` | 当前故事的生图任务列表，`can_recover` 表示可手动查询原任务 |
| POST | `/api/stories/<id>/jobs/<job_id>/recover` | 重新获取原任务的结果，返回 202 和任务快照，不提交新生图请求 |
| GET | `/api/stories/<id>/jobs/<job_id>` | 单个任务状态 |
| POST | `/api/stories/<id>/export` | `{include_lettering?: bool}`，导出到该故事 `exports/final` |
| GET | `/api/stories/<id>/export-check?lettering=1` | 当前定稿的导出预检及问题定位 |
| POST | `/api/stories/<id>/reveal` | 打开该故事的导出目录 |
| GET | `/api/stories/<id>/thumb/<file>` | 缩略图（WebP） |
| GET | `/api/stories/<id>/image/<file>` | 原图 |
| GET | `/api/stories/<id>/export` | 最近一次导出的 manifest |
| GET | `/api/stories/<id>/anchors` | 解析后的锚点库 |
| POST | `/api/stories/<id>/anchors` | `{title, body, after?}` 新增锚点 |
| PATCH | `/api/stories/<id>/anchors/<num>` | `{title?, body?}` 编辑锚点 |
| DELETE | `/api/stories/<id>/anchors/<num>?force=1` | 删除锚点 |
| GET | `/api/knowledge` | `knowledge/` 文件列表 |
| GET | `/api/knowledge/file?path=` | 读取通用知识文件 |
| POST | `/api/knowledge/reveal` | 打开 `knowledge/` 目录 |

## 数据与备份

| 路径 | 内容 | 可删？ |
|---|---|---|
| `stories/<id>/story.json` | 故事元数据 | 否 |
| `stories/<id>/structure.json` | 故事台账 | 否 |
| `stories/<id>/anchors/` | 锚点库 | 否（真源） |
| `stories/<id>/images/` | 候选图 | 否 |
| `stories/<id>/shots/` | 镜头内容、锚点链接、候选图链接、定稿、对白及排版 | 否 |
| `stories/<id>/comic/book.json` | 漫画页顺序、分格构图、气泡调整和页面定稿信息 | 否，迁移时一并复制 |
| `stories/<id>/.state/cache/` | 缩略图 / PNG 元数据缓存 | 可，自动重建 |
| `stories/<id>/.state/backups/` | 编辑历史备份 | 可，搬迁时按需保留 |
| `stories/<id>/exports/` | 导出产物 | 可，重新导出 |
| `comfy/*.json` | 各工作流 profile 的 API workflow + 注入点 | 可，`comfy-init` 重新生成 |
| `library.json` 的 `comfy` | ComfyUI 地址 / 模板路径 / 超时 | 否（配置） |

换设备时，在新项目的 `stories/` 下保留原故事目录名，复制 `story.json`、`structure.json`、`anchors/`、`shots/`、`images/` 和已有的 `comic/`。首次打开时会扫描图片并重建缓存，打开空故事时也会补建 `images/`。需要定稿文件时，在新设备点击「导出定稿」。

Git 忽略整个 `stories/`。换设备时先拉取项目，再把单独备份的故事库解包到项目根目录。若要继续生图，请连接到具备工作流所需模型、LoRA 和自定义节点的 ComfyUI 服务。端口可在顶栏修改，主机地址可在 `library.json` 中调整。
