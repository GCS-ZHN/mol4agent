import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InspectResult } from '../src/protocol.ts'
import { centerOf, measurementUnit, measurementValue } from '../src/measure.ts'

function result(x: number, y: number, z: number): InspectResult {
  return {
    target: 'residue',
    detail: 'residues',
    atoms: 1,
    residues: 1,
    chains: 1,
    models: 1,
    counts: [],
    residueRows: [{
      chain: 'A',
      seqId: 1,
      labelSeqId: 1,
      compId: 'ALA',
      kind: 'polymer',
      atoms: 1,
      x,
      y,
      z,
    }],
    styles: [],
    truncated: false,
  }
}

test('centres and distance values are positive and stable', () => {
  const a = centerOf(result(0, 0, 0))
  const b = centerOf(result(3, 4, 0))
  assert.deepEqual(a, { x: 0, y: 0, z: 0 })
  assert.equal(measurementValue('distance', [a!, b!]), 5)
  assert.equal(measurementUnit('distance'), 'A')
})

test('angle and dihedral use the inspected centres', () => {
  const a = centerOf(result(1, 0, 0))!
  const b = centerOf(result(0, 0, 0))!
  const c = centerOf(result(0, 1, 0))!
  assert.equal(Math.round(measurementValue('angle', [a, b, c])!), 90)
  assert.equal(measurementUnit('angle'), 'degrees')

  const d = centerOf(result(0, 1, 1))!
  const value = measurementValue('dihedral', [a, b, c, d])
  assert.ok(value !== undefined && Number.isFinite(value))
  assert.equal(measurementUnit('dihedral'), 'degrees')
})

test('missing residue rows produce no numeric value', () => {
  const empty: InspectResult = {
    target: 'empty',
    detail: 'residues',
    atoms: 0,
    residues: 0,
    chains: 0,
    models: 0,
    counts: [],
    residueRows: [],
    styles: [],
    truncated: false,
  }
  assert.equal(centerOf(empty), undefined)
  assert.equal(measurementValue('distance', []), undefined)
  assert.equal(measurementValue('angle', []), undefined)
  assert.equal(measurementValue('dihedral', []), undefined)
})
