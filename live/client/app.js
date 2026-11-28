// Wires store, view, connection and device media. Session logic lives on the server.
import { createStore, initialState } from './store.js'
import { render } from './view.js'
import { applyStatic, pickLang, strings } from './i18n.js'
import { Connection } from './connection.js'
import { Camera, ClipRecorder, PcmPlayer, startMic } from './media.js'
import { roomJoiner } from './room.js'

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
  camera?.stop()
  setTimeout(() => leaveRoom(), 3000) // let the goodbye play out in the room
  setTimeout(() => player?.flush(), 3000) // let the goodbye play out
  store.set({ screen: 'ended', endedReason: reason, cameraOn: false })
  setTimeout(() => conn?.close(), 3500)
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
