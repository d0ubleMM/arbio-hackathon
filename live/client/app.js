// Wires store, return-stream compositor, view, connection and device media. Session logic lives on the server.
import { createStore, initialState } from './store.js'
import { render } from './view.js'
import { applyStatic, pickLang, strings } from './i18n.js'
import { Connection } from './connection.js'
import { Camera, ClipRecorder, PcmPlayer, startMic } from './media.js'
import { joinGuestRoom } from './room.js'
import {
  HandGestureTracker,
  classifyHandGesture,
  classifyPointerStroke,
  clientToNormalized,
  dist,
  drawGestureMark,
} from './gesture.js'
import { HandTracker } from './hand.js'
import { ReturnStreamCompositor } from './compositor.js'

const params = new URLSearchParams(location.search)
const lang = pickLang(params.get('lang'))
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const speakInBrowser = params.get('speak') === 'browser' && 'speechSynthesis' in window

const store = createStore({ ...initialState, lang, micMode: isIOS ? 'ptt' : 'open' })
applyStatic(lang)
document.getElementById('opt-open-mic').checked = store.get().micMode === 'open'

const $ = (id) => document.getElementById(id)
let ctx = null
let player = null
let mic = null
let microphoneTrack = Promise.resolve(null)
let conn = null
let camera = null
let cameraStarting = false
let handTracker = null
const gestureTracker = new HandGestureTracker()
let handFeedback = null
let pointerStroke = null // { pointerId, points, useFrozen }
let committedMark = null // { ...gesture, at, duration }
const clip = new ClipRecorder()
let loudChunks = 0
/** Set while the device is in the media room: audio goes through the room, not the socket. */
let room = null
let roomAttempt = null

function activeMediaForHighlight(hl) {
  const frozen = $('frozen')
  if (hl && hl.frozenUrl && frozen && frozen.complete && frozen.naturalWidth > 0) {
    return { el: frozen, w: frozen.naturalWidth, h: frozen.naturalHeight, frozen: true }
  }
  const preview = $('preview')
  return {
    el: preview,
    w: preview?.videoWidth || 0,
    h: preview?.videoHeight || 0,
    frozen: false,
  }
}

const compositor = new ReturnStreamCompositor($('return-stream'), (perfNow) => {
  const s = store.get()
  const t = strings(s.lang)
  const now = Date.now()
  const srv = s.server
  const phase = srv?.phase ?? 'connecting'
  const hl = s.highlight && s.highlight.until > now ? s.highlight : null
  const g = s.guide && s.guide.until > now ? s.guide : null
  const toast = s.toast && s.toast.until > now ? s.toast : null
  const media = activeMediaForHighlight(hl)

  let mark = null
  let markAlpha = 1
  if (committedMark) {
    const age = perfNow - committedMark.at
    if (age >= committedMark.duration) committedMark = null
    else {
      mark = committedMark
      const fadeStart = committedMark.duration - 600
      markAlpha = age > fadeStart ? Math.max(0, 1 - (age - fadeStart) / 600) : 1
    }
  }

  const currentStep = srv?.steps?.find((st) => st.state === 'current')
  const eyebrow = s.instruction
    ? t.tryThis
    : currentStep
      ? currentStep.label
      : t.phase[phase] ?? phase

  const headline = s.instruction
    ? s.instruction.text
    : s.choices
      ? s.choices.prompt
      : s.capAssistant || (srv?.cameraRequested && !s.cameraOn ? t.cameraAsk : t.voicePromptDefault)

  const voiceActive = s.micMode === 'ptt' ? s.talking || phase === 'speaking' : s.micOpen || phase === 'speaking'

  return {
    cameraOn: s.cameraOn,
    hasLiveVideo: !!(camera?.on && $('preview')?.videoWidth),
    isFrozenFrame: media.frozen,
    mediaSource: media.w > 0 ? media.el : null,
    mediaW: media.w,
    mediaH: media.h,
    phase,
    phaseLabel: t.phase[phase] ?? phase,
    voiceActive,
    recording: !!srv?.recording || s.localRecording,
    cameraRequested: !!srv?.cameraRequested,
    cameraRequestEyebrow: t.cameraOn,
    lockedBadgeText: t.lockedBadge,
    defaultVoiceHeadline: t.voicePromptDefault,
    eyebrow,
    headline,
    guestLine: s.capGuest || '',
    cues: s.choices ? s.choices.choices.map((c) => c.label) : [],
    guideText: g?.text || '',
    toastText: toast?.text || '',
    steps: srv?.steps ?? [],
    evidence: srv?.evidence ?? [],
    highlight: hl ? { box: hl.box, label: hl.label } : null,
    committedMark: mark,
    committedMarkAlpha: markAlpha,
    trail: pointerStroke ? pointerStroke.points : handFeedback?.trail ?? [],
    hand: pointerStroke ? null : handFeedback,
  }
})

store.subscribe((s) => {
  render(s)
  if (s.screen === 'call') compositor.start()
  else compositor.stop()
})
setInterval(() => store.set({}), 500) // expire guides, highlights and toasts

function roomVideoTrack() {
  if (!camera?.on) return null
  compositor.draw()
  return compositor.captureStream(30)?.getVideoTracks()[0] ?? camera.stream?.getVideoTracks()[0] ?? null
}

/** Set only by the dev harness (createLiveAssets({ dev: true })): address tokens and /dev/session are dev-only. */
const devPage = document.documentElement.dataset.dev === '1'

async function getToken() {
  // The guest web app hands the token over through sessionStorage, never through the address.
  const saved = sessionStorage.getItem('live-token')
  if (saved) return saved
  if (!devPage) throw new Error('no session')
  if (params.get('token')) return params.get('token')
  // Dev harness behind a tunnel: the operator's passcode comes in the fragment (#pass=...), which is never sent.
  const pass = new URLSearchParams(location.hash.slice(1)).get('pass')
  if (pass) {
    sessionStorage.setItem('dev-pass', pass)
    history.replaceState(null, '', location.pathname + location.search)
  }
  const scenario = params.get('scenario') ? `&scenario=${encodeURIComponent(params.get('scenario'))}` : ''
  const res = await fetch(`/dev/session?lang=${lang}${scenario}`, { method: 'POST', headers: { 'x-dev-passcode': sessionStorage.getItem('dev-pass') ?? '' } })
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
  if (roomAttempt) return
  const attempt = new AbortController()
  roomAttempt = attempt
  const onError = (err, wasConnected = false) => {
    if (roomAttempt !== attempt) return
    console.warn('[room] unavailable', err?.name ?? 'error')
    // Once the room carried audio, its server bridge may still be receiving. End both sides together.
    if (wasConnected) return endCall('error')
    leaveRoom()
  }
  try {
    const joined = await joinGuestRoom(m, {
      signal: attempt.signal,
      microphoneTrack,
      micEnabled: () => {
        const state = store.get()
        return state.micMode === 'ptt' ? state.talking : state.micOpen
      },
      videoTrack: roomVideoTrack,
      onError,
    })
    if (!joined || attempt.signal.aborted) return
    room = joined
    store.set({ inRoom: true })
  } catch (err) {
    onError(err)
  }
}

function leaveRoom() {
  const attempt = roomAttempt
  roomAttempt = null
  room = null
  attempt?.abort()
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
      finish(m.reason, ['complete', 'cannot_see', 'needs_human'].includes(m.reason))
      break
    case 'error':
      console.warn('server error', m.code)
      if (m.code === 'room_unavailable') leaveRoom() // back to audio over the socket
      if (m.code === 'invalid_token' || m.code === 'token_expired' || m.code === 'consent_required') {
        sessionStorage.removeItem('live-token')
        finish('error')
      }
      break
  }
}

function closePlayback() {
  player?.flush()
  if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
}

function finish(reason, playLastSentence = false) {
  if (store.get().screen === 'ended') return
  sessionStorage.removeItem('live-token')
  if (speakInBrowser) speechSynthesis.cancel()
  mic?.stop()
  stopGestures()
  camera?.stop()
  leaveRoom()
  store.set({ screen: 'ended', endedReason: reason, cameraOn: false, torchOn: false, torchSupported: false })
  conn?.close()
  if (playLastSentence && player?.playing) {
    setTimeout(closePlayback, Math.min(12_000, Math.max(0, player.next - ctx.currentTime) * 1000 + 100))
  } else closePlayback()
}

// ---- Natural hand pointing / air-circling & direct touch/mouse pointing on the return stream ---

function activeStageMedia() {
  const s = store.get()
  const now = Date.now()
  const hl = s.highlight && s.highlight.until > now ? s.highlight : null
  return activeMediaForHighlight(hl)
}

function stopGestures() {
  handTracker?.stop()
  gestureTracker.reset()
  handFeedback = null
  pointerStroke = null
  committedMark = null
}

async function commitGesture(event, allowFrozen) {
  if (!event || !camera?.on || !conn) return
  if (event.source === 'hand' && store.get().highlight) store.set({ highlight: null })
  committedMark = { ...event, at: performance.now(), duration: 1500 }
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
  if (event) void commitGesture(event, false)
}

async function start() {
  if ($('start').disabled) return
  $('start').disabled = true
  const consent = $('consent-rec').checked
  const micMode = $('opt-open-mic').checked ? 'open' : 'ptt'
  store.set({ micMode, error: '' })
  let token
  try {
    ctx = new AudioContext()
    await ctx.resume()
    player = new PcmPlayer(ctx)
    token = await getToken()
  } catch {
    $('start').disabled = false
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
    store.set({ error: 'Session could not be created.' })
    return
  }
  if (store.get().screen !== 'consent') return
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
      if (status !== 'open' && store.get().screen === 'call') {
        leaveRoom()
        player.flush()
        if (speakInBrowser) speechSynthesis.cancel()
      }
      if (status === 'gave_up' || (status === 'closed' && store.get().screen === 'call')) return finish('error')
      store.set({ conn: status })
      // The camera does not survive a dropped connection on the server side; tell it again on resume.
      if (status === 'open' && camera?.on) conn.sendJson({ type: 'camera', on: true })
    },
  })
  store.set({ screen: 'call' })
  // Room audio can start while permission is pending. Publish this one track when the guest grants it.
  microphoneTrack = startMic(ctx, onMicChunk).then(input => {
    if (store.get().screen !== 'call') {
      input.stop()
      return null
    }
    mic = input
    return input.track
  }).catch(() => {
    if (store.get().screen === 'call') store.set({ typing: true, toast: { text: strings(lang).micDenied, until: Date.now() + 5000 } })
    return null
  })
  conn.open()
}

async function toggleCamera() {
  if (!camera || cameraStarting) return
  if (camera.on) {
    if (clip.active) await clip.stop()
    stopGestures()
    camera.stop()
    room?.setVideo(null)
    store.set({ cameraOn: false, torchOn: false, torchSupported: false, highlight: null, localRecording: false })
    conn.sendJson({ type: 'camera', on: false })
    return
  }
  cameraStarting = true
  try {
    await camera.start()
    if (store.get().screen !== 'call') return camera.stop()
    store.set({ cameraOn: true, torchOn: false, torchSupported: camera.torchSupported })
    room?.setVideo(roomVideoTrack())
    conn.sendJson({ type: 'camera', on: true })
    void camera.sendFrame()
    if (!handTracker) handTracker = new HandTracker($('preview'), onHandLandmarks)
    gestureTracker.reset()
    void handTracker.start()
  } catch (err) {
    camera.stop()
    console.warn('camera failed', err)
    store.set({ toast: { text: '📷 ✕', until: Date.now() + 2500 } })
  } finally {
    cameraStarting = false
  }
}

async function toggleTorch() {
  if (!camera?.on) return
  const next = !store.get().torchOn
  if (await camera.setTorch(next)) store.set({ torchOn: next })
}

// ---- events -----------------------------------------------------------------------------------
$('start').addEventListener('click', () => void start())
$('camera-on').addEventListener('click', () => void toggleCamera())
$('btn-camera').addEventListener('click', () => void toggleCamera())
$('btn-torch').addEventListener('click', () => void toggleTorch())
$('btn-end').addEventListener('click', hangUp)
function endCall(reason) {
  if (store.get().screen === 'ended') return closePlayback()
  conn?.sendJson({ type: 'end' })
  finish(reason)
}
function hangUp() { endCall('guest_ended') }
window.addEventListener('pagehide', hangUp)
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

// Direct tap/click-to-point and drag-to-circle directly on the return video stream canvas.
const streamCanvas = $('return-stream')
streamCanvas.addEventListener('pointerdown', (e) => {
  if (!camera?.on || (e.pointerType === 'mouse' && e.button !== 0)) return
  const media = activeStageMedia()
  const pt = clientToNormalized(e.clientX, e.clientY, streamCanvas.getBoundingClientRect(), media.w, media.h)
  if (!pt) return
  e.preventDefault()
  try {
    streamCanvas.setPointerCapture(e.pointerId)
  } catch {
    /* ignore */
  }
  pointerStroke = { pointerId: e.pointerId, points: [pt], useFrozen: media.frozen }
})
streamCanvas.addEventListener('pointermove', (e) => {
  if (!pointerStroke || pointerStroke.pointerId !== e.pointerId) return
  const el = pointerStroke.useFrozen ? $('frozen') : $('preview')
  const mw = el?.videoWidth || el?.naturalWidth || 0
  const mh = el?.videoHeight || el?.naturalHeight || 0
  const pt = clientToNormalized(e.clientX, e.clientY, streamCanvas.getBoundingClientRect(), mw, mh)
  if (!pt) return
  const last = pointerStroke.points[pointerStroke.points.length - 1]
  if (!last || dist(pt, last) >= 0.008) {
    pointerStroke.points.push(pt)
    if (pointerStroke.points.length > 160) pointerStroke.points.shift()
  }
})
const endPointerStroke = (e) => {
  if (!pointerStroke || pointerStroke.pointerId !== e.pointerId) return
  const finished = pointerStroke
  pointerStroke = null
  if (e.type === 'pointercancel') return
  const event = classifyPointerStroke(finished.points)
  if (event) void commitGesture(event, finished.useFrozen)
}
streamCanvas.addEventListener('pointerup', endPointerStroke)
streamCanvas.addEventListener('pointercancel', endPointerStroke)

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
