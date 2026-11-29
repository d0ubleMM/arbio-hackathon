// Return-video-stream compositor: renders the AI's outgoing annotated video track onto a <canvas>
// (ready for canvas.captureStream(30) over WebRTC / Vonage Video and displayed full-bleed in the call).
// Pure geometry helpers are exported without DOM globals so Node tests can verify layout and framing.

import { clamp01, drawGestureMark, drawLiveOverlay, mediaRect } from './gesture.js'

const PALETTE = {
  linen: '#FAF8F5',
  linenAlpha: 'rgba(250, 248, 245, 0.95)',
  cardWhite: '#FFFFFF',
  sand: '#EAE3D9',
  sandDark: '#DDD4C7',
  charcoal: '#1C1917',
  charcoalGlass: 'rgba(24, 22, 20, 0.86)',
  stageDark: '#161413',
  muted: '#78716C',
  body: '#44403C',
  sage: '#2D5A45',
  sageSoft: '#E8F2EC',
  clay: '#C46243',
  rec: '#B42318',
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad)
  } else {
    ctx.moveTo(x + rad, y)
    ctx.arcTo(x + w, y, x + w, y + h, rad)
    ctx.arcTo(x + w, y + h, x, y + h, rad)
    ctx.arcTo(x, y + h, x, y, rad)
    ctx.arcTo(x, y, x + w, y, rad)
  }
  ctx.closePath()
}

/**
 * Computes non-overlapping HUD zones on the return-stream canvas (in CSS/logical pixels).
 * Guarantees the bottom prompt card leaves a clear right-hand gutter for the raw-camera PiP.
 */
export function computeStreamLayout(w, h, opts = {}) {
  const pad = Math.max(12, Math.round(w * 0.038))
  const dockReserve = Math.round(Math.min(96, Math.max(76, h * 0.11)))
  const pipW = opts.hasPip ? Math.round(Math.min(104, Math.max(78, w * 0.22))) : 0
  const pipH = opts.hasPip ? Math.round(pipW * 1.42) : 0
  const pipRect = opts.hasPip
    ? { x: w - pad - pipW, y: h - dockReserve - pipH, w: pipW, h: pipH }
    : null

  const topBarY = Math.max(44, Math.round(h * 0.068))
  const topBar = { x: pad, y: topBarY, w: w - pad * 2, h: 42 }

  const gutter = opts.hasPip ? pipW + 10 : 0
  const cardH = Math.round(Math.min(124, Math.max(96, h * 0.155)))
  const promptCard = {
    x: pad,
    y: h - dockReserve - cardH,
    w: Math.max(160, w - pad * 2 - gutter),
    h: cardH,
  }

  return { pad, topBar, pipRect, promptCard }
}

/** Center anchor point and whether to draw a region outline for a normalized 0..1 LiveBox. */
export function highlightAnchor(box) {
  const cx = clamp01(box.x + box.w / 2)
  const cy = clamp01(box.y + box.h / 2)
  const showBox = box.w >= 0.06 || box.h >= 0.06
  return { x: cx, y: cy, showBox }
}

function circleIntersectsRect(cx, cy, r, box) {
  if (!box) return false
  const nx = Math.max(box.x, Math.min(cx, box.x + box.w))
  const ny = Math.max(box.y, Math.min(cy, box.y + box.h))
  return Math.hypot(cx - nx, cy - ny) < r + 8
}

/**
 * Picks a circular zoom-loupe center inside `rect` that stays clear of the pinned point `(px, py)`,
 * the top/bottom HUD cards, and an optional PiP rectangle.
 */
export function pickLoupePlacement(pin, rect, radius, bounds = { minY: 0, maxY: Infinity }, avoidRect = null) {
  const margin = radius + 14
  const leftX = rect.ox + margin
  const rightX = rect.ox + rect.dw - margin
  const upperY = Math.max(bounds.minY + radius + 8, rect.oy + margin)
  const lowerY = Math.min(bounds.maxY - radius - 8, rect.oy + rect.dh - margin)

  const candidates = [
    { x: rightX, y: upperY },
    { x: leftX, y: upperY },
    { x: rightX, y: lowerY },
    { x: leftX, y: lowerY },
  ].map((c) => ({
    x: Math.max(radius + 10, Math.min(rect.ox + rect.dw - radius - 10, c.x)),
    y: Math.max(bounds.minY + radius + 6, Math.min(bounds.maxY - radius - 6, c.y)),
  }))

  const clear = avoidRect ? candidates.filter((c) => !circleIntersectsRect(c.x, c.y, radius, avoidRect)) : candidates
  const pool = clear.length > 0 ? clear : candidates
  const pinPx = { x: rect.ox + pin.x * rect.dw, y: rect.oy + pin.y * rect.dh }
  let best = pool[0]
  let bestScore = -1
  for (const c of pool) {
    const d = Math.hypot(c.x - pinPx.x, c.y - pinPx.y)
    if (d > bestScore) {
      bestScore = d
      best = c
    }
  }
  return best
}

/** Maps server steps + evidence into a 4-segment progress model and photo counter. */
export function deriveProgressSegments(steps = [], evidence = []) {
  const doneEv = evidence.filter((e) => e.done).length
  const totalEv = evidence.length
  if (steps.length > 0) {
    const segs = steps.slice(0, 4).map((s) => s.state)
    return { segments: segs, doneEvidence: doneEv, totalEvidence: totalEv }
  }
  const count = 4
  const ratio = totalEv > 0 ? doneEv / totalEv : 0
  const doneSegs = Math.round(ratio * count)
  const segments = Array.from({ length: count }, (_, i) =>
    i < doneSegs ? 'done' : i === doneSegs ? 'current' : 'upcoming',
  )
  return { segments, doneEvidence: doneEv, totalEvidence: totalEv }
}

function drawWrapped(ctx, text, x, y, maxW, lineH, maxLines = 3) {
  if (!text) return y
  const words = String(text).trim().split(/\s+/)
  let line = ''
  let cy = y
  let count = 0
  for (let i = 0; i < words.length; i++) {
    const candidate = line ? `${line} ${words[i]}` : words[i]
    if (ctx.measureText(candidate).width > maxW && line) {
      count++
      if (count >= maxLines) {
        ctx.fillText(`${line}…`, x, cy)
        return cy + lineH
      }
      ctx.fillText(line, x, cy)
      line = words[i]
      cy += lineH
    } else {
      line = candidate
    }
  }
  if (line) ctx.fillText(line, x, cy)
  return cy + lineH
}

function drawTopProgressPill(ctx, topBar, progress, recording, recText) {
  roundRectPath(ctx, topBar.x, topBar.y, topBar.w, topBar.h, 14)
  ctx.fillStyle = PALETTE.linenAlpha
  ctx.fill()

  ctx.fillStyle = PALETTE.charcoal
  ctx.font = '700 15px Georgia, "Iowan Old Style", serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const midY = topBar.y + topBar.h / 2
  ctx.fillText('arbio', topBar.x + 14, midY + 1)

  const badgeW = recording ? 74 : progress.totalEvidence > 0 ? 58 : 0
  const trackStart = topBar.x + 66
  const trackEnd = topBar.x + topBar.w - (badgeW ? badgeW + 20 : 14)
  const segs = progress.segments
  const n = Math.max(1, segs.length)
  const gap = 5
  const segW = Math.max(12, (trackEnd - trackStart - gap * (n - 1)) / n)

  for (let i = 0; i < n; i++) {
    const sx = trackStart + i * (segW + gap)
    roundRectPath(ctx, sx, midY - 2.5, segW, 5, 2.5)
    ctx.fillStyle = segs[i] === 'done' ? PALETTE.sage : segs[i] === 'current' ? PALETTE.charcoal : PALETTE.sandDark
    ctx.fill()
  }

  if (recording) {
    const bx = topBar.x + topBar.w - badgeW - 8
    roundRectPath(ctx, bx, midY - 12, badgeW, 24, 12)
    ctx.fillStyle = PALETTE.rec
    ctx.fill()
    ctx.fillStyle = PALETTE.linen
    ctx.font = '700 11px system-ui, -apple-system, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(recText || '● REC', bx + badgeW / 2, midY + 0.5)
  } else if (progress.totalEvidence > 0) {
    const bx = topBar.x + topBar.w - badgeW - 8
    roundRectPath(ctx, bx, midY - 12, badgeW, 24, 12)
    ctx.fillStyle = PALETTE.sand
    ctx.fill()
    ctx.fillStyle = PALETTE.charcoal
    ctx.font = '700 11px system-ui, -apple-system, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(`${progress.doneEvidence}/${progress.totalEvidence} ✓`, bx + badgeW / 2, midY + 0.5)
  }
}

function drawPromptCard(ctx, card, info, nowSec) {
  roundRectPath(ctx, card.x, card.y, card.w, card.h, 18)
  ctx.fillStyle = PALETTE.linenAlpha
  ctx.fill()

  ctx.fillStyle = PALETTE.muted
  ctx.font = '700 10.5px system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(String(info.eyebrow || '').toUpperCase(), card.x + 14, card.y + 20)

  // Live audio activity bars integrated inside the card header
  if (info.voiceActive) {
    const barColor = info.phase === 'speaking' ? PALETTE.clay : PALETTE.sage
    for (let b = 0; b < 4; b++) {
      const bh = 5 + Math.abs(Math.sin(nowSec * 5.4 + b * 1.15)) * 9
      roundRectPath(ctx, card.x + card.w - 34 + b * 5.5, card.y + 15 - bh / 2, 3, bh, 1.5)
      ctx.fillStyle = barColor
      ctx.fill()
    }
  }

  ctx.fillStyle = PALETTE.charcoal
  ctx.font = '600 13.5px system-ui, -apple-system, sans-serif'
  const nextY = drawWrapped(ctx, info.headline, card.x + 14, card.y + 40, card.w - 28, 17, info.cues?.length ? 2 : 3)

  if (info.cues && info.cues.length > 0) {
    let cx = card.x + 12
    const cy = Math.max(nextY + 2, card.y + card.h - 28)
    ctx.font = '600 11px system-ui, -apple-system, sans-serif'
    ctx.textBaseline = 'middle'
    for (let i = 0; i < info.cues.length; i++) {
      const label = `“${info.cues[i]}”`
      const pillW = ctx.measureText(label).width + 16
      if (cx + pillW > card.x + card.w - 10) break
      roundRectPath(ctx, cx, cy, pillW, 21, 10.5)
      ctx.fillStyle = i === 0 ? PALETTE.sage : PALETTE.sand
      ctx.fill()
      ctx.fillStyle = i === 0 ? PALETTE.linen : PALETTE.charcoal
      ctx.textAlign = 'center'
      ctx.fillText(label, cx + pillW / 2, cy + 10.5)
      cx += pillW + 5
    }
  } else if (info.guestLine) {
    ctx.fillStyle = PALETTE.muted
    ctx.font = 'italic 12px system-ui, -apple-system, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    drawWrapped(ctx, info.guestLine, card.x + 14, Math.min(nextY + 2, card.y + card.h - 10), card.w - 28, 15, 1)
  }
}

/**
 * Renders a single annotated frame of the AI return video stream onto `ctx`.
 */
export function renderReturnStreamFrame(ctx, w, h, state, nowMs = 0) {
  const nowSec = nowMs * 0.001
  const hasPip = !!(state.cameraOn && state.hasLiveVideo)
  const layout = computeStreamLayout(w, h, { hasPip })
  const progress = deriveProgressSegments(state.steps, state.evidence)

  // --- A. Voice-only canvas (before camera is turned on) ---
  if (!state.cameraOn || !state.mediaSource || !state.mediaW || !state.mediaH) {
    ctx.fillStyle = PALETTE.linen
    ctx.fillRect(0, 0, w, h)

    drawTopProgressPill(ctx, layout.topBar, progress, state.recording, '● REC')

    // Subtle Arbio warm voice presence rings in the center
    const cx = w / 2
    const cy = h * 0.42
    const pulse = 1 + Math.sin(nowSec * 2.6) * 0.08
    const ringColor = state.phase === 'speaking' ? 'rgba(196, 98, 67, 0.16)' : 'rgba(45, 90, 69, 0.14)'
    ctx.beginPath()
    ctx.arc(cx, cy, 56 * pulse, 0, Math.PI * 2)
    ctx.fillStyle = ringColor
    ctx.fill()

    ctx.beginPath()
    ctx.arc(cx, cy, 34, 0, Math.PI * 2)
    ctx.fillStyle = state.phase === 'speaking' ? PALETTE.clay : PALETTE.sage
    ctx.fill()

    ctx.fillStyle = PALETTE.linen
    ctx.font = '600 20px Georgia, serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('a', cx, cy + 1)

    ctx.fillStyle = PALETTE.muted
    ctx.font = '600 12px system-ui, -apple-system, sans-serif'
    ctx.fillText(state.phaseLabel || '', cx, cy + 78)

    drawPromptCard(
      ctx,
      { ...layout.promptCard, w: w - layout.pad * 2 },
      {
        eyebrow: state.cameraRequested ? state.cameraRequestEyebrow : state.phaseLabel,
        headline: state.headline || state.defaultVoiceHeadline,
        guestLine: state.guestLine,
        cues: state.cues,
        phase: state.phase,
        voiceActive: state.voiceActive,
      },
      nowSec,
    )
    return layout
  }

  // --- B. Camera active: Live pass-through OR Telestrator Keyframe Lock ---
  ctx.fillStyle = PALETTE.stageDark
  ctx.fillRect(0, 0, w, h)

  const rect = mediaRect(w, h, state.mediaW, state.mediaH)
  ctx.drawImage(state.mediaSource, rect.ox, rect.oy, rect.dw, rect.dh)

  const hl = state.highlight
  if (hl) {
    ctx.fillStyle = 'rgba(20, 18, 16, 0.16)'
    ctx.fillRect(rect.ox, rect.oy, rect.dw, rect.dh)
  }

  drawTopProgressPill(ctx, layout.topBar, progress, state.recording, '● REC')

  const topSafeY = layout.topBar.y + layout.topBar.h + 10
  const botSafeY = layout.promptCard.y - 10

  if (hl && hl.box) {
    // Stabilized Keyframe Badge (signals guest can put phone down & use both hands)
    if (state.isFrozenFrame && state.lockedBadgeText) {
      ctx.font = '600 11px system-ui, -apple-system, sans-serif'
      const bw = ctx.measureText(state.lockedBadgeText).width + 24
      roundRectPath(ctx, layout.pad, topSafeY, bw, 26, 13)
      ctx.fillStyle = PALETTE.charcoalGlass
      ctx.fill()
      ctx.fillStyle = PALETTE.linen
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(state.lockedBadgeText, layout.pad + 12, topSafeY + 13.5)
    }

    const anchor = highlightAnchor(hl.box)
    const px = rect.ox + anchor.x * rect.dw
    const py = rect.oy + anchor.y * rect.dh

    // 1. Optional tight region box
    if (anchor.showBox) {
      const bx = rect.ox + hl.box.x * rect.dw
      const by = rect.oy + hl.box.y * rect.dh
      const bw = hl.box.w * rect.dw
      const bh = hl.box.h * rect.dh
      roundRectPath(ctx, bx, by, bw, bh, 10)
      ctx.strokeStyle = 'rgba(250, 248, 245, 0.88)'
      ctx.lineWidth = 2
      ctx.stroke()
    }

    // 2. 2.2x Magnified Circular Zoom Loupe (if room allows)
    const loupeR = Math.round(Math.min(58, Math.max(42, Math.min(rect.dw, rect.dh) * 0.15)))
    if (botSafeY - topSafeY > loupeR * 2.5) {
      const loupe = pickLoupePlacement(anchor, rect, loupeR, { minY: topSafeY + 28, maxY: botSafeY }, hasPip ? layout.pipRect : null)
      ctx.save()
      ctx.beginPath()
      ctx.setLineDash([4, 4])
      ctx.moveTo(loupe.x, loupe.y)
      ctx.lineTo(px, py)
      ctx.strokeStyle = 'rgba(250, 248, 245, 0.82)'
      ctx.lineWidth = 1.8
      ctx.stroke()
      ctx.restore()

      const zoom = 2.2
      const srcW = (loupeR * 2) / (rect.dw / state.mediaW) / zoom
      const srcH = (loupeR * 2) / (rect.dh / state.mediaH) / zoom
      const sx = Math.max(0, Math.min(state.mediaW - srcW, anchor.x * state.mediaW - srcW / 2))
      const sy = Math.max(0, Math.min(state.mediaH - srcH, anchor.y * state.mediaH - srcH / 2))

      ctx.save()
      ctx.beginPath()
      ctx.arc(loupe.x, loupe.y, loupeR, 0, Math.PI * 2)
      ctx.clip()
      ctx.drawImage(state.mediaSource, sx, sy, srcW, srcH, loupe.x - loupeR, loupe.y - loupeR, loupeR * 2, loupeR * 2)
      ctx.restore()

      ctx.beginPath()
      ctx.arc(loupe.x, loupe.y, loupeR, 0, Math.PI * 2)
      ctx.strokeStyle = PALETTE.linen
      ctx.lineWidth = 3
      ctx.stroke()

      ctx.beginPath()
      ctx.arc(loupe.x, loupe.y, 4, 0, Math.PI * 2)
      ctx.strokeStyle = PALETTE.sage
      ctx.lineWidth = 2
      ctx.stroke()
    }

    // 3. Precision Target Pin + Radar Ring
    const ringPhase = (nowSec * 0.85) % 1
    ctx.beginPath()
    ctx.arc(px, py, 8 + ringPhase * 20, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(250, 248, 245, ${(1 - ringPhase).toFixed(2)})`
    ctx.lineWidth = 2
    ctx.stroke()

    ctx.beginPath()
    ctx.arc(px, py, 7, 0, Math.PI * 2)
    ctx.fillStyle = PALETTE.sage
    ctx.fill()
    ctx.strokeStyle = PALETTE.linen
    ctx.lineWidth = 2.5
    ctx.stroke()

    // 4. Callout Pill anchored near pin
    if (hl.label) {
      ctx.font = '600 12px system-ui, -apple-system, sans-serif'
      const tw = ctx.measureText(hl.label).width
      const pw = Math.min(w - 24, tw + 24)
      const pillX = Math.max(12, Math.min(w - pw - 12, px - pw / 2))
      const pillY = py > (topSafeY + botSafeY) / 2 ? py - 38 : py + 16
      roundRectPath(ctx, pillX, pillY, pw, 26, 13)
      ctx.fillStyle = PALETTE.charcoalGlass
      ctx.fill()
      ctx.fillStyle = PALETTE.linen
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(hl.label, pillX + pw / 2, pillY + 13.5)
    }
  } else {
    // Clean Persona corner alignment brackets when aiming live
    const insetX = Math.max(rect.ox + 26, w * 0.12)
    const insetTop = Math.max(rect.oy + 24, topSafeY + 16)
    const insetBot = Math.min(rect.oy + rect.dh - 24, botSafeY - 16)
    const rightX = w - insetX
    const arm = 22
    if (rightX - insetX > 80 && insetBot - insetTop > 80) {
      ctx.strokeStyle = 'rgba(250, 248, 245, 0.78)'
      ctx.lineWidth = 2.5
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(insetX, insetTop + arm); ctx.lineTo(insetX, insetTop); ctx.lineTo(insetX + arm, insetTop)
      ctx.moveTo(rightX - arm, insetTop); ctx.lineTo(rightX, insetTop); ctx.lineTo(rightX, insetTop + arm)
      ctx.moveTo(insetX, insetBot - arm); ctx.lineTo(insetX, insetBot); ctx.lineTo(insetX + arm, insetBot)
      ctx.moveTo(rightX - arm, insetBot); ctx.lineTo(rightX, insetBot); ctx.lineTo(rightX, insetBot - arm)
      ctx.stroke()
    }
  }

  // Hand-pointing & air-circling ink composited straight into the return stream
  if (state.committedMark) {
    drawGestureMark(ctx, w, h, state.committedMark, { ...rect, alpha: state.committedMarkAlpha ?? 1 })
  }
  if ((state.trail && state.trail.length >= 2) || state.hand?.active) {
    drawLiveOverlay(ctx, rect, { trail: state.trail || [], hand: state.hand || null })
  }

  // Camera guidance pill (e.g. "Move closer", "Hold still")
  if (state.guideText) {
    ctx.font = '600 12.5px system-ui, -apple-system, sans-serif'
    const gw = Math.min(w - 32, ctx.measureText(state.guideText).width + 28)
    const gx = (w - gw) / 2
    const gy = topSafeY + (hl && state.isFrozenFrame ? 32 : 4)
    roundRectPath(ctx, gx, gy, gw, 28, 14)
    ctx.fillStyle = PALETTE.charcoalGlass
    ctx.fill()
    ctx.fillStyle = PALETTE.linen
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(state.guideText, w / 2, gy + 14.5)
  }

  // Toast pill (e.g. "Photo saved")
  if (state.toastText) {
    ctx.font = '600 12px system-ui, -apple-system, sans-serif'
    const tw = Math.min(w - 32, ctx.measureText(state.toastText).width + 26)
    const tx = (w - tw) / 2
    roundRectPath(ctx, tx, topSafeY + 4, tw, 26, 13)
    ctx.fillStyle = PALETTE.sage
    ctx.fill()
    ctx.fillStyle = PALETTE.linen
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(`✓ ${state.toastText}`, w / 2, topSafeY + 17.5)
  }

  drawPromptCard(
    ctx,
    layout.promptCard,
    {
      eyebrow: state.eyebrow,
      headline: state.headline,
      guestLine: state.guestLine,
      cues: state.cues,
      phase: state.phase,
      voiceActive: state.voiceActive,
    },
    nowSec,
  )

  return layout
}

/**
 * Continuous 30/60fps Canvas compositor that drives the full-screen return video view
 * and exposes `captureStream(fps)` for publishing into WebRTC / Vonage Video rooms.
 */
export class ReturnStreamCompositor {
  constructor(canvas, getFrameState) {
    this.canvas = canvas
    this.getFrameState = getFrameState
    this.raf = 0
    this.stream = null
  }

  start() {
    if (this.raf) return
    const loop = (ts) => {
      this.draw(ts)
      this.raf = requestAnimationFrame(loop)
    }
    this.raf = requestAnimationFrame(loop)
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  draw(ts = performance.now()) {
    const c = this.canvas
    if (!c) return
    const sw = c.clientWidth || 360
    const sh = c.clientHeight || 640
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.round(sw * dpr)
    const ch = Math.round(sh * dpr)
    if (c.width !== cw || c.height !== ch) {
      c.width = cw
      c.height = ch
    }
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    renderReturnStreamFrame(ctx, sw, sh, this.getFrameState(ts), ts)
  }

  captureStream(fps = 30) {
    if (!this.canvas || typeof this.canvas.captureStream !== 'function') return null
    if (!this.stream) this.stream = this.canvas.captureStream(fps)
    return this.stream
  }
}
