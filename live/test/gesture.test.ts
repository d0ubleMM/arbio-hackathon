import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  HandGestureTracker,
  boundsOfPath,
  classifyHandGesture,
  classifyPointerStroke,
  clientToNormalized,
} from '../client/gesture.js'

/** Builds a synthetic 21-point hand landmark array centered around wrist (0.5, 0.8), palm height 0.2. */
function makeHand(overrides: Record<number, { x: number; y: number }> = {}) {
  const pts = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.65 }))
  // Wrist & MCP knuckles
  pts[0] = { x: 0.5, y: 0.8 }
  pts[2] = { x: 0.44, y: 0.72 }
  pts[3] = { x: 0.41, y: 0.66 }
  pts[4] = { x: 0.38, y: 0.61 } // thumb tip
  pts[5] = { x: 0.45, y: 0.6 } // index MCP
  pts[6] = { x: 0.45, y: 0.52 } // index PIP
  pts[7] = { x: 0.45, y: 0.45 }
  pts[8] = { x: 0.45, y: 0.36 } // index tip (extended)
  pts[9] = { x: 0.5, y: 0.6 } // middle MCP (palm = 0.20)
  pts[10] = { x: 0.5, y: 0.55 } // middle PIP
  pts[12] = { x: 0.5, y: 0.62 } // middle tip (curled)
  pts[13] = { x: 0.55, y: 0.62 }
  pts[14] = { x: 0.55, y: 0.57 }
  pts[16] = { x: 0.55, y: 0.64 } // ring tip (curled)
  pts[17] = { x: 0.6, y: 0.65 }
  pts[18] = { x: 0.6, y: 0.6 }
  pts[20] = { x: 0.6, y: 0.67 } // pinky tip (curled)
  for (const [k, v] of Object.entries(overrides)) pts[Number(k)] = v
  return pts
}

test('clientToNormalized inverts object-fit: contain and rejects letterbox bars', () => {
  // 400x400 stage showing a 16:9 video -> displayed rect is 400x225, vertical offset oy = 87.5
  const stage = { left: 10, top: 20, width: 400, height: 400 }
  assert.equal(clientToNormalized(210, 50, stage, 1600, 900), null) // top black bar
  const center = clientToNormalized(210, 220, stage, 1600, 900)
  assert.ok(center)
  assert.ok(Math.abs(center.x - 0.5) < 0.001)
  assert.ok(Math.abs(center.y - 0.5) < 0.001)
})

test('classifyHandGesture distinguishes index pointing, pinch, open palm, and fist', () => {
  const pointing = classifyHandGesture(makeHand())
  assert.equal(pointing.gesture, 'point')
  assert.deepEqual(pointing.tip, { x: 0.45, y: 0.36 })

  // Open palm (all fingers extended) should NOT trigger pointing
  const openPalm = classifyHandGesture(
    makeHand({
      12: { x: 0.5, y: 0.34 },
      16: { x: 0.55, y: 0.37 },
      20: { x: 0.6, y: 0.42 },
    }),
  )
  assert.equal(openPalm.gesture, 'none')

  // Closed fist should NOT trigger pointing or pinch (even if thumb rests near curled index tip)
  const fist = classifyHandGesture(makeHand({ 8: { x: 0.45, y: 0.63 } }))
  assert.equal(fist.gesture, 'none')
  const fistThumbNearIndex = classifyHandGesture(makeHand({ 4: { x: 0.44, y: 0.62 }, 8: { x: 0.45, y: 0.62 } }))
  assert.equal(fistThumbNearIndex.gesture, 'none')

  // Pinch (thumb tip near index tip) triggers pinch air-pen
  const pinch = classifyHandGesture(makeHand({ 4: { x: 0.46, y: 0.47 }, 8: { x: 0.47, y: 0.46 } }))
  assert.equal(pinch.gesture, 'pinch')
  assert.ok(pinch.tip)
  assert.ok(Math.abs(pinch.tip.x - 0.465) < 0.001)
})

test('HandGestureTracker fires a dwell-point when holding index finger steady and respects cooldown', () => {
  const tracker = new HandGestureTracker({ dwellMs: 500, cooldownMs: 1000 })
  let last = tracker.update({ gesture: 'point', tip: { x: 0.4, y: 0.5 } }, 0)
  for (let t = 100; t <= 400; t += 100) {
    last = tracker.update({ gesture: 'point', tip: { x: 0.4, y: 0.5 } }, t)
    assert.equal(last.event, null)
  }
  assert.ok(last.feedback.dwellProgress > 0.7)
  const hit = tracker.update({ gesture: 'point', tip: { x: 0.405, y: 0.502 } }, 550)
  assert.ok(hit.event)
  assert.equal(hit.event.mode, 'point')
  assert.equal(hit.event.source, 'hand')
  assert.ok(Math.abs(hit.event.x - 0.4) < 0.02)

  // Inside cooldown: holding still must not re-fire
  const duringCooldown = tracker.update({ gesture: 'point', tip: { x: 0.4, y: 0.5 } }, 1200)
  assert.equal(duringCooldown.event, null)
})

test('HandGestureTracker recognizes an air-drawn circle when the loop closes', () => {
  const tracker = new HandGestureTracker({ smoothAlpha: 1, dwellMs: 700, cooldownMs: 1000 })
  const cx = 0.5
  const cy = 0.5
  const r = 0.14
  let event: ReturnType<HandGestureTracker['update']>['event'] = null
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2
    const res = tracker.update({ gesture: 'point', tip: { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r } }, i * 40)
    if (res.event) {
      event = res.event
      break
    }
  }
  assert.ok(event, 'expected circle gesture to trigger on loop closure')
  assert.equal(event.mode, 'circle')
  assert.equal(event.source, 'hand')
  assert.ok(event.box)
  assert.ok(Math.abs(event.x - cx) < 0.05)
  assert.ok(Math.abs(event.y - cy) < 0.05)
  assert.ok(event.box.w >= 0.2 && event.box.h >= 0.2)
  assert.ok(event.path.length >= 10)
})

test('HandGestureTracker ignores straight-line hand repositioning and transitions cleanly to dwell-point', () => {
  const tracker = new HandGestureTracker({ smoothAlpha: 1, dwellMs: 400, pauseCompleteMs: 300, cooldownMs: 1000 })
  // Move diagonally in a straight line from (0.2, 0.2) to (0.7, 0.7)
  let t = 0
  for (let i = 0; i <= 15; i++) {
    const p = 0.2 + (0.5 * i) / 15
    const res = tracker.update({ gesture: 'point', tip: { x: p, y: p } }, t)
    assert.equal(res.event, null)
    t += 30
  }
  // Pause at destination -> must NOT emit a fake circle; resets to dwell instead
  const paused = tracker.update({ gesture: 'point', tip: { x: 0.7, y: 0.7 } }, t + 350)
  assert.equal(paused.event, null)
  // Holding steady at destination then fires a clean point at (0.7, 0.7)
  const pointed = tracker.update({ gesture: 'point', tip: { x: 0.7, y: 0.7 } }, t + 800)
  assert.ok(pointed.event)
  assert.equal(pointed.event.mode, 'point')
  assert.ok(Math.abs(pointed.event.x - 0.7) < 0.02)
  assert.ok(Math.abs(pointed.event.y - 0.7) < 0.02)
})

test('classifyPointerStroke handles both quick taps and freehand circling', () => {
  const tap = classifyPointerStroke([{ x: 0.3, y: 0.4 }, { x: 0.305, y: 0.402 }])
  assert.ok(tap)
  assert.equal(tap.mode, 'point')
  assert.equal(tap.source, 'pointer')

  const circlePts = Array.from({ length: 20 }, (_, i) => {
    const a = (i / 19) * Math.PI * 2
    return { x: 0.6 + Math.cos(a) * 0.12, y: 0.4 + Math.sin(a) * 0.12 }
  })
  const circle = classifyPointerStroke(circlePts)
  assert.ok(circle)
  assert.equal(circle.mode, 'circle')
  assert.equal(circle.source, 'pointer')
  assert.ok(circle.box)
  assert.ok(circle.path.length >= 10)
  assert.ok(circle.box.x + circle.box.w <= 1)
  assert.ok(circle.box.y + circle.box.h <= 1)

  const clamped = boundsOfPath([{ x: 0.99, y: 0.99 }], 0.02)
  assert.ok(clamped.x >= 0 && clamped.y >= 0 && clamped.x + clamped.w <= 1 && clamped.y + clamped.h <= 1)
})
