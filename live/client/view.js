// Presentational layer: maps store state onto the call shell DOM.
// All stream markings, steps, zoom loupes, pins, and captions are painted onto #return-stream by compositor.js.
import { strings } from './i18n.js'

const $ = (id) => document.getElementById(id)

function show(el, on) {
  if (el) el.hidden = !on
}

export function render(s) {
  const t = strings(s.lang)
  show($('unavailable'), s.screen === 'unavailable')
  if (s.screen === 'unavailable') {
    $('entry-message').textContent = t[s.entryMessage]
    show($('unavailable-back'), !!s.returnPath)
  }
  show($('consent'), s.screen === 'consent')
  show($('call'), s.screen === 'call')
  show($('ended'), s.screen === 'ended')

  if (s.screen === 'ended') {
    $('ended-title').textContent = s.teamStatus ? t.teamTitle : t.endedTitle
    $('ended-text').textContent = s.teamStatus ? t[s.teamStatus] : t.ended[s.endedReason] ?? t.ended.error
    show($('retry-team'), s.teamStatus === 'teamRetry')
    show($('back-to-case'), !!s.returnPath && (!s.teamStatus || s.teamStatus === 'teamUnavailable'))
    return
  }
  if (s.screen !== 'call') {
    $('consent-error').textContent = s.error
    show($('consent-error'), !!s.error)
    return
  }

  const srv = s.server
  show($('btn-team'), !!s.teamAudio && !s.colleague)
  $('btn-team').disabled = s.conn !== 'open'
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

  const now = Date.now()
  const hl = s.highlight && s.highlight.until > now ? s.highlight : null
  $('stage').classList.toggle('inspecting', s.cameraOn)

  // Corner PiP shows live raw camera input; frozen image feeds the return-stream compositor when locked.
  show($('pip'), s.cameraOn)
  const frozen = $('frozen')
  if (hl && hl.frozenUrl && s.cameraOn) {
    if (frozen.src !== hl.frozenUrl) frozen.src = hl.frozenUrl
    frozen.dataset.active = '1'
  } else if (frozen) {
    delete frozen.dataset.active
    if (frozen.hasAttribute('src')) frozen.removeAttribute('src')
  }

  show($('camera-request'), !!srv?.cameraRequested && !s.cameraOn)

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
          b.type = 'button'
          b.textContent = c.label
          b.dataset.choice = c.id
          return b
        }),
      )
    }
  }

  show($('btn-torch'), s.cameraOn && s.torchSupported)
  $('btn-torch')?.classList.toggle('on', s.torchOn)

  $('btn-camera').disabled = !s.mediaAuthorized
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

  $('btn-type').classList.toggle('on', s.typing)
  show($('type-form'), s.typing)
}
