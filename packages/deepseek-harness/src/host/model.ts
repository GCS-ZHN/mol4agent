/**
 * Pending model switches: `mol_model` parks here while the browser applies the
 * queued `model` command and reports the resulting zero-based index/count.
 *
 * @module @gcszhn/mol4agent-deepseekharness/host/model
 */
import { PendingRequests } from './pending.ts'

export type ModelDelivery =
  | { readonly ok: true; readonly model: number; readonly modelCount: number }
  | { readonly ok: false; readonly error: string }

/** Session + tool-call keyed rendezvous for `mol_model`. */
export class ModelHub extends PendingRequests<ModelDelivery> {
  constructor() {
    super('the molecular viewer did not report the model change in time; '
      + 'open the file preview for this structure and try again')
  }
}
