# Story Picker — 项目约定

多故事分镜选图工作台。`server.py` 是唯一的写文件入口，`web/` 是纯本地 SPA，`story_edit.py` 是 agent/CLI 客户端。

> 内容创作请先加载唯一标准技能 [story-agent](.agents/skills/story-agent/SKILL.md)，操作细节见 [OPERATE.md](OPERATE.md)。本文件记录平台开发约定。

## 硬约束

1. 故事和通用知识分别保存在本项目的 `stories/` 和 `knowledge/`。
2. 故事级 API 使用 `/api/stories/<id>`，网页 hash 路由使用 `#/<story-id>/<tab>`。
3. `structure.json` 链接 `shots/` 镜头文件与 `anchors/` 锚点。镜头保存选图、对白、排版和显式引用。任何写入都必须经过 `server.py`，不要在客户端另写 md 解析逻辑。
4. 生成时写入所属镜头的图片链接，外部图片在未分配列表中手动归入。
5. 锚点编号独立维护。幕和镜头使用稳定 ID，显示顺序由 structure.json 的列表决定。

## 常用命令

```bat
python server.py --no-open --port 8791        :: 测试实例
python story_edit.py stories
python story_edit.py list --story story-01
python story_edit.py anchors --story story-01
python story_edit.py copy-story --from story-01 --title "标题" --style-file style.json --dry-run
python story_edit.py comfy-init --image stories/story-01/images/ComfyUI_00125_.png --profile native --label 原生
python story_edit.py comfy
python story_edit.py generate SHOT_ID --story story-01
python story_edit.py generate SHOT_ID --profile fast --story story-01
python story_edit.py generate-batch SHOT_ID SHOT_ID SHOT_ID --profile fast --story story-01
```

服务默认端口取 `library.json` 的 `port`；同一 library 已在运行时会复用，不会起第二个实例。

## 结构

```
library.json   故事库配置（default_story / port / 各目录名 / comfy profiles）
server.py      Library（故事级）→ Store（单故事）；HTTP + 写回 + 锚点解析 + ComfyUI 生图 + 复制故事换画风
story_edit.py  服务发现 / 自动拉起 / Python API / CLI
comfy/         各工作流 profile 的 API workflow 模板（comfy-init 生成）
web/           index.html + app.js + style.css，无构建
stories/<id>/  story.json + structure.json + shots/ + anchors/ + images/ + exports/final/ + .state/
templates/story/  新故事骨架（{{TITLE}} 占位）
knowledge/     通用知识，只读展示
```

## 写文件时的关键点

- 写入前检查故事文件或锚点的版本，外部改动返回 HTTP 409。
- 镜头编辑先写入新的镜头文件，再原子替换清单。旧清单备份到 `.state/backups/`。
- 锚点是独立 Markdown 文件，首行为标题。所有文件链接相对于故事根目录。
- 镜头的 `anchor_links` 保存锚点条目返回的 `src`。引用统计和删除检查读取这个数组。在角色、备注或提示词字段写入 `§N` 不会建立关联。CLI 读写示例见 [操作手册 §3.3](OPERATE.md#33-锚点文件)。
- 生图图片由 `server.py` 从 ComfyUI `/view` 下载后写入 `images/`，再走正常 `scan()`；不要在其他地方下载/落盘。
- `comfy/*.json` 是派生配置，用 `comfy-init --profile <id>` 从一张内嵌 workflow 的旧图重新提取；不要手改节点编号。
- 多工作流登记在 `library.json.comfy.profiles`，`default_profile` 是未指定 profile 时的默认；各 profile 节点编号可以不同。`comfy_info()` 返回每个 profile 的可用性。
- 批量生图一次 scan、一次 ComfyUI health check；每个镜头建一个独立 job 并共享 `batch_id`，允许同一镜头同时有多个任务。批量不接收逐镜头尺寸覆盖。
- ComfyUI 客户端用 `http.client`，不要换回 `urllib`：Python 3.10 的 urllib 固定发 `Connection: close`，当前 18188 端口映射会直接断连。
- 复制故事保留镜头、对白和锚点链接，清空候选图、排版及定稿选择。
- 画风替换依赖“画风是每张提示词第一句 + Layout 中性”的约定；旧前缀从所有提示词自动检测，不依赖锚点文本。`comic-style-lab` 这类 Layout 强耦合故事只做机械替换并返回 warnings，不要自动改写 Layout 结构。

## 前端约定

- 所有请求走 `/api/stories/<id>/...`；当前故事来自 URL `#/<story>/<tab>`，不存服务端全局状态。
- 应用内故事标签栏用 `sessionStorage`（`story-picker-tabs-v1`）保存打开的故事和各自路由（内部标签/选中镜头/筛选/滚动）；选择故事只打开或切换标签页，不替换当前故事。
- 非 Layout 镜头的尺寸选择只覆盖本次生图（`generate` 的 `width/height`），不写回 `structure.json`；匹配仍然只看提示词、不看尺寸。
- 顶栏「工作流」选择器从 `GET /api/comfy` 的 `profiles` 渲染，选中值存 localStorage（`story-picker-comfy-profile`），每次 `generate` 带 `profile`。
- 镜头多选存在 `S.selectedCodes`（Set），切换故事时清空。侧栏「全选」覆盖整个故事，幕标题的复选框覆盖本幕，两个入口都包含筛选隐藏的镜头。「生成所选」走 `/generate-batch`，按 `batch_id` 汇总完成提示。
- `S.editing`（镜头提示词）和 `S.anchorEditing`（锚点）是两套独立的编辑状态；处理 `input` 事件时先判断 `#anchor-body`，再判断 `.prompt-input`。
- 复制故事向导在管理弹窗里打开（`S.copy`，单独一个 `#copy-story` 弹层）；预览走 `dry_run`，创建成功后刷新 library 并 `switchStory` 到新标签页。
- 故事切换器、故事标签栏、尺寸弹层、复制向导、管理弹窗、灯箱、内部标签页都在 `app.js` 的 `render()` 流程里；新增 UI 时同步更新 `render()` 和事件委托分支。

## 测试

- 后端：创建一个包含 `library.json` 的临时故事库，用 `python server.py --library "<临时故事库目录>" --no-open --port 8791` 启动，再通过 `story_edit.py --url http://127.0.0.1:8791` 或直接 HTTP 验证完整流程。
- 前端：用临时目录的 `playwright-core` + 本机 Chrome 跑 headless 流程；不要往项目里加 npm 依赖。
- 测试故事用 `ui-test` 之类的临时 ID，验证完 `archive-story` 并从 `stories/_trash/` 清掉。
- 复制故事测试至少覆盖：`story-01`（有 §2 画风锚点）、`story-20261120-225016`（无编号锚点，需新建 §1）、`comic-style-lab`（只做 dry-run，检查 warnings）。
- 多工作流至少验证：每个 profile 注入后提示词/尺寸/seed 正确，且真实出图的 PNG 元数据里能看到对应 LoRA / steps。
- 批量生图至少验证：多镜头提交、重复提交跳过、每个镜头按自己的尺寸出图并自动匹配、完成汇总只在全部结束后出现一次。
