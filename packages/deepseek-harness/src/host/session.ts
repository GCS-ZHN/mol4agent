/**
 * Native Mol* session export/import rendezvous.
 *
 * Export blocks a Host tool until the browser serializes the live viewer with
 * Mol*'s own `.molx` serializer; import blocks until the browser restores a
 * `.molx` file and reports the structures it built. Both answers are adapter
 * transport payloads; core only ever sees `.molx` bytes.
 *
 * @module @gcszhn/mol4agent-deepseekharness/host/session
 */
import { gunzipSync } from 'node:zlib'
import type { MolSceneStructure, MolSessionImportAnswer } from '../state.ts'
import { PendingRequests } from './pending.ts'

/** Decompressed `.molx` budget; a session bundles its input data. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024

/** One decoded `.molx` export, or the browser's failure to serialize it. */
export type SessionExportDelivery =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string }

/** Session + tool-call keyed rendezvous for `mol_export_session`. */
export class SessionExportHub extends PendingRequests<SessionExportDelivery> {
  constructor() {
    super('the molecular viewer did not deliver the session in time; '
      + 'open the file preview for this structure and try again')
  }
}

/** Session + tool-call keyed rendezvous for a `.molx` open. */
export class SessionImportHub extends PendingRequests<MolSessionImportAnswer> {
  constructor() {
    super('the molecular viewer did not restore the session in time; '
      + 'open the file preview for the target tab and try again')
  }
}

/** Decode the browser's gzip+base64 `.molx` payload, enforcing the size cap. */
export function decodeSessionPayload(encoded: string): Uint8Array | undefined {
  try {
    const compressed = Buffer.from(encoded, 'base64')
    const decoded = gunzipSync(compressed, { maxOutputLength: MAX_SESSION_BYTES })
    if (decoded.byteLength === 0 || decoded.byteLength > MAX_SESSION_BYTES) return undefined
    return new Uint8Array(decoded)
  } catch {
    return undefined
  }
}

/** Decode one `mol4agent_import_session` answer. */
export function decodeSessionImportAnswer(encoded: string): MolSessionImportAnswer | undefined {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(encoded))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const candidate = parsed as {
      ok?: unknown
      version?: unknown
      size?: unknown
      structures?: unknown
      message?: unknown
    }
    if (candidate.ok === false) {
      return {
        ok: false,
        message: typeof candidate.message === 'string' && candidate.message !== ''
          ? candidate.message
          : 'the viewer could not restore the session',
      }
    }
    if (candidate.ok !== true || !Array.isArray(candidate.structures)) return undefined
    const structures: MolSceneStructure[] = []
    for (const item of candidate.structures) {
      if (typeof item !== 'object' || item === null) return undefined
      const value = item as Record<string, unknown>
      if (typeof value.id !== 'string' || typeof value.path !== 'string') return undefined
      if (typeof value.label !== 'string' || typeof value.format !== 'string') return undefined
      structures.push({ id: value.id, path: value.path, label: value.label, format: value.format as MolSceneStructure['format'] })
    }
    return {
      ok: true,
      version: typeof candidate.version === 'string' ? candidate.version : 'unknown',
      size: typeof candidate.size === 'number' && Number.isFinite(candidate.size) ? candidate.size : 0,
      structures,
    }
  } catch {
    return undefined
  }
}
