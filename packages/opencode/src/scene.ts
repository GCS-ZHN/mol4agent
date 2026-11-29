/**
 * The adapter-owned scene log, bucketed per session.
 *
 * OpenCode's server serves several sessions at once, so the scene log must not
 * be a single process-wide `active` tab: session A's `mol_open` must not open a
 * panel in session B, and one session's style must not change another's scene.
 * The store is therefore one process-wide object (`globalThis`, see server.ts)
 * holding a per-session bucket. Each bucket keeps path-keyed tabs so agent
 * tools can target a tab by path (`mol_style({ tab })`), and a global
 * `byId` map gives O(1) access to any scene by its unique id.
 *
 * One tab can hold several structures (core's multi-structure scene). The
 * `structure` id is always the one created by `mol_open`/`openPath`; extra ones
 * come from `mol_add_structure`. Removed structures stay in the list so a new
 * viewer can replay the removal command, but `activeStructures` filters them
 * for tools.
 *
 * @module @gcszhn/mol4agent-opencode/scene
 */
import { randomUUID } from 'node:crypto'
import type { MolCommand, MolFormat, StructureSummary } from '@gcszhn/mol4agent-core/protocol'
import { summarizeStructure } from '@gcszhn/mol4agent-core/parse'
import { bytesToBase64 } from './base64.ts'
import { isBinaryFormat } from './formats.ts'

/** JSON-safe metadata for one structure in a scene. */
export interface SceneStructureSnapshot {
  readonly id: string
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly binary: boolean
}

/** One structure plus its bytes and parsed summary. */
export interface SceneStructureRecord extends SceneStructureSnapshot {
  readonly bytes: Uint8Array
  readonly summary?: StructureSummary
}

/** JSON-safe scene description sent to the GUI. */
export interface SceneSnapshot {
  readonly sceneId: string
  /** Primary structure path; also the panel tab id. */
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly binary: boolean
  readonly revision: number
  readonly commands: readonly MolCommand[]
  /** Every structure ever added to this scene, in add order. */
  readonly structures: readonly SceneStructureSnapshot[]
  /** Initial zero-based model/frame of the primary structure. */
  readonly model?: number
  /** Present when the tab was restored from a native .molx session. */
  readonly session?: SceneSessionSnapshot
}

/** One open structure plus its bytes and cumulative command log. */
export interface SceneSessionSnapshot {
  /** Changes on every import; the GUI restores when it differs. */
  readonly id: string
  /** Mol* plugin version that produced the session, when known. */
  readonly version?: string
  readonly size: number
}

export interface SceneRecord {
  readonly sceneId: string
  readonly sessionID: string
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly binary: boolean
  readonly bytes: Uint8Array
  readonly commands: readonly MolCommand[]
  readonly revision: number
  /** Initial zero-based model/frame of the primary structure. */
  readonly model?: number
  /** The primary structure and every structure added later. */
  readonly structures: readonly SceneStructureRecord[]
  /** Parsed once on open; used for early selector validation. */
  readonly summary?: StructureSummary
  /** Native .molx bytes when this tab was restored from a session. */
  readonly sessionBytes?: Uint8Array
  readonly session?: SceneSessionSnapshot
}

interface SessionState {
  readonly tabs: Map<string, SceneRecord>
  activePath: string | null
}

/** How many tabs one session keeps before the oldest non-active one is evicted. */
const MAX_TABS = 12

export class SceneStore {
  private readonly sessions = new Map<string, SessionState>()
  private readonly byId = new Map<string, SceneRecord>()

  private bucket(sessionID: string): SessionState {
    let state = this.sessions.get(sessionID)
    if (state === undefined) {
      state = { tabs: new Map(), activePath: null }
      this.sessions.set(sessionID, state)
    }
    return state
  }

  /** Create/replace the tab for `path`, make it active, and return its snapshot. */
  open(sessionID: string, input: {
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly commands: readonly MolCommand[]
    /** Initial zero-based model/frame of the primary structure. */
    readonly model?: number
  }): SceneSnapshot {
    const state = this.bucket(sessionID)
    const previous = state.tabs.get(input.path)
    if (previous !== undefined) this.byId.delete(previous.sceneId)
    const primary = structureRecord('structure', input)
    const record: SceneRecord = {
      sceneId: randomUUID(),
      sessionID,
      path: input.path,
      label: input.label,
      format: input.format,
      binary: isBinaryFormat(input.format),
      bytes: input.bytes,
      commands: input.commands,
      revision: 1,
      structures: [primary],
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(primary.summary === undefined ? {} : { summary: primary.summary }),
    }
    state.tabs.set(input.path, record)
    this.byId.set(record.sceneId, record)
    state.activePath = input.path
    this.evict(state, input.path)
    return snapshotOf(record)
  }

  /**
   * Add a structure to a tab without replacing its existing structures.
   *
   * The id must be unique across every structure ever added to the tab:
   * commands replay from the full list, so reusing an id after removal would
   * make the replayed hierarchy ambiguous.
   */
  addStructure(sessionID: string, path: string | null, input: {
    readonly id: string
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
  }): SceneSnapshot | null {
    const state = this.bucket(sessionID)
    const target = path ?? state.activePath
    if (target === null) return null
    const current = state.tabs.get(target)
    if (current === undefined) return null
    if (current.structures.some(structure => structure.id === input.id)) {
      throw new Error(`structure id "${input.id}" is already used in this scene; choose another id`)
    }
    const structure = structureRecord(input.id, input)
    const record: SceneRecord = {
      ...current,
      structures: [...current.structures, structure],
      revision: current.revision + 1,
    }
    state.tabs.set(target, record)
    this.byId.set(record.sceneId, record)
    return snapshotOf(record)
  }

  /** Append one command to a tab (or the active tab when `path` is omitted). */
  push(sessionID: string, path: string | null, command: MolCommand): SceneSnapshot | null {
    const state = this.bucket(sessionID)
    const target = path ?? state.activePath
    if (target === null) return null
    const current = state.tabs.get(target)
    if (current === undefined) return null
    const record: SceneRecord = {
      ...current,
      commands: [...current.commands, command],
      revision: current.revision + 1,
    }
    state.tabs.set(target, record)
    this.byId.set(record.sceneId, record)
    return snapshotOf(record)
  }

  /**
   * Open a new tab backed by a native `.molx` session.
   *
   * The tab is keyed by the session path and gets a new scene id, so it is an
   * independent viewer tab; the structures are filled in after the GUI imports.
   */
  openSession(sessionID: string, input: {
    readonly sceneId?: string
    readonly path: string
    readonly label: string
    readonly sessionId: string
    readonly bytes: Uint8Array
    readonly version?: string
  }): SceneSnapshot {
    const state = this.bucket(sessionID)
    const previous = state.tabs.get(input.path)
    if (previous !== undefined) this.byId.delete(previous.sceneId)
    const record: SceneRecord = {
      sceneId: input.sceneId ?? randomUUID(),
      sessionID,
      path: input.path,
      label: input.label,
      format: 'pdb',
      binary: false,
      bytes: new Uint8Array(),
      commands: [],
      revision: 1,
      structures: [],
      sessionBytes: input.bytes,
      session: {
        id: input.sessionId,
        size: input.bytes.byteLength,
        ...(input.version === undefined ? {} : { version: input.version }),
      },
    }
    state.tabs.set(input.path, record)
    this.byId.set(record.sceneId, record)
    state.activePath = input.path
    this.evict(state, input.path)
    return snapshotOf(record)
  }

  /** Set the active tab path (used to restore it after a failed open). */
  activate(sessionID: string, path: string | null): void {
    this.bucket(sessionID).activePath = path
  }

  /** Close one tab and forget its scene id. */
  closeTab(sessionID: string, path: string): void {
    const state = this.bucket(sessionID)
    const record = state.tabs.get(path)
    if (record === undefined) return
    state.tabs.delete(path)
    this.byId.delete(record.sceneId)
    if (state.activePath === path) state.activePath = null
  }

  /**
   * Replace one tab's scene with a native `.molx` session.
   *
   * The tab key and scene id are kept so the panel's existing viewer follows
   * the change; the structures are unknown until the GUI imports the file.
   */
  importSession(sessionID: string, path: string | null, input: {
    readonly sessionId: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly version?: string
  }): SceneSnapshot | null {
    const state = this.bucket(sessionID)
    const target = path ?? state.activePath
    if (target === null) return null
    const current = state.tabs.get(target)
    if (current === undefined) return null
    const record: SceneRecord = {
      ...current,
      label: input.label,
      format: input.format,
      binary: isBinaryFormat(input.format),
      bytes: new Uint8Array(),
      structures: [],
      commands: [],
      revision: current.revision + 1,
      sessionBytes: input.bytes,
      session: {
        id: input.sessionId,
        size: input.bytes.byteLength,
        ...(input.version === undefined ? {} : { version: input.version }),
      },
    }
    state.tabs.set(target, record)
    this.byId.set(record.sceneId, record)
    return snapshotOf(record)
  }

  /** Put a captured record back after a failed session import. */
  restoreRecord(sessionID: string, record: SceneRecord): SceneSnapshot | null {
    const state = this.bucket(sessionID)
    const tabPath = [...state.tabs.entries()].find(([, candidate]) => candidate.sceneId === record.sceneId)?.[0]
    const restored: SceneRecord = { ...record, revision: record.revision + 1 }
    if (tabPath !== undefined) state.tabs.set(tabPath, restored)
    this.byId.set(restored.sceneId, restored)
    return snapshotOf(restored)
  }

  /** Native `.molx` bytes for a tab restored from a session, base64-encoded. */
  fetchSession(sceneId: string, sessionID?: string): {
    sceneId: string
    sessionId: string
    version?: string
    size: number
    data: string
  } | undefined {
    const record = this.byId.get(sceneId)
    if (record === undefined || record.sessionBytes === undefined || record.session === undefined) return undefined
    if (sessionID !== undefined && record.sessionID !== sessionID) return undefined
    return {
      sceneId: record.sceneId,
      sessionId: record.session.id,
      ...(record.session.version === undefined ? {} : { version: record.session.version }),
      size: record.session.size,
      data: bytesToBase64(record.sessionBytes),
    }
  }

  /** Record the structures the GUI restored from a session. */
  setImportedStructures(
    sessionID: string,
    sceneId: string,
    sessionId: string,
    structures: readonly SceneStructureSnapshot[],
    version?: string,
  ): SceneSnapshot | null {
    const record = this.byId.get(sceneId)
    if (record === undefined || record.sessionID !== sessionID) return null
    if (record.session?.id !== sessionId) return null
    const primary = structures[0]
    const records: SceneStructureRecord[] = structures.map(structure => ({
      id: structure.id,
      path: structure.path,
      label: structure.label,
      format: structure.format,
      binary: isBinaryFormat(structure.format),
      bytes: new Uint8Array(),
    }))
    const next: SceneRecord = {
      ...record,
      structures: records,
      // The tab keeps the label it was opened/imported with (the `.molx` file
      // name for a session tab), not the first restored structure. Overwriting
      // it here renames every session tab to the primary structure's label
      // (for example "7czd.pdb") when the next scene event refreshes the
      // panel's tab list. Unlike DSH, OpenCode's `importSession` can replace a
      // non-`.molx` tab, so preserve the label unconditionally.
      ...(primary === undefined ? {} : { format: primary.format }),
      revision: record.revision + 1,
      session: {
        ...record.session,
        ...(version === undefined ? {} : { version }),
      },
    }
    const state = this.bucket(sessionID)
    const tabPath = [...state.tabs.entries()].find(([, candidate]) => candidate.sceneId === sceneId)?.[0]
    if (tabPath !== undefined) state.tabs.set(tabPath, next)
    this.byId.set(sceneId, next)
    return snapshotOf(next)
  }

  /** The active tab path for a session, or null. */
  active(sessionID: string): string | null {
    return this.bucket(sessionID).activePath
  }

  /** Snapshot of a tab (or the active tab when `path` is omitted). */
  snapshot(sessionID: string, path: string | null): SceneSnapshot | null {
    const state = this.bucket(sessionID)
    const target = path ?? state.activePath
    if (target === null) return null
    const record = state.tabs.get(target)
    return record === undefined ? null : snapshotOf(record)
  }

  /** Full record for a scene id, used to fetch bytes. */
  recordBySceneId(sceneId: string): SceneRecord | undefined {
    return this.byId.get(sceneId)
  }

  /** One structure record by id, defaulting to the primary. */
  structure(sceneId: string, structureId = 'structure'): SceneStructureRecord | undefined {
    const record = this.byId.get(sceneId)
    return record?.structures.find(structure => structure.id === structureId)
  }

  /** Lightweight list of one session's open scenes, for the GUI panel. */
  list(sessionID: string): { readonly active: string; readonly scenes: readonly SceneSnapshot[] } {
    const state = this.bucket(sessionID)
    return {
      active: state.activePath ?? '',
      scenes: [...state.tabs.values()].map(snapshotOf),
    }
  }

  /** Bytes + metadata for the primary structure of a scene, for the RPC wire. */
  fetch(
    sceneId: string,
    sessionID?: string,
  ): { sceneId: string; structureId: string; format: MolFormat; label: string; binary: boolean; data: string } | undefined {
    return this.fetchStructure(sceneId, 'structure', sessionID)
  }

  /** Bytes + metadata for one structure, base64-encoded for the RPC wire. */
  fetchStructure(
    sceneId: string,
    structureId: string,
    sessionID?: string,
  ): { sceneId: string; structureId: string; format: MolFormat; label: string; binary: boolean; data: string } | undefined {
    const record = this.byId.get(sceneId)
    if (record === undefined) return undefined
    // `sceneId` is a UUID, but validate it against the caller's bucket anyway:
    // a stale GUI state must not read another session's bytes.
    if (sessionID !== undefined && record.sessionID !== sessionID) return undefined
    const structure = record.structures.find(candidate => candidate.id === structureId)
    if (structure === undefined) return undefined
    return {
      sceneId: record.sceneId,
      structureId: structure.id,
      format: structure.format,
      label: structure.label,
      binary: structure.binary,
      data: bytesToBase64(structure.bytes),
    }
  }

  private evict(state: SessionState, keepPath: string): void {
    while (state.tabs.size > MAX_TABS) {
      let evicted = false
      for (const path of state.tabs.keys()) {
        if (path === keepPath || path === state.activePath) continue
        const record = state.tabs.get(path)
        if (record !== undefined) this.byId.delete(record.sceneId)
        state.tabs.delete(path)
        evicted = true
        break
      }
      if (!evicted) return
    }
  }
}

/** Structures still present after replaying every `remove-structure` command. */
export function activeStructures(scene: {
  readonly structures: readonly SceneStructureSnapshot[]
  readonly commands: readonly MolCommand[]
}): readonly SceneStructureSnapshot[] {
  const removed = new Set<string>()
  for (const command of scene.commands) {
    if (command.op === 'remove-structure') removed.add(command.structureId)
  }
  return scene.structures.filter(structure => !removed.has(structure.id))
}

/** Next generated structure id, skipping ids already used in the scene. */
export function nextStructureId(structures: readonly { readonly id: string }[]): string {
  const used = new Set(structures.map(structure => structure.id))
  for (let index = 2; ; index += 1) {
    const candidate = `structure-${String(index)}`
    if (!used.has(candidate)) return candidate
  }
}

function structureRecord(id: string, input: {
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly bytes: Uint8Array
}): SceneStructureRecord {
  const summary = safeSummary(input.bytes, input.format)
  return {
    id,
    path: input.path,
    label: input.label,
    format: input.format,
    binary: isBinaryFormat(input.format),
    bytes: input.bytes,
    ...(summary === undefined ? {} : { summary }),
  }
}

function snapshotOf(record: SceneRecord): SceneSnapshot {
  return {
    sceneId: record.sceneId,
    path: record.path,
    label: record.label,
    format: record.format,
    binary: record.binary,
    revision: record.revision,
    commands: record.commands,
    ...(record.model === undefined ? {} : { model: record.model }),
    structures: record.structures.map(structure => ({
      id: structure.id,
      path: structure.path,
      label: structure.label,
      format: structure.format,
      binary: structure.binary,
    })),
    ...(record.session === undefined ? {} : { session: record.session }),
  }
}

function safeSummary(bytes: Uint8Array, format: MolFormat): StructureSummary | undefined {
  try {
    return summarizeStructure({ data: bytes, format })
  } catch {
    return undefined
  }
}
