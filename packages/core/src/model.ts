/**
 * Model/frame switching for multi-model structures.
 *
 * A multi-model PDB/mmCIF is one trajectory with several frames. Mol* keeps the
 * displayed frame on the `model-from-trajectory` cell's `modelIndex`; changing
 * it rebuilds only the model-dependent part of the hierarchy, so
 * representations, colours, camera, and the rest of the tab stay intact.
 *
 * @module @gcszhn/mol4agent-core/model
 */
import type { PluginContext } from 'molstar/lib/mol-plugin/context'
import { StateSelection } from 'molstar/lib/mol-state/index.js'
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js'
import { PluginStateObject as SO } from 'molstar/lib/mol-plugin-state/objects.js'
import { Mol4AgentError } from './protocol.ts'

/** Current zero-based model index and the trajectory frame count. */
export interface ModelPosition {
  readonly model: number
  readonly modelCount: number
}

function modelCellOf(plugin: PluginContext, structureRef: string) {
  // `Molecule.Model` also covers the custom-model-properties decorator, which
  // has no modelIndex. Walk to the actual ModelFromTrajectory transform first.
  let model = plugin.state.data.cells.get(structureRef)?.transform
  while (model !== undefined && model.transformer !== StateTransforms.Model.ModelFromTrajectory) {
    if (model.parent === '-=root=-') {
      model = undefined
      break
    }
    model = plugin.state.data.cells.get(model.parent)?.transform
  }
  if (model === undefined) return undefined
  const trajectory = StateSelection.findAncestorOfType(
    plugin.state.data.tree,
    plugin.state.data.cells,
    model.ref,
    SO.Molecule.Trajectory,
  )
  return { model, trajectory }
}

/** Read the displayed model without changing state. */
export function modelPositionOf(plugin: PluginContext, structureRef: string): ModelPosition | undefined {
  const cells = modelCellOf(plugin, structureRef)
  const frameCount = cells?.trajectory?.obj?.data.frameCount
  const modelIndex = (cells?.model?.params as { modelIndex?: unknown } | undefined)?.modelIndex
  if (typeof frameCount !== 'number' || typeof modelIndex !== 'number') return undefined
  return { model: modelIndex, modelCount: frameCount }
}

/**
 * Switch one loaded structure to a zero-based model index.
 *
 * The caller must refresh its structure cell ref afterwards: Mol* may rebuild
 * the downstream structure cell when the model changes.
 */
export async function setStructureModel(
  plugin: PluginContext,
  structureRef: string,
  model: number,
): Promise<ModelPosition> {
  const cells = modelCellOf(plugin, structureRef)
  const frameCount = cells?.trajectory?.obj?.data.frameCount
  if (cells === undefined || typeof frameCount !== 'number') {
    throw new Mol4AgentError('INVALID_COMMAND', 'this structure has no model trajectory to switch')
  }
  if (!Number.isInteger(model) || model < 0 || model >= frameCount) {
    throw new Mol4AgentError(
      'INVALID_COMMAND',
      `model index ${model} is out of range; this structure has ${frameCount} model${frameCount === 1 ? '' : 's'} (0-${frameCount - 1})`,
    )
  }
  if (model === cells.model.params.modelIndex) return { model, modelCount: frameCount }
  await plugin.state.data.build()
    .to(cells.model.ref)
    .update({ modelIndex: model })
    .commit()
  return { model, modelCount: frameCount }
}
