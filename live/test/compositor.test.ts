import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeStreamLayout,
  deriveProgressSegments,
  highlightAnchor,
  pickLoupePlacement,
  renderReturnStreamFrame,
} from '../client/compositor.js'
import { mediaRect } from '../client/gesture.js'

function mockCanvasContext() {
  const calls: { op: string; text?: string }[] = []
  const noop = () => {}
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    roundRect: noop,
    moveTo: noop,
    lineTo: noop,
    arcTo: noop,
    arc: noop,
    clip: noop,
    setLineDash: noop,
    fillRect: () => calls.push({ op: 'fillRect' }),
    fill: () => calls.push({ op: 'fill' }),
    stroke: () => calls.push({ op: 'stroke' }),
    drawImage: () => calls.push({ op: 'drawImage' }),
    fillText: (text: string) => calls.push({ op: 'fillText', text }),
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls }
}

test('computeStreamLayout leaves a non-overlapping right gutter for the raw camera PiP', () => {
  const withPip = computeStreamLayout(390, 720, { hasPip: true })
  assert.ok(withPip.pipRect)
  assert.ok(withPip.promptCard.x + withPip.promptCard.w <= withPip.pipRect.x - 8)

  const withoutPip = computeStreamLayout(390, 720, { hasPip: false })
  assert.equal(withoutPip.pipRect, null)
  assert.ok(withoutPip.promptCard.w > withPip.promptCard.w)
})

test('pickLoupePlacement places the magnifier away from the pinned point inside safe bounds', () => {
  const rect = mediaRect(390, 720, 720, 1280)
  const leftTarget = pickLoupePlacement({ x: 0.22, y: 0.52 }, rect, 48, { minY: 110, maxY: 540 })
  const rightTarget = pickLoupePlacement({ x: 0.78, y: 0.52 }, rect, 48, { minY: 110, maxY: 540 })

  // Pin on the left -> loupe shifts right; pin on the right -> loupe shifts left
  assert.ok(leftTarget.x > 390 / 2)
  assert.ok(rightTarget.x < 390 / 2)
  assert.ok(leftTarget.y >= 110 + 48)
  assert.ok(leftTarget.y <= 540 - 48)

  // Top-left pin with bottom-right PiP avoids overlapping the PiP rectangle
  const layout = computeStreamLayout(390, 720, { hasPip: true })
  const pip = layout.pipRect!
  const avoidPip = pickLoupePlacement({ x: 0.15, y: 0.18 }, rect, 48, { minY: 110, maxY: layout.promptCard.y - 10 }, pip)
  const nx = Math.max(pip.x, Math.min(avoidPip.x, pip.x + pip.w))
  const ny = Math.max(pip.y, Math.min(avoidPip.y, pip.y + pip.h))
  assert.ok(Math.hypot(avoidPip.x - nx, avoidPip.y - ny) >= 48)
})

test('highlightAnchor computes centered pin coordinates and deriveProgressSegments maps steps and evidence', () => {
  const anchor = highlightAnchor({ x: 0.25, y: 0.4, w: 0.2, h: 0.1 })
  assert.ok(Math.abs(anchor.x - 0.35) < 1e-6)
  assert.ok(Math.abs(anchor.y - 0.45) < 1e-6)
  assert.equal(anchor.showBox, true)

  const prog = deriveProgressSegments(
    [
      { label: 'Display', state: 'done' },
      { label: 'Gauge', state: 'current' },
      { label: 'Plate', state: 'upcoming' },
    ],
    [
      { id: 'e1', description: 'Display', done: true },
      { id: 'e2', description: 'Plate', done: false },
    ],
  )
  assert.deepEqual(prog.segments, ['done', 'current', 'upcoming'])
  assert.equal(prog.doneEvidence, 1)
  assert.equal(prog.totalEvidence, 2)
})

test('renderReturnStreamFrame renders both voice-only and locked keyframe states with zoom loupe and badges', () => {
  const voiceMock = mockCanvasContext()
  renderReturnStreamFrame(
    voiceMock.ctx,
    390,
    720,
    {
      cameraOn: false,
      hasLiveVideo: false,
      mediaSource: null,
      mediaW: 0,
      mediaH: 0,
      phase: 'listening',
      phaseLabel: 'Listening',
      voiceActive: true,
      recording: false,
      eyebrow: 'Listening',
      headline: 'Tell me what is wrong.',
    },
    1000,
  )
  assert.ok(voiceMock.calls.some((c) => c.op === 'fillText' && c.text === 'arbio'))
  assert.ok(voiceMock.calls.some((c) => c.op === 'fillText' && c.text?.includes('Tell me')))

  const cameraMock = mockCanvasContext()
  const fakeImage = {} as CanvasImageSource
  renderReturnStreamFrame(
    cameraMock.ctx,
    390,
    720,
    {
      cameraOn: true,
      hasLiveVideo: true,
      isFrozenFrame: true,
      mediaSource: fakeImage,
      mediaW: 720,
      mediaH: 1280,
      phase: 'speaking',
      phaseLabel: 'Speaking',
      voiceActive: true,
      recording: true,
      lockedBadgeText: '📌 Frame locked · hands-free OK',
      eyebrow: 'Try this',
      headline: 'Turn the blue valve gently.',
      cues: ['Reached 1.5 bar', 'Feels stiff'],
      evidence: [
        { id: 'e1', description: 'Display', done: true },
        { id: 'e2', description: 'Plate', done: false },
      ],
      highlight: { box: { x: 0.26, y: 0.48, w: 0.24, h: 0.12 }, label: 'Error F.28' },
    },
    1500,
  )
  // Draws main keyframe + magnified loupe crop (2 drawImage calls) + REC indicator + locked badge + label
  assert.equal(cameraMock.calls.filter((c) => c.op === 'drawImage').length, 2)
  assert.ok(cameraMock.calls.some((c) => c.text === '● REC'))
  assert.ok(cameraMock.calls.some((c) => c.text === 'Error F.28'))
  assert.ok(cameraMock.calls.some((c) => c.text?.includes('Frame locked')))
})
