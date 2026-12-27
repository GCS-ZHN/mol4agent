/**
 * DSH resource addresses, copied from the workspace-path grammar so this
 * adapter does not depend on a Harness Client package at runtime.
 *
 * @module @gcszhn/mol4agent-deepseekharness/client/address
 */
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/**
 * Build the session-scoped file address for a path.
 *
 * `hostId` selects a non-local execution host and is omitted for local files.
 */
export function sessionFileAddress(sessionId: string, path: string, hostId?: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  const query = hostId === undefined || hostId.length === 0 ? '' : `?host=${encodeURIComponent(hostId)}`
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${normalized.split('/').map(encodeSegment).join('/')}${query}`
}

/** Read the file path out of a session-scoped address, or undefined for another resource. */
export function sessionPathOf(address: string): string | undefined {
  const prefix = `${FILE_ADDRESS_PREFIX}session/`
  if (!address.startsWith(prefix)) return undefined
  const end = address.search(/[?#]/)
  const parts = address.slice(prefix.length, end === -1 ? undefined : end).split('/')
  const id = parts.shift()
  if (id === undefined || id === '') return undefined
  try {
    return parts.map(decodeURIComponent).join('/')
  } catch {
    return undefined
  }
}

/** Read the non-local execution host id from a session file address. */
export function sessionHostOf(address: string): string | undefined {
  const prefix = `${FILE_ADDRESS_PREFIX}session/`
  if (!address.startsWith(prefix)) return undefined
  const end = address.search(/[?#]/)
  if (end === -1 || address[end] !== '?') return undefined
  const hash = address.indexOf('#', end + 1)
  const query = address.slice(end + 1, hash === -1 ? undefined : hash)
  for (const part of query.split('&')) {
    if (!part.startsWith('host=')) continue
    try {
      const decoded = decodeURIComponent(part.slice(5))
      return decoded.length === 0 ? undefined : decoded
    } catch {
      return undefined
    }
  }
  return undefined
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}
