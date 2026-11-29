/**
 * The adapter-owned scene log.
 *
 * A scene stores the file bytes once and a cumulative list of JSON commands.
 * Every viewer instance can rebuild the current picture from a snapshot, so a
 * newly mounted app does not depend on having observed earlier tool calls.
 *
 * @module @gcszhn/mol4agent-chatgpt/scene
 */
import { randomUUID } from 'node:crypto'
import type { MolCommand, MolFormat, StructureSummary } from '@gcszhn/mol4agent-core/protocol'
import { summarizeStructure } from '@gcszhn/mol4agent-core/parse'

/** Where a scene came from; agent tools only mutate the agent scene. */
export type SceneSource = 'agent' | 'file'

/** One structure in a scene, without its bytes. */
export interface SceneStructureSnapshot {
  readonly id: string
  readonly label: string
  readonly format: MolFormat
  /** Host resource URI for a file-viewer structure; absent for workspace files. */
  readonly fileResourceUri?: string
  /** The host resource is still gzip-encoded and must be decoded by the app. */
  readonly fileGzip?: boolean
}

/** Native Mol* session currently backing a scene. */
export interface SceneSessionSnapshot {
  /** Changes on every import; the app restores when it differs. */
  readonly id: string
  /** Mol* plugin version that produced the session, when known. */
  readonly version?: string
  readonly size: number
}

/** JSON-safe scene description sent to the app and stored in tool results. */
export interface SceneSnapshot {
  readonly sceneId: string
  readonly revision: number
  readonly label: string
  readonly format: MolFormat
  readonly source: SceneSource
  /** Initial zero-based model index used when the app loads the primary structure. */
  readonly model?: number
  /** Every structure ever added; removed structures stay for command replay. */
  readonly structures: readonly SceneStructureSnapshot[]
  /** Host resource URI for a file viewer; absent for agent-opened scenes. */
  readonly fileResourceUri?: string
  /** The host resource is still gzip-encoded and must be decoded by the app. */
  readonly fileGzip?: boolean
  /** Present when this scene was restored from a native `.molx` session. */
  readonly session?: SceneSessionSnapshot
  readonly commands: readonly MolCommand[]
}

/** One structure plus its bytes and parsed summary. */
export interface SceneStructureRecord extends SceneStructureSnapshot {
  readonly path: string
  readonly bytes: Uint8Array
  readonly summary?: StructureSummary
}

/** One open structure plus its bytes and cumulative command log. */
export interface SceneRecord {
  readonly sceneId: string
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly source: SceneSource
  /** Initial zero-based model index for the primary structure. */
  readonly model?: number
  readonly structures: readonly SceneStructureRecord[]
  readonly bytes: Uint8Array
  readonly fileResourceUri?: string
  readonly fileGzip?: boolean
  readonly commands: readonly MolCommand[]
  readonly revision: number
  /** Parsed once on open; used for early selector validation. */
  readonly summary?: StructureSummary
  /** Native `.molx` bytes when this scene was restored from a session. */
  readonly sessionBytes?: Uint8Array
  readonly session?: SceneSessionSnapshot
}

interface Waiter {
  readonly resolve: () => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly abort: () => void
  readonly signal: AbortSignal
}

const MAX_SCENES = 12

/**
 * In-memory scene store with a long-poll notification channel.
 *
 * The agent scene is the target of `mol_open`/`mol_style`/... . File-viewer
 * scenes are independent: opening a file from the tree must not replace or
 * mutate the agent's scene, and each file tab follows only its own scene.
 */
export class SceneStore {
  private agentScene: SceneRecord | null = null
  private readonly byId = new Map<string, SceneRecord>()
  private readonly listeners = new Set<() => void>()

  /** Replace the agent scene and return its initial snapshot. */
  openAgent(input: {
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly model?: number
    readonly commands: readonly MolCommand[]
  }): SceneSnapshot {
    return this.open(input, 'agent', true)
  }

  /** Add an independent file-viewer scene without touching the agent scene. */
  openFile(input: {
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly fileResourceUri?: string
    readonly fileGzip?: boolean
    readonly commands: readonly MolCommand[]
  }): SceneSnapshot {
    return this.open(input, 'file', false)
  }

  private open(input: {
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly model?: number
    readonly fileResourceUri?: string
    readonly fileGzip?: boolean
    readonly commands: readonly MolCommand[]
  }, source: SceneSource, makeActive: boolean): SceneSnapshot {
    const summary = safeSummary(input.bytes, input.format)
    const primary: SceneStructureRecord = {
      id: 'structure',
      path: input.path,
      label: input.label,
      format: input.format,
      bytes: input.bytes,
      ...(input.fileResourceUri === undefined ? {} : { fileResourceUri: input.fileResourceUri }),
      ...(input.fileGzip === undefined ? {} : { fileGzip: input.fileGzip }),
      ...(summary === undefined ? {} : { summary }),
    }
    const record: SceneRecord = {
      sceneId: randomUUID(),
      path: input.path,
      label: input.label,
      format: input.format,
      source,
      ...(input.model === undefined ? {} : { model: input.model }),
      structures: [primary],
      bytes: input.bytes,
      ...(input.fileResourceUri === undefined ? {} : { fileResourceUri: input.fileResourceUri }),
      ...(input.fileGzip === undefined ? {} : { fileGzip: input.fileGzip }),
      commands: input.commands,
      revision: 1,
      ...(summary === undefined ? {} : { summary }),
    }
    if (makeActive) this.agentScene = record
    this.byId.set(record.sceneId, record)
    this.evictOldScenes()
    this.notify()
    return snapshotOf(record)
  }

  /**
   * Add a structure to the active agent scene without touching file tabs.
   *
   * The structure id must be unique across everything ever added to this scene:
   * commands replay from the full list, so reusing an id after removal would
   * make the replayed hierarchy ambiguous.
   */
  addAgentStructure(input: {
    readonly id: string
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
  }): SceneSnapshot | null {
    const current = this.agentScene
    if (current === null) return null
    if (current.structures.some(structure => structure.id === input.id)) {
      throw new Error(`structure id "${input.id}" is already used in this scene; choose another id`)
    }
    const summary = safeSummary(input.bytes, input.format)
    const structure: SceneStructureRecord = {
      id: input.id,
      path: input.path,
      label: input.label,
      format: input.format,
      bytes: input.bytes,
      ...(summary === undefined ? {} : { summary }),
    }
    const record: SceneRecord = {
      ...current,
      structures: [...current.structures, structure],
      revision: current.revision + 1,
    }
    this.agentScene = record
    this.byId.set(record.sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** The structure record for a scene, by id, or the primary when omitted. */
  structure(sceneId: string, structureId?: string): SceneStructureRecord | undefined {
    const record = this.byId.get(sceneId)
    if (record === undefined) return undefined
    if (structureId === undefined) return record.structures[0]
    return record.structures.find(structure => structure.id === structureId)
  }

  /** Append one command to the agent scene. Returns null when nothing is open. */
  pushAgent(command: MolCommand): SceneSnapshot | null {
    const current = this.agentScene
    if (current === null) return null
    const record: SceneRecord = {
      ...current,
      commands: [...current.commands, command],
      revision: current.revision + 1,
    }
    this.agentScene = record
    this.byId.set(record.sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** Current agent scene snapshot, if any. */
  snapshotAgent(): SceneSnapshot | null {
    return this.agentScene === null ? null : snapshotOf(this.agentScene)
  }

  /**
   * Replace the active agent scene with a native `.molx` session.
   *
   * The scene id is kept so the already-mounted app follows the change; its
   * structures are empty until the app restores the session and reports them,
   * because only the browser can run Mol*'s importer.
   */
  importAgentSession(input: {
    readonly sceneId: string
    readonly sessionId: string
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly version?: string
  }): SceneSnapshot {
    const current = this.agentScene
    const record: SceneRecord = {
      sceneId: input.sceneId,
      path: input.path,
      label: input.label,
      format: input.format,
      source: 'agent',
      structures: [],
      bytes: new Uint8Array(),
      commands: [],
      revision: (current?.revision ?? 0) + 1,
      sessionBytes: input.bytes,
      session: {
        id: input.sessionId,
        size: input.bytes.byteLength,
        ...(input.version === undefined ? {} : { version: input.version }),
      },
    }
    this.agentScene = record
    this.byId.set(record.sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** Drop the active agent scene after a failed `.molx` open with no previous scene. */
  clearAgent(): void {
    if (this.agentScene === null) return
    this.byId.delete(this.agentScene.sceneId)
    this.agentScene = null
    this.notify()
  }

  /** Put a previously captured record back, e.g. after a failed session import. */
  restoreAgent(record: SceneRecord): SceneSnapshot {
    const restored: SceneRecord = { ...record, revision: record.revision + 1 }
    this.agentScene = restored
    this.byId.set(restored.sceneId, restored)
    this.notify()
    return snapshotOf(restored)
  }

  /** Open a new agent scene backed by a native `.molx` session. */
  openAgentSession(input: {
    readonly sceneId: string
    readonly sessionId: string
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly version?: string
  }): SceneSnapshot {
    const record = sessionRecord(input, 'agent')
    this.agentScene = record
    this.byId.set(record.sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** Open an independent file-viewer scene backed by a native `.molx` session. */
  openFileSession(input: {
    readonly sceneId: string
    readonly sessionId: string
    readonly path: string
    readonly label: string
    readonly format: MolFormat
    readonly bytes: Uint8Array
    readonly version?: string
  }): SceneSnapshot {
    const record = sessionRecord(input, 'file')
    this.byId.set(record.sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** Native `.molx` bytes for a scene restored from a session. */
  sessionBytes(sceneId: string): Uint8Array | undefined {
    return this.byId.get(sceneId)?.sessionBytes
  }

  /**
   * Record the structures the app restored from a session.
   *
   * The ids/labels/formats only exist in the browser after Mol* imports the
   * file, so the import tool reports them here before it returns.
   */
  setImportedStructures(
    sceneId: string,
    sessionId: string,
    structures: readonly SceneStructureSnapshot[],
    version?: string,
  ): SceneSnapshot | null {
    const current = this.byId.get(sceneId)
    if (current === undefined || current.session?.id !== sessionId) return null
    const primary = structures[0]
    const records: SceneStructureRecord[] = structures.map(structure => ({
      id: structure.id,
      path: current.path,
      label: structure.label,
      format: structure.format,
      bytes: new Uint8Array(),
    }))
    const record: SceneRecord = {
      ...current,
      structures: records,
      ...(primary === undefined ? {} : { format: primary.format, label: primary.label }),
      revision: current.revision + 1,
      session: {
        ...current.session,
        ...(version === undefined ? {} : { version }),
      },
    }
    if (this.agentScene?.sceneId === sceneId) this.agentScene = record
    this.byId.set(sceneId, record)
    this.notify()
    return snapshotOf(record)
  }

  /** Snapshot of a specific scene, including independent file-viewer scenes. */
  snapshotById(sceneId: string): SceneSnapshot | null {
    const record = this.byId.get(sceneId)
    return record === undefined ? null : snapshotOf(record)
  }

  /** Full record for a scene id, used by the structure resource. */
  record(sceneId: string): SceneRecord | undefined {
    return this.byId.get(sceneId)
  }

  /** Last time a scene was created or changed. */
  get revision(): number {
    return this.agentScene?.revision ?? 0
  }

  get sceneId(): string | null {
    return this.agentScene?.sceneId ?? null
  }

  /** Wait until the store changes, the timeout expires, or the caller aborts. */
  waitForChange(timeoutMs: number, signal: AbortSignal): Promise<'changed' | 'timeout' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted')
    return new Promise(resolve => {
      const settle = (result: 'changed' | 'timeout' | 'aborted'): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.listeners.delete(notify)
        resolve(result)
      }
      const notify = (): void => { settle('changed') }
      const abort = (): void => { settle('aborted') }
      const timer = setTimeout(() => { settle('timeout') }, timeoutMs)
      this.listeners.add(notify)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  /** Wake long-pollers without changing the scene (used for capture requests). */
  wake(): void {
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private evictOldScenes(): void {
    while (this.byId.size > MAX_SCENES) {
      const oldest = this.byId.keys().next()
      if (oldest.done === true) return
      if (oldest.value === this.agentScene?.sceneId) return
      this.byId.delete(oldest.value)
    }
  }
}

function sessionRecord(input: {
  readonly sceneId: string
  readonly sessionId: string
  readonly path: string
  readonly label: string
  readonly format: MolFormat
  readonly bytes: Uint8Array
  readonly version?: string
}, source: SceneSource): SceneRecord {
  return {
    sceneId: input.sceneId,
    path: input.path,
    label: input.label,
    format: input.format,
    source,
    structures: [],
    bytes: new Uint8Array(),
    commands: [],
    revision: 1,
    sessionBytes: input.bytes,
    session: {
      id: input.sessionId,
      size: input.bytes.byteLength,
      ...(input.version === undefined ? {} : { version: input.version }),
    },
  }
}

function snapshotOf(record: SceneRecord): SceneSnapshot {
  return {
    sceneId: record.sceneId,
    revision: record.revision,
    label: record.label,
    format: record.format,
    source: record.source,
    ...(record.model === undefined ? {} : { model: record.model }),
    structures: record.structures.map(structure => ({
      id: structure.id,
      label: structure.label,
      format: structure.format,
      ...(structure.fileResourceUri === undefined ? {} : { fileResourceUri: structure.fileResourceUri }),
      ...(structure.fileGzip === undefined ? {} : { fileGzip: structure.fileGzip }),
    })),
    ...(record.fileResourceUri === undefined ? {} : { fileResourceUri: record.fileResourceUri }),
    ...(record.fileGzip === undefined ? {} : { fileGzip: record.fileGzip }),
    ...(record.session === undefined ? {} : { session: record.session }),
    commands: record.commands,
  }
}

/** Structures still present after replaying every `remove-structure` command. */
export function activeStructures(
  scene: Pick<SceneSnapshot, 'structures' | 'commands'>,
): readonly SceneStructureSnapshot[] {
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

function safeSummary(bytes: Uint8Array, format: MolFormat): StructureSummary | undefined {
  try {
    return summarizeStructure({ data: bytes, format })
  } catch {
    return undefined
  }
}
