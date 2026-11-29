/**
 * Model/frame switch rendezvous.
 *
 * `mol_model` appends a replayable `model` command and waits while the GUI
 * applies it and reports the resulting zero-based index plus the trajectory
 * frame count. The command stays in the scene log, so a newly mounted viewer
 * reproduces the displayed frame; its duplicate report is ignored when no tool
 * call is waiting.
 *
 * @module @gcszhn/mol4agent-opencode/model
 */
import type { ModelPosition } from '@gcszhn/mol4agent-core'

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
    if (signal.aborted) return Promise.reject(new Error('model switch was cancelled'))
    if (this.waiters.has(key)) {
      return Promise.reject(new Error('a model switch is already pending for this scene command'))
    }
    return new Promise<ModelAnswer>((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiters.delete(key)
      }
      const abort = (): void => {
        settle()
        reject(new Error('model switch was cancelled'))
      }
      const timer = setTimeout(() => {
        settle()
        reject(new Error(
          'the molecular viewer did not report the model change in time; '
          + 'open the structure with mol_open, keep its viewer tab open, and try again',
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

/** Validate the GUI's model-change answer at the RPC boundary. */
export function modelAnswerOf(value: unknown): ModelAnswer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { ok?: unknown; model?: unknown; modelCount?: unknown; message?: unknown }
  if (candidate.ok === true) {
    if (
      typeof candidate.model !== 'number'
      || !Number.isInteger(candidate.model)
      || candidate.model < 0
      || typeof candidate.modelCount !== 'number'
      || !Number.isInteger(candidate.modelCount)
      || candidate.modelCount < 1
    ) return undefined
    return { ok: true, model: candidate.model, modelCount: candidate.modelCount }
  }
  if (candidate.ok === false) {
    return {
      ok: false,
      message: typeof candidate.message === 'string' && candidate.message !== ''
        ? candidate.message
        : 'the viewer could not switch the model',
    }
  }
  return undefined
}

/** Command result data for a successful model switch, as core reports it. */
export function modelPositionOfData(value: unknown): ModelPosition | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { model?: unknown; modelCount?: unknown }
  if (
    typeof candidate.model !== 'number'
    || !Number.isInteger(candidate.model)
    || candidate.model < 0
    || typeof candidate.modelCount !== 'number'
    || !Number.isInteger(candidate.modelCount)
    || candidate.modelCount < 1
  ) return undefined
  return { model: candidate.model, modelCount: candidate.modelCount }
}

function requestKey(sceneId: string, commandIndex: number): string {
  return `${sceneId}:${String(commandIndex)}`
}
