// Dev page for a colleague from the team: see the running live inspections, join one as staff, see and talk
// to the guest. While a colleague is in the room the assistant only listens. All text is set with textContent.
const params = new URLSearchParams(location.search)
const en = params.get('lang') === 'en'
const T = en
  ? {
      title: 'Live inspections', list: 'Running calls', empty: 'No inspection is running.', join: 'Join', leave: 'Leave', pass: 'Passcode',
      speaking: 'Assistant leads the call', listening: 'Assistant only listens', recording: 'Recording', noVideo: 'No camera picture from the guest yet.',
      fakeHint: 'Test room: you are counted as a colleague, no video. The assistant now only listens.',
      liveHint: 'You are in the call. The guest hears and sees you. The assistant only listens until you leave.',
      mic: 'Camera or microphone not available.', failed: 'Joining failed.', fake: 'test room', vonage: 'Vonage Video', none: 'no media room',
    }
  : {
      title: 'Live-Begehungen', list: 'Laufende Gespräche', empty: 'Gerade läuft keine Begehung.', join: 'Beitreten', leave: 'Verlassen', pass: 'Zugangscode',
      speaking: 'Assistent führt das Gespräch', listening: 'Assistent hört nur zu', recording: 'Aufnahme läuft', noVideo: 'Noch kein Kamerabild vom Gast.',
      fakeHint: 'Testraum: Du zählst als Kollege, ohne Bild. Der Assistent hört jetzt nur zu.',
      liveHint: 'Du bist im Gespräch. Der Gast hört und sieht dich. Der Assistent hört nur zu, bis du gehst.',
      mic: 'Kamera oder Mikrofon nicht verfügbar.', failed: 'Beitreten hat nicht geklappt.', fake: 'Testraum', vonage: 'Vonage Video', none: 'kein Videoraum',
    }

const $ = (id) => document.getElementById(id)
const state = { rooms: [], mode: 'none', joined: null, handle: null, media: null }

for (const [id, key] of [['title', 'title'], ['list-title', 'list'], ['empty', 'empty'], ['leave', 'leave'], ['pass-label', 'pass'], ['no-video', 'noVideo'], ['call-rec', 'recording']]) $(id).textContent = T[key]
document.title = T.title

async function api(path, method = 'GET') {
  const res = await fetch(path, { method, headers: { 'x-dev-passcode': sessionStorage.getItem('dev-pass') ?? '' } })
  if (res.status === 401 || res.status === 403) {
    $('pass').hidden = false
    throw new Error('passcode')
  }
  if (!res.ok) throw new Error(String(res.status))
  return res.json()
}

function render() {
  $('mode').textContent = T[state.mode] ?? state.mode
  const list = $('rooms')
  list.replaceChildren(
    ...state.rooms.map((r) => {
      const li = document.createElement('li')
      const name = Object.assign(document.createElement('span'), { className: 'case', textContent: r.caseRef })
      const since = Object.assign(document.createElement('span'), { className: 'muted grow', textContent: new Date(r.since).toLocaleTimeString(en ? 'en-GB' : 'de-DE', { hour: '2-digit', minute: '2-digit' }) })
      const pill = Object.assign(document.createElement('span'), { className: `pill ${r.colleague ? 'warn' : 'ok'}`, textContent: r.colleague ? T.listening : T.speaking })
      const rec = Object.assign(document.createElement('span'), { className: 'pill rec', textContent: T.recording, hidden: !r.recording })
      const btn = Object.assign(document.createElement('button'), { textContent: T.join, disabled: !!state.joined })
      btn.addEventListener('click', () => void join(r))
      li.append(name, since, rec, pill, btn)
      return li
    }),
  )
  $('empty').hidden = state.rooms.length > 0
  const current = state.rooms.find((r) => r.roomId === state.joined?.roomId)
  $('call').hidden = !state.joined
  if (state.joined) {
    $('call-title').textContent = state.joined.caseRef
    $('call-state').textContent = current?.colleague ? T.listening : T.speaking
    $('call-state').className = `pill ${current?.colleague ? 'warn' : 'ok'}`
    $('call-rec').hidden = !current?.recording
  }
}

async function refresh() {
  try {
    const data = await api('/dev/staff/rooms')
    state.rooms = data.rooms
    state.mode = data.mode
    $('pass').hidden = true
    if (state.joined && !state.rooms.some((r) => r.roomId === state.joined.roomId)) await leave(false)
  } catch {
    // passcode form is shown, or the server is restarting
  }
  render()
}

async function join(room) {
  try {
    const creds = await api(`/dev/staff/token?roomId=${encodeURIComponent(room.roomId)}`, 'POST')
    state.joined = room
    if (creds.fake) {
      $('hint').textContent = T.fakeHint
      return render()
    }
    try {
      state.media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: { width: { ideal: 1280 }, height: { ideal: 720 } } })
    } catch {
      $('hint').textContent = T.mic
    }
    $('own').srcObject = state.media
    const { createVonageJoiner } = await import('/live/vendor/vonage-joiner.js')
    const joiner = createVonageJoiner({
      container: $('subs'),
      subscribe: { guest: 'video', assistant: 'audio', staff: 'video' },
      onVideo: (role, el) => {
        if (role !== 'guest') return
        $('guest-video').replaceChildren(...(el ? [el] : [$('no-video')]))
      },
    })
    state.handle = await joiner.join(creds, {
      micTrack: state.media?.getAudioTracks()[0] ?? null,
      micEnabled: true,
      videoTrack: state.media?.getVideoTracks()[0] ?? null,
      onError: () => void leave(true),
    })
    $('hint').textContent = T.liveHint
  } catch (err) {
    console.warn('[staff] join failed', err?.message ?? err)
    if (String(err?.message) !== 'passcode') $('hint').textContent = T.failed
  }
  render()
}

async function leave(tellServer = true) {
  const r = state.joined
  state.handle?.leave()
  state.handle = null
  state.media?.getTracks().forEach((t) => t.stop())
  state.media = null
  $('own').srcObject = null
  $('guest-video').replaceChildren($('no-video'))
  state.joined = null
  $('hint').textContent = ''
  if (tellServer && r) await api(`/dev/staff/leave?roomId=${encodeURIComponent(r.roomId)}`, 'POST').catch(() => {})
  render()
}

$('leave').addEventListener('click', () => void leave(true))
$('pass').addEventListener('submit', (e) => {
  e.preventDefault()
  sessionStorage.setItem('dev-pass', $('pass-input').value)
  $('pass-input').value = ''
  void refresh()
})
window.addEventListener('pagehide', () => state.handle?.leave())

void refresh()
setInterval(() => void refresh(), 2000)
