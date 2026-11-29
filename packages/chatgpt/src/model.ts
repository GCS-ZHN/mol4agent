/**
 * Model-switch rendezvous.
 *
 * `mol_model` appends a replayable `model` command and waits for the app that
 * executes it to report the resulting zero-based index and frame count. The
 * command stays in the scene log, so a newly mounted tab reproduces the same
 * model; its duplicate report is ignored when no tool call is waiting.
 *
 * @module @gcszhn/mol4agent-chatgpt/model
 */

export type ModelAnswer =
  | { readonly ok: true; readonly model: number; readonly modelCount: number }
  | { readonly ok: false; readonly message: string }

interface Waiter {
  readonly resolve: (value: ModelAnswer) => void
  readonly reject: (error: Error) => void
}

/**
 * Waiters keyed by scene plus the index of the model command in the scene log.
 *
 * The index is unique and monotonic inside a scene, so a later scene revision
 * or a replay in another tab cannot accidentally satisfy an older call.
 */
export class ModelHub {
  private readonly waiters = new Map<string, Waiter>()

  wait(
    sceneId: string,
    commandIndex: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<ModelAnswer> {
    const key = requestKey(sceneId, commandIndex)
    if (signal.aborted) return Promise.reject(new Error('model change was cancelled'))
    if (this.waiters.has(key)) {
      return Promise.reject(new Error('a model change is already pending for this scene command'))
    }
    return new Promise<ModelAnswer>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiters.delete(key)
      }
      const abort = (): void => {
        settle()
        reject(new Error('model change was cancelled'))
      }
      const timer = setTimeout(() => {
        settle()
        reject(new Error(
          'the molecular viewer did not report the model change in time; '
          + 'open a structure with mol_open, keep its viewer tab open, and try again',
        ))
      }, timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.set(key, {
        resolve: value => { settle(); resolve(value) },
        reject: error => { settle(); reject(error) },
      })
    })
  }

  deliver(sceneId: string, commandIndex: number, answer: ModelAnswer): boolean {
    const key = requestKey(sceneId, commandIndex)
    const waiter = this.waiters.get(key)
    if (waiter === undefined) return false
    this.waiters.delete(key)
    waiter.resolve(answer)
    return true
  }

  has(sceneId: string, commandIndex: number): boolean {
    return this.waiters.has(requestKey(sceneId, commandIndex))
  }
}

/** Decode the app's JSON answer for one model switch. */
export function decodeModelPayload(encoded: string): ModelAnswer | undefined {
  try {
    const parsed: unknown = JSON.parse(encoded)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const candidate = parsed as { ok?: unknown; model?: unknown; modelCount?: unknown; message?: unknown }
    if (candidate.ok === true) {
      if (
        typeof candidate.model !== 'number'
        || !Number.isInteger(candidate.model)
        || candidate.model < 0
        || typeof candidate.modelCount !== 'number'
        || !Number.isInteger(candidate.modelCount)
        || candidate.modelCount < 1
      ) {
        return undefined
      }
      return { ok: true, model: candidate.model, modelCount: candidate.modelCount }
    }
    if (candidate.ok === false) {
      return {
        ok: false,
        message: typeof candidate.message === 'string' && candidate.message !== ''
          ? candidate.message
          : 'the viewer could not switch models',
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function requestKey(sceneId: string, commandIndex: number): string {
  return `${sceneId}:${String(commandIndex)}`
}
