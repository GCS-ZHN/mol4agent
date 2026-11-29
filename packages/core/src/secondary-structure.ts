/**
 * Secondary-structure availability for live inspection and selection.
 *
 * Mol* owns the data: PDB/mmCIF annotations are used when present, otherwise
 * its `SecondaryStructureProvider` can compute DSSP/Zhang-Skolnick from the
 * already loaded structure. This module only ensures that provider is attached;
 * it never reads a file or a path.
 *
 * @module @gcszhn/mol4agent-core/secondary-structure
 */
import type { PluginContext } from 'molstar/lib/mol-plugin/context'
import type { Structure } from 'molstar/lib/mol-model/structure.js'
import { SecondaryStructureProvider } from 'molstar/lib/mol-model-props/computed/secondary-structure.js'

/** Attach Mol*'s SS provider to an already-loaded structure when needed. */
export async function ensureSecondaryStructure(plugin: PluginContext, structure: Structure): Promise<void> {
  if (SecondaryStructureProvider.get(structure).value !== undefined) return
  await SecondaryStructureProvider.attach(plugin as never, structure, undefined, true)
}
