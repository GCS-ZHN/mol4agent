/**
 * Presentation adjustments for structure summaries.
 *
 * Core classifies coordinate-only formats generically: an XYZ file has one
 * synthetic chain and is reported as a polymer, and a GRO water box has one
 * polymer chain. These helpers correct the display classification without
 * touching the bytes or the parser, and are shared by every adapter so the
 * model sees the same summary.
 *
 * @module @gcszhn/mol4agent-core/summary
 */
import type { MolFormat, StructureSummary } from './protocol.ts'

/** Correct the display classification of coordinate-only small-molecule files. */
export function classifySummaryForDisplay(format: MolFormat, summary: StructureSummary): StructureSummary {
  if (summary.chains.length !== 1) return summary
  const [chain] = summary.chains
  if (chain === undefined) return summary
  if (format === 'xyz' && chain.kind === 'polymer') {
    return {
      ...summary,
      chains: [{ ...chain, kind: 'ligand' }],
      ligands: summary.ligands.length > 0
        ? summary.ligands
        : [{ compId: chain.compIds[0] ?? 'XYZ', count: 1 }],
    }
  }
  if (
    format === 'gro'
    && chain.kind === 'polymer'
    && chain.compIds.length > 0
    && chain.compIds.every(compId => ['WAT', 'HOH', 'H2O'].includes(compId))
  ) {
    return { ...summary, chains: [{ ...chain, kind: 'water' }] }
  }
  return summary
}
