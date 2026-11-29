import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { molProjectionDefinition } from '../src/host/projection.ts'
import { canonicalTabPath } from '../src/tab-path.ts'

type State = ReturnType<ReturnType<typeof molProjectionDefinition>['init']>

const definition = molProjectionDefinition()
// A real absolute cwd on the running platform: `/tmp` on POSIX, `C:\tmp` on
// Windows. The projection must key `tabs` by the canonical `/` spelling.
const CWD = resolve('/tmp')
const init = (): State => definition.init({ cwd: CWD } as never)
const key = (name: string): string => canonicalTabPath(resolve(CWD, name))

test('is versioned for the per-tab schema', () => {
  assert.equal(definition.stateVersion, 9)
})

function call(name: string, args: Record<string, unknown>, callId: string) {
  return { type: 'tool/call', data: { name, callId, arguments: JSON.stringify(args) } } as never
}

function result(callId: string) {
  return { type: 'tool/result', data: { message: { toolCallId: callId } } } as never
}

test('keys tabs with the canonical / spelling for a native absolute path', () => {
  let state = init()
  // `resolve` returns the Host-native spelling. On Windows that is a
  // backslash path, which must never become a projection key.
  state = definition.apply(state, call('mol_open', { path: resolve(CWD, 'a.pdb') }, 'a'))

  assert.deepEqual(Object.keys(state.tabs), [key('a.pdb')])
  assert.equal(state.active, key('a.pdb'))
  assert.equal(key('a.pdb').includes('\\'), false)
  assert.equal(state.tabs[key('a.pdb')]?.model, 0)
})

test('keeps independent scenes and commands per tab', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_open', { path: 'b.pdb' }, 'b'))

  assert.deepEqual(Object.keys(state.tabs), [key('a.pdb'), key('b.pdb')])
  assert.equal(state.active, key('b.pdb'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)

  state = definition.apply(state, call('mol_style', {
    tab: key('a.pdb'),
    color: 'uniform',
    colorParams: { value: 0xff0000 },
  }, 'style-a'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 2)
  assert.equal(state.tabs[key('b.pdb')]?.commands.length, 1)

  state = definition.apply(state, call('mol_measure', {
    tab: key('a.pdb'),
    kind: 'distance',
    targets: [
      { kind: 'residue', chain: 'A', index: 33 },
      { kind: 'residue', chain: 'B', index: 73 },
    ],
  }, 'measure-a'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 3)
  assert.equal(state.tabs[key('b.pdb')]?.commands.length, 1)
  assert.deepEqual(Object.keys(state.inspecting).sort(), [
    'measure-a:measure:0',
    'measure-a:measure:1',
  ])
  assert.deepEqual(state.inspecting['measure-a:measure:0']?.target, { kind: 'residue', chain: 'A', index: 33 })
  state = definition.apply(state, result('measure-a'))
  assert.equal(Object.keys(state.inspecting).length, 0)
})

test('a tab argument in either separator spelling hits the same tab', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: key('a.pdb') }, 'a'))
  // On POSIX both spellings are identical; on Windows this is the issue 13
  // regression where a native `D:\…` tab argument missed the `/` key.
  state = definition.apply(state, call('mol_style', { tab: resolve(CWD, 'a.pdb'), color: 'uniform' }, 'native'))

  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 2)
})

test('normalizes named colour params and rejects unresolvable colours', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', {
    path: 'a.pdb',
    color: 'uniform',
    colorParams: { value: 'red' },
  }, 'a'))
  const style = state.tabs[key('a.pdb')]?.commands[0]
  if (style?.op !== 'represent') assert.fail('expected a represent command')
  assert.equal(style.style.colorParams?.value, 0xff0000)

  const before = state
  state = definition.apply(state, call('mol_style', {
    tab: key('a.pdb'),
    color: 'uniform',
    colorParams: { value: 'not-a-colour' },
  }, 'bad-style'))
  assert.equal(state, before)

  const fresh = init()
  const unchanged = definition.apply(fresh, call('mol_open', {
    path: 'b.pdb',
    color: 'uniform',
    colorParams: { value: 'not-a-colour' },
  }, 'bad-open'))
  assert.equal(unchanged, fresh)
})

test('folds an explicit replace flag and leaves the core default otherwise', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_style', {
    tab: key('a.pdb'),
    type: 'ball-and-stick',
    target: { kind: 'residues', chain: 'A', start: 1, end: 5 },
    replace: false,
  }, 'overlay'))
  const overlay = state.tabs[key('a.pdb')]?.commands[1]
  if (overlay?.op !== 'represent') assert.fail('expected a represent command')
  assert.equal(overlay.replace, false)
  assert.deepEqual(overlay.target, { kind: 'residues', chain: 'A', start: 1, end: 5 })

  state = definition.apply(state, call('mol_style', {
    tab: key('a.pdb'),
    type: 'cartoon',
    target: { kind: 'ligand' },
  }, 'default-replace'))
  const defaulted = state.tabs[key('a.pdb')]?.commands[2]
  if (defaulted?.op !== 'represent') assert.fail('expected a represent command')
  assert.equal('replace' in defaulted, false, 'omitted replace must fall back to the core default')
})

test('capture targets the requested tab and clears on result', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_open', { path: 'b.pdb' }, 'b'))
  state = definition.apply(state, call('mol_capture', { tab: key('a.pdb'), width: 640 }, 'shot'))

  assert.equal(state.pending.shot?.path, key('a.pdb'))
  assert.equal(state.pending.shot?.width, 640)

  state = definition.apply(state, result('shot'))
  assert.equal(state.pending.shot, undefined)
})

test('invalid tab/select and wrong measurement counts do not mutate a scene', () => {
  let state = init()
  const empty = state
  assert.equal(definition.apply(empty, call('mol_capture', {}, 'no-scene')), empty)
  assert.equal(definition.apply(empty, call('mol_open', { path: 'x.txt' }, 'bad-format')), empty)

  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  const before = state
  state = definition.apply(state, call('mol_style', { tab: key('missing.pdb') }, 'missing'))
  assert.equal(state, before)

  state = definition.apply(state, call('mol_open', { path: 'bad.pdb', select: { kind: 'bogus' } }, 'bad'))
  assert.equal(state, before)

  state = definition.apply(state, call('mol_measure', {
    tab: key('a.pdb'),
    kind: 'angle',
    targets: [{ kind: 'residue', chain: 'A', index: 1 }, { kind: 'residue', chain: 'A', index: 2 }],
  }, 'angle'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)

  state = definition.apply(state, call('mol_measure', {
    tab: key('a.pdb'),
    kind: 'distance',
    targets: [{ kind: 'ligand' }, { kind: 'protein' }],
  }, 'semantic'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)

  assert.equal(definition.apply(state, result('unrelated')), state)
})

test('defaults to the active tab and reopens the same path in place', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a1'))
  state = definition.apply(state, call('mol_open', { path: 'b.pdb' }, 'b1'))

  state = definition.apply(state, call('mol_style', { color: 'uniform', colorParams: { value: 0xff0000 } }, 'style-active'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)
  assert.equal(state.tabs[key('b.pdb')]?.commands.length, 2)

  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a2'))
  assert.equal(Object.keys(state.tabs).length, 2)
  assert.equal(state.tabs[key('a.pdb')]?.sceneKey, `${key('a.pdb')}#a2`)
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)
  assert.equal(state.active, key('a.pdb'))
})

test('adds, aligns, lists, and removes structures in one tab scene', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  const tab = key('a.pdb')
  assert.deepEqual(state.tabs[tab]?.structures?.map(structure => structure.id), ['structure'])
  assert.equal(state.tabs[tab]?.structures?.[0]?.callId, 'a')

  state = definition.apply(state, call('mol_add_structure', {
    path: 'b.pdb',
    id: 'target',
    color: 'uniform',
    colorParams: { value: 0xff0000 },
    focus: true,
  }, 'add-target'))
  assert.deepEqual(state.tabs[tab]?.structures?.map(structure => structure.id), ['structure', 'target'])
  assert.equal(state.tabs[tab]?.structures?.[1]?.callId, 'add-target')
  assert.deepEqual(state.tabs[tab]?.structures?.map(structure => structure.format), ['pdb', 'pdb'])
  const addCommands = state.tabs[tab]?.commands ?? []
  assert.equal(addCommands.length, 3)
  const style = addCommands[1]
  if (style?.op !== 'represent') assert.fail('expected a targeted represent command')
  assert.deepEqual(style.target, { kind: 'all', structureId: 'target' })
  const focus = addCommands[2]
  if (focus?.op !== 'focus') assert.fail('expected a focus command')
  assert.deepEqual(focus.target, { kind: 'all', structureId: 'target' })

  state = definition.apply(state, call('mol_align', {
    reference: 'structure',
    target: 'target',
    method: 'tm-align',
    targetChain: 'A',
  }, 'align'))
  const align = state.tabs[tab]?.commands.at(-1)
  if (align?.op !== 'align') assert.fail('expected an align command')
  assert.equal(align.reference, 'structure')
  assert.equal(align.target, 'target')
  assert.equal(align.targetChain, 'A')
  assert.deepEqual(state.pendingAligns['align'], {
    callId: 'align',
    path: tab,
    commandIndex: 3,
  })

  state = definition.apply(state, result('align'))
  assert.equal(state.pendingAligns['align'], undefined)

  state = definition.apply(state, call('mol_remove_structure', { structureId: 'target' }, 'remove'))
  const remove = state.tabs[tab]?.commands.at(-1)
  if (remove?.op !== 'remove-structure') assert.fail('expected a remove-structure command')
  assert.equal(remove.structureId, 'target')
})

test('folds mol_open model and mol_model into the scene command log', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: '1d3z.pdb', model: 4 }, 'open'))
  const tab = key('1d3z.pdb')
  assert.equal(state.tabs[tab]?.model, 4)

  state = definition.apply(state, call('mol_model', { structureId: 'structure', model: 7 }, 'model'))
  const command = state.tabs[tab]?.commands.at(-1)
  if (command?.op !== 'model') assert.fail('expected a model command')
  assert.equal(command.structureId, 'structure')
  assert.equal(command.model, 7)
  assert.deepEqual(state.pendingModels['model'], {
    callId: 'model',
    path: tab,
    commandIndex: 1,
    structureId: 'structure',
    model: 7,
  })

  state = definition.apply(state, result('model'))
  assert.equal(state.pendingModels['model'], undefined)
})

test('folds an assembly choice into new scenes and added structures', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb', assembly: ' all ' }, 'a'))
  const tab = key('a.pdb')
  assert.equal(state.tabs[tab]?.structures?.[0]?.assembly, 'all', 'the keyword is trimmed')

  state = definition.apply(state, call('mol_add_structure', { path: 'b.pdb', assembly: '2' }, 'add'))
  assert.equal(state.tabs[tab]?.structures?.[1]?.assembly, '2')

  const before = state
  state = definition.apply(state, call('mol_open', { path: 'c.pdb', assembly: '' }, 'bad'))
  assert.equal(state, before, 'an empty assembly leaves the projection untouched')
})

test('folds mol_set_assembly into a replayable assembly command', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  const tab = key('a.pdb')

  state = definition.apply(state, call('mol_set_assembly', { structureId: 'structure', assembly: ' all ' }, 'switch'))
  const command = state.tabs[tab]?.commands.at(-1)
  if (command?.op !== 'assembly') assert.fail('expected an assembly command')
  assert.equal(command.structureId, 'structure')
  assert.equal(command.assembly, 'all', 'the keyword is trimmed')
  assert.equal(state.tabs[tab]?.structures?.[0]?.assembly, 'all', 'the scene entry follows the switch')

  const before = state
  state = definition.apply(state, call('mol_set_assembly', { structureId: 'missing', assembly: '2' }, 'bad'))
  assert.equal(state, before, 'an unknown structure leaves the projection untouched')
  state = definition.apply(state, call('mol_set_assembly', { structureId: 'structure', assembly: '' }, 'bad-empty'))
  assert.equal(state, before, 'an empty assembly leaves the projection untouched')
})

test('rejects duplicate, malformed, or unknown structure ids in the projection', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  const before = state
  const tab = key('a.pdb')

  assert.equal(definition.apply(state, call('mol_add_structure', { path: 'b.pdb', id: 'bad id' }, 'bad')), before)
  assert.equal(definition.apply(state, call('mol_add_structure', { path: 'c.txt' }, 'bad-format')), before)
  assert.equal(definition.apply(state, call('mol_align', { reference: 'structure', target: 'missing' }, 'bad-align')), before)
  assert.equal(definition.apply(state, call('mol_align', { reference: 'structure', target: 'structure' }, 'self-align')), before)
  assert.equal(definition.apply(state, call('mol_remove_structure', { structureId: 'missing' }, 'bad-remove')), before)
  assert.equal(state.tabs[tab]?.commands.length, 1)
})

test('queues and clears a standalone TM-score request', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_tmscore', {
    reference: { kind: 'chain', chain: 'A' },
    target: { kind: 'chain', chain: 'B', structureId: 'target' },
  }, 'tm'))
  assert.deepEqual(state.pendingTmScores.tm, {
    callId: 'tm',
    path: key('a.pdb'),
    reference: { kind: 'chain', chain: 'A' },
    target: { kind: 'chain', chain: 'B', structureId: 'target' },
  })
  state = definition.apply(state, result('tm'))
  assert.equal(state.pendingTmScores.tm, undefined)
})

test('queues a session export and clears it on the tool result', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_export_session', {}, 'export'))
  assert.deepEqual(state.pendingExports.export, { callId: 'export', path: key('a.pdb') })

  state = definition.apply(state, result('export'))
  assert.equal(state.pendingExports.export, undefined)
})

test('mol_open on a .molx creates its own session tab and queues the restore', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  const previousActive = state.active
  state = definition.apply(state, call('mol_open', { path: 'scene.molx' }, 'open'))

  const tab = key('scene.molx')
  assert.deepEqual(Object.keys(state.tabs), [key('a.pdb'), tab])
  assert.equal(state.active, tab)
  assert.equal(state.tabs[tab]?.path, tab)
  assert.equal(state.tabs[tab]?.label, 'scene.molx')
  assert.deepEqual(state.tabs[tab]?.structures, [])
  assert.deepEqual(state.tabs[tab]?.commands, [])
  assert.deepEqual(state.pendingImports.open, {
    callId: 'open',
    path: tab,
    sourcePath: tab,
  })
  assert.deepEqual(state.pendingSessionOpens.open, {
    callId: 'open',
    path: tab,
    existed: false,
    previousActive,
  })
})

test('a failed .molx open removes the tab it created', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_open', { path: 'scene.molx' }, 'open'))
  const tab = key('scene.molx')
  assert.ok(state.tabs[tab])

  state = definition.apply(state, result('open'))
  assert.equal(state.tabs[tab], undefined)
  assert.equal(state.pendingImports.open, undefined)
  assert.equal(state.pendingSessionOpens.open, undefined)
  assert.equal(state.active, key('a.pdb'))
})

test('a .molx open result fills the session tab from its presentation meta', () => {
  let state = init()
  state = definition.apply(state, call('mol_open', { path: 'a.pdb' }, 'a'))
  state = definition.apply(state, call('mol_open', { path: 'scene.molx' }, 'open'))
  assert.equal(state.tabs[key('a.pdb')]?.commands.length, 1)

  const tab = key('scene.molx')
  const meta = {
    mol4agentImport: {
      tab,
      sourcePath: key('scene.molx'),
      version: '5.13.1',
      size: 2048,
      structures: [
        { id: 'reference', path: key('scene.molx'), label: '1crn.pdb', format: 'pdb' },
        { id: 'target', path: key('scene.molx'), label: '1atp.pdb', format: 'pdb' },
      ],
    },
  }
  state = definition.apply(state, {
    type: 'tool/result',
    data: { message: { toolCallId: 'open' }, meta },
  } as never)

  const scene = state.tabs[tab]
  assert.deepEqual(scene?.commands, [])
  assert.deepEqual(scene?.structures?.map(structure => structure.id), ['reference', 'target'])
  assert.deepEqual(scene?.sessionImport, { path: key('scene.molx'), callId: 'open' })
  assert.equal(scene?.sceneKey, `${tab}#import:open`)
  assert.equal(scene?.label, 'scene.molx')
  assert.equal(state.pendingImports.open, undefined)
  assert.equal(state.pendingSessionOpens.open, undefined)
})
