# Molecular structure preview

For the full tool/API reference, see [../README.md](../README.md).

Open a molecular structure file in the right-sidebar previewer and it renders
in 3D instead of plain text. The agent can then operate the same page through
`mol_*` tools while you watch.

## Manual open

The document previewer lists this viewer as **Structure** for:

`pdb`, `ent`, `pdbqt`, `pqr`, `cif`, `mmcif`, `mcif`, `bcif`, `mol`, `sdf`, `sd`,
`mol2`, `xyz`, `gro`, and every one of those with a `.gz` suffix (for example
`pdb.gz`, `cif.gz`, `sdf.gz`).

It is the default choice for those suffixes. Gzip is decoded by the adapter
before core receives bytes; the decompressed size is capped. The previewer's
**Open with** menu still lists **Code** and **Plain text**, so you can switch
back at any time; `bcif` has no plain-text fallback because its bytes are binary.

The viewer mounts Mol*'s own React UI: viewport controls (reset, screenshot,
settings, selection, fullscreen). The official control-panel set (right
**Structure Tools**, left State Tree/Home, top sequence) **starts closed**
(`showControls: false`); the viewport's sliders button toggles it open. Mol*
renders these regions only while `showControls` is true.

Light/dark follows the DSH theme: the Mol* skin and canvas background switch on
`theme/change`. Switching document tabs parks the live Mol* container and
reattaches it, so camera, representations, and panel state survive a switch
(two most recent tabs are kept; closing the plugin disposes them).

## Agent operation

| Tool | Effect |
|---|---|
| `mol_info` | Reads chains, residues, atoms, ligands, and declared biological assemblies without opening a page |
| `mol_inspect` | Reads the live viewer: current zero-based model index/frame count, Mol* secondary-structure counts/labels, per-component counts, residues, atoms with coordinates, the representations drawing the target, their theme vs visible colour (overpaint + selection marker), and `notLoaded` when the assembly left file content out |
| `mol_interface` | Finds residues within a cutoff between two chain groups (PDB-like files) |
| `mol_fetch` | Downloads a database entry (RCSB PDB, AlphaFold, PubChem, ChEMBL) to a workspace path |
| `mol_open` | Opens a structure or a native Mol* `.molx` session in a tab page (id = absolute path) and makes it active. A structure can select an initial zero-based `model` and an `assembly` (first/all/id); a `.molx` path always gets its own session tab and is restored with Mol*'s native importer; structure tabs use primary id `structure` |
| `mol_model` | Switches one structure to another zero-based model/frame; styles/colours/camera stay intact and the result reports `model`/`modelCount` |
| `mol_set_assembly` | Rebuilds one structure with `first`, `all`, or a declared assembly id; id, neighbours, styles, camera, and alignment transform stay intact |
| `mol_add_structure` | Adds another structure to the tab scene; optional assembly and targeted style/focus |
| `mol_align` | Superposes a target structure onto a reference with TM-align or sequence-guided superposition |
| `mol_tmscore` | Read-only TM-align comparison of two selections; returns RMSD/TM-score/aligned length |
| `mol_remove_structure` | Removes one structure from the tab scene |
| `mol_list_structures` | Lists the tab's active structures |
| `mol_style` | Replaces the representation/theme by default, or overlays one with `replace: false`; `target` narrows coverage |
| `mol_select` | Selects or highlights a chain/residue/ligand/water/ion |
| `mol_focus` | Moves the camera to a selection (or the whole structure) |
| `mol_measure` | Adds a distance, angle, or dihedral between selections and reports the numeric residue-centre value when available |
| `mol_capture` | Returns a PNG of the target tab viewport in the tool result |
| `mol_export_session` | Saves the target tab as a native Mol* `.molx` session file |

`mol_model`, `mol_set_assembly`, `mol_style`, `mol_select`, `mol_focus`, `mol_measure`, `mol_inspect`,
`mol_tmscore`, `mol_add_structure`, `mol_align`, `mol_remove_structure`,
`mol_list_structures`, `mol_capture`, and `mol_export_session` accept `tab`
(the path returned by `mol_open`) and default to the active tab. `mol_open`, `mol_add_structure`,
`mol_style`, `mol_select`, `mol_focus`, `mol_measure`, `mol_model`, `mol_set_assembly`, `mol_align`, and
`mol_remove_structure` write the durable per-tab scene to the Session
projection; each open viewer follows only its own tab; a reopened Session can
restore the last tab scenes. `mol_capture` blocks until the open page delivers
the image through the internal `mol4agent_capture` session command, and
`mol_inspect` blocks until it answers through `mol4agent_inspect` with the
state it is showing right now — including selection and styling the human made
in the Mol* panel. `mol_export_session` blocks until the page serializes the
live viewer with Mol*'s native `.molx` serializer and delivers the bytes through
`mol4agent_export_session`; the Host writes the file. Opening a `.molx` with
`mol_open` creates a tab keyed by the session path and adds a pending import;
the page answers through `mol4agent_import_session`, and the tool result carries
the restored structure list as presentation metadata so the projection fills
that tab's scene log. Both export and `.molx` open need the target viewer tab to
be mounted, like `mol_capture`.

Secondary-structure selectors: `{"kind":"secondary-structure","value":"sheet"}` (or `"helix"`) use Mol*'s own beta/helix queries and the provider already attached to the loaded structure.

Selections are JSON, for example:

```json
{"kind":"ligand"}
{"kind":"chain","chain":"A"}
{"kind":"residues","chain":"A","start":10,"end":25}
{"kind":"comp","compId":"ATP"}
```

## Current limitations

- The structure summary is computed on the Host from bytes; binary CIF (`bcif`)
  can be rendered but has no summary yet.
- `mol_style` replaces the current representations unless `replace: false` is
  passed; overlay a selection (e.g. red sticks on an interface) with
  `target` + `replace: false`. Without `replace: false`, `target` still replaces
  the scene and only narrows the new representation's coverage.
- `mol_interface` currently handles PDB-like ATOM files only.
- Files larger than 64 MiB are refused.
- WebGL 2 is required; a machine without a usable GPU shows a load error.
- Screenshot delivery appears as a short `mol4agent_capture` command row in the
  conversation; an inspection appears as a `mol4agent_inspect` row.
- `mol_inspect` can only describe a structure whose preview tab is open, so a
  file opened only in the text viewer must be opened with `mol_open` first.
  Coarse (sphere/gaussian) units have no atom hierarchy and are not listed.
  `notLoaded` compares the live model hierarchy with the built assembly, so it
  can name chains/components the default assembly left out; reopen with
  `assembly: "all"` or the declared id to load them.
- Assembly selection is available at load time (`mol_open`/`mol_add_structure`)
  and in place with `mol_set_assembly`. `"all"` builds the file model, not a
  symmetry-expanded merge of all declared assemblies.
