/**
 * Path handling for native Mol* `.molx` sessions.
 *
 * A session file is not a molecular structure, so it does not go through
 * `formats.ts`: export always writes `.molx`, and import accepts only `.molx`.
 * The projection and the Host tool share these helpers so the path embedded in
 * the pending request matches the one the browser reads.
 *
 * @module @gcszhn/mol4agent-deepseekharness/host/session-path
 */
import { isAbsolute, join, resolve } from 'node:path'

/** The only suffix mol4agent writes and accepts for a session. */
export const MOLX_SUFFIX = '.molx'

export function isSessionPath(path: string): boolean {
  return path.toLowerCase().endsWith(MOLX_SUFFIX)
}

/** Resolve an agent-supplied import path against the session working directory. */
export function resolveSessionImportPath(cwd: string | undefined, requested: string): string {
  const trimmed = requested.trim()
  if (trimmed === '') throw new Error('path must be a non-empty string')
  return isAbsolute(trimmed) ? trimmed : resolve(cwd ?? process.cwd(), trimmed)
}

/** Invalid `path` for `mol_export_session`; the tool turns this into arg help. */
export class SessionPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionPathError'
  }
}

/**
 * Resolve the export target.
 *
 * - Omitted or empty: `<cwd>/.mol4agent/sessions/session-<timestamp>.molx`.
 * - A trailing separator: the default file name inside that directory.
 * - A basename without a suffix: `.molx` is appended.
 * - Any other suffix is rejected: a `.pdb` name would imply structure bytes.
 */
export function resolveSessionExportPath(cwd: string, requested: string | undefined): string {
  const defaultName = defaultSessionFileName(new Date())
  const trimmed = requested?.trim() ?? ''
  if (trimmed === '') return join(cwd, '.mol4agent', 'sessions', defaultName)
  const absolute = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return join(absolute, defaultName)
  if (isSessionPath(absolute)) return absolute
  const name = absolute.slice(Math.max(absolute.lastIndexOf('/'), absolute.lastIndexOf('\\')) + 1)
  if (!name.includes('.')) return `${absolute}${MOLX_SUFFIX}`
  throw new SessionPathError(`sessions are saved as .molx; use a .molx path or a directory (received ${name})`)
}

/** Timestamped default name; safe on Windows (no `:` characters). */
export function defaultSessionFileName(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `session-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.molx`
}

/** Validated `.molx` file on the Host, before the browser restores it. */
export interface SessionFileInfo {
  readonly absolutePath: string
  readonly size: number
}

/**
 * Validate a `.molx` path without reading the whole archive into the Host.
 * The browser reads the bytes; this catches a wrong suffix, a directory, a
 * missing file, an oversized file, and a non-zip payload early.
 */
export async function inspectSessionFile(path: string, maxBytes: number): Promise<SessionFileInfo> {
  if (!isSessionPath(path)) {
    throw new SessionPathError(`mol4agent opens ${MOLX_SUFFIX} sessions from a ${MOLX_SUFFIX} path; received ${path}`)
  }
  const { open, stat } = await import('node:fs/promises')
  let info
  try {
    info = await stat(path)
  } catch (reason) {
    throw new SessionPathError(`cannot read ${path}: ${reason instanceof Error ? reason.message : String(reason)}`)
  }
  if (!info.isFile()) throw new SessionPathError(`not a regular file: ${path}`)
  if (info.size > maxBytes) {
    throw new SessionPathError(`session file is too large (${info.size} bytes; limit ${maxBytes})`)
  }
  const handle = await open(path, 'r')
  try {
    const magic = new Uint8Array(4)
    await handle.read(magic, 0, 4, 0)
    if (!(magic[0] === 0x50 && magic[1] === 0x4b)) {
      throw new SessionPathError(`not a Mol* .molx zip archive: ${path}`)
    }
  } finally {
    await handle.close()
  }
  return { absolutePath: path, size: info.size }
}
