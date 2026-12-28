import assert from 'node:assert/strict'
import test from 'node:test'
import { MOL_INSTRUCTIONS } from '../src/instructions.ts'

test('introduces Mol4Agent, its mol_* tools, and defers details to tool descriptions', () => {
  assert.match(MOL_INSTRUCTIONS, /^Mol4Agent provides tools/)
  assert.doesNotMatch(MOL_INSTRUCTIONS, /^#/m)
  assert.match(MOL_INSTRUCTIONS, /Mol4Agent/)
  assert.match(MOL_INSTRUCTIONS, /Mol\*/)
  assert.match(MOL_INSTRUCTIONS, /mol_\*/)
  assert.match(MOL_INSTRUCTIONS, /viewer/i)
  assert.match(MOL_INSTRUCTIONS, /tool[^.]*description/i)
})

test('does not embed per-tool documentation in the global instructions', () => {
  assert.doesNotMatch(MOL_INSTRUCTIONS, /mol_[a-z]/)
  assert.doesNotMatch(MOL_INSTRUCTIONS, /\n\s*\n/)
  assert.ok(MOL_INSTRUCTIONS.length < 800, `instructions grew to ${MOL_INSTRUCTIONS.length} characters`)
})
