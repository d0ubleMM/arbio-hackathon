// Wires store, view, connection and device media. Session logic lives on the server.
import { createStore, initialState } from './store.js'
import { render } from './view.js'
import { applyStatic, pickLang, strings } from './i18n.js'
import { Connection } from './connection.js'
import { Camera, ClipRecorder, PcmPlayer, startMic } from './media.js'
import { roomJoiner } from './room.js'
import {
  HandGestureTracker,
  classifyHandGesture,
  classifyPointerStroke,
  clientToNormalized,
  dist,
  drawGestureMark,
  drawLiveOverlay,
  mediaRect,
} from './gesture.js'
import { HandTracker } from './hand.js'

const params = new URLSearchParams(location.search)
const lang = pickLang(params.get('lang'))
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const speakInBrowser = params.get('speak') === 'browser' && 'speechSynthesis' in window

const store = createStore({ ...initialState, lang, micMode: isIOS ? 'ptt' : 'open' })
applyStatic(lang)
document.getElementById('opt-open-mic').checked = store.get().micMode === 'open'
store.subscribe(render)
setInterval(() => store.set({}), 500) // expire guides, highlights and toasts

const $ = (id) => document.getElementById(id)
let ctx = null
let player = null
let mic = null
let conn = null
let camera = null
let handTracker = null
const gestureTracker = new HandGestureTracker()
let handFeedback = null
let pointerStroke = null // { pointerId, points, useFrozen }
let committedMark = null // { ...gesture, at, duration }
let inkFadeRaf = 0
const clip = new ClipRecorder()
let loudChunks = 0
/** Set while the device is in the media room: audio goes through the room, not the socket. */
let room = null
let roomJoining = false

async function getToken() {
  if (params.get('token')) return params.get('token')
  const saved = sessionStorage.getItem('live-token')
  if (saved) return saved
  // Dev harness only: the main server hands out tokens through the guest's link.
  const scenario = params.get('scenario') ? `&scenario=${encodeURIComponent(params.get('scenario'))}` : ''
  const res = await fetch(`/dev/session?lang=${lang}${scenario}`, { method: 'POST' })
  if (!res.ok) throw new Error('no session')
  const body = await res.json()
  return body.sessionToken
}

function onMicChunk(buffer, level) {
  const s = store.get()
  const sending = s.micMode === 'ptt' ? s.talking : s.micOpen
  if (!sending || !conn || room) return
  conn.sendBinary(buffer)
  // Open-mic barge-in: the guest talks over the assistant -> stop playback locally right away.
  if (s.micMode === 'open' && player?.playing) {
    loudChunks = level > 0.12 ? loudChunks + 1 : 0
    if (loudChunks >= 3) {
      player.flush()
      if (speakInBrowser) speechSynthesis.cancel()
    }
  }
}

function say(text) {
  if (!speakInBrowser) return
  speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  u.lang = lang === 'en' ? 'en-US' : 'de-DE'
  speechSynthesis.speak(u)
}

async function handleCapture(m) {
  const t = strings(lang)
  try {
    if (m.kind === 'still') {
      const still = await camera.still()
      conn.sendJson({ type: 'still', captureId: m.captureId, ...still })
    } else if (m.kind === 'clip_start') {
      if (clip.start(camera.stream, m.maxSeconds ?? 8)) store.set({ localRecording: true, recordingLabel: m.label })
    } else if (m.kind === 'clip_stop') {
      const c = await clip.stop()
      store.set({ localRecording: false })
      // An interrupted or oversized take is sent empty so the server fails it at once instead of waiting.
      if (c) conn.sendJson({ type: 'clip', captureId: m.captureId, mime: c.mime, durationMs: c.durationMs, dataBase64: c.size <= 11_500_000 ? c.dataBase64 : '' })
    }
  } catch (err) {
    console.warn('capture failed', err)
    store.set({ toast: { text: t.recording + ' ✕', until: Date.now() + 2000 } })
  }
}

async function joinRoom(m) {
  if (room) return room.renew(m) // fresh token after a resume
  if (roomJoining) return
  roomJoining = true
  try {
    const joiner = await roomJoiner()
    room = await joiner.join(m, {
      micTrack: mic?.track ?? null,
      micEnabled: store.get().micMode === 'open' ? store.get().micOpen : false,
      videoTrack: camera?.stream?.getVideoTracks()[0] ?? null,
      onError: (err) => {
        console.warn('[room] error', err)
        leaveRoom()
      },
    })
    store.set({ inRoom: true })
  } catch (err) {
    console.warn('[room] join failed, staying on the direct connection', err)
    room = null
  } finally {
    roomJoining = false
  }
}

function leaveRoom() {
  room?.leave()
  room = null
  store.set({ inRoom: false, colleague: false })
}

function onJson(m) {
  const t = strings(lang)
  const now = Date.now()
  switch (m.type) {
    case 'state':
      store.set({ server: m.state })
      break
    case 'caption':
      if (m.speaker === 'assistant') {
        store.set({ capAssistant: m.text })
        if (m.final) say(m.text)
      } else store.set({ capGuest: m.text, capGuestFinal: m.final })
      break
    case 'audio_format':
      player?.setRate(m.sampleRate)
      break
    case 'audio_flush':
      player?.flush()
      if (speakInBrowser) speechSynthesis.cancel()
      break
    case 'guide':
      store.set({ guide: { text: t.guidance[m.instruction] + (m.target ? ` · ${m.target}` : ''), until: now + 4500 } })
      break
    case 'instruction':
      store.set({ instruction: { stepId: m.stepId, text: m.text } })
      break
    case 'highlight':
      committedMark = null
      renderInk()
      store.set({ highlight: { box: m.box, label: m.label, frameTs: m.frameTs, until: now + m.ttlMs, frozenUrl: camera?.frameUrl(m.frameTs) ?? null } })
      break
    case 'clear_highlight':
      store.set({ highlight: null })
      break
    case 'recording':
      if (m.label) store.set({ recordingLabel: m.label })
      break
    case 'still_captured':
      store.set({ toast: { text: t.stillSaved, until: now + 2000 } })
      break
    case 'choices':
      store.set({ choices: { prompt: m.prompt, choices: m.choices } })
      break
    case 'capture':
      void handleCapture(m)
      break
    case 'room':
      void joinRoom(m)
      break
    case 'colleague':
      store.set({ colleague: m.present })
      break
    case 'ended':
      finish(m.reason)
      break
    case 'error':
      console.warn('server error', m.code)
      if (m.code === 'room_unavailable') leaveRoom() // back to audio over the socket
      if (m.code === 'invalid_token' || m.code === 'token_expired') {
        sessionStorage.removeItem('live-token')
        finish('error')
      }
      break
  }
}

function finish(reason) {
  sessionStorage.removeItem('live-token')
  if (speakInBrowser) speechSynthesis.cancel()
  mic?.stop()
  stopGestures()
  camera?.stop()
  setTimeout(() => leaveRoom(), 3000) // let the goodbye play out in the room
  setTimeout(() => player?.flush(), 3000) // let the goodbye play out
  store.set({ screen: 'ended', endedReason: reason, cameraOn: false })
  setTimeout(() => conn?.close(), 3500)
}

// ---- Natural hand pointing / air-circling & direct touch/mouse pointing on the video -----------

function activeMedia() {
  const frozen = $('frozen')
  return !frozen.hidden && frozen.naturalWidth ? frozen : $('preview')
}

function mediaSize(el) {
  return { w: el?.videoWidth || el?.naturalWidth || 0, h: el?.videoHeight || el?.naturalHeight || 0 }
}

function renderInk(now = performance.now()) {
  const canvas = $('ink')
  const stage = $('stage')
  if (!canvas || !stage) return
  const sw = stage.clientWidth
  const sh = stage.clientHeight
  if (!sw || !sh) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const cw = Math.round(sw * dpr)
  const ch = Math.round(sh * dpr)
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw
    canvas.height = ch
  }
  const c2d = canvas.getContext('2d')
  c2d.setTransform(dpr, 0, 0, dpr, 0, 0)
  c2d.clearRect(0, 0, sw, sh)
  if (!store.get().cameraOn) return

  const { w, h } = mediaSize(activeMedia())
  if (!w || !h) return
  const rect = mediaRect(sw, sh, w, h)

  if (committedMark) {
    const age = now - committedMark.at
    if (age >= committedMark.duration) {
      committedMark = null
    } else {
      const fadeStart = committedMark.duration - 600
      const alpha = age > fadeStart ? Math.max(0, 1 - (age - fadeStart) / 600) : 1
      drawGestureMark(c2d, sw, sh, committedMark, { ...rect, alpha })
      scheduleInkFade()
    }
  }

  const trail = pointerStroke ? pointerStroke.points : handFeedback?.trail ?? []
  const hand = pointerStroke ? null : handFeedback
  if (trail.length >= 2 || hand?.active) drawLiveOverlay(c2d, rect, { trail, hand })
}

function scheduleInkFade() {
  if (inkFadeRaf) return
  inkFadeRaf = requestAnimationFrame((ts) => {
    inkFadeRaf = 0
    renderInk(ts)
  })
}

function stopGestures() {
  handTracker?.stop()
  gestureTracker.reset()
  handFeedback = null
  pointerStroke = null
  committedMark = null
  if (inkFadeRaf) cancelAnimationFrame(inkFadeRaf)
  inkFadeRaf = 0
  renderInk()
}

async function commitGesture(event, allowFrozen) {
  if (!event || !camera?.on || !conn) return
  if (event.source === 'hand' && store.get().highlight) store.set({ highlight: null })
  committedMark = { ...event, at: performance.now(), duration: 1500 }
  renderInk()
  const frozenEl = allowFrozen ? $('frozen') : null
  const snap = await camera.captureMarkedFrame(event, drawGestureMark, frozenEl)
  if (!snap || !conn) return
  conn.sendJson({
    type: 'point',
    mode: event.mode,
    source: event.source,
    x: event.x,
    y: event.y,
    ...(event.box ? { box: event.box } : {}),
    ...snap,
  })
}

function onHandLandmarks(landmarks, now) {
  if (!camera?.on || pointerStroke) return
  const sample = classifyHandGesture(landmarks)
  const { event, feedback } = gestureTracker.update(sample, now)
  handFeedback = feedback
  renderInk(now)
  if (event) void commitGesture(event, false)
}

async function start() {
  const consent = $('consent-rec').checked
  const micMode = $('opt-open-mic').checked ? 'open' : 'ptt'
  store.set({ micMode, error: '' })
  ctx = new AudioContext()
  await ctx.resume()
  player = new PcmPlayer(ctx)
  let token
  try {
    token = await getToken()
  } catch {
    store.set({ error: 'Session could not be created.' })
    return
  }
  sessionStorage.setItem('live-token', token)
  camera = new Camera($('preview'), (f) => conn?.sendJson({ type: 'frame', ...f }))
  conn = new Connection({
    token,
    consent,
    onJson,
    onAudio: (buf) => {
      if (!speakInBrowser) player.enqueue(buf)
    },
    onStatus: (status) => {
      store.set({ conn: status })
      // The camera does not survive a dropped connection on the server side; tell it again on resume.
      if (status === 'open' && camera?.on) conn.sendJson({ type: 'camera', on: true })
    },
  })
  store.set({ screen: 'call' })
  conn.open()
  // Ask for the microphone without blocking the call; typing and choice buttons work meanwhile.
  try {
    mic = await startMic(ctx, onMicChunk)
  } catch {
    store.set({ typing: true, toast: { text: strings(lang).micDenied, until: Date.now() + 5000 } })
  }
}

async function toggleCamera() {
  if (!camera) return
  if (camera.on) {
    if (clip.active) await clip.stop()
    stopGestures()
    camera.stop()
    room?.setVideo(null)
    store.set({ cameraOn: false, highlight: null, localRecording: false })
    conn.sendJson({ type: 'camera', on: false })
    return
  }
  try {
    await camera.start()
    room?.setVideo(camera.stream?.getVideoTracks()[0] ?? null)
    store.set({ cameraOn: true })
    conn.sendJson({ type: 'camera', on: true })
    if (!handTracker) handTracker = new HandTracker($('preview'), onHandLandmarks)
    gestureTracker.reset()
    void handTracker.start()
  } catch (err) {
    console.warn('camera failed', err)
    store.set({ toast: { text: '📷 ✕', until: Date.now() + 2500 } })
  }
}

// ---- events -----------------------------------------------------------------------------------
$('start').addEventListener('click', () => void start())
$('camera-on').addEventListener('click', () => void toggleCamera())
$('btn-camera').addEventListener('click', () => void toggleCamera())
$('btn-end').addEventListener('click', () => {
  conn?.sendJson({ type: 'end' })
})
$('btn-type').addEventListener('click', () => store.set((s) => ({ typing: !s.typing })))
$('type-form').addEventListener('submit', (e) => {
  e.preventDefault()
  const v = $('type-input').value.trim()
  if (!v) return
  conn?.sendJson({ type: 'text', text: v })
  $('type-input').value = ''
})
$('choices-buttons').addEventListener('click', (e) => {
  const id = e.target?.dataset?.choice
  if (!id) return
  conn?.sendJson({ type: 'choice', id })
  store.set({ choices: null })
})
$('instruction').addEventListener('click', () => store.set({ instruction: null }))

// Direct tap/click-to-point and drag-to-circle directly on the video stage (no extra UI buttons).
const stage = $('stage')
stage.addEventListener('pointerdown', (e) => {
  if (!camera?.on || (e.pointerType === 'mouse' && e.button !== 0)) return
  const media = activeMedia()
  const { w, h } = mediaSize(media)
  const pt = clientToNormalized(e.clientX, e.clientY, stage.getBoundingClientRect(), w, h)
  if (!pt) return
  e.preventDefault()
  try {
    stage.setPointerCapture(e.pointerId)
  } catch {
    /* ignore */
  }
  pointerStroke = { pointerId: e.pointerId, points: [pt], useFrozen: media === $('frozen') }
  renderInk()
})
stage.addEventListener('pointermove', (e) => {
  if (!pointerStroke || pointerStroke.pointerId !== e.pointerId) return
  const { w, h } = mediaSize(pointerStroke.useFrozen ? $('frozen') : $('preview'))
  const pt = clientToNormalized(e.clientX, e.clientY, stage.getBoundingClientRect(), w, h)
  if (!pt) return
  const last = pointerStroke.points[pointerStroke.points.length - 1]
  if (!last || dist(pt, last) >= 0.008) {
    pointerStroke.points.push(pt)
    if (pointerStroke.points.length > 160) pointerStroke.points.shift()
    renderInk()
  }
})
const endPointerStroke = (e) => {
  if (!pointerStroke || pointerStroke.pointerId !== e.pointerId) return
  const finished = pointerStroke
  pointerStroke = null
  renderInk()
  if (e.type === 'pointercancel') return
  const event = classifyPointerStroke(finished.points)
  if (event) void commitGesture(event, finished.useFrozen)
}
stage.addEventListener('pointerup', endPointerStroke)
stage.addEventListener('pointercancel', endPointerStroke)
window.addEventListener('resize', () => renderInk())

const talk = $('btn-talk')
const pressStart = (e) => {
  e.preventDefault()
  const s = store.get()
  if (s.micMode !== 'ptt') {
    room?.setMicEnabled(!s.micOpen)
    return store.set({ micOpen: !s.micOpen })
  }
  player?.flush() // pressing to talk interrupts the assistant
  if (speakInBrowser) speechSynthesis.cancel()
  room?.setMicEnabled(true)
  store.set({ talking: true })
}
const pressEnd = () => {
  const s = store.get()
  if (s.micMode !== 'ptt' || !s.talking) return
  store.set({ talking: false })
  if (room) setTimeout(() => room?.setMicEnabled(false), 150)
  // Let the last 100 ms chunk go out, then close the turn.
  setTimeout(() => conn?.sendJson({ type: 'turn_end' }), 150)
}
talk.addEventListener('pointerdown', pressStart)
talk.addEventListener('pointerup', pressEnd)
talk.addEventListener('pointercancel', pressEnd)
talk.addEventListener('pointerleave', pressEnd)
