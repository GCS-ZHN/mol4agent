/**
 * Browser half of the native Mol* session rendezvous.
 *
 * A `.molx` payload can hold the loaded structure bytes, so it is gzipped and
 * base64-encoded before it becomes one `mol4agent_export_session` command
 * input. The Host reverses both steps and writes the file.
 *
 * @module @gcszhn/mol4agent-deepseekharness/client/session
 */
import type { MolSessionImportAnswer } from '../state.ts'
import { encodeBase64 } from './base64.ts'

/** Pack `.molx` bytes into the base64 token `mol4agent_export_session` expects. */
export async function encodeSessionPayload(bytes: Uint8Array): Promise<string> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('this browser cannot compress the session payload')
  }
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'))
  const packed = new Uint8Array(await new Response(stream).arrayBuffer())
  return encodeBase64(packed)
}

/** Pack the structures an import restored into the internal command input. */
export function encodeSessionImportAnswer(answer: MolSessionImportAnswer): string {
  return encodeURIComponent(JSON.stringify(answer))
}
