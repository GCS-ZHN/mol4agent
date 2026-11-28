/**
 * Native Mol* session rendezvous and path helpers.
 *
 * `mol_export_session` parks until the GUI serializes the live viewer and
 * returns `.molx` bytes; opening a `.molx` creates a session tab and parks until
 * the GUI restores it and reports the structures Mol* actually built.
 *
 * @module @gcszhn/mol4agent-opencode/session
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type { SceneSnapshot, SceneStructureSnapshot } from './scene.ts'

/** Decompressed `.molx` budget; a session bundles its input data. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024

/** One export the GUI claims from `pendingSessionExports` or a `sessionExport` event. */
export interface PendingSessionExport {
  readonly exportId: string
  readonly sessionID: string
  readonly scene: SceneSnapshot
  readonly createdAt: number
}

/** Structures one restored session produced. */
export interface ImportedSessionInfo {
  readonly sessionID: string
  readonly sceneId: string
  readonly sessionId: string
  readonly version: string
  readonly size: number
  readonly structures: readonly SceneStructureSnapshot[]
}

interface ExportWaiter {
  readonly resolve: (bytes: Uint8Array) => void
  readonly reject: (error: Error) => void
}

/** Export queue plus the parked `mol_export_session` promises. */
export class SessionExportHub {
  private readonly pending: PendingSessionExport[] = []
  private readonly waiters = new Map<string, ExportWaiter>()
  private readonly early = new Map<string, { bytes: Uint8Array; timer: ReturnType<typeof setTimeout> }>()

  enqueue(input: { readonly sessionID: string; readonly scene: SceneSnapshot }): PendingSessionExport {
    const request: PendingSessionExport = {
      exportId: randomUUID(),
      sessionID: input.sessionID,
      scene: input.scene,
      createdAt: Date.now(),
    }
    this.pending.push(request)
    return request
  }

  pendingForSession(sessionID: string): readonly PendingSessionExport[] {
    return this.pending.filter(request => request.sessionID === sessionID)
  }

  wait(exportId: string, timeoutMs: number, signal: AbortSignal): Promise<Uint8Array> {
    const early = this.early.get(exportId)
    if (early !== undefined) {
      clearTimeout(early.timer)
      this.early.delete(exportId)
      this.removePending(exportId)
      return Promise.resolve(early.bytes)
    }
    if (signal.aborted) {
      this.removePending(exportId)
      return Promise.reject(new Error('session export was cancelled'))
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiters.delete(exportId)
      }
      const abort = (): void => {
        settle()
        this.removePending(exportId)
        reject(new Error('session export was cancelled'))
      }
      const timer = setTimeout(() => {
        settle()
        this.removePending(exportId)
        reject(new Error(
          'the molecular viewer did not deliver the session in time; '
          + 'open the molecular viewer panel and keep the tab visible',
        ))
      }, timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.set(exportId, {
        resolve: bytes => { settle(); resolve(bytes) },
        reject: error => { settle(); reject(error) },
      })
    })
  }

  deliver(exportId: string, bytes: Uint8Array): boolean {
    const waiter = this.waiters.get(exportId)
    this.removePending(exportId)
    if (waiter !== undefined) {
      waiter.resolve(bytes)
      return true
    }
    // The GUI can answer before the tool reaches `wait`; keep it briefly.
    const previous = this.early.get(exportId)
    if (previous !== undefined) clearTimeout(previous.timer)
    const timer = setTimeout(() => { this.early.delete(exportId) }, 30_000)
    this.early.set(exportId, { bytes, timer })
    return true
  }

  fail(exportId: string, message: string): boolean {
    const waiter = this.waiters.get(exportId)
    this.removePending(exportId)
    if (waiter === undefined) return false
    waiter.reject(new Error(message))
    return true
  }

  private removePending(exportId: string): void {
    const index = this.pending.findIndex(request => request.exportId === exportId)
    if (index >= 0) this.pending.splice(index, 1)
  }
}

interface ImportWaiter {
  readonly resolve: (value: ImportedSessionInfo) => void
  readonly reject: (error: Error) => void
}

/** Waiters for session imports; the scene snapshot carries the session id. */
export class SessionImportHub {
  private readonly waiters = new Map<string, ImportWaiter>()

  wait(
    sessionID: string,
    sceneId: string,
    sessionId: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<ImportedSessionInfo> {
    const key = importKey(sessionID, sceneId, sessionId)
    if (signal.aborted) return Promise.reject(new Error('session import was cancelled'))
    return new Promise<ImportedSessionInfo>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiters.delete(key)
      }
      const abort = (): void => {
        settle()
        reject(new Error('session import was cancelled'))
      }
      const timer = setTimeout(() => {
        settle()
        reject(new Error(
          'the molecular viewer did not restore the session in time; '
          + 'open the molecular viewer panel and keep the target tab visible',
        ))
      }, timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.set(key, {
        resolve: value => { settle(); resolve(value) },
        reject: error => { settle(); reject(error) },
      })
    })
  }

  deliver(info: ImportedSessionInfo): boolean {
    const waiter = this.waiters.get(importKey(info.sessionID, info.sceneId, info.sessionId))
    if (waiter === undefined) return false
    waiter.resolve(info)
    return true
  }

  fail(sessionID: string, sceneId: string, sessionId: string, message: string): boolean {
    const waiter = this.waiters.get(importKey(sessionID, sceneId, sessionId))
    if (waiter === undefined) return false
    waiter.reject(new Error(message))
    return true
  }
}

function importKey(sessionID: string, sceneId: string, sessionId: string): string {
  return `${sessionID}:${sceneId}:${sessionId}`
}

/** Base64 `.molx` bytes with a decoded-size cap. */
export function decodeSessionExport(data: string): Uint8Array | undefined {
  try {
    const bytes = Buffer.from(data, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SESSION_BYTES) return undefined
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  } catch {
    return undefined
  }
}

export function isSessionPath(path: string): boolean {
  return path.toLowerCase().endsWith('.molx')
}

export class SessionPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionPathError'
  }
}

/** Resolve an agent-supplied `.molx` path against the session workspace. */
export function resolveSessionImportPath(cwd: string, requested: string): string {
  const trimmed = requested.trim()
  if (trimmed === '') throw new SessionPathError('path must be a non-empty string')
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
}

/**
 * Resolve the export target. Omitted paths default to
 * `<cwd>/.mol4agent/sessions/session-<timestamp>.molx`; a directory gets that
 * name, a suffix-less basename gets `.molx`, and another suffix is rejected.
 */
export function resolveSessionExportPath(cwd: string, requested: string | undefined): string {
  const defaultName = defaultSessionFileName(new Date())
  const trimmed = requested?.trim() ?? ''
  if (trimmed === '') return join(cwd, '.mol4agent', 'sessions', defaultName)
  const absolute = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return join(absolute, defaultName)
  if (isSessionPath(absolute)) return absolute
  const name = absolute.slice(Math.max(absolute.lastIndexOf('/'), absolute.lastIndexOf('\\')) + 1)
  if (!name.includes('.')) return `${absolute}.molx`
  throw new SessionPathError(`sessions are saved as .molx; use a .molx path or a directory (received ${name})`)
}

function defaultSessionFileName(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `session-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.molx`
}

/** Validated `.molx` file on the server, before the GUI restores it. */
export interface SessionFileInfo {
  readonly absolutePath: string
  readonly size: number
}

/** Validate a `.molx` path and its zip signature without loading it twice. */
export async function inspectSessionFile(path: string, maxBytes: number): Promise<SessionFileInfo> {
  const { open, stat } = await import('node:fs/promises')
  if (!isSessionPath(path)) throw new SessionPathError(`expected a .molx path; received ${path}`)
  let info
  try {
    info = await stat(path)
  } catch (reason) {
    throw new SessionPathError(`cannot read ${path}: ${reason instanceof Error ? reason.message : String(reason)}`)
  }
  if (!info.isFile()) throw new SessionPathError(`not a regular file: ${path}`)
  if (info.size > maxBytes) throw new SessionPathError(`session file is too large (${info.size} bytes; limit ${maxBytes})`)
  const handle = await open(path, 'r')
  try {
    const magic = new Uint8Array(4)
    await handle.read(magic, 0, 4, 0)
    if (!(magic[0] === 0x50 && magic[1] === 0x4b)) throw new SessionPathError(`not a Mol* .molx zip archive: ${path}`)
  } finally {
    await handle.close()
  }
  return { absolutePath: path, size: info.size }
}
