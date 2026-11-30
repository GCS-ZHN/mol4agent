# @gcszhn/mol4agent-opencode

[mol4agent](../../README_zh.md) 的 OpenCode 2 适配器：在 harness 内的侧边栏里
用官方 Mol* 3D 视图预览分子结构，agent 通过 `mol_*` 工具直接操作。

- **harness 内预览**：`mol_open`（agent）、**Ctrl+P 文件搜索**（即 `/open` 指令，
  LinkHandler）、以及「Open molecular structure」选文件命令（人类）在侧边栏的
  官方 Mol* UI 里渲染结构，无需离开 harness、无需外部应用。
- **agent 操作同一页面**：`mol_style` / `mol_select` / `mol_focus` / `mol_measure`
  修改打开的页面；`mol_info` / `mol_interface` 无需打开 viewer 即可摘要。
- **实时状态查询**：`mol_inspect` 直接读取运行中的 Mol* 页面当前显示的内容
  （残基/原子、坐标、按 component 的计数、当前零基 model 与帧总数、Mol* 二级结构、
  表示、base/visible 颜色与 selection overlay 颜色），包括人在 Mol* 面板里点击或
  改样式产生的变化。只读：不解析文件、不重新计算 DSSP，也不改变场景。
- **多 model 结构**：`mol_open model` 选择初始帧，`mol_model` 切换零基帧，表示、
  颜色、相机、测量与二级结构 overlay 都保留。
- **多结构场景**：`mol_add_structure` 在同一个标签里追加结构；selector 支持
  `structureId`；`mol_list_structures` / `mol_remove_structure` 管理它们。
- **对齐与 TM-score**：`mol_align` 用 TM-align 或序列对齐把一个结构叠到另一个；
  `mol_tmscore` 在不移动任何结构的情况下比较两个选择。
- **数据库抓取**：`mol_fetch` 从 RCSB PDB（PDB/mmCIF/BinaryCIF）、AlphaFold DB、
  PubChem 或 ChEMBL 下载结构并保存在会话所属 server 上，随后可直接 `mol_open`。
- **Mol* 原生会话**：`mol_export_session` 把活跃标签保存为可移植的 `.molx`
  （结构数据、样式、镜头、测量、标签、选择）；`mol_open` 该路径会在独立标签中
  恢复它。Ctrl+P / 选文件命令也会把 `.molx` 作为会话标签打开。
- **截图**：`mol_capture` 把视口渲染成 PNG 保存到 `.mol4agent/captures/`。
- **标签保持状态**：每个结构一个 viewer 标签；切换标签会保留相机、样式和选择。
  viewer 也会在切换会话标签页后保留，切回同一会话时恢复之前的状态；关闭结构标签
  会销毁对应 viewer（已关闭会话的 viewer 在窗口卸载时清理）。

> **温馨提示**：每个打开的结构都会保留一个常驻的 Mol* viewer（占用 WebGL
> context 和内存），切换标签/会话也不会释放。适配器最多保留 12 个常驻 viewer，
> 超出时会释放最久未使用的隐藏 viewer。请只打开需要的结构，用完记得关闭结构标签。

- **与 DSH/ChatGPT 语义一致**：本适配器把相同的 `MolFormat`、selector、命令、
  查询请求与截图语义传给 `@gcszhn/mol4agent-core`。
- **格式**：`.pdb`、`.ent`、`.pdbqt`、`.pqr`、`.cif`、`.mmcif`、`.mcif`、`.bcif`、
  `.mol`、`.sdf`、`.sd`、`.mol2`、`.xyz`、`.gro`，以及 `.gz` 变体（server 端先解压
  再交给 core）。

![OpenCode 桌面端：agent 在左侧改代码，右侧侧栏用官方 Mol* UI 渲染 aspirin.sdf](docs/opencode-viewer.jpg)

## 打开结构（OpenCode）

- **agent**：`mol_open`（先 `mol_info` 选链/残基）。
- **人类**：
  - **Ctrl+P 文件检索**（即 `/open` 指令）→ 输入文件名 → 选中 `.pdb`/`.cif`/... 条目，会通过 `LinkHandler` 在 Mol* 面板里打开。
  - **Open molecular structure** 命令（系统选文件）。
- **没有 `/mol_open` 斜杠命令**：它的名字会和 agent 工具 `mol_open` 冲突；
  Ctrl+P（即 `/open`）与选文件命令已覆盖人类打开路径。
- **不能从内置文件树打开**：在文件树里点击 `.pdb` 会打开纯文本编辑器。OpenCode 不会把文件树点击路由给插件（注册 `"text"` kind 的 `FileViewer` 会被忽略），所以请用 **Ctrl+P**（`/open`）而不是点文件树。

## 架构

本包是一个包含三部分的 OpenCode 插件：

- **server**（`exports["."]`，`src/server.ts`）：注册 `mol_*` 工具与 `mol4agent`
  RPC。只有这里能看到路径、读取字节、保存场景日志。
- **GUI**（`exports["./gui-experimental"]`，`src/gui/`）：侧边栏 `Panel`，每个
  打开的结构一个 Mol* viewer 标签；另有启动器、选文件命令，以及 `LinkHandler`
  （Ctrl+P 文件搜索，即 `/open`，与 `.pdb` 链接可打开结构）。通过 RPC 跟随场景、
  渲染/回传截图，并从实时 viewer 回答查询。RPC 指向**会话所属 server**
  （`session.server.client`）：窗口的 `ctx.client` 始终是内置本地 server。
- **RPC**（`exports["./rpc"]`，`src/rpc.ts`）：类型化的 `mol4agent` 契约。

core 只接收 `{ data, format, label }` 加 JSON 命令；路径、后缀识别、IO、session
与 UI 全部留在本适配器内。

## 兼容性

需要 **OpenCode 2.2.0 或更新**——`@opencode/plugin/gui` 的窗口 API（`./gui`、
`./gui/file`、`./gui/vite`、panel/RPC 注册）是 `@opencode/plugin` 2.2.0 才引入的。
构建和验证基于 **2.3.0**；本包声明 `@opencode/plugin` peer 依赖 `>=2.2.0 <3.0.0`。

OpenCode v1 无法运行本适配器：v1 是终端 UI，没有 GUI 插件层、没有自定义 RPC、
也没有 DOM/WebGL 供 Mol* 使用。它的 server/TUI 插件无法渲染可交互 3D 页面或返回
渲染好的截图，因此只能移植纯文本的 `mol_info` / `mol_interface` / `mol_fetch` 工具。

### 远程 server 与网页端

OpenCode 2.3 的窗口插件宿主只会从桌面端**内置 server**加载 GUI bundle，并把 GUI
的 `ctx.client` 绑定到该内置 server，即使当前会话属于远程（SSH）server。因此本适配
器把 GUI 当作「会话所属 server」的瘦客户端：

- GUI 的每次 RPC 调用都走 `session.server.client`，并带上会话服务端的 location。
  `mol_open`、样式、聚焦、测量与截图都在会话所属 server 上执行；路径也由该 server
  按会话 workspace 解析。GUI 绝不用客户端操作系统的规则判断/改写路径。
- 在**远程桌面会话**中查看结构时，必须从桌面端走 **SSH 连接**，并同时安装在桌面机
  （全局配置：提供 GUI 与选文件）和远程 server（提供 `mol_*` 工具）。只装在远程时
  agent 能看到工具，但桌面端没有面板：桌面端不会从非内置 server 加载 GUI bundle。
  普通 HTTP server 地址与 `opencode pair` 链接没有 GUI 宿主；浏览器会话只能使用工具
  （见下一节）。
- 「Open molecular structure」系统选文件读取的是**桌面机**上的文件，因此远程会话下
  会禁用。请改用 Ctrl+P 文件检索、点击对话中的 `.pdb`/`.cif` 路径，或让 agent 执行
  `mol_open`；这些方式都会把路径交给会话所属 server 解析。

### 当前局限：网页端只有工具，没有 viewer

Mol* 面板依赖**桌面端的本地 GUI 插件宿主**。`opencode serve` 提供的 OpenCode 2.3
网页端没有 plugin-GUI bridge，不会挂载 `./gui-experimental`：没有侧栏、没有 viewer，
也没有截图目标。server 部分仍然可用——`mol_open` 会在会话所属 server 上记录场景、
`mol_*` 工具照常执行——但由于没有 viewer 渲染或回答，`mol_capture` 与
`mol_inspect` 会超时。查看结构请使用桌面端（本地，或通过 SSH 连接远程 server）；
浏览器会话只能使用工具。

## 工具

| 工具 | 行为 |
|---|---|
| `mol_info` | 摘要链、残基、原子、配体；纯坐标 XYZ 和水分子 GRO 显示为小分子/水而非 polymer；不打开 viewer |
| `mol_inspect` | 读取实时 viewer：总数、按 component 计数、当前零基 `model`/`modelCount`、Mol* `secondaryStructureCounts` 与逐残基 `secondaryStructure`、残基行或带坐标的原子行；表示的 base/visible 颜色；selection/focus 分组与 overlay。`target` 接受任意 selector（可带 `structureId`，含 `{"kind":"secondary-structure","value":"sheet"}`）或 `{"kind":"selection"}` / `{"kind":"focus"}`；`detail` 为 `summary`（默认）/`residues`/`atoms`；`limit` 限制残基行数（默认 200），但不会截断总数与计数 |
| `mol_interface` | 寻找两组链之间的界面残基（PDB 类 ATOM 文件） |
| `mol_fetch` | 下载数据库条目（`entry_id`、`target_path`、`source_db?`）并保存到会话所属 server；RCSB BCIF 会额外读取对应 mmCIF 生成摘要，仍保存 BCIF 文件 |
| `mol_open` | 在侧边栏打开结构或 Mol* 原生 `.molx` 会话并设为活动场景。`.molx` 总会得到独立标签并用 Mol* 原生导入器恢复；结构标签的主结构 id 为 `structure`。多 model 结构可用 `model` 指定初始零基帧（默认 0）。 |
| `mol_add_structure` | 在活动标签追加结构，指定稳定 `id`（默认 `structure-N`）、可选样式与聚焦 |
| `mol_model` | 把已加载结构（`structureId`，默认 `structure`）切到零基 `model` 帧；保留表示、颜色、相机、测量与二级结构 overlay，并等待 viewer 返回 `model`/`modelCount` |
| `mol_list_structures` | 列出活动标签里的结构（id、格式、原子/残基数） |
| `mol_remove_structure` | 按 id 移除结构，不关闭标签 |
| `mol_align` | 把 `target` 叠到 `reference`（默认 `tm-align`，或 `sequence`），可只用一个 auth chain；返回 RMSD/TM-score |
| `mol_tmscore` | 比较两个选择的 TM-score/RMSD，不移动任何结构 |
| `mol_style` | 修改表示/颜色；默认替换当前表示，传 `replace: false` 时叠加。`target` 只限定覆盖范围。`colorParams.value` 只对 `uniform` 生效（CSS 名称、十六进制或整数） |
| `mol_select` | 选择/高亮（可同时聚焦）某个选区 |
| `mol_focus` | 聚焦某个选区或整个结构 |
| `mol_measure` | 添加距离(2)/角度(3)/二面角(4)测量，并基于实时残基中心返回数值 |
| `mol_capture` | 把视口渲染成 PNG 保存到 `.mol4agent/captures/` |
| `mol_export_session` | 用 Mol* 原生 `.molx` 序列化活跃标签并保存。默认 `.mol4agent/sessions/session-<timestamp>.molx`；用 `mol_open` 重新打开。 |

selector 与其他适配器使用相同的 JSON 形状，见 [README.md](README.md)。

### 颜色

`color` 选择 Mol* 的颜色**主题**（`chain-id`、`element-symbol` 等）；
`colorParams.value` 只对 `uniform` 主题生效。单独写 `color: "uniform"` 只是
主题名，不是具体颜色。

`colorParams.value` 接受 CSS 颜色名（`"red"`、`"lightgrey"`）、十六进制
（`"#f00"`、`"#ff000080"`）、`0x` 或裸十六进制（`"0xB0B0B0"`）、
`rgb()`/`rgba()`，或 24 位整数（`16711680`）。alpha 会被接受但忽略。无法解析
的值会在场景更新前被拒绝，`mol_style` 会回显解析后的十六进制颜色，例如
`Applied cartoon / uniform #ff0000 to polymer.`。

常用值：红 `0xff0000`、蓝 `0x0000ff`、白 `0xffffff`、灰 `0x808080`、
浅灰 `0xd3d3d3`。

### 实时查询

`mol_inspect` 是场景工具的读取对应物。它采样运行中的 Mol* 页面，而不是文件或
适配器的命令日志，所以也能看到人在 Mol* 面板里改过的选择或表示。它不改变任何
东西，也不会在重新打开标签时被回放。

```json
{ "detail": "summary" }
{ "target": { "kind": "ligand" }, "detail": "residues", "limit": 50 }
{ "target": { "kind": "secondary-structure", "value": "sheet" }, "detail": "residues" }
{ "target": { "kind": "selection" }, "detail": "atoms" }
{ "target": { "kind": "focus" } }
```

- `summary`（默认）返回总数、按 component 的计数与样式；计数始终覆盖整个目标，
  默认调用就能回答「有多少水 / Cys」，不受行数预算影响。
- 只针对一条 trajectory 时还报告当前零基 `model` 与 `modelCount`。
  `secondaryStructureCounts` 和每个 polymer 残基的 `secondaryStructure` 来自
  已加载结构上的 Mol* `SecondaryStructureProvider`；适配器不会重读 PDB，也不
  自行实现 DSSP。
- `residues` 增加残基行（auth/label 编号与绘制中心）；`atoms` 还列出每个原子的
  坐标，以及格式提供时的 occupancy、B-factor 与 altloc。
- `styles` 按绘制目标的每个表示报告类型、颜色主题（含参数）、尺寸主题、Mol* 是否
  隐藏它，以及 `baseColor`（主题颜色）和 `visibleColor`（叠加后实际颜色）。
  `overlays` 列出 selection marker 与 overpaint 层，`appearance` 给出目标整体的
  base/visible 颜色。
- `target: {"kind":"selection"}` 是选择管理器（人点击产生的选择，或
  `mol_select mode: "select"`）；`focus` 是 Mol* 记录点击位置的 focus 条目。
  `selection.groups` 用来区分多个 disjoint entry。`mol_focus` 只移动镜头，
  不会写入 `focus`。
- GUI 会先显示目标标签并等待场景命令队列排空再回答，所以查询不会描述一个只应用了
  一半的样式。它与 `mol_capture` 一样要求 viewer 标签存在：只有网页端的会话没有
  面板，调用会超时。
- selector 不带 `structureId` 时检查所有已加载结构；多结构场景里加 `structureId`
  可只检查其中一个。

### 多结构、对齐与 TM-score

`mol_add_structure` 向当前标签追加结构并返回 id。selector 用 `structureId` 区分
不同结构里同名的链；省略时 select/focus/inspect 作用于所有结构，measure/label
取第一个匹配。

```json
{ "path": "fixtures/4zqk.pdb", "id": "pd1", "type": "cartoon", "color": "uniform" }
{ "reference": "structure", "target": "pd1", "method": "tm-align", "referenceChain": "B", "targetChain": "A" }
{ "reference": { "kind": "chain", "chain": "B", "structureId": "structure" },
  "target": { "kind": "chain", "chain": "A", "structureId": "pd1" } }
```

`mol_align` 是可回放的 `align` 命令：移动 target 并返回 RMSD/TM-score（`sequence`
只有 RMSD）。`mol_tmscore` 只读，不移动结构。两者都使用 core 的 Mol* TM-align
与 polymer trace 原子（CA/C4'/P）。

### 多 model 与二级结构

多 model 的 PDB/mmCIF 是**一个结构的多条 trajectory 帧**。用
`mol_open({ "model": 4 })`（零基，默认 0）选择初始帧，之后用 `mol_model` 切换：

```json
{ "model": 7 }
{ "structureId": "structure", "model": 7 }
```

`mol_model` 追加可回放的 `{ "op": "model", "structureId", "model" }` 命令，并
等待 GUI 通过 `viewer.execute` 执行后返回 `{ model, modelCount }`。core 修改
Mol* 的 `modelIndex` cell，所以已有表示、颜色、相机、测量与二级结构 overlay 都
保留。越界索引由 core 拒绝，当前帧不变，不会被静默接受。

二级结构由附着在已加载结构上的 Mol* provider 读取。`mol_inspect` 报告
`secondaryStructureCounts` 和逐残基标签；下面的 selector 可一次完成样式/选择/
聚焦/查询：

```json
{ "type": "cartoon", "target": { "kind": "secondary-structure", "value": "sheet" }, "replace": false }
```

表示类型为 `cartoon`、`ball-and-stick`（球 + 键）、`licorice`（纯键 stick）、
`spacefill`、`line`、`point`、`surface`、`gaussian-surface` 与
`molecular-surface`。Mol* 没有独立的 `stick` 类型；用户说 stick 时使用
`licorice`。

### 数据库来源

`mol_fetch` 接收 `entry_id`、`target_path`，以及可选的 `source_db`（默认
`rcsb-pdb`）。`target_path` 与其他路径参数走相同的 server 端规则：绝对路径，或
相对会话 workspace。目标为目录（或以 `/` 结尾）时自动追加来源文件名；无后缀的
路径会补上来源后缀。

| `source_db` | `entry_id` | 保存格式 |
|---|---|---|
| `rcsb-pdb`（默认） | 4 字符 PDB id，例如 `1crn` | `.pdb` |
| `rcsb-cif` | 4 字符 PDB id，例如 `1crn` | `.cif`（mmCIF） |
| `rcsb-bcif` | 4 字符 PDB id，例如 `1crn` | `.bcif`（BinaryCIF） |
| `alphafold` | UniProt accession，例如 `P00533` | `.pdb` |
| `pubchem` | CID（`2244`）或化合物名（`aspirin`） | `.sdf`（3D） |
| `chembl` | ChEMBL id（`CHEMBL25`）或纯数字（`25`） | `.sdf` |

条目 id 的规范化和校验在 core（`@gcszhn/mol4agent-core/sources`）；OpenCode
server 负责 HTTPS 下载，上限 64 MiB、30 秒超时，并先写临时文件再原子替换，失败
的抓取不会留下半个结构。目标文件已存在会被覆盖。AlphaFold 的文件名带版本号，
所以 server 会先通过 AlphaFold JSON API 解析 `0.pdbUrl`，再下载实际文件。

```json
{ "entry_id": "1crn", "target_path": "fixtures/1crn.pdb" }
{ "entry_id": "aspirin", "source_db": "pubchem", "target_path": "fixtures/" }
{ "entry_id": "P00533", "source_db": "alphafold", "target_path": "egfr.pdb" }
```

## 安装

### 从 npm 安装

```sh
opencode plugin add @gcszhn/mol4agent-opencode
```

`plugin add` 会安装包并写入**全局** `opencode.json(c)`，桌面端会在每个窗口加载
其 GUI 部分。可用 `@0.2.0` 固定版本；用 `opencode plugin list` 确认（桌面端
**Settings > Extensions > Plugins** 也可查看）。当 `packages/opencode/package.json`
的版本在 `main` 上变化时会自动发布；未发布的改动请先用下面的本地源码方式。

### 从本地源码安装

```sh
pnpm install
pnpm --filter @gcszhn/mol4agent-core build
pnpm --filter @gcszhn/mol4agent-opencode build
```

`opencode plugin add` 只接受 npm/Git spec；本地源码请在全局配置里直接写目录：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/mol4agent/packages/opencode"
  ]
}
```

server 部分按当前 location 加载；GUI 部分由桌面端从其内置 server 加载（远程安装见
[远程 server 与网页端](#远程-server-与网页端)）。GUI 重新构建后无需重启即可
热更新（`pnpm --filter @gcszhn/mol4agent-opencode build`）；server 改动需要 `/reload`。

### 安装或更新后

建议重启两半，让它们加载新代码：

- **桌面端**：退出并重新打开 OpenCode Desktop。插件宿主在启动时加载
  `./gui-experimental`；只刷新窗口无法加载首次加载失败的新插件。
- **server service**：重启会话所属的 OpenCode 服务（在该主机上执行
  `opencode service restart`）；如果 `opencode serve` 在前台运行，则重启该进程。
  这会重新加载 server 插件与 `mol_*` 工具；`/reload` 只刷新插件配置，安装或
  更新包后完整重启服务更可靠。

本地安装时，退出桌面端也会重启其内置 server。远程安装时两端都要做：本地重启
桌面端，远程 server 重启 OpenCode 服务。

### 远程 server（SSH）：两端都要安装

面板与工具是同一个插件的两半，由两个不同的 OpenCode 进程分别加载。会话位于远程
（SSH）server 时，**两端都要安装插件**，且两端都必须是 **OpenCode v2.2+**：

| 位置 | 提供什么 | 安装方式 |
|---|---|---|
| 桌面机（运行 OpenCode 桌面端） | GUI 半：Mol* 侧栏面板、选文件命令、Ctrl+P `LinkHandler` | 在**桌面机的全局配置**执行 `opencode plugin add @gcszhn/mol4agent-opencode`（或写入本地源码目录） |
| 远程 server（会话所属主机） | server 半：`mol_*` 工具与 `mol4agent` RPC 方法；结构读写与截图都在该 server 上完成 | 在**远程主机**执行同样的 `opencode plugin add ...`（或把源码目录加入它的 `opencode.json(c)`） |

- **仅支持 OpenCode v2。** 两半通过 OpenCode v2 的插件 RPC（`@opencode/plugin/rpc`）
  通信。v1 没有 `@opencode/plugin` RPC 层、没有 GUI 插件 API，也没有 DOM/WebGL，
  本适配器完全无法运行；在 v2 内部，GUI 插件 API 从 2.2.0 才开始提供。
- **必须用 SSH 连接。** 远程查看请使用桌面端的 **SSH server** 入口。普通 HTTP
  server 地址与 `opencode pair` 链接只有工具：浏览器会话没有 plugin-GUI bridge，
  `mol_open` 会记录场景，但没有面板挂载，`mol_capture`/`mol_inspect` 会超时。
  server 端 RPC 本身可以走 HTTP，但 Mol* 面板依赖桌面端的本地 GUI 插件宿主；
  远程查看请用 SSH。
- 两端使用**相同的 mol4agent 版本**，以保证 `mol4agent` RPC 契约一致。
- **只装远程**（仅 server 端）时 agent 能看到 `mol_*` 工具，但没有面板：桌面端只从
  内置本地 server 加载 `./gui-experimental`，不会从远程 server 加载。**只装桌面**
  时能看到面板，但远程 server 上没有工具与 RPC 方法。
- GUI 的每次 RPC 都走 `session.server.client`，所以路径解析、截图、下载都发生在
  远程 server，而不是桌面机。远程会话下系统选文件被禁用；请用 Ctrl+P 文件检索、
  对话中的路径链接，或 `mol_open`。
- 即使装了远程端，浏览器端（`opencode serve`）仍然只有工具；面板依赖桌面端的
  本地 GUI 插件宿主。

## 开发

```sh
pnpm --filter @gcszhn/mol4agent-opencode typecheck
pnpm --filter @gcszhn/mol4agent-opencode test
pnpm --filter @gcszhn/mol4agent-opencode build
```

`test` 会先构建 core，再运行 Node 测试；`build` 产出：

- `dist/index.js` — server 部分（ESM；core 打包，`@opencode/*`/`node:*` external）。
- `dist/gui.cjs` — GUI 部分（单 CommonJS 文件；core + Mol* + React 打包）。
- `dist/rpc.js` — RPC 契约。

## 限制

- OpenCode 的工具结果没有内联图片内容类型，因此 `mol_capture` 返回保存路径
  （加一个 `file` 引用），而不是把 PNG 附加到模型上下文。
- **浏览器会话只有工具。** viewer 面板依赖桌面端的本地 GUI 插件宿主；`opencode
  serve` 网页端没有 plugin-GUI bridge，`mol_open` 只会记录场景，不会挂载 viewer，
  `mol_capture` 与 `mol_inspect` 会超时。Mol* 面板请使用桌面端。
- **内置文件树不能打开结构**：在文件树里点 `.pdb` 会打开文本编辑器。请用
  **Ctrl+P 文件检索**（即 `/open`）或选文件命令。注册 `"text"` kind 的
  `FileViewer` 会被宿主忽略（它只渲染 file view 自己不渲染的 kind）。
- Scene 工具默认作用于**工具调用所在 session** 上次 `mol_open` 的结构；传 `tab`
  （`mol_open` 返回的路径）可指定某个已打开结构。场景按 session 分桶；面板跟随
  当前路由的 session（切换标签页时会自动刷新）。
- `mol_export_session` 需要源 viewer 标签挂载，与 `mol_capture` 相同；45 秒超时。
  用 `mol_open` 打开 `.molx` 也需要目标标签挂载，因为恢复由 GUI 执行。`.molx` 文件
  上限 64 MiB。Mol* 官方视口面板也提供 **Save Session** / **Open** 供人工下载/上传。
- `mol_capture` 需要目标 viewer 标签挂载：它会先激活该标签，若 15 秒内仍无法创建
  viewer（例如窄屏时侧栏未打开）则失败。`mol_inspect` 同样会激活标签并等待命令
  队列排空；若 20 秒内没有 viewer 回答则超时。
- `mol_inspect` 只能描述 viewer 已打开的结构，报告的是 Mol* 已加载的状态；纯文件
  事实请用 `mol_info`。粗粒化（sphere/gaussian）单元没有原子层级，不会列出；
  格式不携带时也没有 `occupancy`/`B-factor`。需要自定义属性的颜色主题可能只返回
  主题名而没有解析后的颜色。`visibleColor` 解析 bundle overpaint 与 selection
  marker；script overpaint、transparency、emissive、substance 尚未解析。
- `mol_align`/`mol_tmscore` 需要 polymer trace 原子（CA/C4'/P）。assembly 的 PDB
  按 Mol* 默认加载（通常是第一个 biological assembly），只这些链可寻址；需要其他
  assembly 时请单独追加结构。多 model 文件仍是一个可切换帧的结构
  （`mol_open model` / `mol_model`），不会产生额外结构。
- 多结构标签把所有结构加载到一个 Mol* 场景。被移除的结构仍保留在场景日志中，
  以便新挂载的 viewer 回放 `remove-structure`；标签淘汰时才释放数据。
- GUI 首次挂载时，面板只列出当前 session 已存储的标签；若活动结构的标签不在
  标签栏里，用 **Molecular viewer** 菜单项重新显示。
- `mol_interface` 只解析 PDB 类 ATOM 记录；`mol_info` 尚不能从原始字节摘要 BCIF；
  `mol_fetch` 会用对应的 RCSB mmCIF 填充 BCIF 的返回摘要。
- `mol_fetch` 需要**会话所属 server** 能访问外网 HTTPS——远程 server 会自己在
  远端下载并保存文件，而不是下载到桌面机。下载上限 64 MiB、30 秒超时；失败的
  抓取不会留下半个文件。PubChem 按 3D SDF（`record_type=3d`）请求，没有 3D 构象
  的化合物会返回 HTTP 404。下载内容按未压缩保存，因此 `.gz` 目标会被拒绝。
- 文件上限 64 MiB（含 gzip 解压后）；需要 WebGL 2。每个 session 最多保留 12 个打开的
  结构标签（淘汰最旧的非活动标签）。
