import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { decodeSessionImportAnswer, decodeSessionPayload } from '../src/host/session.ts'
import {
  SessionPathError,
  defaultSessionFileName,
  isSessionPath,
  resolveSessionExportPath,
  resolveSessionImportPath,
} from '../src/host/session-path.ts'
import { encodeSessionImportAnswer, encodeSessionPayload } from '../src/client/session.ts'
import type { MolSessionImportAnswer } from '../src/state.ts'

test('export paths always produce a .molx file', () => {
  const cwd = '/tmp/work'
  assert.equal(isSessionPath(resolveSessionExportPath(cwd, 'scene')), true)
  assert.equal(resolveSessionExportPath(cwd, 'scene'), '/tmp/work/scene.molx')
  assert.equal(resolveSessionExportPath(cwd, 'SCENE.MOLX'), '/tmp/work/SCENE.MOLX')
  assert.match(resolveSessionExportPath(cwd, 'dir/'), /\/dir\/session-\d{8}-\d{6}\.molx$/u)
  assert.match(resolveSessionExportPath(cwd, undefined), /\/\.mol4agent\/sessions\/session-\d{8}-\d{6}\.molx$/u)
  assert.throws(() => resolveSessionExportPath(cwd, 'scene.pdb'), SessionPathError)
})

test('import paths resolve against the session directory', () => {
  assert.equal(resolveSessionImportPath('/tmp/work', 'scene.molx'), '/tmp/work/scene.molx')
  assert.equal(resolveSessionImportPath('/tmp/work', '/abs/scene.molx'), '/abs/scene.molx')
  assert.equal(resolveSessionImportPath(undefined, 'scene.molx').endsWith('/scene.molx'), true)
})

test('default session names are filesystem-safe', () => {
  const name = defaultSessionFileName(new Date(2026, 10, 28, 9, 5, 7))
  assert.equal(name, 'session-20261128-090507.molx')
  assert.equal(name.includes(':'), false)
})

test('the browser payload round-trips through the Host decoder', async () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
  const encoded = await encodeSessionPayload(bytes)
  assert.deepEqual(decodeSessionPayload(encoded), bytes)
  // A truncated payload is rejected rather than delivered.
  assert.equal(decodeSessionPayload(encoded.slice(0, 4)), undefined)
  assert.equal(decodeSessionPayload('not base64 at all'), undefined)
  // The Host decoder also accepts a plain gzip payload.
  assert.deepEqual(decodeSessionPayload(gzipSync(Buffer.from(bytes)).toString('base64')), bytes)
})

test('import answers are validated at the command boundary', () => {
  const answer: MolSessionImportAnswer = {
    ok: true,
    version: '5.13.1',
    size: 2048,
    structures: [{ id: 'reference', path: '/a/scene.molx', label: '1crn.pdb', format: 'pdb' }],
  }
  assert.deepEqual(decodeSessionImportAnswer(encodeSessionImportAnswer(answer)), answer)
  assert.deepEqual(
    decodeSessionImportAnswer(encodeURIComponent(JSON.stringify({ ok: false, message: 'bad file' }))),
    { ok: false, message: 'bad file' },
  )
  assert.equal(decodeSessionImportAnswer(encodeURIComponent(JSON.stringify({
    ok: true,
    structures: [{ id: 'x', label: 'x', format: 'pdb' }],
  }))), undefined)
})
