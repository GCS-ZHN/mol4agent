/**
 * Agent-facing `mol_*` tools.
 *
 * Every tool either reads a file on the Host (so the model gets a summary
 * without the file's text) or writes an intent into the session projection
 * (so the open browser page changes). The capture tool blocks until the
 * browser delivers a PNG through the internal session command.
 *
 * @module @gcszhn/mol4agent-deepseekharness/host/tools
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-attachment'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import {
  ALIGNMENT_METHODS,
  COLOR_THEMES,
  DEFAULT_INSPECT_LIMIT,
  INSPECT_DETAILS,
  Mol4AgentError,
  REPRESENTATION_TYPES,
  formatColor,
  isInspectDetail,
  parseColor,
  type AlignmentMethod,
  type StructureSummary,
} from '@gcszhn/mol4agent-core/protocol'
import { SOURCE_DATABASES, resolveSource, type ResolvedSource } from '@gcszhn/mol4agent-core/sources'
import { summarizeStructure } from '@gcszhn/mol4agent-core/parse'
import { centerOf, measurementUnit, measurementValue, type Point } from '@gcszhn/mol4agent-core/measure'
import { classifySummaryForDisplay } from '@gcszhn/mol4agent-core/summary'
import { baseNameOf, isMolxFile } from '../formats.ts'
import { canonicalTabPath } from '../tab-path.ts'
import { normalizeSelector } from '../selector.ts'
import { nextStructureId, resolveAddStructureId, structuresOfScene, type MolSceneState, type MolSceneStructure, type MolSessionState } from '../state.ts'
import type { AlignHub } from './align.ts'
import type { ModelHub } from './model.ts'
import type { TmScoreHub } from './tm-score.ts'
import { captureFileName, type CaptureHub } from './capture.ts'
import {
  downloadMoleculeSource,
  FetchTargetError,
  resolveFetchTarget,
  summarizeBcifCounterpart,
} from './fetch.ts'
import { formatInspectResult } from './format-inspect.ts'
import type { InspectHub } from './inspect.ts'
import { findInterfaceResidues, type InterfaceResult } from './interface.ts'
import { resolveMoleculeFile, type ResolvedMoleculeFile } from './paths.ts'
import type { SessionExportHub, SessionImportHub } from './session.ts'
import {
  SessionPathError,
  inspectSessionFile,
  resolveSessionExportPath,
  resolveSessionImportPath,
} from './session-path.ts'

export interface MolToolOptions {
  readonly hub: CaptureHub
  readonly alignHub: AlignHub
  readonly alignTimeoutMs: number
  readonly modelHub: ModelHub
  readonly modelTimeoutMs: number
  readonly tmScoreHub: TmScoreHub
  readonly tmScoreTimeoutMs: number
  readonly inspectHub: InspectHub
  readonly sessionExportHub: SessionExportHub
  readonly sessionImportHub: SessionImportHub
  readonly sessionTimeoutMs: number
  /** Read a tab page scene; defaults to the projection's active tab. */
  readonly sceneOf: (session: Session, tab?: string) => MolSceneState | undefined
  readonly maxFileBytes: number
  readonly fetchTimeoutMs: number
  /** Test seam for the BCIF summary counterpart; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
  readonly captureTimeoutMs: number
  readonly captureWidth: number
  readonly captureHeight: number
  readonly inspectTimeoutMs: number
}

const TAB_HELP = 'Tab page id returned by mol_open (its `/`-separated absolute path). '
  + 'Defaults to the active tab; either separator addresses the same page.'

const SELECTOR_HELP =
  'A StructureSelector object. Examples: {"kind":"ligand"}, {"kind":"protein"}, '
  + '{"kind":"chain","chain":"A"}, {"kind":"residues","chain":"A","start":10,"end":25}, '
  + '{"kind":"residue","chain":"A","index":42}, {"kind":"comp","compId":"ATP"}, '
  + '{"kind":"secondary-structure","value":"sheet"}. '
  + 'Add "structureId" to target one structure when several are loaded.'

const STRUCTURE_ID_HELP =
  'Structure id from mol_open (the primary is "structure") or mol_add_structure. '
  + '1-64 letters, digits, ".", "_" or "-", starting with a letter or digit.'

const ASSEMBLY_HELP =
  'Biological assembly to build: "first" (default, Mol*\'s first declared assembly), '
  + '"all" (every chain in the file model, so no chain is left out), or a declared assembly id '
  + 'from mol_info (for example "2"). Use "all" when mol_inspect reports notLoaded.'

/** Register every molecule tool on the context. */
export function registerTools(ctx: Context, options: MolToolOptions): void {
  ctx.tools.register(defineTool({
    name: 'mol_info',
    description: 'Summarize a molecular structure file (PDB, mmCIF, SDF, MOL2, XYZ, GRO, ...) without opening a viewer. '
      + 'Returns chains, residue/atom counts, and ligands. Use this before choosing chains or residues; '
      + 'never read a whole structure file as plain text.',
    parameters: {
      path: { type: 'string', required: true, description: 'Path to the structure file, absolute or relative to the session working directory.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const file = await resolveMoleculeFile(ctx, agent, args.path, options.maxFileBytes, exec.signal)
      return `${describeFile(file)}\n\nUse mol_open to display it in the sidebar viewer.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_interface',
    description: 'Find interface residues between two chain groups within a distance cutoff (default 8 A). '
      + 'Returns residue ranges usable as mol_style targets. Currently supports PDB-like ATOM files (pdb/pdbqt/pqr).',
    parameters: {
      path: { type: 'string', required: true, description: 'Path to the structure file, absolute or relative to the session working directory.' },
      chainsA: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Chain ids on the first side, e.g. ["A","C"].',
      },
      chainsB: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Chain ids on the second side, e.g. ["B","D"].',
      },
      cutoff: { type: 'number', description: 'Distance cutoff in angstroms (0 < cutoff <= 30). Defaults to 8.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const file = await resolveMoleculeFile(ctx, agent, args.path, options.maxFileBytes, exec.signal)
      if (file.format !== 'pdb' && file.format !== 'pdbqt' && file.format !== 'pqr') {
        throw new ToolArgsError([
          'interface calculation currently supports PDB-like ATOM files (pdb/pdbqt/pqr)',
          `received format: ${file.format}`,
        ])
      }
      const chainsA = args.chainsA.map(chain => chain.trim()).filter(Boolean)
      const chainsB = args.chainsB.map(chain => chain.trim()).filter(Boolean)
      if (chainsA.length === 0 || chainsB.length === 0) {
        throw new ToolArgsError(['chainsA and chainsB must each contain at least one chain id'])
      }
      const cutoff = args.cutoff ?? 8
      if (!(cutoff > 0 && cutoff <= 30)) throw new ToolArgsError(['cutoff must be between 0 and 30 angstroms'])
      return formatInterface(file.label, findInterfaceResidues(file.bytes, { chainsA, chainsB, cutoff }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_fetch',
    description: 'Download a molecular structure from an online database and save it to a path. '
      + 'Use it when the user names a database entry instead of a local file: '
      + 'PDB ids (1crn), AlphaFold UniProt accessions (P00533), '
      + 'PubChem CIDs or names (2244, aspirin), or ChEMBL ids (CHEMBL25). '
      + 'Returns the saved path and a structure summary; use mol_open with that path to display it.',
    parameters: {
      entry_id: {
        type: 'string',
        required: true,
        description: 'Entry id or compound name for source_db. rcsb-pdb/rcsb-cif/rcsb-bcif: 4-character PDB id (1crn); '
          + 'alphafold: UniProt accession (P00533); pubchem: CID (2244) or compound name (aspirin); '
          + 'chembl: ChEMBL id (CHEMBL25).',
      },
      target_path: {
        type: 'string',
        required: true,
        description: 'Destination file path, absolute or relative to the session working directory. '
          + 'A directory or a trailing slash appends the source file name; a path without a suffix gets one.',
      },
      source_db: {
        type: 'string',
        enum: SOURCE_DATABASES,
        description: 'Source database. Defaults to rcsb-pdb.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      let source: ResolvedSource
      try {
        source = resolveSource({ entryId: args.entry_id, sourceDb: args.source_db })
      } catch (error) {
        if (error instanceof Mol4AgentError) throw new ToolArgsError([error.message])
        throw error
      }
      const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
      let targetPath: string
      try {
        targetPath = await resolveFetchTarget(cwd, args.target_path, source)
      } catch (error) {
        if (error instanceof FetchTargetError) throw new ToolArgsError([error.message])
        throw error
      }
      const download = await downloadMoleculeSource({
        source,
        targetPath,
        maxBytes: options.maxFileBytes,
        timeoutMs: options.fetchTimeoutMs,
        signal: exec.signal,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      })
      const file: ResolvedMoleculeFile = {
        absolutePath: targetPath,
        format: source.format,
        label: baseNameOf(targetPath),
        bytes: download.bytes,
      }
      const tabPath = canonicalTabPath(targetPath)
      const summaryOverride = await summarizeBcifCounterpart({
        source,
        maxBytes: options.maxFileBytes,
        signal: exec.signal,
        timeoutMs: options.fetchTimeoutMs,
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      })
      return `Downloaded ${source.description} from ${download.url}\n`
        + `saved: ${tabPath} (${download.bytes.byteLength} bytes)\n\n`
        + describeFile(file, summaryOverride)
        + `\n\nUse mol_open with path "${tabPath}" to display it.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_open',
    description: 'Open a molecular structure or a native Mol* .molx session in a new or existing tab page '
      + '(keyed by its canonical `/`-separated absolute path) and make it the active tab. '
      + 'A .molx open always creates/uses its own session tab and restores the bundled structures, '
      + 'representations, colours, camera, measurements, labels, and selections. '
      + 'For a multi-model structure, pass model (zero-based; default 0) to choose the initial model; '
      + 'assembly chooses the biological assembly (first, all, or a declared id). '
      + 'The page opens automatically and the result includes the tab page id. Optionally set the '
      + 'representation/color and highlight a selection.',
    parameters: {
      path: { type: 'string', required: true, description: 'Structure or .molx session path, absolute or relative to the session working directory.' },
      model: { type: 'number', description: 'Zero-based model index to display for a multi-model structure. Defaults to 0.' },
      type: { type: 'string', enum: REPRESENTATION_TYPES, description: 'Optional representation type; `licorice` means bond-only sticks, `ball-and-stick` shows spheres plus sticks. Defaults to the adapter preset for a structure and leaves the session style alone for .molx.' },
      color: { type: 'string', enum: COLOR_THEMES, description: 'Optional color theme; defaults to chain-id for a structure and leaves the session style alone for .molx.' },
      colorParams: { type: 'json', description: 'Optional color theme params. For a uniform color pass {"value": "red"}, {"value": "#ff0000"}, or {"value": 16711680}.' },
      select: { type: 'json', description: `Optional selection to highlight after loading. ${SELECTOR_HELP}` },
      focus: { type: 'boolean', description: 'Focus the camera on the selection (or the whole structure when no selection is given).' },
      assembly: { type: 'string', description: ASSEMBLY_HELP },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          session: { type: 'json' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => (value.session === undefined
        ? {}
        : { mol4agentImport: value.session }) as never,
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      if (args.select !== undefined) assertSelector(args.select)
      if (args.colorParams !== undefined) assertColorParams(args.colorParams)
      if (isMolxFile(args.path)) {
        const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
        let sourcePath: string
        try {
          sourcePath = resolveSessionImportPath(cwd, args.path)
        } catch (reason) {
          throw new ToolArgsError([reason instanceof Error ? reason.message : String(reason)])
        }
        let info
        try {
          info = await inspectSessionFile(sourcePath, options.maxFileBytes)
        } catch (reason) {
          throw new ToolArgsError([reason instanceof Error ? reason.message : String(reason)])
        }
        const answer = await options.sessionImportHub.wait(
          agent.id,
          String(exec.callId),
          options.sessionTimeoutMs,
          exec.signal,
        )
        if (!answer.ok) throw new ToolArgsError([answer.message])
        const tab = canonicalTabPath(info.absolutePath)
        const structures = answer.structures.map(structure => ({
          id: structure.id,
          path: structure.path,
          label: structure.label,
          format: structure.format,
        }))
        const list = structures.length === 0
          ? 'the session contains no molecular structures'
          : structures.map(structure => `- ${structure.id}: ${structure.label} (${structure.format})`).join('\n')
        return {
          text: `Opened Mol* session ${tab} (${answer.size > 0 ? answer.size : info.size} bytes, Mol* ${answer.version}).\n`
            + `${structures.length} structure${structures.length === 1 ? '' : 's'} restored:\n${list}\n`
            + 'Pass the tab path as tab to operate this page after opening another.',
          session: {
            tab,
            sourcePath,
            version: answer.version,
            size: answer.size > 0 ? answer.size : info.size,
            structures,
          },
        }
      }
      const file = await resolveMoleculeFile(ctx, agent, args.path, options.maxFileBytes, exec.signal)
      const model = args.model ?? 0
      let modelCount = 1
      try {
        modelCount = summarizeStructure({ data: file.bytes, format: file.format, label: file.label }).modelCount
      } catch {
        // BCIF has no adapter-side summary; the viewer will validate it.
      }
      if (!Number.isInteger(model) || model < 0 || model >= modelCount) {
        throw new ToolArgsError([
          `model index ${model} is out of range`,
          `${file.label} has ${modelCount} model${modelCount === 1 ? '' : 's'} (0-${modelCount - 1})`,
        ])
      }
      const assembly = assertAssembly(file, args.assembly)
      return {
        text: `${describeFile(file)}\n\nModel index ${model} selected (zero-based). Assembly: ${assembly}.\n\n<viewer>Opened in the sidebar preview. Tab page: ${escapeAttribute(canonicalTabPath(file.absolutePath))}. Primary structure id: structure. Pass the tab path as tab to operate this page after opening another.</viewer>`,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_add_structure',
    description: 'Add another structure to the active viewer scene without replacing the current one. '
      + 'The structure gets a stable id for selectors and mol_align. Optionally choose its biological assembly. '
      + 'Returns the id and a structure summary.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      path: { type: 'string', required: true, description: 'Structure file path, absolute or relative to the session working directory.' },
      id: { type: 'string', description: `Optional structure id. ${STRUCTURE_ID_HELP} Defaults to the next "structure-N".` },
      type: { type: 'string', enum: REPRESENTATION_TYPES, description: 'Optional initial representation for this structure; `licorice` means bond-only sticks. Defaults to the standard cartoon preset.' },
      color: { type: 'string', enum: COLOR_THEMES, description: 'Optional color theme for this structure.' },
      colorParams: { type: 'json', description: 'Optional color theme params; colorParams.value applies to uniform.' },
      focus: { type: 'boolean', description: 'Focus the camera on the newly added structure.' },
      assembly: { type: 'string', description: ASSEMBLY_HELP },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'adding a structure')
      const file = await resolveMoleculeFile(ctx, agent, args.path, options.maxFileBytes, exec.signal)
      const resolved = resolveAddStructureId(scene, String(exec.callId), args.id)
      if (resolved.id === undefined) throw new ToolArgsError([resolved.error])
      const id = resolved.id
      if (args.colorParams !== undefined) assertColorParams(args.colorParams)
      const assembly = assertAssembly(file, args.assembly)
      return `${describeFile(file)}\n\nAdded to the scene as structure id "${id}" (assembly ${assembly}). `
        + 'Use this id in selectors ({"kind":"chain","chain":"A","structureId":"' + id + '"}) '
        + 'and in mol_align. The tab page remains ' + escapeAttribute(scene.path) + '.'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_align',
    description: 'Superpose one loaded structure onto another with Mol* TM-align or sequence-guided '
      + 'superposition. Optional chains restrict the alignment to one auth chain per structure. '
      + 'The target structure is moved; the reference stays fixed.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      reference: { type: 'string', required: true, description: STRUCTURE_ID_HELP },
      target: { type: 'string', required: true, description: `Structure to move onto the reference. ${STRUCTURE_ID_HELP}` },
      method: { type: 'string', enum: ALIGNMENT_METHODS, description: 'Alignment method. Defaults to tm-align.' },
      referenceChain: { type: 'string', description: 'Optional auth chain id in the reference structure.' },
      targetChain: { type: 'string', description: 'Optional auth chain id in the target structure.' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'aligning structures')
      const structures = activeStructuresOf(scene)
      if (!structures.some(structure => structure.id === args.reference)) {
        throw new ToolArgsError([`no loaded structure with id "${args.reference}"`, 'use mol_list_structures to see ids'])
      }
      if (!structures.some(structure => structure.id === args.target)) {
        throw new ToolArgsError([`no loaded structure with id "${args.target}"`, 'use mol_list_structures to see ids'])
      }
      if (args.reference === args.target) throw new ToolArgsError(['reference and target must be different structures'])
      const method: AlignmentMethod = args.method ?? 'tm-align'
      const reference = structures.find(structure => structure.id === args.reference)!
      const target = structures.find(structure => structure.id === args.target)!
      await assertChain(ctx, agent, reference, args.referenceChain, options.maxFileBytes, exec.signal)
      await assertChain(ctx, agent, target, args.targetChain, options.maxFileBytes, exec.signal)
      const scope = [
        args.referenceChain === undefined ? undefined : `reference chain ${args.referenceChain}`,
        args.targetChain === undefined ? undefined : `target chain ${args.targetChain}`,
      ].filter(Boolean).join(', ')
      let delivery
      try {
        delivery = await options.alignHub.wait(agent.id, String(exec.callId), options.alignTimeoutMs, exec.signal)
      } catch (reason) {
        throw new ToolArgsError([reason instanceof Error ? reason.message : String(reason)])
      }
      if (!delivery.ok) throw new ToolArgsError([delivery.error])
      const result = delivery.result
      const scores = [
        `RMSD ${result.rmsd.toFixed(2)} A`,
        `${result.alignedLength} aligned ${result.method === 'tm-align' ? 'residues' : 'atoms'}`,
        ...(result.tmScoreA === undefined
          ? []
          : [`TM-score ${result.tmScoreA.toFixed(4)}/${result.tmScoreB?.toFixed(4) ?? 'n/a'}`]),
      ].join(', ')
      return `Aligned ${args.target} onto ${args.reference} with ${method}${scope === '' ? '' : ` (${scope})`}: ${scores}. `
        + 'Use mol_capture to inspect the superposition.'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_tmscore',
    description: 'Compute TM-score and RMSD between two selections without moving either structure. '
      + 'This is a read-only comparison: it does not align the scene, so use it to score arbitrary '
      + 'chains or regions, aligned or not. Both selections are reduced to polymer trace atoms (CA/C4\'/P).',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      reference: { type: 'json', required: true, description: `Reference selection. ${SELECTOR_HELP}` },
      target: { type: 'json', required: true, description: `Target selection. ${SELECTOR_HELP}` },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'computing a TM-score')
      assertSelector(args.reference)
      assertSelector(args.target)
      let delivery
      try {
        delivery = await options.tmScoreHub.wait(agent.id, String(exec.callId), options.tmScoreTimeoutMs, exec.signal)
      } catch (reason) {
        throw new ToolArgsError([reason instanceof Error ? reason.message : String(reason)])
      }
      if (!delivery.ok) throw new ToolArgsError([delivery.message])
      const result = delivery.result
      return `TM-align (${result.reference} vs ${result.target}): RMSD ${result.rmsd.toFixed(2)} A, `
        + `TM-score ${result.tmScoreA.toFixed(4)}/${result.tmScoreB.toFixed(4)}, `
        + `${result.alignedLength} aligned residues (${result.referenceAtoms} vs ${result.targetAtoms} trace atoms). `
        + 'No structure was moved.'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_remove_structure',
    description: 'Remove one structure from the active viewer scene. The other structures and the tab page remain.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      structureId: { type: 'string', required: true, description: STRUCTURE_ID_HELP },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'removing a structure')
      if (!structuresOfScene(scene).some(structure => structure.id === args.structureId)) {
        throw new ToolArgsError([`no loaded structure with id "${args.structureId}"`, 'use mol_list_structures to see ids'])
      }
      const active = activeStructuresOf(scene).some(structure => structure.id === args.structureId)
      const last = scene.commands.at(-1)
      const folded = last?.op === 'remove-structure' && last.structureId === args.structureId
      if (!active && !folded) {
        throw new ToolArgsError([`structure "${args.structureId}" is already removed`, 'use mol_list_structures to see ids'])
      }
      return `Removed structure "${args.structureId}" from ${scene.label}.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_list_structures',
    description: 'List the structures currently loaded in a viewer tab page with their ids, labels, and formats. '
      + 'Use it after a conversation resume or before mol_align/mol_remove_structure.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'listing structures')
      const structures = activeStructuresOf(scene)
      return `<structures tab="${escapeAttribute(scene.path)}">\n`
        + structures
          .map((structure, index) => {
            const assembly = structure.assembly === undefined ? '' : `, assembly ${structure.assembly}`
            return `${index === 0 ? '*' : '-'} ${structure.id}: ${structure.label} (${structure.format}${assembly})`
          })
          .join('\n')
        + '\n</structures>'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_export_session',
    description: 'Save the active viewer tab page as a native Mol* .molx session file. '
      + 'The session includes the loaded structure data (also local files), multiple structures, '
      + 'representations, colours, visibility, camera, measurements, labels, and selections. '
      + 'Use it to preserve or hand off an interactive scene; reopen the `.molx` with mol_open '
      + 'or the official Mol* Open/Session controls.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      path: {
        type: 'string',
        description: 'Destination .molx path, absolute or relative to the session working directory. '
          + 'Defaults to .mol4agent/sessions/session-<timestamp>.molx. A directory or a path without '
          + 'a suffix gets .molx appended.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          size: { type: 'number', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Saved the ${value.size}-byte Mol* session to ${value.path}.`,
      }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'exporting a session')
      const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
      let targetPath: string
      try {
        targetPath = resolveSessionExportPath(cwd, args.path)
      } catch (reason) {
        if (reason instanceof SessionPathError) throw new ToolArgsError([reason.message])
        throw reason
      }
      const delivery = await options.sessionExportHub.wait(
        agent.id,
        String(exec.callId),
        options.sessionTimeoutMs,
        exec.signal,
      )
      if (!delivery.ok) throw new ToolArgsError([delivery.message])
      const bytes = delivery.bytes
      if (bytes.byteLength > options.maxFileBytes) {
        throw new ToolArgsError([
          `the session is too large to save (${bytes.byteLength} bytes; limit ${options.maxFileBytes})`,
          'close the tab and export a smaller scene, or raise the adapter limit',
        ])
      }
      try {
        await mkdir(dirname(targetPath), { recursive: true })
        const safeCallId = String(exec.callId).replace(/[^A-Za-z0-9_-]/gu, '')
        const temporary = `${targetPath}.${safeCallId || 'export'}.tmp`
        await writeFile(temporary, bytes, { signal: exec.signal })
        await rename(temporary, targetPath)
      } catch (reason) {
        throw new ToolArgsError([
          `could not write ${targetPath}: ${reason instanceof Error ? reason.message : String(reason)}`,
        ])
      }
      return { path: targetPath, size: bytes.byteLength }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_model',
    description: 'Switch the displayed model/frame of one loaded multi-model structure. '
      + 'Model indexes are zero-based; switching keeps the representation, colours, camera, measurements, '
      + 'secondary structure, and the rest of the tab intact. '
      + 'Use mol_inspect after switching to read the current model coordinates and styles.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      structureId: { type: 'string', description: `Structure id whose model changes. Defaults to "structure". ${STRUCTURE_ID_HELP}` },
      model: { type: 'number', required: true, description: 'Zero-based model/frame index, e.g. 0 for the first model or 9 for the tenth.' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'switching models')
      const structureId = args.structureId ?? 'structure'
      if (!activeStructuresOf(scene).some(structure => structure.id === structureId)) {
        throw new ToolArgsError([`no loaded structure with id "${structureId}"`, 'use mol_list_structures to see ids'])
      }
      if (!Number.isInteger(args.model) || args.model < 0) {
        throw new ToolArgsError(['model must be a non-negative integer'])
      }
      let delivery
      try {
        delivery = await options.modelHub.wait(agent.id, String(exec.callId), options.modelTimeoutMs, exec.signal)
      } catch (reason) {
        // A timeout or cancellation is an environment/rendezvous failure, not a
        // bad argument: keep it out of ToolArgsError so callers do not retry
        // with different arguments.
        throw reason instanceof Error ? reason : new Error(String(reason))
      }
      if (!delivery.ok) throw new Error(delivery.error)
      return `Switched ${structureId} to model index ${delivery.model} `
        + `(${delivery.model + 1} / ${delivery.modelCount}, zero-based index ${delivery.model}). `
        + 'Use mol_inspect to read the current coordinates and styles.'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_set_assembly',
    description: 'Rebuild one loaded structure with another biological assembly, keeping its id, '
      + 'neighbouring structures, representations, camera pose, and alignment transform. '
      + 'Use mol_info to see the declared assembly ids and mol_inspect notLoaded to find chains '
      + 'the current assembly left out.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      structureId: { type: 'string', description: `Structure id whose assembly changes. Defaults to "structure". ${STRUCTURE_ID_HELP}` },
      assembly: { type: 'string', required: true, description: ASSEMBLY_HELP },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'switching assemblies')
      const structureId = args.structureId ?? 'structure'
      const structure = activeStructuresOf(scene).find(item => item.id === structureId)
      if (structure === undefined) {
        throw new ToolArgsError([`no loaded structure with id "${structureId}"`, 'use mol_list_structures to see ids'])
      }
      if (typeof args.assembly !== 'string' || args.assembly.trim() === '') {
        throw new ToolArgsError(['assembly must be "first", "all", or a declared assembly id'])
      }
      let assembly = args.assembly.trim()
      if (!isMolxFile(structure.path)) {
        const file = await resolveMoleculeFile(ctx, agent, structure.path, options.maxFileBytes, exec.signal)
        assembly = assertAssembly(file, assembly)
      }
      return `Switched structure "${structureId}" to assembly ${assembly}. `
        + 'Use mol_inspect to read the new hierarchy and styles.'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_style',
    description: 'Change the representation or color theme of a molecular viewer tab page. '
      + 'Replaces the current representations by default; pass replace:false to overlay a new style on top. target narrows which part the new representation covers.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      type: { type: 'string', enum: REPRESENTATION_TYPES, description: 'Representation type. `licorice` means bond-only sticks; `ball-and-stick` shows spheres plus sticks.' },
      color: { type: 'string', enum: COLOR_THEMES, description: 'Color theme, e.g. chain-id, element-symbol, residue-name.' },
      target: { type: 'json', description: `Optional selection the new representation covers; it does not imply replace or overlay. ${SELECTOR_HELP}` },
      replace: { type: 'boolean', description: 'Defaults to true: clear the current representations before drawing. Pass false to keep them and overlay the new style.' },
      colorParams: { type: 'json', description: 'Optional color theme params. For a uniform color pass {"value": "red"}, {"value": "#ff0000"}, or {"value": 16711680}.' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'styling it')
      if (args.target !== undefined) assertSelector(args.target)
      if (args.colorParams !== undefined) assertColorParams(args.colorParams)
      const color = resolvedColorOf(args.colorParams)
      const style = [args.type ?? 'cartoon', args.color ?? 'chain-id'].join(' / ')
        + (color === undefined ? '' : ` ${color}`)
      const scope = args.target === undefined ? scene.label : `${scene.label} (${describeSelector(args.target)})`
      return `Applied ${style} to ${scope}.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_select',
    description: 'Select, highlight, or focus part of a structure tab page. '
      + 'Use a StructureSelector; the selection is rendered in the open viewer.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      target: { type: 'json', required: true, description: SELECTOR_HELP },
      mode: { type: 'string', enum: ['select', 'highlight'], description: 'Selection mode. Defaults to select.' },
      focus: { type: 'boolean', description: 'Move the camera to the selection.' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'selecting')
      assertSelector(args.target)
      const mode = args.mode ?? 'select'
      return `${mode === 'highlight' ? 'Highlighted' : 'Selected'} ${describeSelector(args.target)} in ${scene.label}${args.focus === true ? ' and focused the camera' : ''}.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_focus',
    description: 'Move the camera to a selection, or to the whole structure when target is omitted. '
      + 'Use it to frame an interface after styling it.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      target: { type: 'json', description: `Optional selection to focus. ${SELECTOR_HELP}` },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'focusing')
      if (args.target !== undefined) assertSelector(args.target)
      return args.target === undefined
        ? `Focused ${scene.label}.`
        : `Focused ${describeSelector(args.target)} in ${scene.label}.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_measure',
    description: 'Add a distance, angle, or dihedral measurement between exactly 2/3/4 selections in a tab page. '
      + 'Returns a numeric value computed from live residue centres when available. '
      + 'Use chain/residue/residues/comp/schema selectors, not semantic categories or raw coordinates.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      kind: { type: 'string', required: true, enum: ['distance', 'angle', 'dihedral'], description: 'Measurement kind.' },
      targets: {
        type: 'array',
        required: true,
        description: `2 targets for distance, 3 for angle, 4 for dihedral. ${SELECTOR_HELP}`,
        items: { type: 'json' },
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'measuring')
      const needed = args.kind === 'distance' ? 2 : args.kind === 'angle' ? 3 : 4
      if (args.targets.length !== needed) {
        throw new ToolArgsError([`${args.kind} needs exactly ${needed} targets, received ${args.targets.length}`])
      }
      for (const target of args.targets) assertMeasurementSelector(target)
      const callId = String(exec.callId)
      let numeric = ''
      try {
        const answers = await Promise.all(args.targets.map((_target, index) =>
          options.inspectHub.wait(
            agent.id,
            `${callId}:measure:${index}`,
            options.inspectTimeoutMs,
            exec.signal,
          )))
        const centers: Point[] = []
        for (const answer of answers) {
          if (!answer.ok) throw new Error(answer.message)
          const center = centerOf(answer.result)
          if (center === undefined) throw new Error('the target had no residue centre')
          centers.push(center)
        }
        const value = measurementValue(args.kind, centers)
        if (value !== undefined && Number.isFinite(value)) {
          numeric = `: ${value.toFixed(2)} ${measurementUnit(args.kind)} (residue centres)`
        }
      } catch {
        // The measurement is already in the scene; a missing numeric probe is
        // optional and must not turn a successful command into an error.
      }
      return `Added a ${args.kind} measurement${numeric} to ${scene.label}.`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_inspect',
    description: 'Read what the molecular viewer currently shows: residue/atom identity, coordinates, '
      + 'per-component counts (waters, ligands, amino-acid types), the current zero-based model '
      + 'index and trajectory frame count, Mol* secondary structure (helix/sheet/turn/bend/none) '
      + 'from the loaded structure, and how the target is drawn (representation type, colour theme, '
      + 'size theme, resolved colour). Answers come from the live Mol* page, so they include changes '
      + 'a human made by clicking or through the Mol* panel. Use it instead of parsing the structure '
      + 'file or recomputing secondary structure. Read-only: it changes nothing.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      target: {
        type: 'json',
        description: 'What to inspect. Omit for the whole structure. Accepts any selector, '
          + `plus {"kind":"selection"} for what is currently selected and {"kind":"focus"} for the last clicked location. ${SELECTOR_HELP}`,
      },
      detail: {
        type: 'string',
        enum: INSPECT_DETAILS,
        description: 'summary = totals, per-component counts, and styles; residues = also residue rows; '
          + 'atoms = residue rows with per-atom coordinates. Defaults to summary.',
      },
      limit: {
        type: 'integer',
        description: `Maximum residue rows to return. Defaults to ${DEFAULT_INSPECT_LIMIT}; totals and counts are never truncated.`,
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'inspecting')
      if (args.target !== undefined) assertInspectTarget(args.target)
      if (args.detail !== undefined && !isInspectDetail(args.detail)) {
        throw new ToolArgsError([`detail must be one of ${INSPECT_DETAILS.join(', ')}`])
      }
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
        throw new ToolArgsError(['limit must be a positive integer'])
      }
      const answer = await options.inspectHub.wait(
        agent.id,
        String(exec.callId),
        options.inspectTimeoutMs,
        exec.signal,
      )
      if (!answer.ok) return `Could not inspect ${scene.label}: ${answer.message}`
      return formatInspectResult(answer.result)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mol_capture',
    description: 'Capture a molecular viewer tab page viewport as a PNG and attach it to this tool result. '
      + 'Use it to visually verify a view or show a figure to the user.',
    parameters: {
      tab: { type: 'string', description: TAB_HELP },
      width: { type: 'integer', description: `Capture width in pixels. Defaults to ${options.captureWidth}.` },
      height: { type: 'integer', description: `Capture height in pixels. Defaults to ${options.captureHeight}.` },
      transparent: { type: 'boolean', description: 'Render with a transparent background.' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          attachment: { type: 'json', required: true },
          width: { type: 'number', required: true },
          height: { type: 'number', required: true },
          path: { type: 'string', required: true },
          savedPath: { type: 'string' },
          imageCapable: { type: 'boolean', required: true },
          diagnostics: { type: 'json' },
        },
      },
      render: (_args, value) => {
        const text = (value.savedPath === undefined
          ? `Screenshot of ${value.path} attached (${value.width}x${value.height} px).`
          : `Screenshot of ${value.path} saved to ${value.savedPath} (${value.width}x${value.height} px).`)
          + (value.diagnostics === null || value.diagnostics === undefined
            ? ''
            : `\nviewer diagnostics: ${JSON.stringify(value.diagnostics)}`);
        return value.imageCapable
          ? [{ type: 'text', text }, { type: 'image', attachment: value.attachment as unknown as ImageAttachmentRef }]
          : [{ type: 'text', text }];
      },
    },
    async execute(args, exec) {
      const agent = requireAgent(exec)
      const scene = requireScene(options, agent, args.tab, 'capturing')
      const delivery = await options.hub.wait(agent.id, String(exec.callId), options.captureTimeoutMs, exec.signal)
      const ref = delivery.ref
      const savedPath = await persistCapture(ctx, agent, ref, exec.signal)
      return {
        attachment: ref as never,
        width: ref.width,
        height: ref.height,
        path: scene.path,
        ...(savedPath === undefined ? {} : { savedPath }),
        imageCapable: await isImageCapable(ctx, exec),
        ...(delivery.report === undefined ? {} : { diagnostics: delivery.report as never }),
      }
    },
  }))
}

function activeStructuresOf(scene: MolSceneState): readonly MolSceneStructure[] {
  const retired = new Set<string>()
  for (const command of scene.commands) {
    if (command.op === 'remove-structure') retired.add(command.structureId)
  }
  return structuresOfScene(scene).filter(structure => !retired.has(structure.id))
}

async function assertChain(
  ctx: Context,
  agent: Agent,
  structure: MolSceneStructure,
  chain: string | undefined,
  maxFileBytes: number,
  signal: AbortSignal,
): Promise<void> {
  if (chain === undefined) return
  // An imported session's structures only exist in the restored Mol* state;
  // there is no structure file to read chains from, so let Mol* validate.
  if (isMolxFile(structure.path)) return
  const file = await resolveMoleculeFile(ctx, agent, structure.path, maxFileBytes, signal)
  let chains: readonly string[] = []
  try {
    chains = summarizeStructure({ data: file.bytes, format: file.format }).chains.map(item => item.id)
  } catch {
    return
  }
  if (!chains.includes(chain)) {
    throw new ToolArgsError([
      `chain "${chain}" does not exist in structure "${structure.id}"`,
      `available chains: ${chains.length === 0 ? '(none)' : chains.join(', ')}`,
    ])
  }
}

function requireScene(
  options: MolToolOptions,
  agent: Agent,
  tab: string | undefined,
  action: string,
): MolSceneState {
  const scene = options.sceneOf(agent.session, tab)
  if (scene !== undefined) return scene
  throw new ToolArgsError([
    tab === undefined
      ? `open a structure with mol_open before ${action}`
      : `no tab page for ${tab}; call mol_open or omit tab to use the active page`,
  ])
}

async function persistCapture(
  ctx: Context,
  agent: Agent,
  ref: ImageAttachmentRef,
  signal: AbortSignal,
): Promise<string | undefined> {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) return undefined
  try {
    const stored = await attachments.readImage(ref, signal)
    const cwd = await ctx.workingDirectory.ensure(agent, signal)
    const directory = join(cwd, '.mol4agent', 'captures')
    await mkdir(directory, { recursive: true })
    const file = join(directory, captureFileName(ref.attachmentId, Date.now()))
    await writeFile(file, stored.data)
    return file
  } catch (reason) {
    console.warn('[mol4agent] could not save the screenshot', reason)
    return undefined
  }
}

async function isImageCapable(ctx: Context, exec: ToolRunContext): Promise<boolean> {
  const llm = ctx.get('llm')
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  if (llm === undefined || provider === undefined || model === undefined) return false
  try {
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    return info.inputModalities?.includes('image') === true
  } catch {
    return false
  }
}

function requireAgent(exec: ToolRunContext): Agent {
  if (exec.agent === undefined) throw new ToolContextUnavailableError('molecule tools require an agent Session')
  return exec.agent
}

const MEASUREMENT_KINDS = new Set(['chain', 'residue', 'residues', 'comp', 'schema'])

function assertMeasurementSelector(value: unknown): void {
  let selector
  try {
    selector = normalizeSelector(value)
  } catch (error) {
    throw new ToolArgsError([error instanceof Error ? error.message : String(error), SELECTOR_HELP])
  }
  if (!MEASUREMENT_KINDS.has(selector.kind)) {
    throw new ToolArgsError([
      'measure targets must be chain/residue/residues/comp/schema selectors',
      `received ${selector.kind}; semantic categories have no single atom position`,
    ])
  }
}

function assertSelector(value: unknown): void {
  try {
    normalizeSelector(value)
  } catch (error) {
    throw new ToolArgsError([error instanceof Error ? error.message : String(error), SELECTOR_HELP])
  }
}

/** A structure selector or one of the live viewer selections an inspection accepts. */
function assertInspectTarget(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    const kind = (value as { kind?: unknown }).kind
    if (kind === 'selection' || kind === 'focus') return
  }
  assertSelector(value)
}

function assertColorParams(value: unknown): void {
  if (typeof value !== 'object' || value === null) throw new ToolArgsError(['colorParams must be an object like {"value": 16711680}'])
  const candidate = value as Record<string, unknown>
  if (candidate.value !== undefined) {
    try {
      parseColor(candidate.value)
    } catch (error) {
      throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
    }
  }
}

/** Resolved `#rrggbb` for a validated colorParams object, when it carries a value. */
function resolvedColorOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (candidate.value === undefined) return undefined
  return formatColor(parseColor(candidate.value))
}

function formatInterface(label: string, result: InterfaceResult): string {
  if (result.residues.length === 0) {
    return `No interface residues within ${result.cutoff} A for ${label}.`
  }
  const ranges = result.ranges.map(range => range.start === range.end
    ? `chain ${range.chain}: ${range.start}`
    : `chain ${range.chain}: ${range.start}-${range.end}`)
  return `Interface of ${label} at ${result.cutoff} A: ${result.residues.length} residues, ${result.ranges.length} ranges (${result.contactPairs} residue pairs).\n`
    + ranges.map(line => `- ${line}`).join('\n')
    + `\n\nStyle an interface range with mol_style target {\"kind\":\"residues\",\"chain\":\"A\",\"start\":26,\"end\":33}.\n`
    + `JSON: ${JSON.stringify({ cutoff: result.cutoff, residues: result.residues, ranges: result.ranges })}`
}

function describeSelector(value: unknown): string {
  try {
    const selector = normalizeSelector(value)
    switch (selector.kind) {
      case 'chain': return `chain ${selector.chain}`
      case 'residue': return `residue ${selector.chain ?? ''}${selector.index}`.trim()
      case 'residues': return `residues ${selector.chain ?? ''}${selector.start}-${selector.end}`.trim()
      case 'comp': return `residues named ${selector.compId}`
      default: return selector.kind
    }
  } catch {
    return 'the selection'
  }
}

function describeFile(file: ResolvedMoleculeFile, summaryOverride?: StructureSummary): string {
  const head = `<structure path="${escapeAttribute(canonicalTabPath(file.absolutePath))}" format="${file.format}" bytes="${file.bytes.byteLength}">`
  let summary: StructureSummary
  try {
    summary = summaryOverride ?? summarizeStructure({ data: file.bytes, format: file.format, label: file.label })
  } catch {
    return `${head}\n(summary unavailable for this format; the viewer can still render it)\n</structure>`
  }
  summary = classifySummaryForDisplay(file.format, summary)
  const chains = summary.chains.length === 0
    ? '(none)'
    : summary.chains
      .map(chain => `- ${chain.id}: ${chain.kind}, ${chain.residues} residues, ${chain.atoms} atoms${chain.compIds.length === 0 ? '' : ` [${chain.compIds.join(', ')}]`}`)
      .join('\n')
  const ligands = summary.ligands.length === 0
    ? 'none'
    : summary.ligands.map(ligand => `${ligand.compId} x${ligand.count}`).join(', ')
  const declaredAssemblies = summary.assemblies ?? []
  const assemblies = declaredAssemblies.length === 0
    ? 'none'
    : declaredAssemblies
      .map(assembly => {
        const details = [assembly.details, assembly.oligomeric].filter(Boolean).join(' / ') || 'assembly'
        const chainList = assembly.chains.length === 0 ? '' : ` [chains ${assembly.chains.join(', ')}]`
        return `- ${assembly.id}: ${details}${chainList}`
      })
      .join('\n')
  return [
    head,
    `atoms: ${summary.atomCount}, residues: ${summary.residueCount}, models: ${summary.modelCount}`,
    'chains:',
    chains,
    `ligands: ${ligands}`,
    'assemblies:',
    assemblies,
    '</structure>',
  ].join('\n')
}

/**
 * Validate one `assembly` tool argument against the file summary.
 *
 * `first` and `all` are keywords; any other value must match a declared
 * assembly id. A format that cannot be summarized (BCIF) is left to core to
 * validate at load time.
 */
function assertAssembly(file: ResolvedMoleculeFile, value: unknown): string {
  if (value === undefined) return 'first'
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolArgsError(['assembly must be "first", "all", or a declared assembly id'])
  }
  const assembly = value.trim()
  if (assembly === 'first' || assembly === 'all') return assembly
  let summary: StructureSummary
  try {
    summary = summarizeStructure({ data: file.bytes, format: file.format, label: file.label })
  } catch {
    return assembly
  }
  const declared = summary.assemblies ?? []
  if (declared.length === 0) {
    throw new ToolArgsError([
      `${file.label} declares no biological assembly`,
      'use assembly "all" to load every chain in the file',
    ])
  }
  if (!declared.some(item => item.id === assembly)) {
    throw new ToolArgsError([
      `assembly "${assembly}" is not declared in ${file.label}`,
      `available assemblies: ${declared.map(item => item.id).join(', ')}`,
    ])
  }
  return assembly
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

