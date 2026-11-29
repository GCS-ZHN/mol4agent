import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSelector } from '../src/selector.ts'

test('normalizes secondary-structure selectors with an optional structure scope', () => {
  assert.deepEqual(
    normalizeSelector({ kind: 'secondary-structure', value: 'sheet' }),
    { kind: 'secondary-structure', value: 'sheet' },
  )
  assert.deepEqual(
    normalizeSelector({ kind: 'secondary-structure', value: 'helix', structureId: 'pdl1' }),
    { kind: 'secondary-structure', value: 'helix', structureId: 'pdl1' },
  )
})

test('rejects unsupported secondary-structure values', () => {
  assert.throws(
    () => normalizeSelector({ kind: 'secondary-structure', value: 'turn' }),
    /must be "helix" or "sheet"/,
  )
  assert.throws(
    () => normalizeSelector({ kind: 'secondary-structure' }),
    /must be "helix" or "sheet"/,
  )
})
