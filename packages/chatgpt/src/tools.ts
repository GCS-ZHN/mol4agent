/**
 * Agent-facing `mol_*` tools and the MCP App UI resource.
 *
 * The server owns paths and bytes; the app owns WebGL. Mutating tools append a
 * JSON command to the scene log and wake the app's long-poll. `mol_capture`
 * blocks while the app claims the request, renders a PNG, and commits it back.
 *
 * @module @gcszhn/mol4agent-chatgpt/tools
 */
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'
import {
  ALIGNMENT_METHODS,
  COLOR_THEMES,
  DEFAULT_INSPECT_LIMIT,
  INSPECT_DETAILS,
  Mol4AgentError,
  REPRESENTATION_TYPES,
  STRUCTURE_ID_PATTERN,
  formatColor,
  isAlignmentMethod,
  isMolFormat,
  parseColor,
  type InspectRequest,
  type InspectTarget,
  type MolCommand,
  type StyleSpec,
  type StructureSelector,
  type StructureSummary,
  type TmScoreRequest,
} from '@gcszhn/mol4agent-core/protocol'
import { summarizeStructure } from '@gcszhn/mol4agent-core/parse'
import { SOURCE_DATABASES, resolveSource, type ResolvedSource } from '@gcszhn/mol4agent-core/sources'
import { CaptureHub } from './capture.ts'
import {
  decodeSessionExport,
  isSessionPath,
  MAX_SESSION_BYTES,
  resolveSessionExportPath,
  resolveSessionImportPath,
  SessionExportHub,
  SessionImportHub,
  SessionPathError,
} from './session.ts'
import { AlignHub, decodeAlignPayload } from './align.ts'
import { decodeModelPayload, ModelHub } from './model.ts'
import { centerOf, measurementUnit, measurementValue, type Point } from './measure.ts'
import { downloadMoleculeSource, FetchTargetError, resolveFetchTarget } from './fetch.ts'
import { formatInspectResult } from './format-inspect.ts'
import { baseNameOf, formatOfFile, isBinaryFormat, isGzipFile, isMolxFile, previewFileExtensions } from './formats.ts'
import { gunzipBytes } from './host/gzip.ts'
import {
  decodeInspectPayload,
  decodeTmScorePayload,
  InspectHub,
  TmScoreHub,
} from './inspect.ts'
import { findInterfaceResidues, type InterfaceResult } from './interface.ts'
import {
  inspectWorkspace,
  resolveMoleculeFile,
  resolveSessionFile,
  workspaceRoot,
  type ResolvedMoleculeFile,
} from './paths.ts'
import {
  activeStructures,
  nextStructureId,
  SceneStore,
  type SceneRecord,
  type SceneSnapshot,
  type SceneStructureRecord,
  type SceneStructureSnapshot,
} from './scene.ts'
import { normalizeSelector } from './selector.ts'

/** UI resource served by this MCP server. */
export const VIEWER_URI = 'ui://mol4agent/viewer.html'

/** Structure resource prefix; the app reads bytes through this. */
export const STRUCTURE_URI_PREFIX = 'mol4agent://structure/'

/** Native Mol* session resource prefix; the app fetches .molx bytes from here. */
export const SESSION_URI_PREFIX = 'mol4agent://session/'

const SELECTOR_HELP =
  'A StructureSelector object. Examples: {"kind":"ligand"}, {"kind":"protein"}, '
  + '{"kind":"chain","chain":"A"}, {"kind":"residues","chain":"A","start":10,"end":25}, '
  + '{"kind":"residue","chain":"A","index":42}, {"kind":"comp","compId":"ATP"}, '
  + '{"kind":"secondary-structure","value":"sheet"}'

const MEASUREMENT_KINDS = new Set(['chain', 'residue', 'residues', 'comp', 'schema'])

const structureIdField = z.string().regex(STRUCTURE_ID_PATTERN).optional()
  .describe('Structure id from mol_open (primary is "structure") or mol_add_structure.')

const selectorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all'), structureId: structureIdField }),
  z.object({ kind: z.literal('polymer'), structureId: structureIdField }),
  z.object({ kind: z.literal('protein'), structureId: structureIdField }),
  z.object({ kind: z.literal('nucleic'), structureId: structureIdField }),
  z.object({ kind: z.literal('ligand'), structureId: structureIdField }),
  z.object({ kind: z.literal('water'), structureId: structureIdField }),
  z.object({ kind: z.literal('ion'), structureId: structureIdField }),
  z.object({ kind: z.literal('chain'), structureId: structureIdField, chain: z.string().min(1) }),
  z.object({
    kind: z.literal('residue'),
    structureId: structureIdField,
    chain: z.string().min(1).optional(),
    index: z.number(),
    auth: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('residues'),
    structureId: structureIdField,
    chain: z.string().min(1).optional(),
    start: z.number(),
    end: z.number(),
    auth: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('comp'), structureId: structureIdField, compId: z.string().min(1) }),
  z.object({
    kind: z.literal('secondary-structure'),
    structureId: structureIdField,
    value: z.enum(['helix', 'sheet']),
  }),
  z.object({
    kind: z.literal('schema'),
    structureId: structureIdField,
    schema: z.record(z.string(), z.union([z.string(), z.number()])),
  }),
])

/** Any structure selector plus the two live viewer states an inspection accepts. */
const inspectTargetSchema = z.union([
  selectorSchema,
  z.object({ kind: z.literal('selection') }),
  z.object({ kind: z.literal('focus') }),
])

const colorParamsSchema = z.object({
  value: z.union([z.string(), z.number()]),
})

const styleFields = {
  type: z.enum(REPRESENTATION_TYPES).optional()
    .describe('Representation type. `licorice` means bond-only sticks; `ball-and-stick` shows spheres plus sticks. Defaults to cartoon when no style is given.'),
  color: z.enum(COLOR_THEMES).optional()
    .describe('Color theme. Defaults to chain-id when no style is given.'),
  colorParams: colorParamsSchema.optional()
    .describe('Color theme params. For a uniform color pass {"value":"red"}, '
      + '{"value":"#ff0000"}, or {"value":16711680}.'),
}

/** Runtime dependencies shared by the tool handlers. */
export interface MolToolOptions {
  readonly store: SceneStore
  readonly captures: CaptureHub
  readonly inspects: InspectHub
  readonly tmscores: TmScoreHub
  readonly aligns: AlignHub
  readonly models: ModelHub
  readonly sessions: SessionExportHub
  readonly sessionImports: SessionImportHub
  readonly viewerHtml: string
  readonly maxFileBytes: number
  readonly fetchTimeoutMs: number
  readonly captureTimeoutMs: number
  readonly inspectTimeoutMs: number
  readonly alignTimeoutMs: number
  readonly modelTimeoutMs: number
  readonly tmScoreTimeoutMs: number
  readonly sessionTimeoutMs: number
  readonly captureWidth: number
  readonly captureHeight: number
  /** Test seam for `mol_fetch`; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch
}

/** Register every tool and resource the plugin exposes. */
export function registerMolTools(server: McpServer, options: MolToolOptions): void {
  const { store, captures, inspects, tmscores, aligns, models, sessions, sessionImports } = options
  // Previous agent scene for a failed `.molx` open, keyed by the new scene id.
  const sessionOpenPrevious = new Map<string, SceneRecord | undefined>()

  registerAppResource(
    server,
    'mol4agent viewer',
    VIEWER_URI,
    {
      description: 'Interactive Mol* structure viewer used by the mol_* tools.',
      _meta: {
        ui: { prefersBorder: true },
        'openai/ui': {
          availableDisplayModes: ['inline', 'fullscreen'],
          preferredDisplayMode: 'fullscreen',
        },
      },
    },
    async () => ({
      contents: [{
        uri: VIEWER_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: options.viewerHtml,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
          },
          'openai/ui': {
            availableDisplayModes: ['inline', 'fullscreen'],
            preferredDisplayMode: 'fullscreen',
          },
        },
      }],
    }),
  )

  server.registerResource(
    'mol4agent structure',
    new ResourceTemplate(STRUCTURE_URI_PREFIX + '{sceneId}', { list: undefined }),
    {
      description: 'Raw bytes of one open structure, read by the mol4agent app.',
    },
    async (uri, variables) => {
      const rawSceneId = variables.sceneId
      const sceneId = Array.isArray(rawSceneId) ? rawSceneId[0] : rawSceneId
      if (sceneId === undefined) throw new Error('missing sceneId')
      return structureResource(store, uri.href, sceneId)
    },
  )

  server.registerResource(
    'mol4agent scene structure',
    new ResourceTemplate(STRUCTURE_URI_PREFIX + '{sceneId}/{structureId}', { list: undefined }),
    {
      description: 'Raw bytes of one structure in a multi-structure scene, read by the mol4agent app.',
    },
    async (uri, variables) => {
      const rawSceneId = variables.sceneId
      const rawStructureId = variables.structureId
      const sceneId = Array.isArray(rawSceneId) ? rawSceneId[0] : rawSceneId
      const structureId = Array.isArray(rawStructureId) ? rawStructureId[0] : rawStructureId
      if (sceneId === undefined) throw new Error('missing sceneId')
      if (structureId === undefined) throw new Error('missing structureId')
      return structureResource(store, uri.href, sceneId, structureId)
    },
  )

  server.registerResource(
    'mol4agent session',
    new ResourceTemplate(SESSION_URI_PREFIX + '{sceneId}', { list: undefined }),
    {
      description: 'Native Mol* .molx bytes of one session scene, read by the mol4agent app.',
    },
    async (uri, variables) => {
      const rawSceneId = variables.sceneId
      const sceneId = Array.isArray(rawSceneId) ? rawSceneId[0] : rawSceneId
      if (sceneId === undefined) throw new Error('missing sceneId')
      return sessionResource(store, uri.href, sceneId)
    },
  )

  server.registerTool('mol_info', {
    title: 'Inspect a molecular structure',
    description: 'Summarize a molecular structure file (PDB, mmCIF, SDF, MOL2, XYZ, GRO, ...) '
      + 'without opening the viewer. Returns chains, residue/atom counts, and ligands. Use it before '
      + 'choosing chains or residues; never read a whole structure file as plain text.',
    inputSchema: {
      path: z.string().min(1).describe('Structure file path (.gz supported), absolute or relative to the workspace.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args, extra) => {
    const file = await resolveMoleculeFile(server, args.path, options.maxFileBytes, extra.signal)
    return textResult(`${describeFile(file)}\n\nUse mol_open to display it in the viewer.`)
  })

  server.registerTool('mol_workspace', {
    title: 'Inspect the mol4agent workspace',
    description: 'Report how mol4agent resolved the workspace root, including cwd, MCP roots, and relevant '
      + 'path environment variables. Use it when a relative structure path unexpectedly fails.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  }, async (_args, extra) => {
    const info = await inspectWorkspace(server, extra.signal)
    const env = [
      'PWD',
      'INIT_CWD',
      'OLDPWD',
      'CODEX_CWD',
      'CODEX_WORKSPACE',
      'CODEX_PROJECT_ROOT',
      'MOL4AGENT_CWD',
    ].flatMap(name => {
      const value = process.env[name]
      return value === undefined || value === '' ? [] : [{ name, value }]
    })
    const payload = {
      ...info,
      env,
      clientCapabilities: server.server.getClientCapabilities(),
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload as unknown as Record<string, unknown>,
    }
  })

  server.registerTool('mol_interface', {
    title: 'Find interface residues',
    description: 'Find interface residues between two chain groups within a distance cutoff '
      + '(default 8 A). Returns residue ranges usable as mol_style targets. Currently supports '
      + 'PDB-like ATOM files (pdb/pdbqt/pqr).',
    inputSchema: {
      path: z.string().min(1).describe('Structure file path (.gz supported).'),
      chainsA: z.array(z.string()).min(1).describe('Chain ids on the first side, e.g. ["A","C"].'),
      chainsB: z.array(z.string()).min(1).describe('Chain ids on the second side, e.g. ["B","D"].'),
      cutoff: z.number().gt(0).max(30).optional().describe('Distance cutoff in angstroms. Default 8.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args, extra) => {
    const file = await resolveMoleculeFile(server, args.path, options.maxFileBytes, extra.signal)
    if (file.format !== 'pdb' && file.format !== 'pdbqt' && file.format !== 'pqr') {
      throw new Error(`interface calculation supports PDB-like ATOM files only; received ${file.format}`)
    }
    const chainsA = args.chainsA.map(chain => chain.trim()).filter(Boolean)
    const chainsB = args.chainsB.map(chain => chain.trim()).filter(Boolean)
    if (chainsA.length === 0 || chainsB.length === 0) throw new Error('chainsA and chainsB must not be empty')
    return textResult(formatInterface(file.label, findInterfaceResidues(file.bytes, {
      chainsA,
      chainsB,
      cutoff: args.cutoff ?? 8,
    })))
  })

  server.registerTool('mol_fetch', {
    title: 'Download a molecular structure',
    description: 'Download a molecular structure from an online database and save it to a workspace path. '
      + 'Use it when the user names a database entry instead of a local file: '
      + 'PDB ids (1crn), AlphaFold UniProt accessions (P00533), '
      + 'PubChem CIDs or names (2244, aspirin), or ChEMBL ids (CHEMBL25). '
      + 'Returns the saved path and a structure summary; use mol_open with that path to display it.',
    inputSchema: {
      entry_id: z.string().min(1)
        .describe('Entry id or compound name for source_db. rcsb-pdb/rcsb-cif/rcsb-bcif: 4-character '
          + 'PDB id (1crn); alphafold: UniProt accession (P00533); pubchem: CID (2244) or compound '
          + 'name (aspirin); chembl: ChEMBL id (CHEMBL25).'),
      target_path: z.string().min(1)
        .describe('Destination file path, absolute or relative to the workspace. A directory or a '
          + 'trailing slash appends the source file name; a path without a suffix gets one.'),
      source_db: z.enum(SOURCE_DATABASES).optional()
        .describe('Source database. Defaults to rcsb-pdb.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args, extra) => {
    let source: ResolvedSource
    try {
      source = resolveSource({ entryId: args.entry_id, sourceDb: args.source_db })
    } catch (error) {
      if (error instanceof Mol4AgentError) throw new Error(error.message)
      throw error
    }
    const root = await workspaceRoot(server, extra.signal)
    let targetPath: string
    try {
      targetPath = await resolveFetchTarget(root, args.target_path, source)
    } catch (error) {
      if (error instanceof FetchTargetError) throw new Error(error.message)
      throw error
    }
    const download = await downloadMoleculeSource({
      source,
      targetPath,
      maxBytes: options.maxFileBytes,
      timeoutMs: options.fetchTimeoutMs,
      signal: extra.signal,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    })
    const file: ResolvedMoleculeFile = {
      absolutePath: targetPath,
      format: source.format,
      label: baseNameOf(targetPath),
      bytes: download.bytes,
    }
    const summaryOverride = await summarizeBcifCounterpart(source, options, extra.signal)
    return textResult(
      `Downloaded ${source.description} from ${download.url}\n`
      + `saved: ${targetPath} (${download.bytes.byteLength} bytes)\n\n`
      + describeFile(file, summaryOverride)
      + `\n\nUse mol_open with path "${targetPath}" to display it.`,
      {
        path: targetPath,
        sourceDb: source.sourceDb,
        entryId: source.entryId,
        format: source.format,
        bytes: download.bytes.byteLength,
        url: download.url,
      },
    )
  })

  registerAppTool(server, 'mol_open', {
    title: 'Open a molecular structure or Mol* session',
    description: 'Open a molecular structure or a native Mol* .molx session in the mol4agent 3D viewer and make it the active scene. '
      + 'A .molx open always gets its own scene and restores the bundled structures, styles, camera, measurements, '
      + 'labels, and selections. Optionally set the representation/color and highlight a selection. '
      + 'The viewer appears in the conversation and updates when later mol_style/mol_select/mol_focus/mol_measure calls run.',
    inputSchema: {
      path: z.string().min(1).describe('Structure or .molx session path (.gz supported for structures), absolute or relative to the workspace.'),
      model: z.number().int().min(0).optional()
        .describe('Zero-based model/frame index to display for a multi-model structure. Defaults to 0.'),
      ...styleFields,
      select: selectorSchema.optional()
        .describe(`Optional selection to highlight after loading. ${SELECTOR_HELP}`),
      focus: z.boolean().optional()
        .describe('Focus the camera on the selection (or the whole structure when no selection is given).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: VIEWER_URI },
      'openai/outputTemplate': VIEWER_URI,
    },
  }, async (args, extra) => {
    if (isMolxFile(args.path)) {
      const file = await resolveSessionFile(server, args.path, options.maxFileBytes, extra.signal)
      const previous = store.snapshotAgent()
      const previousRecord = previous === null ? undefined : store.record(previous.sceneId)
      const sceneId = randomUUID()
      const sessionId = randomUUID()
      sessionOpenPrevious.set(sceneId, previousRecord)
      const scene = store.openAgentSession({
        sceneId,
        sessionId,
        path: file.absolutePath,
        label: file.label,
        format: 'pdb',
        bytes: file.bytes,
      })
      store.wake()
      return textResult(
        `Opened Mol* session ${file.label} (${file.bytes.byteLength} bytes). `
        + 'The viewer is restoring the session; use mol_list_structures after it reports the restored ids.',
        { scene },
      )
    }
    const file = await resolveMoleculeFile(server, args.path, options.maxFileBytes, extra.signal)
    const model = args.model ?? 0
    const summary = summarizeSafely(file.bytes, file.format)
    if (
      summary !== undefined
      && (!Number.isInteger(model) || model < 0 || model >= summary.modelCount)
    ) {
      throw new Error(
        `model index ${model} is out of range; ${file.label} has ${summary.modelCount} `
        + `model${summary.modelCount === 1 ? '' : 's'} (0-${summary.modelCount - 1})`,
      )
    }
    const commands: MolCommand[] = [{ op: 'represent', style: styleOf(args) }]
    const target = args.select === undefined ? undefined : normalizeSelector(args.select)
    if (target !== undefined) {
      if (summary !== undefined) {
        validateSelectorAgainst([{
          id: 'structure',
          path: file.absolutePath,
          label: file.label,
          format: file.format,
          bytes: file.bytes,
          summary,
        }], target)
      }
      commands.push({
        op: 'select',
        target,
        mode: 'highlight',
        ...(args.focus === true ? { focus: true } : {}),
      })
    } else if (args.focus === true) {
      commands.push({ op: 'focus' })
    }
    const scene = store.openAgent({
      path: file.absolutePath,
      label: file.label,
      format: file.format,
      bytes: file.bytes,
      model,
      commands,
    })
    return textResult(
      `${describeFile(file)}\n\nOpened ${file.label} in the mol4agent viewer. `
      + `Model index ${model} selected (zero-based). `
      + 'Primary structure id: "structure". Use mol_model to switch models and mol_style, '
      + 'mol_select, mol_focus, mol_measure, mol_inspect, or mol_capture to operate it.',
      { scene },
    )
  })

  server.registerTool('mol_add_structure', {
    title: 'Add another structure to the scene',
    description: 'Add a second (or further) structure to the active viewer scene without replacing the '
      + 'current one. The structure gets a stable id for selectors, mol_align, and mol_remove_structure. '
      + 'Returns the id and a structure summary.',
    inputSchema: {
      path: z.string().min(1).describe('Structure file path (.gz supported), absolute or relative to the workspace.'),
      id: z.string().regex(STRUCTURE_ID_PATTERN).optional()
        .describe('Optional structure id. Defaults to the next "structure-N".'),
      ...styleFields,
      focus: z.boolean().optional().describe('Focus the camera on the newly added structure.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'add a structure to')
    const file = await resolveMoleculeFile(server, args.path, options.maxFileBytes, extra.signal)
    const usedIds = store.record(scene.sceneId)?.structures.map(structure => structure.id) ?? []
    const id = args.id ?? nextStructureId(usedIds.map(id => ({ id })))
    if (usedIds.includes(id)) {
      throw new Error(`structure id "${id}" is already used in this scene; choose another id`)
    }
    let next = store.addAgentStructure({
      id,
      path: file.absolutePath,
      label: file.label,
      format: file.format,
      bytes: file.bytes,
    })
    if (next === null) throw new Error('open a structure with mol_open before adding another')
    if (args.type !== undefined || args.color !== undefined || args.colorParams !== undefined) {
      next = store.pushAgent({
        op: 'represent',
        style: styleOf(args),
        target: { kind: 'all', structureId: id },
      }) ?? next
    }
    if (args.focus === true) {
      next = store.pushAgent({ op: 'focus', target: { kind: 'all', structureId: id } }) ?? next
    }
    return textResult(
      `${describeFile(file)}\n\nAdded to ${scene.label} as structure id "${id}". `
      + `Use {"kind":"chain","chain":"A","structureId":"${id}"} in selectors and pass `
      + `reference/target "${id}" to mol_align or mol_tmscore.`,
      { scene: next },
    )
  })

  server.registerTool('mol_style', {
    title: 'Change representation or color',
    description: 'Change the representation or color theme of the active structure. Replaces the current '
      + 'representations by default; pass replace:false to keep them and overlay the new style. target '
      + 'narrows only the part the new representation covers.',
    inputSchema: {
      ...styleFields,
      target: selectorSchema.optional()
        .describe(`Optional selection the new representation covers; it does not imply replace or overlay. ${SELECTOR_HELP}`),
      replace: z.boolean().optional()
        .describe('Defaults to true: clear the current representations before drawing. Pass false to overlay.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    const target = args.target === undefined ? undefined : normalizeSelector(args.target)
    if (target !== undefined) validateTargets(store, [target])
    const command: MolCommand = {
      op: 'represent',
      style: styleOf(args),
      ...(target === undefined ? {} : { target }),
      ...(args.replace === undefined ? {} : { replace: args.replace }),
    }
    const scene = requireScene(store, 'style')
    const next = store.pushAgent(command)
    return textResult(describeStyle(args), { scene: next ?? scene })
  })

  server.registerTool('mol_select', {
    title: 'Select or highlight part of the structure',
    description: 'Select, highlight, or focus part of the active structure. Use a StructureSelector; '
      + 'the selection is rendered in the open viewer.',
    inputSchema: {
      target: selectorSchema.describe(SELECTOR_HELP),
      mode: z.enum(['select', 'highlight']).optional().describe('Selection mode. Default select.'),
      focus: z.boolean().optional().describe('Move the camera to the selection.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    const scene = requireScene(store, 'select')
    const target = normalizeSelector(args.target)
    validateTargets(store, [target])
    const next = store.pushAgent({
      op: 'select',
      target,
      mode: args.mode ?? 'select',
      ...(args.focus === true ? { focus: true } : {}),
    })
    return textResult(
      `${args.mode === 'highlight' ? 'Highlighted' : 'Selected'} ${describeSelector(target)}`
      + `${args.focus === true ? ' and focused the camera' : ''}.`,
      { scene: next ?? scene },
    )
  })

  server.registerTool('mol_focus', {
    title: 'Focus the camera',
    description: 'Move the camera to a selection, or to the whole structure when target is omitted.',
    inputSchema: {
      target: selectorSchema.optional().describe(`Optional selection to focus. ${SELECTOR_HELP}`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    const scene = requireScene(store, 'focus')
    const target = args.target === undefined ? undefined : normalizeSelector(args.target)
    if (target !== undefined) validateTargets(store, [target])
    const next = store.pushAgent({ op: 'focus', ...(target === undefined ? {} : { target }) })
    return textResult(
      target === undefined ? 'Focused the whole structure.' : `Focused ${describeSelector(target)}.`,
      { scene: next ?? scene },
    )
  })

  server.registerTool('mol_model', {
    title: 'Switch the displayed model',
    description: 'Switch one loaded multi-model structure to another zero-based model/frame. '
      + 'Switching keeps representations, colours, camera, measurements, and secondary structure. '
      + 'Use mol_inspect after switching to read the current model coordinates and styles.',
    inputSchema: {
      structureId: structureIdField
        .describe('Structure id whose model changes. Defaults to "structure".'),
      model: z.number().int().min(0)
        .describe('Zero-based model/frame index, e.g. 0 for the first model or 9 for the tenth.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'switch models in')
    const structureId = args.structureId ?? 'structure'
    if (!activeStructures(scene).some(structure => structure.id === structureId)) {
      throw new Error(
        `no active structure with id "${structureId}"; use mol_list_structures to see ids`,
      )
    }
    if (!Number.isInteger(args.model) || args.model < 0) {
      throw new Error('model must be a non-negative integer')
    }
    const commandIndex = scene.commands.length
    const waiting = models.wait(scene.sceneId, commandIndex, options.modelTimeoutMs, extra.signal)
    const next = store.pushAgent({ op: 'model', structureId, model: args.model })
    if (next === null) throw new Error('the active scene is no longer available')
    const answer = await waiting
    if (!answer.ok) {
      throw new Error(`could not switch ${structureId} to model index ${args.model}: ${answer.message}`)
    }
    return textResult(
      `Switched ${structureId} to model index ${answer.model} `
      + `(${answer.model + 1} / ${answer.modelCount}, zero-based index ${answer.model}). `
      + 'Use mol_inspect to read the current coordinates and styles.',
    )
  })

  server.registerTool('mol_measure', {
    title: 'Measure a distance, angle, or dihedral',
    description: 'Add a distance (exactly 2 targets), angle (exactly 3 targets), or dihedral '
      + '(exactly 4 targets) measurement between atomic selections in the active viewer. Use '
      + 'chain/residue/residues/comp/schema selectors, not semantic categories or raw coordinates.',
    inputSchema: {
      kind: z.enum(['distance', 'angle', 'dihedral']),
      targets: z.array(selectorSchema).min(2).max(4)
        .describe(`Exactly 2 targets for distance, 3 for angle, 4 for dihedral. ${SELECTOR_HELP}`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'measure')
    const needed = args.kind === 'distance' ? 2 : args.kind === 'angle' ? 3 : 4
    if (args.targets.length !== needed) {
      throw new Error(`${args.kind} needs exactly ${needed} targets; got ${args.targets.length}`)
    }
    const targets = args.targets.map(target => normalizeSelector(target))
    for (const target of targets) {
      if (!MEASUREMENT_KINDS.has(target.kind)) {
        throw new Error(
          `measure targets must be chain/residue/residues/comp/schema selectors; received ${target.kind}`,
        )
      }
    }
    validateTargets(store, targets)
    const next = store.pushAgent({
      op: 'measure',
      kind: args.kind,
      targets,
    })
    const value = await measureValue(
      inspects,
      store,
      scene,
      targets,
      args.kind,
      options.inspectTimeoutMs,
      extra.signal,
    )
    const numeric = value === undefined
      ? ''
      : `: ${value.toFixed(2)} ${measurementUnit(args.kind)} (residue centres)`
    return textResult(`Added a ${args.kind} measurement${numeric}.`, { scene: next ?? scene })
  })

  server.registerTool('mol_list_structures', {
    title: 'List structures in the scene',
    description: 'List the structures currently loaded in the active viewer scene with their ids, labels, '
      + 'and formats. Use it before mol_align, mol_tmscore, mol_remove_structure, or a structure-scoped '
      + 'selector.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const scene = requireScene(store, 'list structures in')
    const structures = activeStructures(scene)
    if (structures.length === 0) {
      return textResult(
        `No structures are loaded in ${scene.label}. Use mol_open or mol_add_structure.`,
        { scene },
      )
    }
    return textResult(
      `<structures scene="${scene.label}">\n`
      + structures.map((structure, index) =>
        `${index === 0 ? '*' : '-'} ${structure.id}: ${structure.label} (${structure.format})`,
      ).join('\n')
      + '\n</structures>',
      { scene },
    )
  })

  server.registerTool('mol_export_session', {
    title: 'Save the viewer as a Mol* session',
    description: 'Save the active viewer scene as a native Mol* .molx session file. The session includes '
      + 'the loaded structure data (also local files), multiple structures, representations, colours, '
      + 'visibility, camera, measurements, labels, and selections. Reopen it with mol_open or '
      + 'the official Mol* Open/Session controls.',
    inputSchema: {
      path: z.string().optional()
        .describe('Destination .molx path, absolute or relative to the workspace. '
          + 'Defaults to .mol4agent/sessions/session-<timestamp>.molx. A directory or a path without a '
          + 'suffix gets .molx appended.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'export a session from')
    const root = await workspaceRoot(server, extra.signal)
    let targetPath: string
    try {
      targetPath = resolveSessionExportPath(root, args.path)
    } catch (reason) {
      if (reason instanceof SessionPathError) throw new Error(reason.message)
      throw reason
    }
    const pending = sessions.enqueue(scene)
    store.wake()
    const bytes = await sessions.wait(pending.exportId, options.sessionTimeoutMs, extra.signal)
    if (bytes.byteLength > MAX_SESSION_BYTES) {
      throw new Error(`the session is too large (${bytes.byteLength} bytes; limit ${MAX_SESSION_BYTES})`)
    }
    try {
      await mkdir(targetPath.slice(0, Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'))), { recursive: true })
      const temporary = `${targetPath}.${pending.exportId}.tmp`
      await writeFile(temporary, bytes)
      await rename(temporary, targetPath)
    } catch (reason) {
      throw new Error(`could not write ${targetPath}: ${messageOf(reason)}`)
    }
    return textResult(`Saved the ${bytes.byteLength}-byte Mol* session to ${targetPath}.`, {
      scene,
      path: targetPath,
      size: bytes.byteLength,
    })
  })

  server.registerTool('mol_remove_structure', {
    title: 'Remove a structure from the scene',
    description: 'Remove one structure from the active viewer scene. The other structures and the viewer '
      + 'tab remain open.',
    inputSchema: {
      structureId: z.string().regex(STRUCTURE_ID_PATTERN)
        .describe('Structure id from mol_list_structures.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    const scene = requireScene(store, 'remove a structure from')
    if (!activeStructures(scene).some(structure => structure.id === args.structureId)) {
      throw new Error(
        `no active structure with id "${args.structureId}"; use mol_list_structures to see ids`,
      )
    }
    const next = store.pushAgent({ op: 'remove-structure', structureId: args.structureId })
    return textResult(`Removed structure "${args.structureId}" from ${scene.label}.`, {
      scene: next ?? scene,
    })
  })

  server.registerTool('mol_align', {
    title: 'Superpose one structure onto another',
    description: 'Superpose one loaded structure onto another with Mol* TM-align or sequence-guided '
      + 'superposition. Optional chains restrict the alignment to one auth chain per structure. '
      + 'The target structure moves; the reference stays fixed. Returns RMSD, aligned length, and '
      + 'TM-scores for TM-align.',
    inputSchema: {
      reference: z.string().regex(STRUCTURE_ID_PATTERN)
        .describe('Reference structure id; it stays fixed.'),
      target: z.string().regex(STRUCTURE_ID_PATTERN)
        .describe('Target structure id; it is moved onto the reference.'),
      method: z.enum(ALIGNMENT_METHODS).optional()
        .describe('Alignment method. Defaults to tm-align.'),
      referenceChain: z.string().min(1).optional()
        .describe('Optional auth chain id in the reference structure.'),
      targetChain: z.string().min(1).optional()
        .describe('Optional auth chain id in the target structure.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'align structures in')
    const structures = activeStructures(scene)
    for (const id of [args.reference, args.target]) {
      if (!structures.some(structure => structure.id === id)) {
        throw new Error(`no active structure with id "${id}"; use mol_list_structures to see ids`)
      }
    }
    if (args.reference === args.target) {
      throw new Error('reference and target must be different structures')
    }
    const method = args.method ?? 'tm-align'
    if (!isAlignmentMethod(method)) throw new Error(`unknown alignment method "${method}"`)
    const commandIndex = scene.commands.length
    const waiting = aligns.wait(scene.sceneId, commandIndex, options.alignTimeoutMs, extra.signal)
    const command: MolCommand = {
      op: 'align',
      reference: args.reference,
      target: args.target,
      method,
      ...(args.referenceChain === undefined ? {} : { referenceChain: args.referenceChain }),
      ...(args.targetChain === undefined ? {} : { targetChain: args.targetChain }),
    }
    const next = store.pushAgent(command)
    if (next === null) throw new Error('the active scene is no longer available')
    const answer = await waiting
    if (!answer.ok) {
      throw new Error(`could not align ${args.target} onto ${args.reference}: ${answer.message}`)
    }
    const result = answer.result
    const scores = [
      `RMSD ${result.rmsd.toFixed(2)} A`,
      `${result.alignedLength} aligned ${result.method === 'tm-align' ? 'residues' : 'atoms'}`,
      ...(result.tmScoreA === undefined
        ? []
        : [`TM-score ${result.tmScoreA.toFixed(4)}/${result.tmScoreB?.toFixed(4) ?? 'n/a'}`]),
    ].join(', ')
    const scope = [
      args.referenceChain === undefined ? undefined : `reference chain ${args.referenceChain}`,
      args.targetChain === undefined ? undefined : `target chain ${args.targetChain}`,
    ].filter((part): part is string => part !== undefined).join(', ')
    return textResult(
      `Aligned ${args.target} onto ${args.reference} with ${method}`
      + `${scope === '' ? '' : ` (${scope})`}: ${scores}. `
      + 'Use mol_capture to inspect the superposition.',
    )
  })

  server.registerTool('mol_tmscore', {
    title: 'Score two selections with TM-align',
    description: 'Compute TM-score and RMSD between two selections without moving either structure. '
      + 'Read-only: use it to compare arbitrary chains or regions, aligned or not. Both selections are '
      + 'reduced to polymer trace atoms (CA/C4\'/P).',
    inputSchema: {
      reference: selectorSchema.describe(`Reference selection. ${SELECTOR_HELP}`),
      target: selectorSchema.describe(`Target selection. ${SELECTOR_HELP}`),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'compute a TM-score in')
    const reference = normalizeSelector(args.reference)
    const target = normalizeSelector(args.target)
    validateTargets(store, [reference, target])
    const request: TmScoreRequest = { reference, target }
    const pending = tmscores.enqueue(scene.sceneId, request)
    store.wake()
    const answer = await tmscores.wait(pending.queryId, options.tmScoreTimeoutMs, extra.signal)
    if (!answer.ok) {
      return textResult(`Could not compute a TM-score for ${scene.label}: ${answer.message}`)
    }
    const result = answer.result
    return textResult(
      `TM-align (${result.reference} vs ${result.target}): RMSD ${result.rmsd.toFixed(2)} A, `
      + `TM-score ${result.tmScoreA.toFixed(4)}/${result.tmScoreB.toFixed(4)}, `
      + `${result.alignedLength} aligned residues (${result.referenceAtoms} vs ${result.targetAtoms} `
      + 'trace atoms). No structure was moved.',
    )
  })

  // Inspection samples the live Mol* page, so it must not become a scene
  // command: human-driven styles and selections never reach the command log.
  server.registerTool('mol_inspect', {
    title: 'Inspect the live molecular viewer',
    description: 'Read what the molecular viewer currently shows: residue/atom identity, coordinates, '
      + 'per-component counts (waters, ligands, amino-acid types), the representations and colour/size '
      + 'themes drawing the target, and the visible colour after selection or overpaint layers. Answers '
      + 'come from the live Mol* page, so they include changes a human made by clicking or through the '
      + 'Mol* panel. Use it instead of parsing the structure file. Read-only: it changes nothing.',
    inputSchema: {
      target: inspectTargetSchema.optional().describe(
        'What to inspect. Omit for the whole scene. Accepts any selector (including a structureId), '
        + 'plus {"kind":"selection"} for what is currently selected and {"kind":"focus"} for the last '
        + `clicked location. ${SELECTOR_HELP}`,
      ),
      detail: z.enum(INSPECT_DETAILS).optional().describe(
        'summary = totals, per-component counts, styles, and appearance; residues = also residue rows; '
        + 'atoms = residue rows with per-atom coordinates. Defaults to summary.',
      ),
      limit: z.number().int().min(1).max(5_000).optional().describe(
        `Maximum residue rows to return. Defaults to ${DEFAULT_INSPECT_LIMIT}; `
        + 'totals and counts are never truncated.',
      ),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'inspect')
    const target = args.target === undefined ? undefined : normalizeInspectTarget(args.target)
    if (target !== undefined && target.kind !== 'selection' && target.kind !== 'focus') {
      validateTargets(store, [target])
    }
    const request: InspectRequest = {
      ...(target === undefined ? {} : { target }),
      ...(args.detail === undefined ? {} : { detail: args.detail }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
    }
    const pending = inspects.enqueue(scene.sceneId, request)
    store.wake()
    const answer = await inspects.wait(pending.queryId, options.inspectTimeoutMs, extra.signal)
    if (!answer.ok) {
      return textResult(`Could not inspect ${scene.label}: ${answer.message}`)
    }
    // Text-only on purpose: Codex surfaces structuredContent in place of the
    // content block, which would hide the formatted inspection from the model.
    return textResult(formatInspectResult(answer.result))
  })

  // Capture must stay a plain tool. Advertising the viewer template makes the
  // host mount a second App card for every screenshot; the agent tab opened by
  // mol_open already polls for and delivers capture requests.
  server.registerTool('mol_capture', {
    title: 'Capture the viewer as PNG',
    description: 'Capture the current molecular viewer viewport as a PNG and attach it to this tool result. '
      + 'The viewer must be open; the app renders the image and returns it. Use it to visually verify a view '
      + 'or show a figure to the user.',
    inputSchema: {
      width: z.number().int().min(64).max(4096).optional()
        .describe(`Capture width in pixels. Default ${options.captureWidth}.`),
      height: z.number().int().min(64).max(4096).optional()
        .describe(`Capture height in pixels. Default ${options.captureHeight}.`),
      transparent: z.boolean().optional().describe('Render with a transparent background.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => {
    const scene = requireScene(store, 'capture')
    const width = args.width ?? options.captureWidth
    const height = args.height ?? options.captureHeight
    const pending = captures.enqueue({
      scene,
      width,
      height,
      transparent: args.transparent === true,
    })
    store.wake()
    const delivery = await captures.wait(pending.captureId, options.captureTimeoutMs, extra.signal)
    const text = `Screenshot of ${scene.label} saved to ${delivery.path} (${delivery.width}x${delivery.height} px).`
    return {
      content: [
        { type: 'text', text },
        { type: 'image', data: Buffer.from(delivery.png).toString('base64'), mimeType: 'image/png' },
      ],
      structuredContent: {
        savedPath: delivery.path,
        width: delivery.width,
        height: delivery.height,
        scene,
        ...(delivery.diagnostics === undefined ? {} : { diagnostics: delivery.diagnostics }),
      },
    }
  })

  registerAppTool(server, 'mol_view_file', {
    title: 'Structure preview',
    description: 'Internal file-viewer entrypoint: open a file selected in the chat file tree in the ' 					+ 'mol4agent viewer. The host passes a file object with its name and resource URI.',
    inputSchema: {
      file: z.object({
        name: z.string().min(1),
        resourceUri: z.string().optional(),
      }).passthrough(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: {
        resourceUri: VIEWER_URI,
        visibility: ['app'],
      },
      'openai/outputTemplate': VIEWER_URI,
      'openai/ui': {
        entrypoints: [{
          type: 'file',
          extensions: previewFileExtensions(),
        }],
      },
    },
  }, async (args, extra) => {
    const file = args.file
    if (isMolxFile(file.name)) {
      const inline = typeof file.blob === 'string'
        ? new Uint8Array(Buffer.from(file.blob, 'base64'))
        : typeof file.text === 'string'
          ? new TextEncoder().encode(file.text)
          : undefined
      let path = file.name
      let label = baseNameOf(file.name)
      let bytes: Uint8Array
      if (inline !== undefined) {
        if (inline.byteLength > options.maxFileBytes) {
          throw new Error(`session file is too large (${inline.byteLength} bytes)`)
        }
        if (!(inline[0] === 0x50 && inline[1] === 0x4b)) throw new Error(`not a Mol* .molx zip archive: ${file.name}`)
        bytes = inline
      } else {
        const sessionPath = findMolecularPath(extra._meta) ?? file.name
        const session = await resolveSessionFile(server, sessionPath, options.maxFileBytes, extra.signal)
        path = session.absolutePath
        label = session.label
        bytes = session.bytes
      }
      const scene = store.openFileSession({
        sceneId: randomUUID(),
        sessionId: randomUUID(),
        path,
        label,
        format: 'pdb',
        bytes,
      })
      store.wake()
      return textResult(
        `Opened Mol* session ${label} (${bytes.byteLength} bytes) in the mol4agent file viewer.`,
        { scene },
      )
    }
    const format = formatOfFile(file.name)
    if (format === undefined) throw new Error(`unsupported molecular file type: ${file.name}`)
    const metadataPath = findMolecularPath(extra._meta)
    const candidates = [...new Set(
      [metadataPath, file.name].filter((candidate): candidate is string => candidate !== undefined && candidate !== ''),
    )]
    let resolved: ResolvedMoleculeFile | undefined
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        resolved = await resolveViewedFile(
          server,
          { ...file, name: candidate },
          options.maxFileBytes,
          extra.signal,
        )
        break
      } catch (reason) {
        lastError = reason
      }
    }
    if (resolved === undefined && file.resourceUri === undefined) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError))
    }
    const scene = store.openFile({
      path: resolved?.absolutePath ?? file.name,
      label: resolved?.label ?? baseNameOf(file.name),
      format,
      bytes: resolved?.bytes ?? new Uint8Array(),
      ...(resolved !== undefined || file.resourceUri === undefined
        ? {}
        : { fileResourceUri: file.resourceUri, fileGzip: isGzipFile(file.name) }),
      commands: [{ op: 'represent', style: { type: 'cartoon', color: 'chain-id' } }],
    })
    return textResult(
      `${resolved === undefined ? `Opened ${baseNameOf(file.name)}` : describeFile(resolved)}`
      + '\n\nOpened in the mol4agent file viewer.',
      { scene },
    )
  })

  // ---- App-only tools -----------------------------------------------------

  server.registerTool('mol_viewer_poll', {
    title: 'Wait for viewer changes',
    description: 'Internal app tool: long-poll for a scene revision change, a pending capture, or a '
      + 'pending inspection/TM-score query. Not intended for the model.',
    inputSchema: {
      sceneId: z.string().optional().describe('The scene the app currently has.'),
      revision: z.number().int().optional().describe('The scene revision the app has applied.'),
      mode: z.enum(['agent', 'file', 'capture']).optional()
        .describe('Which scene source this app follows. Default agent.'),
      timeoutMs: z.number().int().min(1000).max(30_000).optional().describe('Server wait budget. Default 20000.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args, extra) => {
    const mode = args.mode ?? 'agent'
    const deadline = Date.now() + (args.timeoutMs ?? 20_000)
    while (!extra.signal.aborted) {
      // Legacy capture-only page. Current viewers open through mol_open /
      // mol_view_file and claim captures from their agent-mode poll.
      if (mode === 'capture') {
        const capture = captures.claim()
        if (capture !== null) return pollResult(capture.scene, capture, false)
        const remaining = deadline - Date.now()
        if (remaining <= 0) return pollResult(null, null, true)
        const status = await store.waitForChange(Math.min(remaining, 5000), extra.signal)
        if (status === 'aborted') break
        continue
      }

      if (mode === 'file') {
        if (args.sceneId === undefined || args.sceneId === '') {
          const remaining = deadline - Date.now()
          if (remaining <= 0) return pollResult(null, null, true)
          const status = await store.waitForChange(Math.min(remaining, 5000), extra.signal)
          if (status === 'aborted') break
          continue
        }
        const scene = store.snapshotById(args.sceneId)
        if (scene === null) return pollResult(null, null, false, true)
        if (scene.revision !== args.revision) return pollResult(scene, null, false)
        const remaining = deadline - Date.now()
        if (remaining <= 0) return pollResult(scene, null, true)
        const status = await store.waitForChange(Math.min(remaining, 5000), extra.signal)
        if (status === 'aborted') break
        continue
      }

      // A mounted agent tab is bound to the scene it was opened for. It must
      // not follow a later mol_open: each tab keeps its own structure.
      const scene = args.sceneId !== undefined && args.sceneId !== ''
        ? store.snapshotById(args.sceneId)
        : store.snapshotAgent()
      if (scene === null && args.sceneId !== undefined && args.sceneId !== '') {
        return pollResult(null, null, false, true)
      }
      const sceneChanged = scene !== null
        && (args.sceneId === undefined || scene.sceneId !== args.sceneId || scene.revision !== args.revision)
      const inspect = inspects.claim(scene?.sceneId)
      const tmscore = tmscores.claim(scene?.sceneId)
      const capture = captures.claim(scene?.sceneId)
      const sessionExport = sessions.claim(scene?.sceneId)
      if (sceneChanged || capture !== null || inspect !== null || tmscore !== null || sessionExport !== null) {
        return pollResult(
          scene ?? capture?.scene ?? null,
          capture,
          false,
          false,
          inspect,
          tmscore,
          sessionExport,
        )
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) return pollResult(scene, null, true)
      const status = await store.waitForChange(Math.min(remaining, 5000), extra.signal)
      if (status === 'aborted') break
    }
    return pollResult(mode === 'agent' ? store.snapshotAgent() : null, null, false)
  })

  server.registerTool('mol_capture_deliver', {
    title: 'Deliver a screenshot',
    description: 'Internal app tool: commit a rendered PNG for a pending mol_capture request.',
    inputSchema: {
      captureId: z.string().min(1),
      data: z.string().min(1).describe('Base64 PNG bytes.'),
      width: z.number().int().min(1),
      height: z.number().int().min(1),
      diagnostics: z.record(z.string(), z.unknown()).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args, extra) => {
    const png = decodeBase64Png(args.data)
    const root = await workspaceRoot(server, extra.signal)
    const path = await saveCapture(root, args.captureId, png)
    if (!captures.deliver(args.captureId, {
      png,
      width: args.width,
      height: args.height,
      path,
      ...(args.diagnostics === undefined ? {} : { diagnostics: args.diagnostics }),
    })) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The capture request expired before the screenshot arrived.' }],
      }
    }
    return textResult(`Screenshot delivered (${args.width}x${args.height} px).`, {
      ok: true,
      path,
      width: args.width,
      height: args.height,
    })
  })

  server.registerTool('mol_capture_fail', {
    title: 'Fail a screenshot request',
    description: 'Internal app tool: report why a pending mol_capture request could not be rendered.',
    inputSchema: {
      captureId: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    captures.fail(args.captureId, args.message)
    return textResult('Capture failure recorded.')
  })

  server.registerTool('mol_inspect_deliver', {
    title: 'Deliver an inspection answer',
    description: 'Internal app tool: commit the compressed live-viewer answer for a pending mol_inspect request.',
    inputSchema: {
      queryId: z.string().min(1),
      data: z.string().min(1).describe('Base64 gzip JSON: {ok:true,result} or {ok:false,message}.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const answer = decodeInspectPayload(args.data)
    if (answer === undefined) {
      inspects.fail(args.queryId, 'the viewer sent a malformed or oversized inspection answer')
      return {
        isError: true,
        content: [{ type: 'text', text: 'The inspection answer was malformed or too large.' }],
      }
    }
    if (!inspects.deliver(args.queryId, answer)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The inspection request expired before the answer arrived.' }],
      }
    }
    return textResult('Inspection answer delivered.', { ok: true })
  })

  server.registerTool('mol_inspect_fail', {
    title: 'Fail an inspection request',
    description: 'Internal app tool: report why a pending mol_inspect request could not be answered.',
    inputSchema: {
      queryId: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    inspects.fail(args.queryId, args.message)
    return textResult('Inspection failure recorded.')
  })

  server.registerTool('mol_tmscore_deliver', {
    title: 'Deliver a TM-score answer',
    description: 'Internal app tool: commit the live-viewer TM-score result for a pending mol_tmscore request.',
    inputSchema: {
      queryId: z.string().min(1),
      data: z.string().min(1).describe('JSON: {ok:true,result} or {ok:false,message}.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const answer = decodeTmScorePayload(args.data)
    if (answer === undefined) {
      tmscores.fail(args.queryId, 'the viewer sent a malformed TM-score answer')
      return {
        isError: true,
        content: [{ type: 'text', text: 'The TM-score answer was malformed.' }],
      }
    }
    if (!tmscores.deliver(args.queryId, answer)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The TM-score request expired before the answer arrived.' }],
      }
    }
    return textResult('TM-score answer delivered.', { ok: true })
  })

  server.registerTool('mol_tmscore_fail', {
    title: 'Fail a TM-score request',
    description: 'Internal app tool: report why a pending mol_tmscore request could not be computed.',
    inputSchema: {
      queryId: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    tmscores.fail(args.queryId, args.message)
    return textResult('TM-score failure recorded.')
  })

  server.registerTool('mol_align_deliver', {
    title: 'Deliver alignment metrics',
    description: 'Internal app tool: report the result of executing one align command to a waiting mol_align call.',
    inputSchema: {
      sceneId: z.string().min(1),
      commandIndex: z.number().int().min(0),
      data: z.string().min(1).describe('JSON: {ok:true,result} or {ok:false,message}.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const answer = decodeAlignPayload(args.data)
    if (answer === undefined) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The alignment answer was malformed.' }],
      }
    }
    if (!aligns.deliver(args.sceneId, args.commandIndex, answer)) {
      return textResult('No tool call was waiting for this alignment.', { ok: true, matched: false })
    }
    return textResult('Alignment result delivered.', { ok: true, matched: true })
  })

  server.registerTool('mol_model_deliver', {
    title: 'Deliver model switch result',
    description: 'Internal app tool: report the result of executing one model command to a waiting mol_model call.',
    inputSchema: {
      sceneId: z.string().min(1),
      commandIndex: z.number().int().min(0),
      data: z.string().min(1).describe('JSON: {ok:true,model,modelCount} or {ok:false,message}.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const answer = decodeModelPayload(args.data)
    if (answer === undefined) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The model answer was malformed.' }],
      }
    }
    if (!models.deliver(args.sceneId, args.commandIndex, answer)) {
      return textResult('No tool call was waiting for this model change.', { ok: true, matched: false })
    }
    return textResult('Model result delivered.', { ok: true, matched: true })
  })

  server.registerTool('mol_session_export_deliver', {
    title: 'Deliver a Mol* session',
    description: 'Internal app tool: commit native .molx bytes for a pending mol_export_session request.',
    inputSchema: {
      exportId: z.string().min(1),
      data: z.string().min(1).describe('Base64 .molx bytes.'),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const bytes = decodeSessionExport(args.data)
    if (bytes === undefined) {
      sessions.fail(args.exportId, 'the viewer sent an empty or oversized session payload')
      return {
        isError: true,
        content: [{ type: 'text', text: 'The session payload was empty or too large.' }],
      }
    }
    if (!sessions.deliver(args.exportId, bytes)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'The session export request expired before the bytes arrived.' }],
      }
    }
    return textResult('Session bytes delivered.', { ok: true })
  })

  server.registerTool('mol_session_export_fail', {
    title: 'Fail a session export',
    description: 'Internal app tool: report why a pending mol_export_session request could not be satisfied.',
    inputSchema: {
      exportId: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    sessions.fail(args.exportId, args.message)
    return textResult('Session export failure recorded.')
  })

  server.registerTool('mol_session_import_deliver', {
    title: 'Deliver restored session structures',
    description: 'Internal app tool: report the structures a Mol* .molx import restored.',
    inputSchema: {
      sceneId: z.string().min(1),
      sessionId: z.string().min(1),
      version: z.string().min(1).optional(),
      size: z.number().int().min(1),
      structures: z.array(z.object({
        id: z.string().regex(STRUCTURE_ID_PATTERN),
        label: z.string().min(1),
        format: z.string().min(1),
      })),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    const structures: SceneStructureSnapshot[] = []
    for (const item of args.structures) {
      if (!isMolFormat(item.format)) {
        sessionImports.fail(args.sceneId, args.sessionId, 'the viewer reported an unsupported structure format')
        return {
          isError: true,
          content: [{ type: 'text', text: 'The restored structures had an unsupported format.' }],
        }
      }
      structures.push({ id: item.id, label: item.label, format: item.format })
    }
    const delivered = sessionImports.deliver({
      sceneId: args.sceneId,
      sessionId: args.sessionId,
      version: args.version ?? 'unknown',
      size: args.size,
      structures,
    })
    // `mol_open` returns before the app mounts, so the store is updated from
    // this post-mount report rather than a waiting tool call.
    const record = store.record(args.sceneId)
    if (record?.session?.id === args.sessionId) {
      store.setImportedStructures(args.sceneId, args.sessionId, structures, args.version)
    }
    sessionOpenPrevious.delete(args.sceneId)
    return textResult(
      delivered ? 'Restored session structures delivered.' : 'Restored session structures recorded.',
      { ok: true, matched: delivered },
    )
  })

  server.registerTool('mol_session_import_fail', {
    title: 'Fail a session import',
    description: 'Internal app tool: report why a Mol* .molx import could not be restored.',
    inputSchema: {
      sceneId: z.string().min(1),
      sessionId: z.string().min(1),
      message: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  }, async (args) => {
    sessionImports.fail(args.sceneId, args.sessionId, args.message)
    const previous = sessionOpenPrevious.get(args.sceneId)
    sessionOpenPrevious.delete(args.sceneId)
    const record = store.record(args.sceneId)
    if (record?.session?.id === args.sessionId && record.source === 'agent') {
      // A failed new agent scene must not stay as an empty session tab.
      if (previous !== undefined) store.restoreAgent(previous)
      else store.clearAgent()
    }
    return textResult('Session import failure recorded.')
  })
}

function pollResult(
  scene: SceneSnapshot | null,
  capture: ReturnType<CaptureHub['claim']>,
  timedOut: boolean,
  missing = false,
  inspect: ReturnType<InspectHub['claim']> = null,
  tmscore: ReturnType<TmScoreHub['claim']> = null,
  sessionExport: ReturnType<SessionExportHub['claim']> = null,
): CallToolResult {
  return {
    content: [{ type: 'text', text: timedOut ? 'No viewer changes.' : 'Viewer update.' }],
    structuredContent: { scene, capture, inspect, tmscore, sessionExport, timedOut, ...(missing ? { missing: true } : {}) },
  }
}

/** Serve one structure's raw bytes on the shared scene resource. */
function structureResource(
  store: SceneStore,
  href: string,
  sceneId: string,
  structureId?: string,
) {
  const structure = store.structure(sceneId, structureId)
  if (structure === undefined) {
    throw new Error(structureId === undefined
      ? `structure scene ${sceneId} is no longer available`
      : `structure "${structureId}" in scene ${sceneId} is no longer available`)
  }
  if (isBinaryFormat(structure.format)) {
    return {
      contents: [{
        uri: href,
        mimeType: 'application/octet-stream',
        blob: Buffer.from(structure.bytes).toString('base64'),
      }],
    }
  }
  return {
    contents: [{
      uri: href,
      mimeType: 'text/plain',
      text: new TextDecoder('utf-8', { fatal: false }).decode(structure.bytes),
    }],
  }
}

function textResult(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
  }
}

function requireScene(store: SceneStore, action: string): SceneSnapshot {
  const scene = store.snapshotAgent()
  if (scene === null) throw new Error(`open a structure with mol_open before trying to ${action} it`)
  return scene
}

/** A structure selector or one of the live viewer states an inspection accepts. */
function normalizeInspectTarget(value: unknown): InspectTarget {
  if (typeof value === 'object' && value !== null) {
    const kind = (value as { kind?: unknown }).kind
    if (kind === 'selection') return { kind: 'selection' }
    if (kind === 'focus') return { kind: 'focus' }
  }
  return normalizeSelector(value)
}

function validateTargets(store: SceneStore, selectors: readonly StructureSelector[]): void {
  const scene = store.snapshotAgent()
  if (scene === null) return
  const record = store.record(scene.sceneId)
  if (record === undefined) return
  const activeIds = new Set(activeStructures(record).map(structure => structure.id))
  const structures = record.structures.filter(structure => activeIds.has(structure.id))
  for (const selector of selectors) {
    const scoped = selector.structureId === undefined
      ? structures
      : structures.filter(structure => structure.id === selector.structureId)
    if (selector.structureId !== undefined && scoped.length === 0) {
      throw new Error(
        `no active structure with id "${selector.structureId}"; use mol_list_structures to see ids`,
      )
    }
    validateSelectorAgainst(scoped, selector)
  }
}

function validateSelectorAgainst(
  structures: readonly SceneStructureRecord[],
  selector: StructureSelector,
): void {
  const allSummaries = structures.map(structure => structure.summary)
  // A structure restored from a `.molx` session has no server-side summary;
  // validating only the other structures would reject valid selectors.
  if (allSummaries.length === 0 || allSummaries.some(summary => summary === undefined || !summary.complete)) return
  const summaries = allSummaries as StructureSummary[]
  const chains = [...new Set(summaries.flatMap(summary => summary.chains.map(chain => chain.id)))]
  const chainList = chains.length === 0 ? '(none)' : chains.join(', ')
  const scope = selector.structureId === undefined ? '' : ` in structure "${selector.structureId}"`
  switch (selector.kind) {
    case 'chain':
      if (!chains.includes(selector.chain)) {
        throw new Error(`chain "${selector.chain}" does not exist${scope}; available chains: ${chainList}`)
      }
      return
    case 'comp': {
      const components = [...new Set([
        ...summaries.flatMap(summary => summary.chains.flatMap(chain => chain.compIds)),
        ...summaries.flatMap(summary => summary.ligands.map(ligand => ligand.compId)),
      ])]
      if (!components.includes(selector.compId)) {
        throw new Error(
          `component "${selector.compId}" does not exist${scope}; available components: `
          + `${components.length === 0 ? '(none)' : components.join(', ')}`,
        )
      }
      return
    }
    case 'residue':
    case 'residues': {
      const candidates = selector.chain === undefined
        ? structures
        : structures.filter(structure =>
          structure.summary?.chains.some(chain => chain.id === selector.chain) === true)
      if (candidates.length === 0) {
        throw new Error(`chain "${selector.chain ?? ''}" does not exist${scope}; available chains: ${chainList}`)
      }
      const start = selector.kind === 'residue' ? selector.index : selector.start
      const end = selector.kind === 'residue' ? selector.index : selector.end
      const extents = candidates.map(structure => ({
        structure,
        extent: residueExtent(structure.bytes, structure.format, selector.chain),
      }))
      // A format without a parsed residue table cannot be checked cheaply;
      // leave that to Mol* rather than rejecting a valid selection.
      if (extents.some(entry => entry.extent === undefined)) return
      const hits = extents.filter(entry =>
        entry.extent !== undefined && end >= entry.extent.min && start <= entry.extent.max)
      if (hits.length === 0) {
        const detail = extents.map(entry =>
          `${entry.structure.id}: ${String(entry.extent?.min)}-${String(entry.extent?.max)}`).join(', ')
        throw new Error(
          `residues ${String(start)}-${String(end)} do not intersect `
          + `${selector.chain === undefined ? 'structure' : `chain ${selector.chain}`}${scope} `
          + `(parsed ranges ${detail})`,
        )
      }
      return
    }
    case 'all':
    case 'polymer':
    case 'protein':
    case 'nucleic':
    case 'ligand':
    case 'water':
    case 'ion':
    case 'secondary-structure':
    case 'schema':
      return
  }
}

function residueExtent(
  bytes: Uint8Array,
  format: SceneRecord['format'],
  chain: string | undefined,
): { readonly min: number; readonly max: number } | undefined {
  if (format !== 'pdb' && format !== 'pdbqt' && format !== 'pqr') return undefined
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('ATOM  ') && !line.startsWith('HETATM')) continue
    if (chain !== undefined && (line[21] ?? '') !== chain) continue
    const index = Number.parseInt(line.slice(22, 26).trim(), 10)
    if (!Number.isFinite(index)) continue
    if (index < min) min = index
    if (index > max) max = index
  }
  return Number.isFinite(min) ? { min, max } : undefined
}

function summarizeSafely(bytes: Uint8Array, format: SceneRecord['format']): StructureSummary | undefined {
  try {
    return summarizeStructure({ data: bytes, format })
  } catch {
    return undefined
  }
}

/**
 * Codex attaches the selected file path to the file-viewer tool call metadata.
 * Find it so the server can read the bytes once and every tab can use the
 * shared structure resource instead of an app-scoped host resource.
 */
function findMolecularPath(value: unknown, depth = 0): string | undefined {
  if (depth > 5 || value === null || typeof value !== 'object') return undefined
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (typeof child === 'string') {
      // `.molx` is a session archive, not a `MolFormat`, but the host still
      // passes its absolute path in `_meta`. Accept it here so the file-tree
      // entrypoint can resolve a session outside the workspace root.
      if (/[\\/]/u.test(child) && (formatOfFile(child) !== undefined || isMolxFile(child))) return child
      continue
    }
    const found = findMolecularPath(child, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

async function resolveViewedFile(
  server: McpServer,
  file: {
    readonly name: string
    readonly resourceUri?: string
    readonly text?: string
    readonly blob?: string
  },
  maxFileBytes: number,
  signal: AbortSignal,
): Promise<ResolvedMoleculeFile> {
  const format = formatOfFile(file.name)
  if (format !== undefined) {
    const bytes = typeof file.blob === 'string'
      ? new Uint8Array(Buffer.from(file.blob, 'base64'))
      : typeof file.text === 'string'
        ? new TextEncoder().encode(file.text)
        : undefined
    if (bytes !== undefined) {
      if (bytes.byteLength > maxFileBytes) throw new Error(`file is too large (${bytes.byteLength} bytes)`)
      let decoded: Uint8Array = bytes
      if (typeof file.blob === 'string' && isGzipFile(file.name)) {
        try {
          decoded = gunzipBytes(bytes, maxFileBytes)
        } catch (reason) {
          throw new Error(`cannot decompress ${file.name}: ${reason instanceof Error ? reason.message : String(reason)}`)
        }
      }
      return {
        absolutePath: file.name,
        format,
        label: baseNameOf(file.name),
        bytes: decoded,
      }
    }
  }

  const candidates = new Set<string>()
  candidates.add(file.name)
  if (file.resourceUri?.startsWith('file://')) {
    try {
      candidates.add(fileURLToPath(file.resourceUri))
    } catch {
      // The host resource URI is not a plain file URI; try the name only.
    }
  }
  let lastError: unknown
  for (const candidate of candidates) {
    try {
      return await resolveMoleculeFile(server, candidate, maxFileBytes, signal)
    } catch (reason) {
      lastError = reason
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function styleOf(args: {
  readonly type?: StyleSpec['type']
  readonly color?: StyleSpec['color']
  readonly colorParams?: { readonly value: string | number }
}): StyleSpec {
  const style: {
    type?: StyleSpec['type']
    color?: StyleSpec['color']
    colorParams?: { value: string | number }
  } = {}
  if (args.type !== undefined) style.type = args.type
  if (args.color !== undefined) style.color = args.color
  // Normalize here so the stored command and every app replay carry the
  // resolved 24-bit colour, and a bad value fails the tool before it mutates
  // the scene (core rejects it later too, but only inside the viewer).
  if (args.colorParams !== undefined) style.colorParams = { value: parseColor(args.colorParams.value) }
  return Object.keys(style).length === 0 ? { type: 'cartoon', color: 'chain-id' } : style
}

function describeStyle(args: {
  readonly type?: StyleSpec['type']
  readonly color?: StyleSpec['color']
  readonly colorParams?: { readonly value: string | number }
  readonly target?: unknown
  readonly replace?: boolean
}): string {
  const color = args.colorParams === undefined ? '' : ` ${formatColor(parseColor(args.colorParams.value))}`
  const style = [args.type ?? 'cartoon', args.color ?? 'chain-id'].join(' / ') + color
  const mode = args.replace === false ? ' (overlaid)' : ''
  if (args.target === undefined) return `Applied ${style}${mode} to the whole structure.`
  return `Applied ${style}${mode} to ${describeSelector(normalizeSelector(args.target))}.`
}

/**
 * Resolve a numeric measurement from the live viewer.
 *
 * The command itself is already appended; an inspection failure only omits the
 * optional number, it never removes the measurement from the scene.
 */
async function measureValue(
  inspects: InspectHub,
  store: SceneStore,
  scene: SceneSnapshot,
  targets: readonly StructureSelector[],
  kind: 'distance' | 'angle' | 'dihedral',
  timeoutMs: number,
  signal: AbortSignal,
): Promise<number | undefined> {
  try {
    const pending = targets.map(target => inspects.enqueue(scene.sceneId, {
      target,
      detail: 'residues',
    }))
    store.wake()
    const answers = await Promise.all(pending.map(request =>
      inspects.wait(request.queryId, timeoutMs, signal)))
    const centers: Point[] = []
    for (const answer of answers) {
      if (!answer.ok) return undefined
      const center = centerOf(answer.result)
      if (center === undefined) return undefined
      centers.push(center)
    }
    return measurementValue(kind, centers)
  } catch {
    return undefined
  }
}

function describeSelector(value: { readonly kind: string } & Record<string, unknown>): string {
  const scope = typeof value.structureId === 'string' ? ` in structure ${value.structureId}` : ''
  switch (value.kind) {
    case 'chain': return `chain ${String(value.chain)}${scope}`
    case 'residue': return `residue ${String(value.chain ?? '')}${String(value.index)}${scope}`.trim()
    case 'residues': return `residues ${String(value.chain ?? '')}${String(value.start)}-${String(value.end)}${scope}`.trim()
    case 'comp': return `residues named ${String(value.compId)}${scope}`
    case 'secondary-structure': return `${String(value.value) === 'sheet' ? 'beta sheet' : 'helix'} residues${scope}`
    default: return `${value.kind}${scope}`
  }
}

function describeFile(file: ResolvedMoleculeFile, summaryOverride?: StructureSummary): string {
  const head = `<structure path="${escapeAttribute(file.absolutePath)}" format="${file.format}" bytes="${file.bytes.byteLength}">`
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
      .map(chain => `- ${chain.id}: ${chain.kind}, ${chain.residues} residues, ${chain.atoms} atoms`
        + `${chain.compIds.length === 0 ? '' : ` [${chain.compIds.join(', ')}]`}`)
      .join('\n')
  const ligands = summary.ligands.length === 0
    ? 'none'
    : summary.ligands.map(ligand => `${ligand.compId} x${ligand.count}`).join(', ')
  return [
    head,
    `atoms: ${summary.atomCount}, residues: ${summary.residueCount}, models: ${summary.modelCount}`,
    'chains:',
    chains,
    `ligands: ${ligands}`,
    '</structure>',
  ].join('\n')
}

/**
 * BCIF is renderable but not summarizable from its bytes by core. For an RCSB
 * BCIF download, read the matching mmCIF once so `mol_fetch` can still return a
 * useful summary; the saved artifact remains the requested BCIF file.
 */
async function summarizeBcifCounterpart(
  source: ResolvedSource,
  options: MolToolOptions,
  signal: AbortSignal,
): Promise<StructureSummary | undefined> {
  if (source.sourceDb !== 'rcsb-bcif') return undefined
  const url = `https://files.rcsb.org/download/${source.entryId.toUpperCase()}.cif`
  try {
    const fetchImpl = options.fetchImpl ?? fetch
    const abort = AbortSignal.any([signal, AbortSignal.timeout(options.fetchTimeoutMs)])
    const response = await fetchImpl(url, { signal: abort })
    if (!response.ok) return undefined
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > options.maxFileBytes) return undefined
    return summarizeStructure({ data: bytes, format: 'mmcif' })
  } catch {
    return undefined
  }
}

/** Adapter-side display classification for coordinate-only small-molecule files. */
function classifySummaryForDisplay(format: SceneRecord['format'], summary: StructureSummary): StructureSummary {
  if (summary.chains.length !== 1) return summary
  const [chain] = summary.chains
  if (chain === undefined) return summary
  if (format === 'xyz' && chain.kind === 'polymer') {
    return {
      ...summary,
      chains: [{ ...chain, kind: 'ligand' }],
      ligands: summary.ligands.length > 0
        ? summary.ligands
        : [{ compId: chain.compIds[0] ?? 'XYZ', count: 1 }],
    }
  }
  if (
    format === 'gro'
    && chain.kind === 'polymer'
    && chain.compIds.length > 0
    && chain.compIds.every(compId => ['WAT', 'HOH', 'H2O'].includes(compId))
  ) {
    return { ...summary, chains: [{ ...chain, kind: 'water' }] }
  }
  return summary
}

function formatInterface(label: string, result: InterfaceResult): string {
  if (result.residues.length === 0) {
    return `No interface residues within ${result.cutoff} A for ${label}.`
  }
  const ranges = result.ranges.map(range => range.start === range.end
    ? `chain ${range.chain}: ${range.start}`
    : `chain ${range.chain}: ${range.start}-${range.end}`)
  return `Interface of ${label} at ${result.cutoff} A: ${result.residues.length} residues, `
    + `${result.ranges.length} ranges (${result.contactPairs} residue pairs).\n`
    + ranges.map(line => `- ${line}`).join('\n')
    + '\n\nStyle a range with mol_style target {"kind":"residues","chain":"A","start":26,"end":33}.\n'
    + `JSON: ${JSON.stringify({ cutoff: result.cutoff, residues: result.residues, ranges: result.ranges })}`
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function decodeBase64Png(data: string): Uint8Array {
  const compact = data.replace(/\s+/gu, '')
  if (compact.length === 0 || compact.length % 4 !== 0) throw new Error('capture data is not valid base64')
  if (compact.length > 24_000_000) throw new Error('capture is too large (limit 24 MB base64)')
  const png = new Uint8Array(Buffer.from(compact, 'base64'))
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (png.byteLength < signature.length || signature.some((value, index) => png[index] !== value)) {
    throw new Error('capture data is not a PNG')
  }
  return png
}

async function saveCapture(root: string, captureId: string, png: Uint8Array): Promise<string> {
  const directory = join(root, '.mol4agent', 'captures')
  await mkdir(directory, { recursive: true })
  const file = join(directory, `mol4agent-${Date.now()}-${captureId.slice(0, 8)}.png`)
  await writeFile(file, png)
  return file
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** Serve one scene's native `.molx` bytes to the app. */
function sessionResource(store: SceneStore, href: string, sceneId: string) {
  const bytes = store.sessionBytes(sceneId)
  if (bytes === undefined) throw new Error(`session scene ${sceneId} has no importable session`)
  return {
    contents: [{
      uri: href,
      mimeType: 'application/zip',
      blob: Buffer.from(bytes).toString('base64'),
    }],
  }
}
