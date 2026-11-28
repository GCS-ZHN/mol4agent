/**
 * Native Mol* session rendezvous and path helpers.
 *
 * `mol_export_session` parks until the mounted app serializes the live viewer
 * and returns `.molx` bytes; opening a `.molx` stores the file on the server as
 * a session scene, and the app restores it and reports the structures it built.
 *
 * @module @gcszhn/mol4agent-chatgpt/session
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type { SceneSnapshot, SceneStructureSnapshot } from './scene.ts'

/** Decompressed `.molx` budget; a session bundles its input data. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024

/** One export request the mounted app claims from its long poll. */
export interface PendingSessionExport {
  readonly exportId: string
  readonly scene: SceneSnapshot
  readonly createdAt: number
}

/** Structures one restored session produced. */
export interface ImportedSessionInfo {
  readonly sceneId: string
  readonly sessionId: string
  readonly version: string
  readonly size: number
  readonly structures: readonly SceneStructureSnapshot[]
}

interface ExportWaiter {
  readonly resolve: (value: Uint8Array) => void
  readonly reject: (error: Error) => void
}

/** Queue of pending exports plus the parked `mol_export_session` promises. */
export class SessionExportHub {
  private readonly pending: PendingSessionExport[] = []
  private readonly waiters = new Map<string, ExportWaiter>()
  /** Deliveries that beat the tool to `wait`; a fast app can answer first. */
  private readonly early = new Map<string, { bytes: Uint8Array; timer: ReturnType<typeof setTimeout> }>()

  enqueue(scene: SceneSnapshot): PendingSessionExport {
    const request: PendingSessionExport = { exportId: randomUUID(), scene, createdAt: Date.now() }
    this.pending.push(request)
    return request
  }

  claim(sceneId?: string): PendingSessionExport | null {
    const index = this.pending.findIndex(request => sceneId === undefined || request.scene.sceneId === sceneId)
    if (index < 0) return null
    return this.pending.splice(index, 1)[0] ?? null
  }

  wait(exportId: string, timeoutMs: number, signal: AbortSignal): Promise<Uint8Array> {
    const early = this.early.get(exportId)
    if (early !== undefined) {
      clearTimeout(early.timer)
      this.early.delete(exportId)
      return Promise.resolve(early.bytes)
    }
    if (signal.aborted) return Promise.reject(new Error('session export was cancelled'))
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
          + 'open a structure with mol_open and keep its viewer visible',
        ))
      }, timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.set(exportId, {
        resolve: value => { settle(); resolve(value) },
        reject: error => { settle(); reject(error) },
      })
    })
  }

  deliver(exportId: string, bytes: Uint8Array): boolean {
    const waiter = this.waiters.get(exportId)
    this.removePending(exportId)
    if (waiter === undefined) {
      const previous = this.early.get(exportId)
      if (previous !== undefined) clearTimeout(previous.timer)
      const timer = setTimeout(() => { this.early.delete(exportId) }, 30_000)
      this.early.set(exportId, { bytes, timer })
      return true
    }
    waiter.resolve(bytes)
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

/**
 * Waiters for session imports.
 *
 * The scene snapshot itself carries the session id the app must restore, so no
 * separate claim queue is needed: the app imports when it sees a new id and
 * reports the structures through `mol_session_import_deliver`.
 */
export class SessionImportHub {
  private readonly waiters = new Map<string, ImportWaiter>()

  wait(sceneId: string, sessionId: string, timeoutMs: number, signal: AbortSignal): Promise<ImportedSessionInfo> {
    const key = importKey(sceneId, sessionId)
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
          + 'open a structure with mol_open and keep its viewer visible',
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
    const waiter = this.waiters.get(importKey(info.sceneId, info.sessionId))
    if (waiter === undefined) return false
    waiter.resolve(info)
    return true
  }

  fail(sceneId: string, sessionId: string, message: string): boolean {
    const waiter = this.waiters.get(importKey(sceneId, sessionId))
    if (waiter === undefined) return false
    waiter.reject(new Error(message))
    return true
  }
}

function importKey(sceneId: string, sessionId: string): string {
  return `${sceneId}:${sessionId}`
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

/** A `.molx` path is opaque adapter data, never a molecular structure suffix. */
export function isSessionPath(path: string): boolean {
  return path.toLowerCase().endsWith('.molx')
}

/** Invalid `path` for `mol_export_session`; the tool reports it as an arg error. */
export class SessionPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionPathError'
  }
}

/** Resolve an agent-supplied `.molx` path against the workspace root. */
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
