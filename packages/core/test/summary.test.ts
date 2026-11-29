import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StructureSummary } from '../src/protocol.ts'
import { classifySummaryForDisplay } from '../src/summary.ts'

function summary(overrides: Partial<StructureSummary> = {}): StructureSummary {
  return {
    format: 'xyz',
    atomCount: 3,
    residueCount: 1,
    modelCount: 1,
    chains: [{
      id: 'A',
      kind: 'polymer',
      residues: 1,
      atoms: 3,
      compIds: ['HOH'],
    }],
    ligands: [],
    complete: true,
    ...overrides,
  }
}

test('XYZ water is shown as a small-molecule ligand', () => {
  const classified = classifySummaryForDisplay('xyz', summary())
  assert.deepEqual(classified.chains[0], {
    id: 'A',
    kind: 'ligand',
    residues: 1,
    atoms: 3,
    compIds: ['HOH'],
  })
  assert.deepEqual(classified.ligands, [{ compId: 'HOH', count: 1 }])
})

test('XYZ keeps an existing ligand list', () => {
  const classified = classifySummaryForDisplay('xyz', summary({ ligands: [{ compId: 'XYZ', count: 2 }] }))
  assert.deepEqual(classified.ligands, [{ compId: 'XYZ', count: 2 }])
})

test('GRO water box is shown as water', () => {
  const classified = classifySummaryForDisplay('gro', summary({ format: 'gro', chains: [{ id: 'A', kind: 'polymer', residues: 3, atoms: 9, compIds: ['WAT'] }] }))
  assert.equal(classified.chains[0]?.kind, 'water')
})

test('GRO with a non-water component and multi-chain summaries are unchanged', () => {
  const protein = summary({ format: 'gro', chains: [{ id: 'A', kind: 'polymer', residues: 3, atoms: 9, compIds: ['ALA'] }] })
  assert.equal(classifySummaryForDisplay('gro', protein), protein)

  const twoChains = summary({ chains: [
    { id: 'A', kind: 'polymer', residues: 1, atoms: 3, compIds: ['HOH'] },
    { id: 'B', kind: 'polymer', residues: 1, atoms: 3, compIds: ['HOH'] },
  ] })
  assert.equal(classifySummaryForDisplay('xyz', twoChains), twoChains)
})
