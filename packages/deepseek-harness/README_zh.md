# @gcszhn/mol4agent-deepseekharness

[English](README.md) | 中文

mol4agent 的 DeepSeek Harness（DSH）适配包：右侧栏分子文档预览，agent 可直接操作。

- **结构与会话**：`.pdb`、`.ent`、`.pdbqt`、`.pqr`、`.cif`、`.mmcif`、`.mcif`、
  `.bcif`、`.mol`、`.sdf`、`.sd`、`.mol2`、`.xyz`、`.gro` 以及 Mol* 原生
  `.molx` 会话默认用 Mol* 官方 UI 打开，而不是纯文本。结构后缀也接受 `.gz`
  变体（例如 `.pdb.gz`、`.cif.gz`、`.sdf.gz`），适配器会先解压再交给 core；
  `.molx` 是会话压缩包，按原样打开。预览器的「打开方式」仍可切回代码/纯文本
  （`bcif` 是二进制，没有纯文本回退）。
- **Mol* 原生会话**：`mol_export_session` 写出可移植 `.molx`；`mol_open` 打开
  该 `.molx` 时总会创建自己的 tab，并恢复结构、样式、镜头、测量、标签与选择。
  文件树里的 `.molx` 也走同一个结构预览器。
- **agent 工具**：`mol_info`、`mol_inspect`、`mol_interface`、`mol_fetch`、
  `mol_open`、`mol_model`、`mol_set_assembly`、`mol_add_structure`、`mol_align`、`mol_tmscore`、
  `mol_remove_structure`、`mol_list_structures`、`mol_style`、`mol_select`、
  `mol_focus`、`mol_measure`、`mol_capture`、`mol_export_session`。
- **多结构场景**：一个 tab 页面可同时容纳多个结构，每个都有稳定 id；
  `mol_align` 把 target 叠合到 reference，`mol_tmscore` 只读比较两个选择，
  选择器可用 `structureId` 区分同名链。
- **实时状态查询**：`mol_inspect` 直接从运行中的 Mol* 页面读取当前显示的内容，包括当前零基 model 索引和 frame 总数
  （残基、原子、坐标、按 component 的计数、表示与解析后的颜色），包括人通过
  点击或 Mol* 面板做出的改动。只读；不解析文件，也不改变场景。`notLoaded`
  区分「当前组装没有加载这条链」和「文件里没有这段内容」。
- **生物组装**：`mol_info` 列出文件声明的组装；`mol_open`/`mol_add_structure`
  接受 `assembly: "first" | "all" | <id>`。`"all"` 加载文件 model 的所有链，
  因此默认组装排除的链仍然可达。
- **数据库抓取**：`mol_fetch` 可把 PDB 条目（PDB/mmCIF/BinaryCIF）、AlphaFold
  DB 预测结构、PubChem 化合物和 ChEMBL 小分子下载到工作区，agent 可以直接
  从条目 id 开始，而不需要本地文件。
- **agent 驱动页面**：工具调用被折叠进可持久化的 session projection；打开的
  页面跟随它并应用命令。
- **自动打开**：agent 指定新结构时，通过 session header 的 bridge 打开对应
  预览。
- **截图**：页面渲染 PNG 并回传给阻塞中的工具调用；副本保存到
  `.mol4agent/captures/`。

## 架构

```mermaid
flowchart TB
  subgraph Host["DSH Host"]
    Tools["mol_* 工具"]
    Projection["session projection: mol4agent"]
    CaptureHub["CaptureHub"]
    CaptureCommand["/mol4agent_capture"]
    Prompt["system prompt section"]
  end

  subgraph Browser["DSH web client"]
    Definition["documentPreviews: mol4agent/molstar"]
    Body["MolBody: sidebar.right.tab.document"]
    Bridge["MolBridge: session header"]
    Viewer["Mol* 官方 UI"]
    Cache["按 tab 的 viewer 缓存（LRU 2）"]
  end

  Tools -->|"tool/call 事件"| Projection
  Projection -->|"useProjection('mol4agent')"| Body
  Bridge -->|"openResource(address)"| Definition
  Definition --> Body
  Body --> Viewer
  Body --> Cache
  Body -->|"commands.execute"| CaptureCommand
  CaptureCommand --> CaptureHub
  CaptureHub --> Tools
```

**边界**：所有路径处理都在本适配包——后缀到 `MolFormat`、工作区读取、鉴权、
session、projection、UI。`@gcszhn/mol4agent-core` 只接收字节 + 显式 format。

## Agent 工具

全部是 Host 工具。会改变场景的工具都注册为
`isConcurrencySafe: () => false`。Host 工具主体负责校验参数、为摘要读取文件；
真正驱动页面的是 **projection**：它把记录下来的 `tool/call` 变成 viewer 命令，
所以即使工具卡片滚出视野，页面也会变化。

| 工具 | 参数 | 行为 |
|---|---|---|
| `mol_info` | `path` | 摘要链、残基、原子、配体，以及文件声明的生物组装（`id`、描述、链列表）。不打开 viewer，也不改变场景。 |
| `mol_inspect` | `tab?`、`target?`、`detail?`、`limit?` | 读取实时 viewer：总数、按 component 的计数、残基行、或带坐标的逐原子行，以及绘制该 target 的表示/颜色。`target` 接受任意选择器或 `{"kind":"selection"}` / `{"kind":"focus"}`；结果里的 `styles` 会按绘制该 target 的每个表示列出 `type`、`color` 主题、`size` 主题，以及 `baseColor`（主题色）与 `visibleColor`（叠加 overpaint 和选择标记后的实际颜色）及其 `overlays`；`appearance` 再给出 target 整体的这一对颜色。`{kind:"selection"}` 会逐条列出每个选择项及其残基/原子数。`notLoaded` 解释文件 model 中声明、但当前加载的组装里没有的链/component。`detail` 为 `summary`（默认，含按 component 的计数）、`residues`、`atoms`；`limit` 限制残基行数（默认 200），总数与计数不会被截断。单 trajectory 还会返回 `model`（零基）和 `modelCount`；polymer 残基行和 `secondaryStructureCounts` 会报告 Mol* 从已加载结构得到的 `helix`/`sheet`/`turn`/`bend`/`none`。和 `mol_capture` 一样阻塞等待页面回答。 |
| `mol_interface` | `path`、`chainsA`、`chainsB`、`cutoff?` | 在 PDB-like 文件中找两个链组之间的界面残基（默认 8 Å，0 < cutoff ≤ 30），返回可用于 `mol_style`/`mol_focus` 的区间。 |
| `mol_fetch` | `entry_id`、`target_path`、`source_db?` | 从在线数据库下载结构并保存到 `target_path`。`source_db` 默认 `rcsb-pdb`，见[数据库来源](#数据库来源)。目标为目录（或以 `/` 结尾）时自动追加来源文件名；无后缀的路径补上来源后缀。返回保存路径和结构摘要。 |
| `mol_open` | `path`、`model?`、`assembly?`、`type?`、`color?`、`colorParams?`、`select?`、`focus?` | 按规范化（canonical）的 `/` 分隔绝对路径创建/更新 tab 页面并设为活动 tab。结构文件会发出 `represent`，可选 `select`/`focus`；`model` 选择初始零基 model/frame（默认 0），`assembly` 为 `"first"`（默认）、`"all"`（文件 model 的所有链）或 `mol_info` 中声明的组装 id。`.molx` 路径总会得到独立会话 tab，并用 Mol* 原生导入器恢复；会话自带的样式/镜头/测量保留。 |
| `mol_add_structure` | `tab?`、`path`、`id?`、`assembly?`、`type?`、`color?`、`colorParams?`、`focus?` | 向同一 tab 场景追加结构，不清空已有结构。默认 id 为 `structure-2`、`structure-3`……；`assembly` 同 `mol_open`。结果会回显 id。 |
| `mol_align` | `tab?`、`reference`、`target`、`method?`、`referenceChain?`、`targetChain?` | 用 Mol* TM-align（默认）或序列引导的叠合把 target 叠到 reference；可选链号限制参与叠合的 trace。 |
| `mol_tmscore` | `tab?`、`reference`、`target` | 只读比较两个选择的 TM-align 指标：RMSD、两个 TM-score 和对齐长度；不移动任何结构。选择会归约为聚合物 trace。 |
| `mol_remove_structure` | `tab?`、`structureId` | 追加 `remove-structure`；其他结构保留。 |
| `mol_list_structures` | `tab?` | 列出 tab 中当前结构及其 id、label、format 和请求的 assembly。 |
| `mol_model` | `tab?`、`structureId?`、`model` | 把指定结构切到零基 model/frame。表示、颜色、镜头和 tab 其余状态保持不变。阻塞等待浏览器回报 `model`/`modelCount`。 |
| `mol_set_assembly` | `tab?`、`structureId?`、`assembly` | 把指定结构重建为 `"first"`、`"all"` 或声明的组装 id；id、相邻结构、表示、镜头和叠合变换保持不变。 |
| `mol_style` | `tab?`、`type?`、`color?`、`target?`、`replace?`、`colorParams?` | 给指定 tab（默认活动 tab）追加 `represent`。`replace` 默认 `true`：先清空当前表示再绘制（带 `structureId` 的 target 只清空该结构）；传 `replace: false` 保留已有表示并叠加。`target` 只限定新表示的覆盖范围，不隐含替换或叠加。`colorParams.value` 只对 `uniform` 生效，可传 CSS 名称（`"red"`）、十六进制（`"#ff0000"`）或整数（`16711680`）；非法颜色会被拒绝，结果会回显解析后的十六进制。 |
| `mol_select` | `tab?`、`target`、`mode?`、`focus?` | 追加 `select`；`mode` 为 `select` 或 `highlight`。 |
| `mol_focus` | `tab?`、`target?` | 追加 `focus`；不传 target 聚焦整个结构。 |
| `mol_measure` | `tab?`、`kind`、`targets` | 追加 `measure`；距离 2 个目标，角度 3 个，二面角 4 个。可用时同时返回基于 live residue 中心的数值。 |
| `mol_capture` | `tab?`、`width?`、`height?`、`transparent?` | 阻塞等待目标 tab 回传 PNG（默认 1024×768）；当前模型支持图片时把图片作为附件返回，并在可用时给出 `savedPath`。 |
| `mol_export_session` | `tab?`、`path?` | 用 Mol* 原生 `.molx` 序列化目标 tab 并把文件写入工作区。会话包含已加载的结构数据（含本地文件）、多结构、样式、镜头、测量、标签与选择。默认 `.mol4agent/sessions/session-<timestamp>.molx`；目录或无后缀路径会补 `.molx`。 |

表示别名：`licorice` 是纯键（bond-only）表示（ball-and-stick 关闭原子球）；
`ball-and-stick` 同时显示原子球和键。Mol* 没有独立的原生 `stick` 类型。

`target: {"kind":"secondary-structure","value":"sheet"}`（或 `"helix"`）
选择 Mol* 的 beta/helix 残基，可用于 `mol_style`、`mol_select`、`mol_focus`
和 `mol_inspect`；不会重新读取 PDB。

`path` 是绝对路径，或相对 session 工作目录；`target_path` 规则相同。文件
上限 64 MiB；gzip 解压后同样限制 64 MiB。

tab 页面 id 在所有平台上都是规范化（`/` 分隔）的绝对路径：
`mol_open`/`mol_fetch` 回显 `D:/work/5jds.pdb`，`tab` 既接受该形式，也接受
Windows 原生的 `D:\work\5jds.pdb`。路径 key 的不变量见
[Session projection](#session-projection)。

### 数据库来源

| `source_db` | `entry_id` | 保存格式 |
|---|---|---|
| `rcsb-pdb`（默认） | 4 字符 PDB id，例如 `1crn` | `.pdb` |
| `rcsb-cif` | 4 字符 PDB id，例如 `1crn` | `.cif`（mmCIF） |
| `rcsb-bcif` | 4 字符 PDB id，例如 `1crn` | `.bcif`（BinaryCIF） |
| `alphafold` | UniProt accession，例如 `P00533` | `.pdb` |
| `pubchem` | CID（`2244`）或化合物名（`aspirin`） | `.sdf`（3D） |
| `chembl` | ChEMBL id（`CHEMBL25`）或纯数字（`25`） | `.sdf` |

条目 id 的规范化和校验在 core（`@gcszhn/mol4agent-core/sources`）；Host 负责
HTTPS 下载，上限 64 MiB、30 秒超时，并先写临时文件再原子替换，失败的抓取
不会留下半个结构。目标文件已存在会被覆盖。AlphaFold 的文件名带版本号，所以
Host 会先通过 AlphaFold JSON API 解析 `0.pdbUrl`，再下载实际文件。

`mol_fetch` 示例：

```json
{ "entry_id": "1crn", "target_path": "fixtures/1crn.pdb" }
{ "entry_id": "aspirin", "source_db": "pubchem", "target_path": "fixtures/" }
{ "entry_id": "P00533", "source_db": "alphafold", "target_path": "egfr.pdb" }
```

`mol_info` 示例：

```json
{ "path": "fixtures/1atp.pdb" }
```

`mol_open` 示例：

```json
{
  "path": "fixtures/1atp.pdb",
  "type": "cartoon",
  "color": "chain-id",
  "select": { "kind": "ligand" },
  "focus": true
}
```

`mol_select` 选择器：

```json
{ "kind": "ligand" }
{ "kind": "chain", "chain": "A" }
{ "kind": "residues", "chain": "A", "start": 10, "end": 25 }
{ "kind": "residue", "chain": "A", "index": 42 }
{ "kind": "comp", "compId": "ATP" }
```

界面操作流程：

```json
{ "path": "fixtures/7czd.pdb", "chainsA": ["A"], "chainsB": ["B"], "cutoff": 8 }
```

```json
{ "type": "cartoon", "color": "uniform", "colorParams": { "value": 8421504 } }
```

```json
{ "type": "ball-and-stick", "color": "uniform",
  "colorParams": { "value": 16711680 },
  "target": { "kind": "residues", "chain": "A", "start": 28, "end": 54 } }
```

对返回的每个区间调用最后一条命令，然后对一个中心区间调用 `mol_focus`。

`mol_capture` 返回：

```ts
{
  attachment: ImageAttachmentRef
  width: number
  height: number
  path: string
  savedPath?: string
  imageCapable: boolean
  diagnostics?: Record<string, unknown>
}
```

- 只有 `imageCapable` 为 true 时，图片才会作为工具结果附件；否则文本结果会
  说明附件已生成，并在可用时给出保存路径。
- `savedPath` 为 `<cwd>/.mol4agent/captures/mol4agent-<timestamp>-<id>.png`。
- `diagnostics` 包含浏览器侧的 status/path/命令数量以及 Mol* 层级诊断。

### 工具调用到命令的映射

| 工具 | 场景效果 |
|---|---|
| `mol_open` | 新 `sceneKey`；主 `structures` 条目记录 `assembly`；命令 `[represent, select?]` 或 `[represent, focus?]` |
| `mol_style` | 追加 `{ op: 'represent', style, target?, replace? }` |
| `mol_select` | 追加 `{ op: 'select', target, mode, focus? }` |
| `mol_focus` | 追加 `{ op: 'focus', target? }` |
| `mol_measure` | 追加 `{ op: 'measure', kind, targets }` |
| `mol_add_structure` | 添加 `structures[]` 条目（含 `assembly`）；可选追加目标结构上的 `represent`/`focus` |
| `mol_align` | 追加 `{ op: 'align', reference, target, method?, referenceChain?, targetChain? }` |
| `mol_model` | 追加 `{ op: 'model', structureId, model }`，并添加 pending model 结果 |
| `mol_set_assembly` | 追加 `{ op: 'assembly', structureId, assembly }` |
| `mol_open` model | 在 tab scene 上保存初始零基 `model`，client 直接加载 |
| `mol_remove_structure` | 追加 `{ op: 'remove-structure', structureId }` |
| `mol_list_structures` | 无；只读 projection 中的结构列表 |
| `mol_capture` | 添加 pending 截图项；不产生 viewer 命令 |
| `mol_tmscore` | 添加 pending TM-score 请求；不产生 viewer 命令 |
| `mol_inspect` | 添加 pending 查询项；不产生 viewer 命令 |
| `mol_export_session` | 添加 pending 导出项；页面序列化后由 Host 写 `.molx` |
| `mol_open` `.molx` | 创建以 `.molx` 路径为 key 的 tab，并添加 pending 导入；结果填充该 tab 的结构/会话状态 |
| `mol_interface` | 无；只返回计算出的区间 |
| `mol_fetch` | 无；只下载文件 |
| `mol_info` | 无 |

## Session projection

projection key 是 **`mol4agent`**。它在 Host 注册、从 session 事件折叠，并通过
projection wire 暴露给浏览器。

```ts
interface MolSessionState {
  revision: number
  cwd?: string
  tabs: Record<string, {
    sceneKey: string   // `${canonicalPath}#${callId}`
    path: string       // 规范化的 `/` 分隔绝对路径
    format: MolFormat
    label: string
    structures?: {
      id: string
      path: string
      format: MolFormat
      label: string
      assembly?: string   // "first"、"all" 或声明的 id
    }[]
    commands: MolCommand[]
  }>
  active: string | null   // 规范化的 `/` 分隔绝对路径
  pending: Record<string, {
    callId: string
    path?: string
    width?: number
    height?: number
    transparent?: boolean
  }>
  inspecting: Record<string, {
    callId: string
    path?: string
    target?: InspectTarget
    detail?: InspectDetail
    limit?: number
  }>
}
```

- `mol_open` 添加/替换 `tabs[path]` 并设置 `active`；每个 tab 页面有独立的
  `sceneKey`、结构列表和命令列表。`mol_style`/`mol_select`/`mol_focus`/
  `mol_measure`/`mol_align`/`mol_remove_structure` 折叠进 `tab` 参数（缺省为
  活动 tab）并递增 `revision`；`mol_add_structure` 追加 `structures` 条目，
  并按需追加针对该结构的命令。
- 客户端先按该 tab 请求的 `assembly` 以 id `structure` 加载主结构，再读取并
  追加 `structures` 中后续的结构，最后应用新命令。被移除的结构仍留在 projection 中，以便重放命令日志
  复现同一场景；该 tab 内 id 不能复用。
- `mol_capture` 按 `tab` 参数（缺省为活动 tab）添加 pending 并递增
  `revision`；header bridge 会激活目标 tab 以完成截图。`mol_inspect` 则在
  `inspecting` 下添加对应项：它不产生 viewer 命令，因为页面回答的是当前
  Mol* 状态。只读工具（`mol_info`、`mol_interface`）和非法 selector/format
  参数保持状态不变；文件读取失败时仍可能先创建/切换 tab，随后 Host 工具报错。
- `tool/result` 清除对应的 pending 截图或查询项并递增 `revision`；其他结果
  保持状态不变。
- 相对路径基于 projection 初始化时捕获的 `cwd` 解析。
- tab key 必须**规范化**：`/` 分隔、盘符大写的绝对路径
  （`D:/work/5jds.pdb`）。DSH resource 地址和 Sidebar tab 注册表在所有平台上
  都用 `/` 分隔，body 也从地址反推路径；若用 Host 原生的 Windows 写法
  （`D:\work\5jds.pdb`）做 `tabs`/`active` 的 key，所有 scene 工具查找和
  截图都会静默 miss。`openScene`、`tabOf`、Host 工具侧的 scene 查找和 body
  都通过 `canonicalTabPath`（`src/tab-path.ts`）规范化，`mol_open`/`mol_fetch`
  也回显该形式。
- projection 可重放：只存路径和 JSON 命令，不存字节。
- agent 重新打开该 tab 时 `sceneKey` 变化；只有该 tab 重新加载结构（清掉旧
  measurement/选择样式）并重置自己的命令游标，其他 tab 不受影响。

client 通过 `props.useProjection('mol4agent')` 选择自己的 `tabs[path]`，其中
`path` 是资源地址解析结果经 `canonicalTabPath()` 规范化后的值；文件字节另经
`remote.workspaceFiles.readBytes` 读取，然后调用 `@gcszhn/mol4agent-core`，
传入 `{ data, format, label }`。

## 文档预览

client 注册一个预览实现：

```ts
ctx.documentPreviews.register({
  id: 'mol4agent/molstar',
  extensions: PREVIEW_EXTENSIONS,
  binaryExtensions: ['bcif'],
  priority: 'extension',
  title: () => t('viewer'),
  loading: 'renderer',
  wrap: false,
})
```

- `priority: 'extension'` 让它成为这些后缀的默认渲染器；代码/纯文本仍可在
  「打开方式」里选择。
- body 注册在 `sidebar.right.tab.document` slot，key 为 `mol4agent/molstar`。
- `wrap: false` 表示预览不在 viewer 上方额外包滚动容器；Mol* 自己的 UI 填满
  body。

body 的流程：

1. 从 `dsh-resource://` 地址解析 session path；
2. 后缀映射为 `MolFormat`（适配包逻辑）；
3. 通过 `remote.workspaceFiles.readBytes` 读字节；
4. 创建/复用 Mol* viewer 并调用 `load()`；
5. 跟随 projection，增量应用新命令；
6. 当 `pending` 中有自己的 call 时截图并回传；当 `inspecting` 中有自己的
   call 时用实时 viewer 状态作答并回传。

session header bridge 注册在 `conversation.session.header.utilities`。新
新 tab 或重新打开的 tab 出现时打开对应资源；有 pending capture 时激活目标
tab；session 打开时已经存在的 tab 不会自动打开（用 header 上的 chip 重新打开
活动 tab）。

## 查询链路

```mermaid
sequenceDiagram
  participant LLM
  participant Tool as mol_inspect Host
  participant Hub as InspectHub
  participant Page as MolBody Browser
  participant Viewer as Molstar

  LLM->>Tool: mol_inspect { target, detail, limit }
  Tool->>Hub: wait(session, callId, 20s)
  Page->>Page: projection.inspecting[callId]
  Page->>Viewer: inspect(request)
  Viewer-->>Page: InspectResult
  Page->>Tool: /mol4agent_inspect callId + gzip(base64) 答案
  Tool->>Hub: deliver(session, callId, answer)
  Hub-->>Tool: 结果
  Tool-->>LLM: 格式化后的行与样式
```

`mol_inspect` 是场景工具的读侧对应物，与 `CaptureHub` 共用
`PendingRequests`。答案的大小随 `detail` 增长，所以浏览器用
`CompressionStream` 压缩并 base64 编码成一个命令参数；Host 用 `gunzipSync`
在 16 MiB 上限内解码。viewer 侧的失败（例如该 tab 没有结构）以
`{ ok: false, message }` 回传，变成普通文本结果而不是超时。body 会等在途的
场景命令应用完毕后再回答，因此不会报告只应用了一半的样式。

## 截图链路

```mermaid
sequenceDiagram
  participant LLM
  participant Tool as mol_capture Host
  participant Hub as CaptureHub
  participant Page as MolBody Browser
  participant Viewer as Molstar

  LLM->>Tool: mol_capture
  Tool->>Hub: wait(session, callId, 20s)
  Page->>Page: projection.pending[callId]
  Page->>Viewer: capture({ width, height, transparent })
  Viewer-->>Page: PNG
  Page->>Tool: /mol4agent_capture callId + 图片附件
  Tool->>Hub: deliver(session, callId)
  Hub-->>Tool: image ref
  Tool-->>LLM: 图片附件 / 保存路径
```

`CaptureHub` 用 `sessionId + callId` 作为 waiter key；先于工具等待到达的投递
会缓冲 30 秒。内部命令注册为 `input: { attachments: true }`、
`recordInput: false`。

body 不会在首帧就截图：它先等待画布完成布局、representation 就绪，再在 PNG
仍只有背景色时重试（Windows/ANGLE 在 `mol_open` 之后可能先呈现一帧空画面）。
截图 report 会带上 `visibleContent`；应用 scene 时观察到的命令失败会以
`applyErrors` 写进 `diagnostics`，因此工具的乐观提示无法掩盖客户端拒绝。

## Viewer 行为

- **官方 Mol* UI**：`createPluginUI` + `DefaultPluginUISpec`。viewer 打进
  `client.js`，没有懒加载 chunk。
- **布局**：按 viewer 容器的宽高比选择，而不是浏览器窗口。高容器用 Mol* 的
  `portrait` 布局，宽容器用 `landscape`。官方控制面板组（顶部 sequence、
  左侧 State Tree/Home、右侧 Structure Tools）**默认关闭**
  （`showControls: false`）；点 viewport 上的滑杆按钮展开。Mol* 只在
  `showControls` 为 true 时渲染这些 region。
- **主题**：Mol* 皮肤和画布背景通过全局 `useTheme` slot hook 跟随 DSH 的主题快照。
- **tab 作用域**：每个文档 tab 有独立 viewer、缓存和 projection scene。
  `mol_open` 返回 tab 页面 id（规范化的 `/` 分隔绝对路径）；给
  `mol_style`/`mol_select`/`mol_focus`/`mol_measure`/`mol_capture` 传 `tab`
  即可独立操作该 tab；省略 `tab` 使用最后打开的 tab。切换 tab 保留所有 viewer
  状态；截图会激活目标 tab。
- **tab 缓存**：预览卸载时把整个 Mol* 容器停到隐藏 holder；同一个 tab 重新
  mount 时 reattach + resize，而不是重新读文件。保留最近 2 个 tab；插件卸载
  时统一 dispose。
- **配体保持可见**：全局 `cartoon` 使用 Mol* 的 `polymer-and-ligand` preset。
  默认 `replace` 为 true 时，core 先清空 structure component，再构建任一风格；
  `replace: false` 时则直接叠加，不清空。

## 构建

```sh
pnpm build
# 或：pnpm --filter @gcszhn/mol4agent-core build && pnpm --filter @gcszhn/mol4agent-deepseekharness build
```

产出：

- `lib/host.js` — Host ESM；`@deepseek-ai/*` 和 `node:*` external。
- `lib/client.js` — DSH lazy-CJS browser module，包在
  `window.__ModuleLoader__.load({ id, factory })` 里；内含 Mol* 和官方 UI CSS。

构建通过临时文件 + 原子 rename 写 client/host，页面在重建期间不会读到半截
bundle。

## 安装

本包是面向 DSH 0.4.x（已在 `0.4.0-rc.1` 验证）的 DSH bundle。在本仓库根目录执行：

```sh
cd /path/to/mol4agent
pnpm build
dsh plugin --profile desktop add link:"$PWD/packages/deepseek-harness"
```

`dsh plugin` 会把参数转发给 `~/.dsh/profiles/<profile>` 下的 pnpm。还需要把
`@gcszhn/mol4agent-deepseekharness` 放进该 profile `package.json` 的
`dsh.profile.bundles`（DSH Plugin manager 安装/启用时会自动处理），然后重启
DSH。

npm 形式（0.6.0，已发布）：

```sh
dsh plugin --profile desktop add @gcszhn/mol4agent-deepseekharness@0.6.0
```

当前 Desktop `desktop` profile 已通过 `plugin_manager` 安装，并启用为
`@gcszhn/mol4agent-deepseekharness`。

- Host 变更：重新 build，然后**重启 DSH**（Host 启动时加载 `lib/host.js`）。
- Client 变更：重新 build，然后**刷新页面**；不需要重启。
- package manifest 贡献 `lib/host.js`、`lib/client.js`、locale 字典、图标和
  `cordis.patch.yml`。npm `files` 排除 `src/`、`AGENTS.md` 和构建脚本；
  `prepack` 会先构建。

## 限制

- BCIF 可以渲染，但 `mol_info` 目前还不能从 raw bytes 摘要。
- gzip 变体由适配器解压；压缩前或解压后超过 64 MiB 都会拒绝。浏览器预览
  gzip 需要 `DecompressionStream`。
- 文件上限 64 MiB。
- 3D 画布需要 WebGL 2。
- `mol_capture` 要求结构预览处于打开状态；20 秒超时。**超时不会**产生命令
  记录；只有成功回传时才留下一条内部 `mol4agent_capture` 命令记录。
- `mol_export_session` 需要源 tab 页面打开并挂载（与 `mol_capture` 相同）；
  45 秒超时。用 `mol_open` 打开 `.molx` 也需要页面挂载，因为恢复在浏览器里执行。
  `.molx` 文件上限 64 MiB。Mol* 官方视口面板也提供 **Save Session** / **Open**
  供人工下载/上传。
- `mol_inspect` 同样要求预览处于打开状态（20 秒超时）。它回答的是页面里
  已加载的内容，因此无法查询已经关闭的路径；纯文件事实请用 `mol_info`。
  粗粒化（sphere/gaussian 或低分辨率）unit 没有原子层级，不会列出；
  格式不携带 `occupancy`/`bFactor` 时这两个字段缺省。`colorValue` 通过该
  表示自己的配色主题解析，需要 custom property 的主题可能只给出主题名。
- `mol_style` 默认替换当前表示；叠加（包括带 `target` 的叠加）必须显式传
  `replace: false`，`target` 只限定覆盖范围。多结构场景中给选择器加
  `structureId` 可指定单个结构。标签（label）还没有暴露成工具。
- `mol_align` 会返回 RMSD/TM-score/对齐长度；`mol_tmscore` 不移动任何结构，
  独立比较两个选择。
- 组装选择既可以在加载时提供（`mol_open`/`mol_add_structure` 的 `assembly`），
  也可以用 `mol_set_assembly` 原地切换；后者保留结构 id、表示、镜头和叠合变换。
  `"all"` 构建的是文件 model，而不是把所有声明组装做对称展开后合并，因此当
  某个组装靠对称操作生成时，它可能比单独加载该组装显示的拷贝少。默认
  `"first"` 保持 Mol* 行为；如果漏掉链，`mol_inspect` 会通过 `notLoaded` 报告。
- `mol_interface` 目前只解析 PDB-like ATOM 记录（`pdb`/`pdbqt`/`pqr`）；
  mmCIF/BCIF 的界面计算尚未实现。
- `mol_fetch` 需要 DSH Host 能访问外网 HTTPS。下载上限 64 MiB、30 秒超时；
  抓取失败不会写出半个文件。PubChem 请求的是 3D SDF（`record_type=3d`），
  没有 3D 构象的化合物会返回 HTTP 404。下载内容按未压缩保存，因此 `.gz`
  目标会被拒绝。
- 8 Å cutoff 可能产生很大的界面（7CZD A/B：91 个残基）；想要更干净的图可
  降低 cutoff 或只聚焦一个区间。
- tab 页面 id 是规范化的 `/` 分隔绝对路径；以任一分隔符重新打开同一路径都会
  更新该 tab（新的 `sceneKey`），不会为同一 DSH resource 创建第二个 tab。
- tab 缓存保留 2 个 viewer；关闭 tab 不会立刻释放缓存（由 LRU 或插件卸载
  回收）。
- session 恢复时，已经存在的 tab 不会自动打开；用 header 上的 chip。

## 文件

- Host：`src/host/{index,projection,tools,capture,commands,prompt,paths,interface}.ts`
- Client：`src/client/{index,document,bridge}.tsx`、`src/client/{viewer-cache,locale,core-loader,address}.ts`
- 共享：`src/{formats,state,selector}.ts`
- 包：`package.json`、`cordis.patch.yml`、`locale/{en,zh}.json`、`icon.svg`
- 细节：[docs/DETAIL.md](docs/DETAIL.md)、[Core API](../core/README_zh.md)、
  [架构](../../docs/architecture_zh.md)

English: [README.md](README.md)。
