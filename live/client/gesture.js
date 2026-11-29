// Pure geometry, hand-pose classification, air-drawing state machine, and canvas renderers.
// Zero DOM dependencies so every gesture transition can be unit-tested directly in Node.

export function clamp01(n) {
  return Math.min(1, Math.max(0, n))
}

export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

/** Exact displayed rectangle of a media element rendered with object-fit: contain inside a stage. */
export function mediaRect(stageW, stageH, mediaW, mediaH) {
  const vw = mediaW || 1
  const vh = mediaH || 1
  const scale = Math.min(stageW / vw, stageH / vh)
  const dw = vw * scale
  const dh = vh * scale
  return { ox: (stageW - dw) / 2, oy: (stageH - dh) / 2, dw, dh }
}

/** Maps a pointer event's client coordinates inside stageRect to normalized 0..1 image coords, or null if letterboxed. */
export function clientToNormalized(clientX, clientY, stageRect, mediaW, mediaH) {
  if (!stageRect.width || !stageRect.height || !mediaW || !mediaH) return null
  const { ox, oy, dw, dh } = mediaRect(stageRect.width, stageRect.height, mediaW, mediaH)
  const lx = clientX - stageRect.left - ox
  const ly = clientY - stageRect.top - oy
  if (lx < 0 || ly < 0 || lx > dw || ly > dh) return null
  return { x: clamp01(lx / dw), y: clamp01(ly / dh) }
}

export function trailLength(points) {
  let total = 0
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1], points[i])
  return total
}

/** Clamped 0..1 bounding box enclosing a path, with minimum dimensions so tiny strokes stay valid. */
export function boundsOfPath(points, pad = 0.025) {
  let minX = 1
  let minY = 1
  let maxX = 0
  let maxY = 0
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  const x1 = clamp01(minX - pad)
  const y1 = clamp01(minY - pad)
  const x2 = clamp01(maxX + pad)
  const y2 = clamp01(maxY + pad)
  const minSize = 0.05
  let w = Math.max(minSize, x2 - x1)
  let h = Math.max(minSize, y2 - y1)
  const x = Math.min(x1, 1 - w)
  const y = Math.min(y1, 1 - h)
  w = Math.min(w, 1 - x)
  h = Math.min(h, 1 - y)
  const r = (n) => Math.round(n * 10000) / 10000
  return { x: r(x), y: r(y), w: r(w), h: r(h) }
}

/** Maximum perpendicular distance of interior points from the start->end chord (detects curvature vs straight travel). */
function maxChordDeviation(points) {
  if (points.length < 3) return 0
  const a = points[0]
  const b = points[points.length - 1]
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  let best = 0
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]
    const d = len < 1e-4 ? dist(p, a) : Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len
    if (d > best) best = d
  }
  return best
}

/** Downsamples a stroke to at most maxPts evenly spaced samples for clean rendering. */
export function simplifyPath(points, maxPts = 48) {
  if (points.length <= maxPts) return points.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }))
  const out = []
  const step = (points.length - 1) / (maxPts - 1)
  for (let i = 0; i < maxPts; i++) {
    const p = points[Math.round(i * step)]
    out.push({ x: clamp01(p.x), y: clamp01(p.y) })
  }
  return out
}

/**
 * Classifies MediaPipe's 21 normalized hand landmarks into:
 * - 'point': index finger clearly extended while other fingers are curled (ignores waving/open palms)
 * - 'pinch': thumb tip and index tip pinched together (natural air-pen gesture)
 * - 'none': resting hand, open palm, or closed fist
 */
export function classifyHandGesture(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return { gesture: 'none', tip: null }
  const w = landmarks[0]
  const palm = dist(w, landmarks[9])
  if (!Number.isFinite(palm) || palm < 0.03) return { gesture: 'none', tip: null }

  const tipDist = (i) => dist(w, landmarks[i])
  const isExtended = (tip, pip, mcp) => tipDist(tip) > tipDist(pip) * 1.12 && dist(landmarks[mcp], landmarks[tip]) > palm * 0.45
  const isCurled = (tip, pip) => tipDist(tip) < tipDist(pip) * 1.08

  // Pinch: thumb tip (4) close to index tip (8), index not curled behind PIP into a fist.
  const pinchGap = dist(landmarks[4], landmarks[8])
  if (pinchGap < palm * 0.36 && tipDist(8) > palm * 0.85 && !isCurled(8, 6)) {
    return {
      gesture: 'pinch',
      tip: { x: clamp01((landmarks[4].x + landmarks[8].x) / 2), y: clamp01((landmarks[4].y + landmarks[8].y) / 2) },
    }
  }

  // Point: index extended, at least two of middle/ring/pinky curled, and index reaches clearly further than middle.
  const indexUp = isExtended(8, 6, 5)
  const midCurled = isCurled(12, 10)
  const ringCurled = isCurled(16, 14)
  const pinkyCurled = isCurled(20, 18)
  const curledCount = Number(midCurled) + Number(ringCurled) + Number(pinkyCurled)
  if (indexUp && curledCount >= 2 && (midCurled || tipDist(8) > tipDist(12) * 1.08)) {
    return {
      gesture: 'point',
      tip: { x: clamp01(landmarks[8].x), y: clamp01(landmarks[8].y) },
    }
  }

  return { gesture: 'none', tip: null }
}

function isCurvedEnclosure(points, minPath, minBox) {
  const len = trailLength(points)
  if (len < minPath) return false
  const raw = boundsOfPath(points, 0)
  if (raw.w < minBox || raw.h < minBox) return false
  const chord = dist(points[0], points[points.length - 1])
  const ratio = chord < 1e-4 ? Infinity : len / chord
  return ratio >= 1.65 && maxChordDeviation(points) >= 0.032
}

/**
 * Stateful tracker for real-hand pointing and air-circling.
 * - Hold index finger steady (~680 ms) -> emits { mode: 'point', source: 'hand', x, y, path: [] }
 * - Trace a circle/loop in the air (index or pinch) -> emits { mode: 'circle', source: 'hand', x, y, box, path }
 * - Moving finger in a straight line to another object resets smoothly to dwell-pointing without false circles.
 */
export class HandGestureTracker {
  constructor(opts = {}) {
    this.smoothAlpha = opts.smoothAlpha ?? 0.45
    this.dwellRadius = opts.dwellRadius ?? 0.042
    this.dwellMs = opts.dwellMs ?? 680
    this.circleMinPath = opts.circleMinPath ?? 0.24
    this.circleMinBox = opts.circleMinBox ?? 0.055
    this.loopCloseDist = opts.loopCloseDist ?? 0.095
    this.pauseCompleteMs = opts.pauseCompleteMs ?? 450
    this.lostGraceMs = opts.lostGraceMs ?? 240
    this.cooldownMs = opts.cooldownMs ?? 1500
    this.reset()
  }

  reset() {
    this.smoothed = null
    this.mode = 'idle' // idle | dwell | drawing
    this.dwellAnchor = null
    this.dwellStartAt = 0
    this.trail = []
    this.lastMoveAt = 0
    this.lastSeenAt = 0
    this.cooldownUntil = 0
  }

  /** Feeds one frame's classified hand pose; returns { event, feedback } for immediate overlay rendering. */
  update(sample, now) {
    if (!sample || sample.gesture === 'none' || !sample.tip) {
      let event = null
      if (this.mode === 'drawing' && now - this.lastSeenAt >= this.lostGraceMs) {
        if (isCurvedEnclosure(this.trail, this.circleMinPath, this.circleMinBox)) {
          event = this.#finishCircle(this.trail, now)
        } else {
          this.#clearActive()
        }
      } else if (this.mode !== 'idle' && now - this.lastSeenAt >= this.lostGraceMs) {
        this.#clearActive()
      }
      return { event, feedback: this.#feedback(now, false) }
    }

    this.lastSeenAt = now
    const raw = { x: clamp01(sample.tip.x), y: clamp01(sample.tip.y) }
    this.smoothed = this.smoothed
      ? {
          x: this.smoothed.x + (raw.x - this.smoothed.x) * this.smoothAlpha,
          y: this.smoothed.y + (raw.y - this.smoothed.y) * this.smoothAlpha,
        }
      : raw
    const tip = this.smoothed

    if (now < this.cooldownUntil) {
      return { event: null, feedback: { active: true, tip, mode: 'cooldown', dwellProgress: 0, trail: [] } }
    }

    // Pinch enters drawing immediately; index-point starts in dwell and upgrades to drawing on motion.
    if (sample.gesture === 'pinch' && this.mode !== 'drawing') {
      this.mode = 'drawing'
      this.trail = [tip]
      this.lastMoveAt = now
      return { event: null, feedback: this.#feedback(now, true) }
    }

    if (this.mode === 'idle') {
      this.mode = 'dwell'
      this.dwellAnchor = tip
      this.dwellStartAt = now
      this.lastMoveAt = now
      this.trail = [tip]
      return { event: null, feedback: this.#feedback(now, true) }
    }

    if (this.mode === 'dwell') {
      if (dist(tip, this.dwellAnchor) <= this.dwellRadius) {
        const progress = clamp01((now - this.dwellStartAt) / this.dwellMs)
        if (progress >= 1) {
          const event = { mode: 'point', source: 'hand', x: tip.x, y: tip.y, path: [] }
          this.#clearActive()
          this.cooldownUntil = now + this.cooldownMs
          return { event, feedback: { active: true, tip, mode: 'cooldown', dwellProgress: 1, trail: [] } }
        }
        return { event: null, feedback: this.#feedback(now, true) }
      }
      // Finger moved meaningfully -> air-drawing mode.
      this.mode = 'drawing'
      this.trail = [this.dwellAnchor, tip]
      this.lastMoveAt = now
      return { event: null, feedback: this.#feedback(now, true) }
    }

    // mode === 'drawing'
    const prev = this.trail[this.trail.length - 1]
    if (!prev || dist(tip, prev) >= 0.012) {
      this.trail.push(tip)
      if (this.trail.length > 160) this.trail.shift()
      this.lastMoveAt = now
    }

    // 1. Check natural loop closure (fingertip returned near an earlier segment enclosing an area).
    if (this.trail.length >= 10) {
      const latest = this.trail[this.trail.length - 1]
      for (let j = 0; j <= this.trail.length - 8; j++) {
        if (dist(latest, this.trail[j]) <= this.loopCloseDist) {
          const loop = this.trail.slice(j)
          if (isCurvedEnclosure(loop, this.circleMinPath, this.circleMinBox)) {
            const event = this.#finishCircle(loop, now)
            return { event, feedback: { active: true, tip, mode: 'cooldown', dwellProgress: 0, trail: [] } }
          }
        }
      }
    }

    // 2. Check pause completion: if curved arc/circle -> emit circle; if straight move -> switch cleanly to dwell-point!
    if (now - this.lastMoveAt >= this.pauseCompleteMs) {
      if (isCurvedEnclosure(this.trail, this.circleMinPath, this.circleMinBox)) {
        const event = this.#finishCircle(this.trail, now)
        return { event, feedback: { active: true, tip, mode: 'cooldown', dwellProgress: 0, trail: [] } }
      }
      this.mode = 'dwell'
      this.dwellAnchor = tip
      this.dwellStartAt = now
      this.trail = [tip]
    }

    return { event: null, feedback: this.#feedback(now, true) }
  }

  #finishCircle(points, now) {
    const box = boundsOfPath(points, 0.02)
    const cx = clamp01(box.x + box.w / 2)
    const cy = clamp01(box.y + box.h / 2)
    const event = {
      mode: 'circle',
      source: 'hand',
      x: Math.round(cx * 10000) / 10000,
      y: Math.round(cy * 10000) / 10000,
      box,
      path: simplifyPath(points),
    }
    this.#clearActive()
    this.cooldownUntil = now + this.cooldownMs
    return event
  }

  #clearActive() {
    this.mode = 'idle'
    this.dwellAnchor = null
    this.dwellStartAt = 0
    this.trail = []
  }

  #feedback(now, active) {
    if (!active || !this.smoothed) return { active: false, tip: null, mode: 'idle', dwellProgress: 0, trail: [] }
    const dwellProgress = this.mode === 'dwell' ? clamp01((now - this.dwellStartAt) / this.dwellMs) : 0
    return {
      active: true,
      tip: this.smoothed,
      mode: this.mode,
      dwellProgress,
      trail: this.mode === 'drawing' ? this.trail : [],
    }
  }
}

/** Classifies a mouse or touch stroke on the video into either a quick point or a circled/boxed region. */
export function classifyPointerStroke(points) {
  if (!points || !points.length) return null
  const first = points[0]
  const last = points[points.length - 1]
  const len = trailLength(points)
  const raw = boundsOfPath(points, 0)
  if (points.length < 3 || (len < 0.045 && raw.w < 0.055 && raw.h < 0.055)) {
    return { mode: 'point', source: 'pointer', x: clamp01(last.x), y: clamp01(last.y), path: [] }
  }
  const box = boundsOfPath(points, 0.015)
  const cx = clamp01(box.x + box.w / 2)
  const cy = clamp01(box.y + box.h / 2)
  const curved = maxChordDeviation(points) >= 0.02 || dist(first, last) < len * 0.65
  return {
    mode: 'circle',
    source: 'pointer',
    x: Math.round(cx * 10000) / 10000,
    y: Math.round(cy * 10000) / 10000,
    box,
    path: curved ? simplifyPath(points) : [],
  }
}

/**
 * Draws the committed point ring or circle onto either a live overlay canvas or the JPEG sent to Gemini.
 * High-contrast cyan + white outline stays unmistakably visible on both dark boiler rooms and bright bathrooms.
 */
export function drawGestureMark(ctx, w, h, mark, opts = {}) {
  const alpha = opts.alpha ?? 1
  const ox = opts.ox ?? 0
  const oy = opts.oy ?? 0
  const dw = opts.dw ?? w
  const dh = opts.dh ?? h
  const scale = Math.max(1, Math.min(dw, dh) / 420)
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (mark.mode === 'circle') {
    const stroke = (color, width) => {
      ctx.strokeStyle = color
      ctx.lineWidth = width * scale
      ctx.beginPath()
      if (mark.path && mark.path.length >= 3) {
        ctx.moveTo(ox + mark.path[0].x * dw, oy + mark.path[0].y * dh)
        for (let i = 1; i < mark.path.length; i++) ctx.lineTo(ox + mark.path[i].x * dw, oy + mark.path[i].y * dh)
        if (dist(mark.path[0], mark.path[mark.path.length - 1]) < 0.14) ctx.closePath()
      } else if (mark.box) {
        const cx = ox + (mark.box.x + mark.box.w / 2) * dw
        const cy = oy + (mark.box.y + mark.box.h / 2) * dh
        ctx.ellipse(cx, cy, Math.max(10, (mark.box.w * dw) / 2), Math.max(10, (mark.box.h * dh) / 2), 0, 0, Math.PI * 2)
      }
      ctx.stroke()
    }
    stroke('rgba(0, 0, 0, 0.55)', 9)
    stroke('#00e5ff', 4.5)
    stroke('rgba(255, 255, 255, 0.85)', 1.5)
  } else {
    const px = ox + mark.x * dw
    const py = oy + mark.y * dh
    const r = 18 * scale
    // Dark halo for contrast on white walls/tiles
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
    ctx.lineWidth = 7 * scale
    ctx.beginPath()
    ctx.arc(px, py, r, 0, Math.PI * 2)
    ctx.stroke()
    // Bright cyan ring
    ctx.strokeStyle = '#00e5ff'
    ctx.lineWidth = 3.5 * scale
    ctx.beginPath()
    ctx.arc(px, py, r, 0, Math.PI * 2)
    ctx.stroke()
    // Subtle crosshair ticks (leaves center open so the object detail remains visible)
    const tickIn = r + 3 * scale
    const tickOut = r + 10 * scale
    ctx.beginPath()
    ctx.moveTo(px - tickOut, py); ctx.lineTo(px - tickIn, py)
    ctx.moveTo(px + tickIn, py); ctx.lineTo(px + tickOut, py)
    ctx.moveTo(px, py - tickOut); ctx.lineTo(px, py - tickIn)
    ctx.moveTo(px, py + tickIn); ctx.lineTo(px, py + tickOut)
    ctx.stroke()
    // Tiny center dot
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(px, py, 3.2 * scale, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

/** Renders live, organic AR-like feedback for an active hand or in-progress pointer stroke. */
export function drawLiveOverlay(ctx, rect, state) {
  const { ox, oy, dw, dh } = rect
  const scale = Math.max(1, Math.min(dw, dh) / 420)
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  // Live air-ink or pointer stroke
  const trail = state.trail
  if (trail && trail.length >= 2) {
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)'
    ctx.lineWidth = 8 * scale
    ctx.beginPath()
    ctx.moveTo(ox + trail[0].x * dw, oy + trail[0].y * dh)
    for (let i = 1; i < trail.length; i++) ctx.lineTo(ox + trail[i].x * dw, oy + trail[i].y * dh)
    ctx.stroke()

    ctx.strokeStyle = 'rgba(0, 229, 255, 0.92)'
    ctx.lineWidth = 4 * scale
    ctx.beginPath()
    ctx.moveTo(ox + trail[0].x * dw, oy + trail[0].y * dh)
    for (let i = 1; i < trail.length; i++) ctx.lineTo(ox + trail[i].x * dw, oy + trail[i].y * dh)
    ctx.stroke()
  }

  // Live fingertip reticle + dwell fill arc
  if (state.hand?.active && state.hand.tip) {
    const px = ox + state.hand.tip.x * dw
    const py = oy + state.hand.tip.y * dh
    const r = 14 * scale
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)'
    ctx.lineWidth = 2 * scale
    ctx.beginPath()
    ctx.arc(px, py, r, 0, Math.PI * 2)
    ctx.stroke()

    if (state.hand.dwellProgress > 0.05) {
      ctx.strokeStyle = '#00e5ff'
      ctx.lineWidth = 4 * scale
      ctx.beginPath()
      ctx.arc(px, py, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * state.hand.dwellProgress)
      ctx.stroke()
    }

    ctx.fillStyle = state.hand.mode === 'drawing' ? '#00e5ff' : 'rgba(255, 255, 255, 0.9)'
    ctx.beginPath()
    ctx.arc(px, py, 3.5 * scale, 0, Math.PI * 2)
    ctx.fill()
  }

  ctx.restore()
}
