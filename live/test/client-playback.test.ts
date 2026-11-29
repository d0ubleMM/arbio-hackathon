import assert from 'node:assert/strict'
import { test } from 'node:test'
const { PcmPlayer } = await import(new URL('../client/media.js', import.meta.url).href)

test('interrupted browser audio contexts discard stale PCM and cap playout even with a stationary clock', () => {
  const ctx = Object.assign(new EventTarget(), {
    state:'running', currentTime:1, destination:{},
    createBuffer: (_channels:number, n:number, rate:number) => ({duration:n/rate, getChannelData:() => new Float32Array(n)}),
    createBufferSource: () => ({start(){},connect(){},stop(){}}),
  })
  const player = new PcmPlayer(ctx)
  const packet = new ArrayBuffer(48000)
  player.enqueue(packet)
  assert.ok(player.playing)
  ctx.state = 'suspended'
  ctx.dispatchEvent(new Event('statechange'))
  assert.equal(player.playing,false)
  player.enqueue(packet)
  assert.equal(player.playing,false)
  ctx.state = 'running'
  for (let i = 0; i < 15; i++) player.enqueue(packet)
  assert.equal(player.playing,false)
  player.enqueue(packet)
  assert.ok(player.playing)
})
