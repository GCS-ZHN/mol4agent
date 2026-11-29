import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeSessionExport,
  isSessionPath,
  resolveSessionExportPath,
  resolveSessionImportPath,
  SessionPathError,
} from '../src/session.ts'

test('export paths always produce a .molx file', () => {
  assert.equal(isSessionPath('scene.molx'), true)
  assert.equal(isSessionPath('scene.MOLX'), true)
  assert.equal(isSessionPath('scene.pdb'), false)
  assert.equal(resolveSessionExportPath('/work', 'scene'), '/work/scene.molx')
  assert.match(resolveSessionExportPath('/work', 'dir/'), /\/dir\/session-\d{8}-\d{6}\.molx$/u)
  assert.match(resolveSessionExportPath('/work', undefined), /\/\.mol4agent\/sessions\/session-\d{8}-\d{6}\.molx$/u)
  assert.throws(() => resolveSessionExportPath('/work', 'scene.pdb'), SessionPathError)
})

test('import paths resolve against the workspace root', () => {
  assert.equal(resolveSessionImportPath('/work', 'scene.molx'), '/work/scene.molx')
  assert.equal(resolveSessionImportPath('/work', '/abs/scene.molx'), '/abs/scene.molx')
})

test('base64 session payloads are capped and validated', () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
  assert.deepEqual(decodeSessionExport(Buffer.from(bytes).toString('base64')), bytes)
  assert.equal(decodeSessionExport(''), undefined)
})
