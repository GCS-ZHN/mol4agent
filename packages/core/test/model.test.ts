/**
 * Multi-model switching on a headless Mol* state tree.
 *
 * The displayed model is a trajectory-frame choice, not a separate structure:
 * switching it must keep the hierarchy and its representations alive while
 * replacing the model-dependent coordinates.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PluginContext } from 'molstar/lib/mol-plugin/context.js'
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js'
import { StructureElement, type Structure } from 'molstar/lib/mol-model/structure.js'
import { Mol4AgentError } from '../src/protocol.ts'
import { inspectViewer } from '../src/inspect-plugin.ts'
import { applyRepresentation } from '../src/represent.ts'
import { extractResidues } from '../src/inspect-mol.ts'
import { modelPositionOf, setStructureModel } from '../src/model.ts'
import { tagStructure } from '../src/session.ts'

async function pluginWithFixture(name: string): Promise<{ plugin: PluginContext; cellRef: string }> {
  const plugin = new PluginContext(DefaultPluginSpec())
  await plugin.init()
  const fixture = readFileSync(new URL(`../../../fixtures/${name}`, import.meta.url), 'utf8')
  const data = await plugin.builders.data.rawData({ data: fixture, label: name })
  const trajectory = await plugin.builders.structure.parseTrajectory(data as never, 'pdb')
  const preset = await plugin.builders.structure.hierarchy.applyPreset(trajectory, 'default')
  const cellRef = preset.structure.cell.transform.ref
  await tagStructure(plugin, cellRef, 'structure', 'pdb', name)
  return { plugin, cellRef }
}

function firstAtomX(plugin: PluginContext, cellRef: string): number {
  const structure = plugin.state.data.cells.get(cellRef)?.obj as { data?: Structure } | undefined
  assert.ok(structure?.data, 'structure is not built')
  const records = extractResidues([StructureElement.Loci.all(structure.data)]).records
  const atom = records[0]?.atoms[0]
  assert.ok(atom !== undefined, 'first residue has no atom')
  return atom.x
}

function representationCount(plugin: PluginContext): number {
  return plugin.managers.structure.hierarchy.current.structures
    .flatMap(structure => structure.components)
    .reduce((count, component) => count + component.representations.length, 0)
}

test('switching a model changes coordinates but keeps representations', async t => {
  const { plugin, cellRef } = await pluginWithFixture('1crn-2models.pdb')
  t.after(() => plugin.dispose())

  assert.deepEqual(modelPositionOf(plugin, cellRef), { model: 0, modelCount: 2 })
  const before = firstAtomX(plugin, cellRef)
  const representations = representationCount(plugin)
  assert.ok(representations > 0)

  const moved = await setStructureModel(plugin, cellRef, 1)
  assert.deepEqual(moved, { model: 1, modelCount: 2 })
  const currentRef = plugin.managers.structure.hierarchy.current.structures[0]?.cell.transform.ref
  assert.ok(currentRef !== undefined)
  assert.deepEqual(modelPositionOf(plugin, currentRef), { model: 1, modelCount: 2 })
  assert.notEqual(firstAtomX(plugin, currentRef), before, 'model 2 should have different coordinates')
  assert.equal(representationCount(plugin), representations, 'switching models must keep representations')
  const inspected = inspectViewer(plugin, { target: { kind: 'all' }, detail: 'summary' })
  assert.equal(inspected.model, 1)
  assert.equal(inspected.modelCount, 2)

  await setStructureModel(plugin, currentRef, 0)
  assert.equal(firstAtomX(plugin, currentRef), before)
})

test('model switching rejects an out-of-range index', async t => {
  const { plugin, cellRef } = await pluginWithFixture('1crn-2models.pdb')
  t.after(() => plugin.dispose())
  await assert.rejects(
    () => setStructureModel(plugin, cellRef, 2),
    (error: unknown) => error instanceof Mol4AgentError
      && error.code === 'INVALID_COMMAND'
      && /0-1/u.test(error.message),
  )
})


test('the 1D3Z fixture exposes ten models', async t => {
  const { plugin, cellRef } = await pluginWithFixture('1d3z.pdb')
  t.after(() => plugin.dispose())

  assert.deepEqual(modelPositionOf(plugin, cellRef), { model: 0, modelCount: 10 })
  const moved = await setStructureModel(plugin, cellRef, 4)
  assert.deepEqual(moved, { model: 4, modelCount: 10 })
  const inspected = inspectViewer(plugin, { target: { kind: 'all' }, detail: 'summary' })
  assert.equal(inspected.model, 4)
  assert.equal(inspected.modelCount, 10)
  assert.equal(inspected.secondaryStructureCounts?.sheet, 23)

  const sheets = inspectViewer(plugin, {
    target: { kind: 'secondary-structure', value: 'sheet' },
    detail: 'residues',
  })
  assert.ok(sheets.residues > 0)
  assert.ok(sheets.residueRows?.every(row => row.secondaryStructure === 'sheet'))

  const styled = await applyRepresentation(plugin, {
    op: 'represent',
    target: { kind: 'secondary-structure', value: 'sheet' },
    style: { type: 'cartoon', color: 'uniform', colorParams: { value: 'red' } },
  })
  assert.equal(styled.ok, true, styled.ok ? '' : styled.message)
  const styledSheets = inspectViewer(plugin, {
    target: { kind: 'secondary-structure', value: 'sheet' },
    detail: 'summary',
  })
  assert.ok(styledSheets.styles.some(style => style.type === 'cartoon'))

  await setStructureModel(plugin, cellRef, 7)
  const afterSwitch = plugin.managers.structure.hierarchy.current.structures[0]?.cell.transform.ref
  assert.ok(afterSwitch !== undefined)
  const styledAfterSwitch = inspectViewer(plugin, {
    target: { kind: 'secondary-structure', value: 'sheet' },
    detail: 'summary',
  })
  assert.ok(styledAfterSwitch.styles.some(style => style.type === 'cartoon'), 'SS style survives model switch')
})
