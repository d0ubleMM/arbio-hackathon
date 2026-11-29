import assert from 'node:assert/strict'
import { test } from 'node:test'

const { Camera } = await import(new URL('../client/media.js', import.meta.url).href)

test('a frozen pointing frame requires a usable camera throughout encoding', async () => {
  let usable = false
  let finishEncoding: ((blob: Blob) => void) | undefined
  const camera = Object.assign(Object.create(Camera.prototype), {
    stream: {}, video: {}, ring: [],
    markCanvas: {
      getContext: () => ({ drawImage() {} }),
      toBlob: (finish: (blob: Blob) => void) => { finishEncoding = finish },
    },
  })
  Object.defineProperty(camera, 'usable', { get: () => usable })
  const frozen = { dataset: { active: '1' }, complete: true, naturalWidth: 640, naturalHeight: 480 }
  const mark = () => camera.captureMarkedFrame({}, () => {}, frozen)
  assert.equal(await mark(), null)
  assert.equal(finishEncoding, undefined)

  usable = true
  const capture = mark()
  usable = false
  assert.ok(finishEncoding)
  ;(finishEncoding as (blob: Blob) => void)(new Blob(['frame']))
  assert.equal(await capture, null)
  assert.equal(camera.ring.length, 0)
})
