// Presentational layer: maps store state onto the static DOM in index.html. No logic, no network.
import { strings } from './i18n.js'

const $ = (id) => document.getElementById(id)

function show(el, on) {
  el.hidden = !on
}

/** Places the highlight box over the displayed picture (object-fit: contain). */
function placeBox(box, mediaEl, stage) {
  const vw = mediaEl.videoWidth || mediaEl.naturalWidth || 1
  const vh = mediaEl.videoHeight || mediaEl.naturalHeight || 1
  const sw = stage.clientWidth
  const sh = stage.clientHeight
  const scale = Math.min(sw / vw, sh / vh)
  const dw = vw * scale
  const dh = vh * scale
  const ox = (sw - dw) / 2
  const oy = (sh - dh) / 2
  const el = $('box')
  el.style.left = `${ox + box.x * dw}px`
  el.style.top = `${oy + box.y * dh}px`
  el.style.width = `${box.w * dw}px`
  el.style.height = `${box.h * dh}px`
}

export function render(s) {
  const t = strings(s.lang)
  show($('consent'), s.screen === 'consent')
  show($('call'), s.screen === 'call')
  show($('ended'), s.screen === 'ended')
  if (s.screen === 'ended') {
    $('ended-text').textContent = t.ended[s.endedReason] ?? t.ended.error
    return
  }
  if (s.screen !== 'call') {
    $('consent-error').textContent = s.error
    show($('consent-error'), !!s.error)
    return
  }

  const srv = s.server
  const phase = srv?.phase ?? 'connecting'
  $('phase').textContent = t.phase[phase] ?? phase
  const left = srv?.secondsLeft ?? 0
  $('timer').textContent = srv ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : ''
  const recording = !!srv?.recording || s.localRecording
  show($('rec'), recording)
  $('rec-label').textContent = s.recordingLabel ? `${t.recording}: ${s.recordingLabel}` : t.recording
  show($('colleague'), !!s.colleague)
  $('colleague').textContent = t.colleague
  show($('conn'), s.conn === 'reconnecting')
  $('conn').textContent = t.reconnecting

  // Stage: assistant orb while the camera is off, the guest's picture only while inspecting.
  const now = Date.now()
  const hl = s.highlight && s.highlight.until > now ? s.highlight : null
  $('stage').classList.toggle('inspecting', s.cameraOn)
  show($('ink'), s.cameraOn)
  show($('orb'), !s.cameraOn)
  $('orb').className = `orb ${phase}`
  show($('preview'), s.cameraOn && !(hl && hl.frozenUrl))
  const frozen = $('frozen')
  if (hl && hl.frozenUrl && s.cameraOn) {
    if (frozen.src !== hl.frozenUrl) frozen.src = hl.frozenUrl
    show(frozen, true)
  } else show(frozen, false)
  const boxEl = $('box')
  if (hl && s.cameraOn) {
    $('box-label').textContent = hl.label
    const media = hl.frozenUrl ? frozen : $('preview')
    placeBox(hl.box, media, $('stage'))
    show(boxEl, true)
  } else show(boxEl, false)
  const g = s.guide && s.guide.until > now ? s.guide : null
  show($('guide'), !!g && s.cameraOn)
  $('guide').textContent = g?.text ?? ''
  const toast = s.toast && s.toast.until > now ? s.toast : null
  show($('toast'), !!toast)
  $('toast').textContent = toast?.text ?? ''

  show($('camera-request'), !!srv?.cameraRequested && !s.cameraOn)
  show($('instruction'), !!s.instruction)
  $('instruction-text').textContent = s.instruction?.text ?? ''

  show($('choices'), !!s.choices)
  if (s.choices) {
    $('choices-prompt').textContent = s.choices.prompt
    const box = $('choices-buttons')
    const key = s.choices.choices.map((c) => c.id).join('|')
    if (box.dataset.key !== key) {
      box.dataset.key = key
      box.replaceChildren(
        ...s.choices.choices.map((c) => {
          const b = document.createElement('button')
          b.textContent = c.label
          b.dataset.choice = c.id
          return b
        }),
      )
    }
  }

  $('cap-assistant').textContent = s.capAssistant
  $('cap-guest').textContent = s.capGuest
  $('cap-guest').className = `cap guest${s.capGuestFinal ? '' : ' partial'}`

  const steps = srv?.steps ?? []
  $('steps').replaceChildren(
    ...steps.map((st) => {
      const li = document.createElement('li')
      li.textContent = st.label
      li.className = st.state
      return li
    }),
  )
  const ev = srv?.evidence ?? []
  $('evidence').replaceChildren(
    ...ev.map((e) => {
      const li = document.createElement('li')
      li.textContent = e.description
      li.className = e.done ? 'done' : ''
      return li
    }),
  )

  $('btn-camera-label').textContent = s.cameraOn ? t.camOffShort : t.camOnShort
  $('btn-camera').classList.toggle('on', s.cameraOn)
  const talk = $('btn-talk')
  if (s.micMode === 'ptt') {
    $('btn-talk-label').textContent = s.talking ? t.talking : t.holdToTalk
    talk.classList.toggle('active', s.talking)
    talk.classList.remove('muted')
  } else {
    $('btn-talk-label').textContent = s.micOpen ? t.micOn : t.micOff
    talk.classList.toggle('active', s.micOpen)
    talk.classList.toggle('muted', !s.micOpen)
  }
  show($('type-form'), s.typing)
}
