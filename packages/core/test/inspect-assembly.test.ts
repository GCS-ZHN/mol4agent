/**
 * Assembly-aware inspection against a real Mol* hierarchy.
 *
 * 7CZD declares two assemblies (A/B and C/D); the default load builds only the
 * first, which is the exact case where an empty chain selector must say "not
 * loaded" instead of looking like an empty file region.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PluginContext } from 'molstar/lib/mol-plugin/context.js'
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js'
import type { Structure } from 'molstar/lib/mol-model/structure.js'
import { inspectViewer, type InspectOptions, type InspectSceneEntry } from '../src/inspect-plugin.ts'

const fixture = readFileSync(new URL('../../../fixtures/7czd.pdb', import.meta.url), 'utf8')

interface Loaded {
  readonly plugin: PluginContext
  readonly structure: Structure
  readonly options: InspectOptions
}

async function load(assembly: '1' | 'all'): Promise<Loaded> {
  const plugin = new PluginContext(DefaultPluginSpec())
  await plugin.init()
  const data = await plugin.builders.data.rawData({ data: fixture, label: '7czd.pdb' })
  const trajectory = await plugin.builders.structure.parseTrajectory(data as never, 'pdb')
  const structureParams = assembly === 'all'
    ? { name: 'model', params: {} }
    : { name: 'assembly', params: { id: assembly } }
  const preset = await plugin.builders.structure.hierarchy.applyPreset(
    trajectory as never,
    'default',
    { structure: structureParams } as never,
  ) as { structure?: { cell?: { obj?: { data?: Structure } } } }
  const structure = preset.structure?.cell?.obj?.data
  assert.ok(structure, 'Mol* built a structure')
  const entry: InspectSceneEntry = {
    id: 'structure',
    label: '7czd.pdb',
    assembly: assembly === 'all' ? 'model' : assembly,
    structure,
  }
  return {
    plugin,
    structure,
    options: { structuresFor: () => [structure], entries: [entry] },
  }
}

test('a chain left out by the assembly reports not loaded instead of empty', async t => {
  const { plugin, options } = await load('1')
  t.after(() => plugin.dispose())

  const missing = inspectViewer(plugin, { target: { kind: 'chain', chain: 'C' } }, options)
  assert.equal(missing.atoms, 0)
  assert.deepEqual(missing.notLoaded?.chains, ['C'])
  assert.deepEqual(missing.notLoaded?.structures, [{ id: 'structure', label: '7czd.pdb', assembly: '1' }])
  assert.match(missing.notLoaded?.message ?? '', /chain C is declared in 7czd\.pdb/u)
  assert.match(missing.notLoaded?.message ?? '', /assembly "all"/u)

  const loaded = inspectViewer(plugin, { target: { kind: 'chain', chain: 'A' } }, options)
  assert.ok(loaded.atoms > 0)
  assert.equal(loaded.notLoaded, undefined, 'a loaded chain carries no missing-content note')
})

test('the whole-structure view names the chains the assembly left out', async t => {
  const { plugin, options } = await load('1')
  t.after(() => plugin.dispose())

  const result = inspectViewer(plugin, {}, options)
  assert.ok(result.atoms > 0)
  assert.deepEqual(result.notLoaded?.chains, ['C', 'D'])
  assert.match(result.notLoaded?.message ?? '', /chains C, D are declared in 7czd\.pdb/u)
  assert.equal(
    result.counts.reduce((total, row) => total + row.atoms, 0),
    result.atoms,
    'counts and header describe the same loaded hierarchy',
  )
})

test('assembly "all" loads every chain and reports no missing content', async t => {
  const { plugin, structure, options } = await load('all')
  t.after(() => plugin.dispose())

  const result = inspectViewer(plugin, {}, options)
  assert.equal(result.atoms, 4375, 'all chains in the file are loaded')
  assert.equal(result.notLoaded, undefined)
  assert.ok(result.chains >= 4)
  assert.equal(result.counts.reduce((total, row) => total + row.atoms, 0), result.atoms)

  const chainC = inspectViewer(plugin, { target: { kind: 'chain', chain: 'C' } }, options)
  assert.equal(chainC.atoms, 1029)
  assert.equal(chainC.residues, 245)
  assert.equal(chainC.notLoaded, undefined)
  assert.equal(structure.models.length, 1)
})
