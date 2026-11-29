/**
 * Native Mol* session (`.molx`) export and import on top of a `PluginContext`.
 *
 * Mol* already owns the session format: `serialize({ type: 'molx' })` packages
 * the state snapshot plus every referenced asset (so locally opened structure
 * bytes survive), and `setStateSnapshot` restores it. This module only wraps
 * those native calls with byte-oriented results and structured errors; it never
 * replays mol4agent commands or writes a state-only `.molj`.
 *
 * The same module rebuilds mol4agent's scene bookkeeping from the restored
 * Mol* state. Structure ids and formats are recovered from the tags mol4agent
 * puts on each structure transform; a session created by plain Mol* has no
 * such tags, so it gets deterministic ids (`structure`, `structure-2`, ...) and
 * a format inferred from the parser that built each structure.
 *
 * @module @gcszhn/mol4agent-core/session
 */
import type { PluginContext } from 'molstar/lib/mol-plugin/context'
import { PLUGIN_VERSION } from 'molstar/lib/mol-plugin/version.js'
import { PluginStateSnapshotManager } from 'molstar/lib/mol-plugin-state/manager/snapshots.js'
import { PluginStateObject as SO } from 'molstar/lib/mol-plugin-state/objects.js'
import type { StructureRef } from 'molstar/lib/mol-plugin-state/manager/structure/hierarchy-state.js'
import { Structure, StructureElement } from 'molstar/lib/mol-model/structure.js'
import { Unzip } from 'molstar/lib/mol-util/zip/zip.js'
import type { MolFormat, StructureSummary } from './protocol.ts'
import { Mol4AgentError, isMolFormat, isStructureId } from './protocol.ts'
import { SummaryBuilder } from './parse/aggregate.ts'
import { extractResidues } from './inspect-mol.ts'
import { ensureSecondaryStructure } from './secondary-structure.ts'

/** Tag prefix carrying mol4agent's stable structure id through a `.molx`. */
export const SESSION_STRUCTURE_ID_TAG = 'mol4agent-structure-id:'
/** Tag prefix carrying the adapter-chosen `MolFormat` through a `.molx`. */
export const SESSION_STRUCTURE_FORMAT_TAG = 'mol4agent-structure-format:'
/** Tag prefix carrying the adapter-supplied display label through a `.molx`. */
export const SESSION_STRUCTURE_LABEL_TAG = 'mol4agent-structure-label:'

/** Result of importing one native Mol* session. */
export interface ImportedSession {
  /** Mol* plugin version that produced the session, from its state snapshot. */
  readonly version: string
  /** Bytes accepted for import (the `.molx` payload). */
  readonly size: number
}

/** One structure restored from a session, with the bookkeeping mol4agent needs. */
export interface RestoredStructure {
  readonly id: string
  readonly format: MolFormat
  readonly label?: string
  readonly summary: StructureSummary
  /** Mol* state ref of the structure cell; commands use it to reach the scene. */
  readonly cellRef: string
}

/** Upper bound for a decompressed `state.json`; a session, not a structure file. */
export const MAX_SESSION_STATE_BYTES = 512 * 1024 * 1024

/** Tags mol4agent adds when it loads a structure, so a `.molx` round-trips ids. */
export function sessionTagsOf(id: string, format: MolFormat, label?: string): string[] {
  const tags = [`${SESSION_STRUCTURE_ID_TAG}${id}`, `${SESSION_STRUCTURE_FORMAT_TAG}${format}`]
  if (label !== undefined && label !== '') tags.push(`${SESSION_STRUCTURE_LABEL_TAG}${label}`)
  return tags
}

/** Tag one structure transform without touching its parameters or children. */
export async function tagStructure(
  plugin: PluginContext,
  cellRef: string,
  id: string,
  format: MolFormat,
  label?: string,
): Promise<void> {
  const refs = plugin.state.data.selectQ(q => q.byRef(cellRef))
  if (refs.length === 0) return
  await plugin.state.data.build().to(cellRef).tag(sessionTagsOf(id, format, label)).commit()
}

/**
 * Serialize the live viewer to native `.molx` bytes.
 *
 * Mol*'s snapshot manager bundles `state.json` and the assets referenced by the
 * state tree. Raw structure bytes supplied through `rawData` are serialized
 * inline by Mol*'s own `RawData` transformer, which is what makes locally
 * opened files portable.
 */
export async function exportSessionBytes(plugin: PluginContext): Promise<Uint8Array> {
  try {
    // A headless `PluginContext` (unit tests) has no canvas; asking Mol* for
    // camera/canvas state there throws. The product viewer always has one, so
    // this only relaxes the snapshot params when the renderer is absent.
    const params = plugin.canvas3d === undefined
      ? { camera: false, canvas3d: false, canvas3dContext: false }
      : undefined
    const blob = await plugin.managers.snapshot.serialize({ type: 'molx', ...(params === undefined ? {} : { params }) })
    return new Uint8Array(await blob.arrayBuffer())
  } catch (reason) {
    throw new Mol4AgentError(
      'SESSION_EXPORT_FAILED',
      `could not serialize the Mol* session: ${reason instanceof Error ? reason.message : String(reason)}`,
    )
  }
}

/**
 * Restore native `.molx` bytes into the live viewer.
 *
 * The payload must be a Mol* session zip containing `state.json`. Corrupt
 * archives, missing state, unsupported snapshots, and restore failures all
 * surface as `SESSION_IMPORT_FAILED`. On success the previous state tree,
 * measurements, and assets are replaced by the session's own.
 */
export async function importSessionBytes(plugin: PluginContext, data: Uint8Array): Promise<ImportedSession> {
  if (!(data instanceof Uint8Array) || data.byteLength === 0) {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the session file is empty')
  }
  let files: Awaited<ReturnType<typeof unzipSession>>
  try {
    files = await unzipSession(plugin, data)
  } catch (reason) {
    if (reason instanceof Mol4AgentError) throw reason
    throw new Mol4AgentError(
      'SESSION_IMPORT_FAILED',
      `the file is not a readable Mol* .molx session: ${reason instanceof Error ? reason.message : String(reason)}`,
    )
  }

  const stateFile = files['state.json']
  if (!(stateFile instanceof Uint8Array)) {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the session archive has no state.json; is this a Mol* .molx file?')
  }
  if (stateFile.byteLength > MAX_SESSION_STATE_BYTES) {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the session state is too large to restore')
  }
  let snapshot: unknown
  try {
    snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(stateFile))
  } catch (reason) {
    throw new Mol4AgentError(
      'SESSION_IMPORT_FAILED',
      `state.json is not valid JSON: ${reason instanceof Error ? reason.message : String(reason)}`,
    )
  }
  if (!PluginStateSnapshotManager.isStateSnapshot(snapshot)) {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'state.json is not a Mol* state snapshot')
  }
  const entries = (snapshot as { entries?: unknown }).entries
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the Mol* session contains no snapshots')
  }
  const version = typeof (snapshot as { version?: unknown }).version === 'string'
    ? (snapshot as { version: string }).version
    : 'unknown'

  // Validate the asset index before clearing the current one, so a malformed
  // archive leaves the viewer untouched.
  const assets = readAssets(files)
  // Keep the current assets so a failed restore does not break the scene that
  // is still on screen; Mol*'s state tree may still reference them.
  const previousAssets = plugin.managers.asset.assets.map(entry => ({ asset: entry.asset, file: entry.file }))
  const importedIds = new Set(assets.map(([id]) => id))
  try {
    for (const [, asset, bytes] of assets) {
      plugin.managers.asset.set(asset as never, new File([bytes as unknown as BlobPart], asset.name))
    }
    await plugin.managers.snapshot.setStateSnapshot(snapshot)
    for (const ref of plugin.managers.structure.hierarchy.current.structures) {
      const structure = ref.transform?.cell.obj?.data ?? ref.cell.obj?.data
      if (structure === undefined) continue
      try {
        await ensureSecondaryStructure(plugin, structure)
      } catch (reason) {
        plugin.log.warn(`[mol4agent] could not attach secondary structure: ${reason instanceof Error ? reason.message : String(reason)}`)
      }
    }
    // Drop assets that only the replaced scene referenced, so a later export
    // does not bundle unrelated stale data. Imported ids may have overwritten
    // an old entry; those stay.
    for (const entry of previousAssets) {
      if (!importedIds.has(String(entry.asset.id))) plugin.managers.asset.delete(entry.asset)
    }
  } catch (reason) {
    try {
      for (const entry of previousAssets) plugin.managers.asset.set(entry.asset, entry.file)
    } catch {
      // Best effort: the import failure is the error the caller needs.
    }
    throw new Mol4AgentError(
      'SESSION_IMPORT_FAILED',
      `could not restore this Mol* session (saved by Mol* ${version}, this viewer runs ${PLUGIN_VERSION}): `
        + `${reason instanceof Error ? reason.message : String(reason)}`,
    )
  }
  if (version !== 'unknown' && version !== PLUGIN_VERSION) {
    plugin.log.warn(`[mol4agent] imported a Mol* ${version} session into Mol* ${PLUGIN_VERSION}`)
  }
  return { version, size: data.byteLength }
}

/** Rebuild scene entries from the structures Mol* restored. */
export function restoredStructures(plugin: PluginContext): RestoredStructure[] {
  const used = new Set<string>()
  const restored: RestoredStructure[] = []
  let generated = 0
  for (const ref of plugin.managers.structure.hierarchy.current.structures) {
    const cellRef = ref.cell.transform.ref
    const tags = ref.cell.transform.tags ?? []
    const taggedId = tagSuffix(tags, SESSION_STRUCTURE_ID_TAG)
    const taggedFormat = tagSuffix(tags, SESSION_STRUCTURE_FORMAT_TAG)
    const taggedLabel = tagSuffix(tags, SESSION_STRUCTURE_LABEL_TAG)
    const id = taggedId !== undefined && isStructureId(taggedId) && !used.has(taggedId)
      ? taggedId
      : generatedStructureId(used, generated++)
    used.add(id)
    const format = taggedFormat !== undefined && isMolFormat(taggedFormat)
      ? taggedFormat
      : inferFormat(plugin, ref)
    const trajectory = ref.model?.trajectory
    const sourceLabel = trajectory === undefined
      ? undefined
      : plugin.state.data.cells.get(trajectory.cell.transform.parent)?.obj?.label
    const label = taggedLabel ?? sourceLabel ?? trajectory?.cell.obj?.label ?? ref.cell.obj?.label
    const summary = summarizeStructureObject(ref.cell.obj?.data, format, label)
    restored.push({
      id,
      format,
      ...(label === undefined ? {} : { label }),
      summary,
      cellRef,
    })
  }
  return restored
}

function generatedStructureId(used: ReadonlySet<string>, startAt: number): string {
  if (!used.has('structure')) return 'structure'
  let index = Math.max(2, startAt + 1)
  while (used.has(`structure-${index}`)) index += 1
  return `structure-${index}`
}

function tagSuffix(tags: readonly string[], prefix: string): string | undefined {
  for (const tag of tags) {
    if (tag.startsWith(prefix)) return tag.slice(prefix.length)
  }
  return undefined
}

/**
 * Infer the input format of a restored structure from the Mol* parser that
 * built it. A mol4agent-written session carries a format tag, so this only
 * applies to sessions saved by plain Mol*.
 */
function inferFormat(plugin: PluginContext, ref: StructureRef): MolFormat {
  const trajectory = ref.model?.trajectory
  const name = trajectory?.cell.transform.transformer.definition.name
  switch (name) {
    case 'trajectory-from-pdb': {
      const variant = (trajectory?.cell.transform.params as { variant?: unknown } | undefined)?.variant
      return variant === 'pdbqt' ? 'pdbqt' : variant === 'pqr' ? 'pqr' : 'pdb'
    }
    case 'trajectory-from-mmcif': {
      const parent = plugin.state.data.cells.get(trajectory!.cell.transform.parent)
      return parent !== undefined && SO.Data.Binary.is(parent.obj) ? 'bcif' : 'mmcif'
    }
    case 'trajectory-from-gro':
      return 'gro'
    case 'trajectory-from-xyz':
      return 'xyz'
    case 'trajectory-from-mol':
      return 'mol'
    case 'trajectory-from-sdf':
      return 'sdf'
    case 'trajectory-from-mol2':
      return 'mol2'
    default:
      // A Mol* session may hold shapes, volumes, or custom parsers. `pdb` is a
      // harmless display label; the structure itself is already restored.
      return 'pdb'
  }
}

/** Aggregate a restored Mol* structure into the summary adapters display. */
function summarizeStructureObject(structure: Structure | undefined, format: MolFormat, label?: string): StructureSummary {
  if (structure === undefined) {
    return {
      format,
      ...(label === undefined ? {} : { label }),
      atomCount: 0,
      residueCount: 0,
      modelCount: 1,
      chains: [],
      ligands: [],
      complete: false,
    }
  }
  try {
    const extracted = extractResidues([StructureElement.Loci.all(structure)])
    const builder = new SummaryBuilder()
    for (const record of extracted.records) {
      for (let index = 0; index < record.atoms.length; index += 1) {
        builder.atom({
          record: record.kind === 'polymer' ? 'atom' : 'hetatm',
          compId: record.compId,
          chainId: record.chain,
          seqId: String(record.seqId),
        })
      }
    }
    builder.setModelCount(extracted.models)
    return builder.finish(format, label)
  } catch {
    return {
      format,
      ...(label === undefined ? {} : { label }),
      atomCount: 0,
      residueCount: 0,
      modelCount: 1,
      chains: [],
      ligands: [],
      complete: false,
    }
  }
}

/** Unzip one `.molx` payload through Mol*'s own task runner. */
async function unzipSession(plugin: PluginContext, data: Uint8Array): Promise<Record<string, Uint8Array | { readonly size: number; readonly csize: number }>> {
  // Copy into a plain ArrayBuffer: the payload may be a view over a larger
  // buffer, and Mol*'s unzip expects the archive to start at offset 0.
  const archive = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  // Reject a zip bomb before decompressing: the metadata pass reports each
  // entry's uncompressed size without materializing it.
  const names = await plugin.runTask(Unzip(archive, true)) as Record<string, { readonly size?: number } | Uint8Array>
  let unpacked = 0
  for (const entry of Object.values(names)) {
    if (entry instanceof Uint8Array) continue
    unpacked += entry.size ?? 0
    if (unpacked > MAX_SESSION_STATE_BYTES) {
      throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the session expands beyond the safe import limit')
    }
  }
  return plugin.runTask(Unzip(archive, false)) as Promise<Record<string, Uint8Array | { readonly size: number; readonly csize: number }>>
}

interface SessionAsset {
  readonly id: string
  readonly name: string
  readonly kind: 'file'
}

/** Decode `assets.json` and pair every asset with its zip entry. */
function readAssets(
  files: Record<string, Uint8Array | { readonly size: number; readonly csize: number }>,
): Array<[string, SessionAsset, Uint8Array]> {
  const indexFile = files['assets.json']
  if (!(indexFile instanceof Uint8Array)) return []
  let index: unknown
  try {
    index = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(indexFile))
  } catch {
    throw new Mol4AgentError('SESSION_IMPORT_FAILED', 'the session archive has an unreadable assets.json')
  }
  if (!Array.isArray(index)) return []
  const assets: Array<[string, SessionAsset, Uint8Array]> = []
  for (const item of index) {
    if (!Array.isArray(item) || item.length < 2) continue
    const id = item[0]
    const asset = item[1] as { id?: unknown; name?: unknown; kind?: unknown } | undefined
    if (typeof id !== 'string' || typeof asset?.name !== 'string') continue
    const bytes = files[`assets/${id}`]
    if (!(bytes instanceof Uint8Array)) continue
    assets.push([id, { id, name: asset.name, kind: 'file' }, bytes])
  }
  return assets
}
