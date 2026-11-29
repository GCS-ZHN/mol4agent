import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeModelPayload, ModelHub } from '../src/model.ts'

test('model hub resolves the matching scene command and rejects stale reports', async () => {
  const hub = new ModelHub()
  const controller = new AbortController()
  const waiting = hub.wait('scene-1', 3, 1_000, controller.signal)
  assert.equal(hub.has('scene-1', 3), true)
  assert.equal(hub.has('scene-1', 2), false)

  assert.equal(hub.deliver('scene-1', 2, { ok: true, model: 4, modelCount: 10 }), false)
  assert.equal(hub.deliver('scene-1', 3, { ok: true, model: 4, modelCount: 10 }), true)
  assert.deepEqual(await waiting, { ok: true, model: 4, modelCount: 10 })
  assert.equal(hub.has('scene-1', 3), false)
})

test('model hub reports a viewer-side out-of-range failure', async () => {
  const hub = new ModelHub()
  const controller = new AbortController()
  const waiting = hub.wait('scene-1', 5, 1_000, controller.signal)
  hub.deliver('scene-1', 5, { ok: false, message: 'model index 10 is out of range' })
  assert.deepEqual(await waiting, { ok: false, message: 'model index 10 is out of range' })
})

test('decodes model answers and rejects malformed payloads', () => {
  assert.deepEqual(
    decodeModelPayload(JSON.stringify({ ok: true, model: 4, modelCount: 10 })),
    { ok: true, model: 4, modelCount: 10 },
  )
  assert.deepEqual(
    decodeModelPayload(JSON.stringify({ ok: false, message: 'out of range' })),
    { ok: false, message: 'out of range' },
  )
  assert.equal(decodeModelPayload('not-json'), undefined)
  assert.equal(decodeModelPayload(JSON.stringify({ ok: true, model: -1, modelCount: 10 })), undefined)
  assert.equal(decodeModelPayload(JSON.stringify({ ok: true, model: 1.5, modelCount: 10 })), undefined)
  assert.equal(decodeModelPayload(JSON.stringify({ ok: true, model: 1, modelCount: 0 })), undefined)
  assert.equal(decodeModelPayload(JSON.stringify({ ok: 'yes' })), undefined)
})
