# @gcszhn/mol4agent-chatgpt

[English](README.md) | [中文](README_zh.md)

mol4agent 的 ChatGPT/Codex 适配器：用 MCP App 在会话里放一个 Mol* 官方 3D 页面，
agent 通过 `mol_*` 工具直接操作它。

- **agent 打开 3D 页面**：`mol_open` 在会话卡片（可展开到侧栏）里渲染结构或 Mol* 原生 `.molx` 会话，
  而不是把整份 PDB 文本塞回上下文。
- **数据库抓取**：`mol_fetch` 可按条目 id 把 PDB 条目（PDB/mmCIF/BinaryCIF）、
  AlphaFold DB 预测、PubChem 化合物和 ChEMBL 分子下载到工作区，不必先有本地文件。
- **文件树预览**：`.pdb` / `.cif` / `.sdf` / ...（含 `.pdb.gz` / `.cif.gz` /
  `.sdf.gz` 等 gzip 变体）默认在侧栏的 **Structure preview** 标签页打开
  （Codex 首次会按扩展名询问一次）；**Open with** 仍可切回内置文本/代码查看器。
- **agent 操作同一页面**：表示、配色、选择/高亮、聚焦、测量、截图都走工具，
  人看到的是同一页面的实时变化。
- **多结构与对齐**：`mol_add_structure` 在同一场景里加载第二个结构；
  `mol_align` 用 Mol* TM-align 或 sequence 引导把目标叠到参考结构上；
  `mol_tmscore` 只评分、不移动任何结构。
- **实时感知**：`mol_inspect` 读取运行中的 Mol* 页面，包括按 selection entry
  分组的统计、表示样式、基础颜色，以及叠加 selection/overpaint 后的可见颜色。
- **Mol* 原生会话**：`mol_export_session` 把活跃场景序列化为可移植的 `.molx`
  （结构数据、样式、镜头、测量、标签、选择）；`mol_open` 该路径会在独立场景中
  恢复它。文件树也会用同一个 viewer 打开 `.molx` 会话。
- **截图回传**：`mol_capture` 阻塞等待打开页渲染视口，把 PNG 放回工具结果，
  同时保存到 `.mol4agent/captures/`。
- **与 DSH 相同的分子语义**：适配器把相同的 `MolFormat`、选择器、命令、
  选择集着色和截图语义交给 `@gcszhn/mol4agent-core`。

## 架构

```mermaid
flowchart TB
  subgraph Host["ChatGPT / Codex"]
    Tool["mol_* 工具调用"]
    FileTree["文件树 → .pdb"]
    Card["MCP App 卡片 / 侧栏"]
  end

  subgraph Adapter["@gcszhn/mol4agent-chatgpt"]
    Server["stdio MCP server<br/>路径 · 字节 · 场景日志 · CaptureHub"]
    App["MCP App client<br/>Mol* 官方 UI"]
  end

  Tool -->|"tools/call"| Server
  FileTree -->|"mol_view_file"| Server
  Server -->|"structuredContent.scene"| App
  App -->|"mol_viewer_poll"| Server
  Server -->|"场景 / 截图请求"| App
  App -->|"mol_capture_deliver"| Server
  Server -->|"PNG content"| Tool
  Card --> App
```

**边界**：只有 server 接触路径、判断 `MolFormat`、读取字节、写截图。core 只收到
`{ data, format, label }` 和 JSON 命令；app 只负责 WebGL，不碰文件系统。

**系统提示词**：MCP server 注入的全局 `instructions` 只有一小段高层说明，告诉模型
何时使用 `mol_*` 工具，并查阅各工具自身的描述；具体行为、参数和约束留在工具
描述与 schema 中，不在全局指令里重复。

### 文件树预览（MCP extension file viewer）

Codex 支持 **MCP extension file viewer**。插件把 `mol_view_file` 注册为文件处理器：

```json
"openai/ui": {
  "entrypoints": [{
    "type": "file",
    "extensions": [".pdb", ".cif", ".sdf", ".mol2", ".xyz", ".gro", ".pdb.gz", "..."]
  }]
}
```

宿主按后缀匹配，打开 `mcp-extension` 标签页，并以
`{ file: { name, resourceUri } }` 调用 `mol_view_file`。server 解析工具调用里的
文件路径，把字节发布到 `mol4agent://structure/{sceneId}`，只有路径不可用时才
回退到宿主文件资源。gzip 输入由 server 先解压，core 只看到解码后的字节；只有
回退到宿主原始资源时，app 才用浏览器 `DecompressionStream` 解压。人可以
旋转/缩放 Mol* 官方 UI，agent 通过 `mol_style` / `mol_select` / `mol_focus` /
`mol_capture` 操作自己的场景。

首次打开 `.pdb` 时 Codex 会问 **“Use mol4agent to open .pdb files?”**，并把答案
存进 `preferred-file-viewers`。选一次 **Yes** 后，文件树默认打开结构预览。若没有
弹出提示，在 **Settings → File type handlers** 把 `.pdb` 设为
**Structure preview**。内置文本/代码预览仍可从 **Open with** 选择。

### Mol* 原生会话

`mol_export_session` 入队一个导出请求，已挂载的 agent 卡片从长轮询里 claim，
调用 `viewer.exportSession()`，通过 `mol_session_export_deliver` 上传字节，由
server 写入 `.molx`。Mol* 官方 Screenshot / State 面板也提供 **Save Session**，
可供人工下载。

`mol_open` 打开 `.molx` 时在 server 上创建新的 agent 场景并立即返回；新的
MCP App 卡片是在工具结果到达后才挂载的。app 从
`mol4agent://session/{sceneId}` 取字节，用 `viewer.importSession()` 恢复，并通过
`mol_session_import_deliver` 回报恢复出的 structure id；server 把这些 id 记录到
场景上。卡片重新挂载时会用保存的会话字节重新导入，因此刷新页面后场景仍在。
文件树里选中 `.molx` 时，`mol_view_file` 用同样的方式创建一个独立文件场景。

### 每个 tab 独立场景 + 独立长轮询

store 保留一个**活跃 agent scene** 和多个独立的 **file-viewer scene**。
`mol_open` 创建 agent scene，`mol_view_file` 创建 file scene。每个 app 实例绑定
到自己打开时的 scene，并按 `sceneId` 轮询；再打开一个结构不会替换或重载已有 tab。
用 **Open with** 把某个 tab 切到纯文本/代码，不影响其他 tab 及其场景。

- `mol_style` / `mol_select` / `mol_focus` / `mol_measure` 只修改活跃 agent
  scene；文件树 tab 不受影响。
- 后续 `mol_open` 创建新的 agent scene/tab；旧 agent tab 保持自己的结构。
- 文件 tab 不跟随 agent 样式，也不会抢 agent 的截图请求。
- `mol_capture` 截取活跃 agent scene（最近一次 `mol_open`）。

每个 app 只加载一次结构资源，之后只应用新增命令；新挂载的卡片用完整快照重建
自己的画面。

### 多结构与对齐

`mol_open` 创建主结构，id 为 `structure`。`mol_add_structure` 用稳定 id
（`pdl1`、`structure-2` 等）追加结构；任何选择器都可以加可选的
`structureId`，用于区分同名链。`mol_list_structures` 列出当前活跃结构。

`mol_align` 追加可重放的 `align` 命令，并等待已挂载 tab 回报指标；命令保留在
场景日志里，后续新 tab 能重放同一叠加。`mol_tmscore` 是只读查询，不移动结构。
两者和 inspection 复用同一套长轮询会合。

`mol_open` 接受 0-based `model` 参数，让多模型文件直接打开到指定帧。
`mol_model` 追加可重放的 `model` 命令，并等待 tab 回报实际应用的索引和帧数；
切换会保留表示、颜色、相机、测量和 Mol* 二级结构，越界索引会报错且不移动当前帧。

### 截图会合

`mol_capture` 入队后等待；`mol_open` 打开的 agent tab 在下一次轮询里 claim，
请求 core 渲染视口，再用 `mol_capture_deliver` 提交 PNG；等待中的工具随后返回
图片。`mol_capture` 刻意不带 viewer `_meta`，宿主不会为每次截图再挂载一张
卡片，截图也保留人眼看到的相机视角。内部工具标了
`_meta.ui.visibility: ["app"]`，模型不会调用它们。

## 工具

模型可见工具：

| 工具 | 参数 | 行为 |
|---|---|---|
| `mol_info` | `path` | 汇总链/残基/原子/配体，不打开页面。纯坐标 XYZ 和水分子 GRO 会显示为小分子/水，而不是 polymer。 |
| `mol_interface` | `path`、`chainsA`、`chainsB`、`cutoff?` | 找两组链之间的界面残基（默认 8 Å），仅 PDB-like。 |
| `mol_fetch` | `entry_id`、`target_path`、`source_db?` | 从在线数据库下载结构并保存到 `target_path`。`source_db` 默认 `rcsb-pdb`，见[数据库来源](#数据库来源)。目标为目录（或以 `/` 结尾）时自动追加来源文件名；无后缀的路径补上来源后缀。返回保存路径和结构摘要；RCSB BCIF 会额外读取对应 mmCIF 生成摘要，但保存的仍是 BCIF 文件。 |
| `mol_open` | `path`、`model?`、`type?`、`color?`、`colorParams?`、`select?`、`focus?` | 打开结构或 Mol* 原生 `.molx` 会话，渲染 MCP App 卡片，可选设置初始的 0-based model 并高亮/聚焦。`.molx` 总会得到独立场景并用 Mol* 原生导入器恢复。 |
| `mol_add_structure` | `path`、`id?`、`type?`、`color?`、`colorParams?`、`focus?` | 向活跃场景追加结构，返回供选择器和对齐工具使用的稳定 id。 |
| `mol_list_structures` | — | 列出活跃结构的 id、标签和格式。 |
| `mol_remove_structure` | `structureId` | 从场景移除一个结构，其他结构和 tab 保持打开。 |
| `mol_style` | `type?`、`color?`、`target?`、`replace?`、`colorParams?` | 默认替换当前表示（`replace: true`），传 `replace: false` 时叠加。`target` 只限定新表示的覆盖范围。`colorParams.value` 只对 `uniform` 生效，接受 CSS 颜色名（`"red"`）、十六进制（`"#ff0000"`）或整数（`16711680`）；非法颜色会被拒绝，结果会回显解析后的十六进制。 |
| `mol_select` | `target`、`mode?`、`focus?` | 选择/高亮。 |
| `mol_focus` | `target?` | 聚焦选择集或整体。 |
| `mol_model` | `structureId?`、`model` | 把已加载结构切到另一个 0-based model/frame；返回 `{ model, modelCount }`，保留样式、相机和二级结构。 |
| `mol_measure` | `kind`、`targets` | 距离（2）/角度（3）/二面角（4），并基于实时残基中心返回数值。 |
| `mol_inspect` | `target?`、`detail?`、`limit?` | 读取实时页面：总数、当前 `model`/`modelCount`、Mol* `secondaryStructureCounts` 和逐残基二级结构、完整组分计数、残基/原子行、表示样式、`baseColor`/`visibleColor`、appearance 叠加层，以及 selection/focus 分组。`target` 接受任意选择器，外加 `{"kind":"selection"}` 和 `{"kind":"focus"}`。 |
| `mol_align` | `reference`、`target`、`method?`、`referenceChain?`、`targetChain?` | 用 `tm-align`（默认）或 `sequence` 把 `target` 叠到 `reference` 上，返回 RMSD、对齐长度和 TM-score。 |
| `mol_tmscore` | `reference`、`target` | 只读 TM-align 比较两个选择集，不移动结构。 |
| `mol_capture` | `width?`、`height?`、`transparent?` | 从打开页返回 PNG，并保存到 `.mol4agent/captures/`。 |
| `mol_export_session` | `path?` | 用 Mol* 原生 `.molx` 序列化活跃场景并保存。默认 `.mol4agent/sessions/session-<timestamp>.molx`；目录或无后缀路径会补 `.molx`。 |
| `mol_view_file` | `file` | 文件树入口；在结构预览中打开选中的文件。模型不可调用。 |

app/宿主专用内部工具：`mol_viewer_poll`、`mol_capture_deliver`、
`mol_capture_fail`、`mol_inspect_deliver`、`mol_inspect_fail`、
`mol_tmscore_deliver`、`mol_tmscore_fail`、`mol_align_deliver`、
`mol_model_deliver`、
`mol_session_export_deliver`、`mol_session_export_fail`、
`mol_session_import_deliver`、`mol_session_import_fail`，以及文件树
入口 `mol_view_file`。

`color` 选择 Mol* 颜色主题；`colorParams.value` 只影响 `uniform` 主题。
除 CSS 颜色名和十六进制字符串外，还接受 `0x`/裸十六进制、`rgb()`/`rgba()`
和 24 位整数。完整形式见[core 颜色参考](../core/README_zh.md#颜色)。

选择器与 DSH 适配器完全一致：

```json
{ "kind": "ligand" }
{ "kind": "chain", "chain": "A" }
{ "kind": "residues", "chain": "A", "start": 10, "end": 25 }
{ "kind": "residue", "chain": "A", "index": 42 }
{ "kind": "comp", "compId": "ATP" }
{ "kind": "secondary-structure", "value": "sheet" }
```

`{"kind":"secondary-structure","value":"helix"|"sheet"}` 直接使用 Mol* 对
已加载结构的二级结构注释，可用于 `mol_style`、`mol_select`、`mol_focus`
和 `mol_inspect`；不会重新解析文件，也没有独立的 DSSP 实现。

表示类型 `licorice` 是纯键 stick，`ball-and-stick` 是球 + 键。Mol* 没有独立
的 `stick` 类型，用户说 stick 时映射到 `licorice`。

场景中有多个结构时，任何选择器都可以加 `structureId`：

```json
{ "kind": "chain", "chain": "A", "structureId": "pdl1" }
```

### 数据库来源

| `source_db` | `entry_id` | 保存格式 |
|---|---|---|
| `rcsb-pdb`（默认） | 4 位 PDB id，例如 `1crn` | `.pdb` |
| `rcsb-cif` | 4 位 PDB id，例如 `1crn` | `.cif`（mmCIF） |
| `rcsb-bcif` | 4 位 PDB id，例如 `1crn` | `.bcif`（BinaryCIF） |
| `alphafold` | UniProt accession，例如 `P00533` | `.pdb` |
| `pubchem` | CID（`2244`）或化合物名（`aspirin`） | `.sdf`（3D） |
| `chembl` | ChEMBL id（`CHEMBL25`）或纯数字（`25`） | `.sdf` |

条目 id 由 core（`@gcszhn/mol4agent-core/sources`）负责规范化和校验；MCP server
执行 HTTPS 下载，上限 64 MiB、30 秒超时，并通过临时文件原子写入，失败时不会
留下半个结构文件。目标文件已存在时会覆盖。AlphaFold 文件名带版本号，server 会
先经 AlphaFold JSON API 解析 `0.pdbUrl` 再下载。

`mol_fetch` 示例：

```json
{ "entry_id": "1crn", "target_path": "fixtures/1crn.pdb" }
{ "entry_id": "aspirin", "source_db": "pubchem", "target_path": "fixtures/" }
{ "entry_id": "P00533", "source_db": "alphafold", "target_path": "egfr.pdb" }
```

## 资源

| URI | 用途 |
|---|---|
| `ui://mol4agent/viewer.html` | 自包含 MCP App HTML（core + Mol* + 官方 UI CSS，约 4.4 MiB）。 |
| `mol4agent://structure/{sceneId}` | 主结构的原始字节，由 app 经宿主持有者读取。 |
| `mol4agent://structure/{sceneId}/{structureId}` | 多结构场景中某个结构的原始字节。 |

MCP App MIME 为 `text/html;profile=mcp-app`；资源不声明外部 CSP 域，viewer 与
Mol* 资源全部内联。

## 安装

### 从 GitHub marketplace 安装（推荐）

Codex 通过 Git 安装插件，不使用 npm。仓库根目录的
`.agents/plugins/marketplace.json` 把 `mol4agent` 指向自动生成的
`plugin-dist` 分支；ChatGPT 包版本变化时，release workflow 会在该分支发布
构建好的 `lib/` 产物：

```sh
codex plugin marketplace add GCS-ZHN/mol4agent
codex plugin add mol4agent@mol4agent-github
```

然后按[安装或更新后](#安装或更新后)操作。插件会提供 `mol_*` 工具和 viewer MCP App。

### 本地开发安装

先构建：

```sh
pnpm install
pnpm --filter @gcszhn/mol4agent-core build
pnpm --filter @gcszhn/mol4agent-chatgpt build
```

通过本地 Codex marketplace 安装：

```sh
node packages/chatgpt/scripts/install-local.mjs
codex plugin marketplace add ~/.codex/mol4agent-marketplace
codex plugin add mol4agent@mol4agent-local
```

安装脚本把构建产物复制到稳定的本地 marketplace，并把 `.mcp.json` 改写为绝对
路径；仓库里的 `.mcp.json` 保持可移植。

### 安装或更新后

建议重启 ChatGPT/Codex app，然后新开一个会话。app 会重新拉起插件的 stdio MCP
server 并重新加载 MCP App；只新开会话可能不会刷新 app 启动时缓存的插件列表。

### 远程会话

插件只需要安装在 Codex 运行 MCP server 的那台机器（会话所在机器）。这一份安装
同时提供 `mol_*` 工具和 MCP App viewer，客户端不需要再装一份。这一点与 OpenCode
适配不同：OpenCode 的 GUI 半需要单独装在桌面端。

## 限制

- **按扩展名授权一次**：Codex 首次会询问是否允许插件打开该扩展名，答案按
  host + 扩展名保存；若跳过提示，可在 **File type handlers** 里设置。
- **宿主资源回退**：文件树 viewer 优先用宿主 metadata 路径，让 server 读一次
  字节并通过 `mol4agent://structure/{sceneId}` 共享；路径不可用时才回退到
  app 作用域的宿主资源。
- **只有一个活跃 agent scene**：`mol_open` 替换模型工具操作的 agent scene；
  `mol_add_structure` 向它追加结构。旧 agent tab 和文件 tab 保持各自绑定的
  scene。`mol_capture` 截取活跃 agent scene。
- **截图需要 viewer**：`mol_capture` 复用 `mol_open` 已挂载的 agent tab。
  该 tab 被关闭时先用 `mol_open` 重新打开，再重试截图。宿主禁止
  app→tool 调用时才会超时。
- **会话工具需要 viewer**：`mol_export_session` 复用已挂载的 agent tab；关闭后
  先用 `mol_open` 重新打开。45 秒超时。打开 `.molx` 会立即返回，由新卡片导入；
  `.molx` 文件上限 64 MiB。
- **依赖宿主 `serverTools`**：实时更新和截图需要宿主允许 app 回调 server；
  受限宿主只能显示静态场景。
- BCIF 可渲染，但 `mol_info` 暂不能从原始字节汇总；`mol_fetch` 会用对应的 RCSB mmCIF 生成返回摘要。
- `mol_interface` 只解析 PDB-like ATOM。
- `mol_fetch` 需要 MCP server 所在机器能访问外网 HTTPS。下载上限 64 MiB、30 秒
  超时；失败不会写半个文件。PubChem 以 3D SDF（`record_type=3d`）请求，没有 3D
  构象的化合物会返回 HTTP 404。下载内容按原样保存（不解压），因此拒绝 `.gz`
  目标路径。
- 文件上限 64 MiB，`.gz` 解压后同样受 64 MiB 限制；宿主资源回退需要
  `DecompressionStream`，渲染需要 WebGL。
- core 支持 label，但这里没有暴露 label 工具。

## 开发

```sh
pnpm --filter @gcszhn/mol4agent-chatgpt typecheck
pnpm --filter @gcszhn/mol4agent-chatgpt build
pnpm --filter @gcszhn/mol4agent-chatgpt test
```

`build` 产物：

- `lib/viewer.html` —— 单个自包含 MCP App（无外部 chunk）。
- `lib/server.js` —— 依赖已打包的 stdio MCP server。

`test` 包含格式/gzip 单元测试、协议级 MCP 测试和真实 headless Chrome +
MCP Apps 冒烟测试（无 Chrome 时跳过）。冒烟测试用官方 `AppBridge` 加载
`fixtures/1atp.pdb`，请求截图并校验 PNG。

## 文件

- Server：`src/{server,tools,scene,capture,paths,fetch,formats,selector,interface}.ts`、`src/host/gzip.ts`
- App：`src/client/{index.html,main.ts,gzip.ts}`
- 构建：`scripts/build.mjs`
- 安装：`scripts/install-local.mjs`
- 测试：`test/{formats,gzip}.test.ts`、`test/{server,ui}.test.mjs`、`test/host/*`
- 实施约束：[AGENTS.md](AGENTS.md)

英文版：[README.md](README.md)。
