# @gcszhn/mol4agent-opencode

OpenCode 2 adapter for [mol4agent](../../README.md): an in-harness Mol* 3D viewer
side panel that the agent operates with `mol_*` tools.

- **In-harness preview**: `mol_open` (agent), **Ctrl+P file search** (`/open`)
  via LinkHandler, and the "Open molecular structure" pick-file command (human)
  render a structure in the side panel's official Mol* UI — no external app.
- **Agent-operated page**: `mol_style`, `mol_select`, `mol_focus`, `mol_measure`
  mutate the open page; `mol_info` and `mol_interface` summarize files without a
  viewer.
- **Live-state inspection**: `mol_inspect` reads what the viewer currently shows
  (residues, atoms, coordinates, per-component counts, the current zero-based
  model index and frame count, Mol* secondary structure, representations, base
  and visible colours, and selection overlay colours) straight from the running
  Mol* page, including changes a human made by clicking or through the Mol*
  panel. Read-only; it never parses the file, recomputes DSSP, or changes the
  scene.
- **Multi-model structures**: `mol_open model` selects the initial frame, and
  `mol_model` switches a loaded structure to another zero-based frame without
  losing representations, colours, camera, measurements, or secondary-structure
  overlays.
- **Multi-structure scenes**: `mol_add_structure` adds a structure to the same
  tab; selectors accept `structureId`; `mol_list_structures` and
  `mol_remove_structure` manage them.
- **Alignment and TM-score**: `mol_align` superposes one structure onto another
  with TM-align or sequence alignment; `mol_tmscore` compares two selections
  without moving either.
- **Database fetch**: `mol_fetch` downloads a structure from RCSB PDB
  (PDB/mmCIF/BinaryCIF), AlphaFold DB, PubChem, or ChEMBL and saves it on the
  session's server, ready for `mol_open`.
- **Native Mol* sessions**: `mol_export_session` saves the active tab as a portable
  `.molx` file (structure data, styles, camera, measurements, labels, selections);
  `mol_open` on that path restores it in its own tab. Ctrl+P / the pick-file
  command also open a `.molx` as a session tab.
- **Screenshots**: `mol_capture` renders the viewport to a PNG saved under
  `.mol4agent/captures/`.
- **Tabs keep state**: each structure has its own viewer tab; switching tabs
  keeps its camera, style, and selection. Viewers also survive switching session
  tabs; opening the same session again shows the previous state. Closing a
  structure tab disposes its viewer (closed-session viewers are cleaned up when
  the window unloads).

> **Tip**: every open structure keeps a live Mol* viewer (WebGL context and
> memory) alive across tab/session switches. The adapter keeps at most 12 live
> viewers and releases the oldest hidden one when the cap is exceeded. Open only
> the structures you need, and close the structure tabs when you are done.

- **Same molecular semantics as DSH/ChatGPT**: this adapter passes the same
  `MolFormat`, selectors, commands, inspection requests, and capture semantics
  to `@gcszhn/mol4agent-core`.
- **Formats**: `.pdb`, `.ent`, `.pdbqt`, `.pqr`, `.cif`, `.mmcif`, `.mcif`,
  `.bcif`, `.mol`, `.sdf`, `.sd`, `.mol2`, `.xyz`, `.gro`, and `.gz` variants
  (decoded server-side before core).

![OpenCode desktop: the agent edits code while the side panel renders aspirin.sdf in the official Mol* UI](docs/opencode-viewer.jpg)

## Open a structure (OpenCode)

- **Agent**: `mol_open` (run `mol_info` first to pick chains/residues).
- **Human**:
  - **Ctrl+P file search** (the `/open` command) → type the file name → select the `.pdb`/`.cif`/... entry. It opens in the Mol* panel via the `LinkHandler`.
  - **Open molecular structure** command (system file picker).
- **No `/mol_open` slash command**: its name would collide with the agent tool
  `mol_open`; Ctrl+P (that is, `/open`) and the pick-file command cover the
  human paths.
- **Not the built-in file tree**: clicking a `.pdb` in the file tree opens the plain-text editor. OpenCode does not route file-tree clicks to plugins (a `FileViewer` registered for the `"text"` kind is ignored), so use **Ctrl+P** (`/open`) instead of clicking the tree.

## Architecture

The package is an OpenCode plugin with three parts:

- **server** (`exports["."]`, `src/server.ts`): registers the `mol_*` tools and
  the `mol4agent` RPC. It is the only place that sees paths, reads bytes, and
  stores the scene log.
- **GUI** (`exports["./gui-experimental"]`, `src/gui/`): a side `Panel` with one
  Mol* viewer tab per open structure, the launcher, the pick-file command, and a
  `LinkHandler` (Ctrl+P file search, i.e. `/open`, and `.pdb` links open the
  structure). It follows scenes through RPC, renders/delivers screenshots, and
  answers inspections from the live viewer. It targets each session's own
  server (`session.server.client`), because the window's `ctx.client` is always
  the built-in local server.
- **RPC** (`exports["./rpc"]`, `src/rpc.ts`): the typed `mol4agent` contract.

Core receives only `{ data, format, label }` plus JSON commands; paths, suffix
detection, IO, sessions, and UI all stay in this adapter.

## Compatibility

Requires **OpenCode 2.2.0 or newer** — the `@opencode/plugin/gui` window API
(`./gui`, `./gui/file`, `./gui/vite`, panel/RPC registration) was introduced in
`@opencode/plugin` 2.2.0. Built and verified on **2.3.0**; the package declares a
`@opencode/plugin` peer dependency of `>=2.2.0 <3.0.0`.

OpenCode v1 cannot run this adapter: v1 is a terminal UI with no GUI plugin
layer, no custom RPC, and no DOM/WebGL for Mol*. Its server/TUI plugins cannot
render an interactive 3D page or return a rendered screenshot, so only the
text-only `mol_info` / `mol_interface` / `mol_fetch` tools could be ported.

### Remote servers and the web

OpenCode 2.3 loads a plugin's GUI bundle from, and binds the GUI's `ctx.client`
to, the desktop app's **built-in server**, even while the routed session belongs
to a remote (SSH) server. This adapter treats the GUI as a thin client of the
session's own server:

- Every GUI RPC call uses `session.server.client` and the session's server-side
  location. `mol_open`, styling, focusing, measuring, and capture therefore run
  on the server that owns the session, and paths are resolved there against the
  session's workspace directory. The GUI never interprets a path with the
  client OS's rules.
- To view structures in a **remote desktop session**, connect from the desktop
  app over **SSH** and install the plugin both on the desktop machine (global
  config: provides the GUI and the file picker) and on the remote server
  (provides the `mol_*` tools). A remote-only install shows the tools but no
  panel: the desktop does not load GUI bundles from a non-builtin server. HTTP
  server addresses and `opencode pair` links provide no GUI host; a browser
  session on one is tool-only (see the next section).
- The system file picker ("Open molecular structure") reads files on the
  desktop machine, so it is disabled for remote sessions. Use Ctrl+P file
  search, click a `.pdb`/`.cif` path in the conversation, or ask the agent to
  run `mol_open`; those paths are resolved on the session's server.

### Current limitation: the web UI is tool-only

The Mol* panel depends on the **desktop app's local GUI-plugin host**. The
OpenCode 2.3 web app served by `opencode serve` has no plugin-GUI bridge, so it
never mounts `./gui-experimental`: there is no side panel, no viewer, and no
capture target. The server half still works — `mol_open` records the scene and
the `mol_*` tools run on the session's server — but `mol_capture` and
`mol_inspect` time out because no viewer exists to render or answer. Use the
desktop app (local, or connected to a remote server over SSH) for the viewer; a
browser session is tool-only.

## Tools

| Tool | Behavior |
|---|---|
| `mol_info` | Summarize chains, residues, atoms, ligands. Coordinate-only XYZ and water GRO files are reported as a small molecule/water rather than a polymer. Does not open a viewer. |
| `mol_inspect` | Read the live viewer: totals, per-component counts, the current zero-based `model`/`modelCount`, Mol* `secondaryStructureCounts` and per-residue `secondaryStructure`, residue rows, or per-atom rows with coordinates; representations with base/visible colours; selection/focus groups and overlays. `target` accepts any selector (optionally with `structureId`, including `{"kind":"secondary-structure","value":"sheet"}`) or `{"kind":"selection"}` / `{"kind":"focus"}`; `detail` is `summary` (default), `residues`, or `atoms`; `limit` caps residue rows (default 200) without truncating totals or counts. Blocks until the panel answers. |
| `mol_interface` | Find interface residues between two chain groups (PDB-like ATOM files). |
| `mol_fetch` | Download a database entry (`entry_id`, `target_path`, `source_db?`) and save it on the session's server. RCSB BCIF also reads the matching mmCIF once to fill the returned summary while saving the BCIF file. |
| `mol_open` | Open a structure or a native `.molx` session in the side panel and make it the active scene. A `.molx` always gets its own tab and is restored with Mol*'s native importer; structure tabs use primary id `structure`. For a multi-model structure, `model` chooses the initial zero-based frame (default 0). |
| `mol_add_structure` | Add another structure to the active tab with a stable `id` (default `structure-N`), optional style and focus. |
| `mol_model` | Switch one loaded structure (`structureId`, default `structure`) to a zero-based `model` frame. Keeps representations, colours, camera, measurements, and SS overlays; blocks until the viewer reports `model`/`modelCount`. |
| `mol_list_structures` | List the structures loaded in the active tab (ids, formats, atom/residue counts). |
| `mol_remove_structure` | Remove one structure by id without closing the tab. |
| `mol_align` | Superpose `target` onto `reference` (`tm-align` default, or `sequence`), optionally restricted to one auth chain per structure; returns RMSD/TM-score. |
| `mol_tmscore` | Compute TM-score/RMSD between two selections without moving either structure. |
| `mol_style` | Change representation/color; replaces current representations by default, or overlays with `replace: false`. `target` narrows coverage. `colorParams.value` applies to `uniform` (CSS name, hex, or integer). |
| `mol_select` | Select/highlight (and optionally focus) a selection. |
| `mol_focus` | Focus a selection or the whole structure. |
| `mol_measure` | Add a distance (2), angle (3), or dihedral (4) measurement and report a numeric value from the live residue centres. |
| `mol_capture` | Render the viewport to PNG and save under `.mol4agent/captures/`. |
| `mol_export_session` | Serialize the active tab with Mol*'s native `.molx` serializer and save the file. Defaults to `.mol4agent/sessions/session-<timestamp>.molx`. Reopen it with `mol_open`. |

Selectors are the same JSON shapes as the other adapters:

```json
{"kind":"ligand"}
{"kind":"chain","chain":"A"}
{"kind":"residues","chain":"A","start":10,"end":25}
{"kind":"residue","chain":"A","index":42}
{"kind":"comp","compId":"ATP"}
{"kind":"secondary-structure","value":"sheet"}
```

`secondary-structure` accepts `helix` or `sheet` and works as a target for
`mol_style`, `mol_select`, `mol_focus`, and `mol_inspect`.

Representation types are `cartoon`, `ball-and-stick` (spheres plus sticks),
`licorice` (bond-only sticks), `spacefill`, `line`, `point`, `surface`,
`gaussian-surface`, and `molecular-surface`. Mol* has no separate `stick`
type: say `licorice` when the user wants sticks.

### Colours

`color` selects a Mol* colour **theme** (`chain-id`, `element-symbol`, ...).
`colorParams.value` only affects the `uniform` theme; `color: "uniform"` alone
is a theme name, not a colour.

`colorParams.value` accepts a CSS colour name (`"red"`, `"lightgrey"`), hex
(`"#f00"`, `"#ff000080"`), `0x`/bare hex (`"0xB0B0B0"`), `rgb()`/`rgba()`, or a
24-bit integer (`16711680`). Alpha is accepted but ignored. A value that cannot
be parsed is rejected before the scene changes, and `mol_style` echoes the
resolved hex, for example `Applied cartoon / uniform #ff0000 to polymer.`

Common values: red `0xff0000`, blue `0x0000ff`, white `0xffffff`, grey
`0x808080`, light grey `0xd3d3d3`.

### Inspection

`mol_inspect` is the read counterpart of the scene tools. It samples the
running Mol* page, not the file or the adapter's command log, so it also sees a
selection or representation a human changed in the Mol* panel. It changes
nothing and is never replayed when a tab is reopened.

```json
{ "detail": "summary" }
{ "target": { "kind": "ligand" }, "detail": "residues", "limit": 50 }
{ "target": { "kind": "secondary-structure", "value": "sheet" }, "detail": "residues" }
{ "target": { "kind": "selection" }, "detail": "atoms" }
{ "target": { "kind": "focus" } }
```

- `summary` (default) returns totals, per-component counts, and styles; the
  counts cover the whole target and answer "how many waters / Cys" without a
  row budget.
- For one trajectory, the result also reports the current zero-based `model`
  and its `modelCount`. `secondaryStructureCounts` and each polymer residue's
  `secondaryStructure` come from Mol*'s `SecondaryStructureProvider` on the
  already-loaded structure; the adapter never rereads the PDB or computes its
  own DSSP.
- `residues` adds residue rows with auth and label numbering and the drawn
  centre; `atoms` also lists each atom's coordinates and, when the format has
  them, occupancy, B-factor, and altloc.
- `styles` reports, per representation drawing the target, its type, colour
  theme (with params), size theme, whether Mol* hides it, and both colours that
  matter: `baseColor` from the representation theme and `visibleColor` after
  overlays. `overlays` lists selection markers and overpaint layers with their
  colours, strength, and label. `appearance` reports the same pair for the
  target as a whole.
- `target: {"kind":"selection"}` is the selection manager (what a human
  selected by clicking, or `mol_select` with `mode: "select"`); `focus` is the
  Mol* focus entry for a clicked location. `selection.groups` keeps disjoint
  selection entries distinguishable. `mol_focus` only moves the camera, so it
  does not populate `focus`.
- The GUI reveals the target tab and waits for the scene command queue to drain
  before answering, so a query never describes a half-applied style. It
  reproduces the "viewer tab must be open" limitation of `mol_capture`: a
  browser-only session has no panel, so the call times out.
- A selector without `structureId` inspects every loaded structure; add a
  `structureId` to inspect one structure in a multi-structure scene.

### Multiple structures, alignment, and TM-score

`mol_add_structure` appends a structure to the current tab and returns its id.
Selectors accept `structureId` to disambiguate chains shared by several
structures; without it, select, focus, and inspect apply to every structure,
while measure/label use the first match.

```json
{ "path": "fixtures/4zqk.pdb", "id": "pd1", "type": "cartoon", "color": "uniform" }
{ "reference": "structure", "target": "pd1", "method": "tm-align", "referenceChain": "B", "targetChain": "A" }
{ "reference": { "kind": "chain", "chain": "B", "structureId": "structure" },
  "target": { "kind": "chain", "chain": "A", "structureId": "pd1" } }
```

`mol_align` is a replayable `align` command: it moves the target structure and
returns RMSD/TM-score (or RMSD for `sequence`). `mol_tmscore` is read-only and
never moves either structure. Both use core's Mol* TM-align implementation and
polymer trace atoms (CA/C4'/P).

### Multiple models and secondary structure

A multi-model PDB/mmCIF is one structure with several trajectory frames. Choose
the first frame with `mol_open({ "model": 4 })` (zero-based, default 0) and
switch later frames with `mol_model`:

```json
{ "model": 7 }
{ "structureId": "structure", "model": 7 }
```

`mol_model` appends a replayable `{ "op": "model", "structureId", "model" }`
command and waits until the GUI executes it through `viewer.execute` and
reports `{ model, modelCount }`. Core changes Mol*'s `modelIndex` cell, so the
existing representations, colours, camera, measurements, and
secondary-structure overlays stay in place. An out-of-range index is rejected
by core, leaves the displayed frame unchanged, and is not silently accepted.

Secondary structure is read from Mol*'s provider attached to the loaded
structure. `mol_inspect` reports `secondaryStructureCounts` plus a per-residue
label, and this selector styles/selects/focuses/inspects those residues in one
call:

```json
{ "type": "cartoon", "target": { "kind": "secondary-structure", "value": "sheet" }, "replace": false }
```

### Database sources

`mol_fetch` takes `entry_id`, `target_path`, and an optional `source_db`
(default `rcsb-pdb`). `target_path` follows the same server-side rules as every
other path argument: absolute, or relative to the session workspace. A
directory (or a trailing slash) appends the source file name, and a suffix-less
path gets the source suffix.

| `source_db` | `entry_id` | Saved format |
|---|---|---|
| `rcsb-pdb` (default) | 4-character PDB id, e.g. `1crn` | `.pdb` |
| `rcsb-cif` | 4-character PDB id, e.g. `1crn` | `.cif` (mmCIF) |
| `rcsb-bcif` | 4-character PDB id, e.g. `1crn` | `.bcif` (BinaryCIF) |
| `alphafold` | UniProt accession, e.g. `P00533` | `.pdb` |
| `pubchem` | CID (`2244`) or compound name (`aspirin`) | `.sdf` (3D) |
| `chembl` | ChEMBL id (`CHEMBL25`) or bare number (`25`) | `.sdf` |

Entry ids are normalized and validated in core
(`@gcszhn/mol4agent-core/sources`); the OpenCode server performs the HTTPS
download, caps it at 64 MiB, times out after 30 s, and writes through a
temporary file so a failed fetch leaves no partial structure. Existing targets
are overwritten. AlphaFold file names are versioned, so the server resolves
`0.pdbUrl` through the AlphaFold JSON API before downloading.

```json
{ "entry_id": "1crn", "target_path": "fixtures/1crn.pdb" }
{ "entry_id": "aspirin", "source_db": "pubchem", "target_path": "fixtures/" }
{ "entry_id": "P00533", "source_db": "alphafold", "target_path": "egfr.pdb" }
```

## Install

### From npm

```sh
opencode plugin add @gcszhn/mol4agent-opencode
```

`plugin add` installs the package and writes it to the **global**
`opencode.json(c)`, so the desktop app loads its GUI part in every window.
Pin an exact version with `@0.2.0`, and confirm with `opencode plugin list`
(or **Settings > Extensions > Plugins** in the desktop app). The npm package is
published automatically when `packages/opencode/package.json` changes version on
`main`; use the local checkout path below to test unreleased changes.

### From a local checkout

Build core, then this package:

```sh
pnpm install
pnpm --filter @gcszhn/mol4agent-core build
pnpm --filter @gcszhn/mol4agent-opencode build
```

`opencode plugin add` only accepts npm/Git specs; point the global config at the
checkout directory instead:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/mol4agent/packages/opencode"
  ]
}
```

The server part loads for the current location; the GUI part loads in the
desktop app from its built-in server (see [Remote servers and the
web](#remote-servers-and-the-web) for a remote setup). GUI rebuilds reload in
every window without a restart
(`pnpm --filter @gcszhn/mol4agent-opencode build`); server changes need a
`/reload`.

### After installing or updating

Restart both halves so they load the new code:

- **Desktop app**: quit and reopen OpenCode Desktop. Its plugin host loads the
  `./gui-experimental` bundle at startup; a window reload alone does not pick up
  a newly installed plugin that failed its first load.
- **Server service**: restart the OpenCode service that owns the session
  (`opencode service restart` on that host), or restart the `opencode serve`
  process if it runs in the foreground. This reloads the server plugin and the
  `mol_*` tools; `/reload` refreshes the plugin configuration, but a full service
  restart is the reliable path after installing or updating a package.

For a local install, quitting the desktop app also restarts its built-in server.
For a remote setup, do both: restart the desktop app locally and the OpenCode
service on the remote server.

### Remote servers (SSH): install on both ends

The panel and the tools are two halves of one plugin, loaded by two different
OpenCode processes. For a session on a remote (SSH) server, install the plugin
on **both** machines, and run **OpenCode v2.2+** on both:

| Where | What it provides | Install |
|---|---|---|
| Desktop machine (the OpenCode desktop app) | GUI half: the Mol* side panel, the pick-file command, and the Ctrl+P `LinkHandler` | `opencode plugin add @gcszhn/mol4agent-opencode` (or the checkout path) in the **desktop** global config |
| Remote server (the host that owns the session) | Server half: the `mol_*` tools and the `mol4agent` RPC methods; it reads/writes structures and captures on that server | Run the same `opencode plugin add ...` **on the remote host** (or add the checkout path to its `opencode.json(c)`) |

- **OpenCode v2 only.** The two halves communicate over OpenCode v2's plugin RPC
  (`@opencode/plugin/rpc`). v1 has no `@opencode/plugin` RPC layer, no GUI
  plugin API, and no DOM/WebGL, so this adapter cannot run there at all. Within
  v2, the GUI plugin API starts at 2.2.0.
- **Connect over SSH.** Remote viewing requires the desktop app's **SSH server**
  entry. HTTP server addresses and `opencode pair` links are tool-only: a
  browser session has no plugin-GUI bridge, so `mol_open` records the scene but
  no panel mounts and `mol_capture`/`mol_inspect` time out. The server RPC
  itself is reachable over HTTP, but the Mol* panel requires the desktop app's
  local GUI-plugin host, so use SSH for remote viewing.
- Use the **same mol4agent version** on both ends so the `mol4agent` RPC
  contract matches.
- A **remote-only** install (server only) exposes the `mol_*` tools but no
  panel: the desktop app loads `./gui-experimental` bundles only from its
  built-in local server, never from a remote server. A **desktop-only** install
  shows the panel but has no tools or RPC methods on the remote server.
- The GUI sends every RPC through `session.server.client`, so paths, captures,
  and downloads run on the remote server, not the desktop machine. The system
  file picker is disabled for remote sessions; use Ctrl+P file search,
  conversation links, or `mol_open`.
- The browser app (`opencode serve`) remains tool-only even with a remote
  install; the panel needs the desktop app's local GUI-plugin host.

## Development

```sh
pnpm --filter @gcszhn/mol4agent-opencode typecheck
pnpm --filter @gcszhn/mol4agent-opencode test
pnpm --filter @gcszhn/mol4agent-opencode build
```

`test` builds core first, then runs the Node test runner; `build` produces:

- `dist/index.js` — server part (ESM; core bundled, `@opencode/*`/`node:*` external).
- `dist/gui.cjs` — GUI part (one CommonJS file; core + Mol* + React bundled).
- `dist/rpc.js` — the RPC contract.

## Limitations

- OpenCode tool results have no inline-image content type, so `mol_capture`
  returns the saved path (and a `file` reference) rather than attaching the PNG
  to the model context.
- **A browser session is tool-only.** The viewer panel requires the desktop
  app's local GUI-plugin host; the `opencode serve` web app has no plugin-GUI
  bridge, so `mol_open` records the scene but no viewer mounts and `mol_capture`
  and `mol_inspect` time out. Use the desktop app for the Mol* panel.
- The built-in file tree cannot open a structure: clicking a `.pdb` there opens
  the text editor. Use **Ctrl+P file search** (`/open`) or the pick-file command
  instead. A `FileViewer` for the `"text"` kind is ignored by the host (it only
  renders kinds the file view does not render itself).
- Scene tools target the **tool call's** session last `mol_open` unless you pass
  `tab` (the path `mol_open` returned). Scenes are bucket-per-session; the panel
  follows the routed session (and refreshes when you switch tabs).
- `mol_export_session` needs the source viewer tab to mount, like `mol_capture`;
  it times out after 45 s. `mol_open` on a `.molx` also needs the target tab to
  mount because the GUI performs the restore. `.molx` files are capped at 64 MiB.
  The official Mol* viewport panel also offers **Save Session** / **Open** for
  human download/upload.
- `mol_capture` needs the target viewer tab to mount: it reveals the tab first
  and fails after 15 s if the viewer cannot be created (for example, the side
  panel stays closed on a narrow screen). `mol_inspect` uses the same tab
  reveal and waits for the command queue, then times out after 20 s if no
  viewer answers.
- `mol_inspect` can only describe a structure whose viewer is open. It reports
  what Mol* has loaded, so use `mol_info` for file-only facts. Coarse
  (sphere/gaussian) units have no atom hierarchy and are not listed, and
  `occupancy`/`B-factor` are absent for formats that do not carry them. A colour
  theme needing custom properties may report only the theme name instead of a
  resolved colour. `visibleColor` resolves bundle-based overpaint and the
  selection marker; script-based overpaint, transparency, emissive, and
  substance layers are not resolved yet.
- `mol_align` and `mol_tmscore` need polymer trace atoms (CA/C4'/P). An
  assembly PDB is loaded as Mol* chooses (usually the first biological
  assembly), so only those chains are addressable; add a structure separately
  if you need another assembly. Multi-model files stay one structure with
  switchable frames (`mol_open model` / `mol_model`), not extra structures.
- Multi-structure tabs load each structure into one Mol* scene. A removed
  structure stays in the scene log so a newly mounted viewer can replay its
  `remove-structure` command; its data is released when the tab is evicted.
- On a fresh GUI mount the panel lists the routed session's stored tabs; if the
  active structure's tab is not in the strip, use the **Molecular viewer** menu
  item to reveal it.
- `mol_interface` parses PDB-like ATOM records only; `mol_info` cannot summarize
  BCIF from raw bytes yet. `mol_fetch` fills its BCIF return summary from the
  matching RCSB mmCIF.
- `mol_fetch` needs outbound HTTPS on the **server that owns the session** — a
  remote server downloads and stores the file itself, not the desktop machine.
  Downloads are capped at 64 MiB and time out after 30 s; a failed fetch does
  not write a partial file. PubChem is requested as a 3D SDF (`record_type=3d`),
  so compounds without a 3D conformer return HTTP 404. Downloaded bytes are
  stored uncompressed, so a `.gz` target is rejected.
- Files are capped at 64 MiB (including gzip-decompressed output); WebGL 2 is
  required. A session keeps at most 12 open structure tabs (oldest non-active
  evicted).
