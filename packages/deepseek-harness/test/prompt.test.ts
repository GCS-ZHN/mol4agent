import assert from 'node:assert/strict'
import test from 'node:test'
import { MOL_PROMPT } from '../src/host/prompt.ts'

test('introduces Mol4Agent, its mol_* tools, and defers details to tool descriptions', () => {
  assert.match(MOL_PROMPT, /^Mol4Agent provides tools/)
  assert.doesNotMatch(MOL_PROMPT, /^#/m)
  assert.match(MOL_PROMPT, /Mol4Agent/)
  assert.match(MOL_PROMPT, /Mol\*/)
  assert.match(MOL_PROMPT, /mol_\*/)
  assert.match(MOL_PROMPT, /viewer/i)
  assert.match(MOL_PROMPT, /tool[^.]*description/i)
})

test('does not embed per-tool documentation in the global prompt', () => {
  assert.doesNotMatch(MOL_PROMPT, /mol_[a-z]/)
  assert.doesNotMatch(MOL_PROMPT, /\n\s*\n/)
  assert.ok(MOL_PROMPT.length < 800, `prompt grew to ${MOL_PROMPT.length} characters`)
})
