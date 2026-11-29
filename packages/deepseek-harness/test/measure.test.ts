import assert from 'node:assert/strict'
import test from 'node:test'
import { centerOf, distance, measurementUnit, measurementValue } from '../src/host/measure.ts'
import type { InspectResult } from '@gcszhn/mol4agent-core/protocol'

test('measurement values use residue centres', () => {
  assert.equal(distance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 0 }), 5)
  assert.equal(measurementValue('distance', [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 2 }]), 2)
  assert.equal(measurementUnit('distance'), 'A')
  assert.equal(measurementUnit('angle'), 'degrees')
})

test('centerOf averages live residue rows', () => {
  const result = {
    residueRows: [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 4, z: 6 },
    ],
  } as InspectResult
  assert.deepEqual(centerOf(result), { x: 1, y: 2, z: 3 })
  assert.equal(centerOf({ ...result, residueRows: [] }), undefined)
})
