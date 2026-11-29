/**
 * Native Mol* session round-trip tests.
 *
 * A headless `PluginContext` builds the same state tree the viewer uses, so
 * these tests exercise Mol*'s own `.molx` serialization/restoration instead of
 * a mock. No canvas or WebGL is needed: session state, structure hierarchy, and
 * mol4agent's restored bookkeeping are all available without a renderer.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PluginContext } from 'molstar/lib/mol-plugin/context.js'
import { Unzip } from 'molstar/lib/mol-util/zip/zip.js'
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js'
import { Mol4AgentError } from '../src/protocol.ts'
import { exportSessionBytes, importSessionBytes, restoredStructures, tagStructure } from '../src/session.ts'
import { applyRepresentation } from '../src/represent.ts'

const fixture = (name: string): string => readFileSync(new URL(`../../../fixtures/${name}`, import.meta.url), 'utf8')

async function emptyPlugin(): Promise<PluginContext> {
  const plugin = new PluginContext(DefaultPluginSpec())
  await plugin.init()
  return plugin
}

async function addPdb(plugin: PluginContext, name: string, id: string): Promise<void> {
  const data = await plugin.builders.data.rawData({ data: fixture(name), label: name })
  const trajectory = await plugin.builders.structure.parseTrajectory(data as never, 'pdb')
  const preset = await plugin.builders.structure.hierarchy.applyPreset(trajectory, 'default')
  const cellRef = preset.structure.cell.transform.ref
  await tagStructure(plugin, cellRef, id, 'pdb')
}

test('export/import round-trips a mol4agent session with ids and styles', async t => {
  const source = await emptyPlugin()
  t.after(() => source.dispose())
  await addPdb(source, '1crn.pdb', 'structure')
  await applyRepresentation(source, {
    op: 'represent',
    style: { type: 'ball-and-stick', color: 'uniform', colorParams: { value: 'red' } },
  })

  const bytes = await exportSessionBytes(source)
  assert.equal(bytes[0], 0x50) // P
  assert.equal(bytes[1], 0x4b) // K
  assert.equal(bytes[2], 0x03)
  assert.equal(bytes[3], 0x04)

  // The archive is Mol*'s own session zip: state.json carries the state tree,
  // including the raw input bytes Mol* serialized inline.
  const archive = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const files = await source.runTask(Unzip(archive, false)) as Record<string, Uint8Array>
  assert.ok(files['state.json'] instanceof Uint8Array)
  const stateJson = new TextDecoder().decode(files['state.json'])
  assert.match(stateJson, /raw-data/u)
  assert.match(stateJson, /1crn\.pdb/u)

  const target = await emptyPlugin()
  t.after(() => target.dispose())
  const imported = await importSessionBytes(target, bytes)
  assert.equal(imported.size, bytes.byteLength)
  assert.equal(typeof imported.version, 'string')

  const restored = restoredStructures(target)
  assert.equal(restored.length, 1)
  assert.equal(restored[0]?.id, 'structure')
  assert.equal(restored[0]?.format, 'pdb')
  assert.ok((restored[0]?.summary.atomCount ?? 0) > 0)
  assert.ok((restored[0]?.summary.residueCount ?? 0) > 0)

  const styles = target.managers.structure.hierarchy.current.structures
    .flatMap(structure => structure.components)
    .flatMap(component => component.representations)
    .map(representation => (representation.cell.params?.values as { type?: { name?: string } } | undefined)?.type?.name)
  assert.ok(styles.includes('ball-and-stick'), `styles: ${styles.join(', ')}`)
})

test('a plain Mol* session restores with deterministic ids and inferred format', async t => {
  const source = await emptyPlugin()
  t.after(() => source.dispose())
  // No mol4agent tags: this mirrors a `.molx` saved from the official Mol* UI.
  const data = await source.builders.data.rawData({ data: fixture('1crn.pdb'), label: '1crn.pdb' })
  const trajectory = await source.builders.structure.parseTrajectory(data as never, 'pdb')
  await source.builders.structure.hierarchy.applyPreset(trajectory, 'default')

  const bytes = await exportSessionBytes(source)
  const target = await emptyPlugin()
  t.after(() => target.dispose())
  await importSessionBytes(target, bytes)
  const restored = restoredStructures(target)
  assert.equal(restored.length, 1)
  assert.equal(restored[0]?.id, 'structure')
  assert.equal(restored[0]?.format, 'pdb')
  assert.equal(restored[0]?.label, '1crn.pdb')
})

test('two tagged structures keep their ids and order through a session', async t => {
  const source = await emptyPlugin()
  t.after(() => source.dispose())
  await addPdb(source, '1crn.pdb', 'reference')
  await addPdb(source, '1atp.pdb', 'target')

  const bytes = await exportSessionBytes(source)
  const target = await emptyPlugin()
  t.after(() => target.dispose())
  await importSessionBytes(target, bytes)
  assert.deepEqual(restoredStructures(target).map(item => item.id), ['reference', 'target'])
})

test('a corrupt payload fails with SESSION_IMPORT_FAILED', async t => {
  const plugin = await emptyPlugin()
  t.after(() => plugin.dispose())
  await assert.rejects(
    () => importSessionBytes(plugin, new Uint8Array([1, 2, 3, 4])),
    (error: unknown) => error instanceof Mol4AgentError && error.code === 'SESSION_IMPORT_FAILED',
  )
  await assert.rejects(
    () => importSessionBytes(plugin, new Uint8Array()),
    (error: unknown) => error instanceof Mol4AgentError && error.code === 'SESSION_IMPORT_FAILED',
  )
})

test('the multi-snapshot fixture restores both snapshots', async t => {
  const plugin = await emptyPlugin()
  t.after(() => plugin.dispose())

  const bytes = new Uint8Array(readFileSync(
    new URL('../../../fixtures/7czd-5jds-multi-snapshot.molx', import.meta.url),
  ))
  const imported = await importSessionBytes(plugin, bytes)
  assert.equal(imported.version, '5.13.1')
  assert.deepEqual(restoredStructures(plugin).map(item => item.id), ['structure', '5jds'])

  const archive = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const files = await plugin.runTask(Unzip(archive, false)) as Record<string, Uint8Array>
  const state = JSON.parse(new TextDecoder().decode(files['state.json'])) as {
    current: string
    entries: Array<{ name?: string; snapshot: { id: string } }>
  }
  assert.equal(state.entries.length, 2)
  assert.deepEqual(state.entries.map(entry => entry.name), ['overview', 'with 5jds'])
  assert.equal(state.current, state.entries[1]?.snapshot.id)
})
