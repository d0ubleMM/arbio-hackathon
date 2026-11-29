import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useParams } from 'react-router'
import { whatsAppCallMedia, type CallCrop } from './whatsAppCallMedia'

type Room = {
  ref: string
  language: string
  mode: 'voice' | 'video'
  link: string
  requested: boolean
  phase: string
}
const headers = { 'x-requested-with': 'backoffice', 'content-type': 'application/json' }
export default function WhatsAppAgentDesk() {
  const { caseId = '' } = useParams(),
    base = '/api/staff/cases/' + encodeURIComponent(caseId) + '/phone/agent'
  const [rooms, setRooms] = useState<Room[]>([]),
    [selected, select] = useState(''),
    [link, setLink] = useState('')
  const [waiting, setWaiting] = useState<string[]>([]),
    [message, show] = useState(''),
    [ready, setReady] = useState(false),
    [consent, allow] = useState(false)
  const [captured, setCaptured] = useState(false),
    [running, run] = useState(false),
    [picking, setPicking] = useState(false),
    [crop, setCrop] = useState<CallCrop>()
  const video = useRef<HTMLVideoElement>(null),
    media = useRef<MediaStream | null>(null)
  const call = useRef<ReturnType<typeof whatsAppCallMedia> | null>(null),
    output = useRef<Window | null>(null)
  const nonce = useRef(''),
    last = useRef(0),
    drag = useRef<[number, number] | null>(null),
    alive = useRef(false)
  const selection = useRef(0)
  const room = rooms.find((r) => r.ref === selected)
  function resetCapture() {
    selection.current++
    setPicking(false)
    media.current?.getTracks().forEach((t) => t.stop())
    media.current = null
    if (video.current) video.current.srcObject = null
    allow(false)
    setCrop(undefined)
    setCaptured(false)
  }
  function relay(type: 'pcm' | 'flush' | 'handover', data?: Float32Array, rate?: number) {
    const target = output.current
    if (!target || target.closed || Date.now() - last.current > 4500) {
      if (type === 'pcm' && call.current) void call.current.finish()
      return
    }
    target.postMessage({ type, key: nonce.current, data, rate, language: room?.language }, location.origin)
  }
  useEffect(() => {
    alive.current = true
    const ctl = new AbortController()
    let fetching = false
    async function refresh() {
      if (fetching) return
      fetching = true
      try {
        const r = await fetch(base, { cache: 'no-store', signal: ctl.signal })
        if (!r.ok) {
          if (call.current) void call.current.finish()
          throw Error('Dieser WhatsApp-Fall ist nicht verfügbar.')
        }
        const data = await r.json()
        if (!ctl.signal.aborted) {
          setRooms(data.rooms)
          setWaiting(data.waiting ?? [])
        }
      } catch (e) {
        if (!ctl.signal.aborted) show(e instanceof Error ? e.message : 'Verbindung unterbrochen.')
      } finally {
        fetching = false
      }
    }
    function receive(e: MessageEvent) {
      if (
        e.origin !== location.origin ||
        !output.current ||
        e.source !== output.current ||
        e.data?.key !== nonce.current
      )
        return
      if (e.data.type === 'ready') {
        last.current = Date.now()
        setReady(true)
      }
      if (e.data.type === 'closed') {
        last.current = 0
        setReady(false)
        if (call.current) void call.current.finish()
      }
    }
    const leave = () => {
      selection.current++
      call.current?.leave()
      media.current?.getTracks().forEach((t) => t.stop())
    }
    void refresh()
    const refreshTimer = setInterval(() => void refresh(), 3000)
    const heart = setInterval(() => {
      if (output.current && !output.current.closed)
        output.current.postMessage({ type: 'ping', key: nonce.current }, location.origin)
      if (last.current && (output.current?.closed || Date.now() - last.current > 4500)) {
        setReady(false)
        last.current = 0
        if (call.current) void call.current.finish()
      }
    }, 900)
    window.addEventListener('message', receive)
    window.addEventListener('pagehide', leave)
    return () => {
      alive.current = false
      ctl.abort()
      clearInterval(refreshTimer)
      clearInterval(heart)
      window.removeEventListener('message', receive)
      window.removeEventListener('pagehide', leave)
      leave()
      output.current?.close()
      setReady(false)
      resetCapture()
      setRooms([])
      select('')
    }
  }, [base])
  async function register() {
    const r = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ link }) })
    if (!r.ok) {
      show('Für diesen Fall ist ein neuer offizieller WhatsApp-Anruflink erforderlich.')
      return
    }
    const data = await r.json()
    setRooms(data.rooms)
    select(data.rooms.find((x: Room) => x.link === link.trim().replace(/\/$/, ''))?.ref ?? '')
    setLink('')
    show('Der Gast erhält den Link auf seine Anrufanfrage in WhatsApp.')
  }
  async function capture() {
    if (captured || picking || running || !room) return
    const target = ++selection.current
    setPicking(true)
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser' },
        audio: true,
        surfaceSwitching: 'exclude',
        monitorTypeSurfaces: 'exclude',
        selfBrowserSurface: 'exclude',
      } as DisplayMediaStreamOptions)
      if (!alive.current || selection.current !== target) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const track = stream.getVideoTracks()[0]
      if (track?.getSettings().displaySurface !== 'browser' || !stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => t.stop())
        throw Error('Wähle den WhatsApp-Anruftab mit eingeschlossenem Tab-Ton.')
      }
      media.current = stream
      video.current!.srcObject = new MediaStream([track])
      await video.current!.play()
      if (!alive.current || selection.current !== target) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const changed = () => {
        if (call.current) void call.current.finish()
        else resetCapture()
      }
      for (const t of stream.getTracks()) t.addEventListener('ended', changed, { once: true })
      track.addEventListener('capturehandlechange', changed, { once: true })
      track.addEventListener('mute', changed, { once: true })
      setCaptured(true)
    } catch (e) {
      if (alive.current && selection.current === target) {
        resetCapture()
        show(e instanceof Error ? e.message : 'Freigabe beendet.')
      }
    } finally {
      if (selection.current === target) setPicking(false)
    }
  }
  function position(e: ReactPointerEvent<HTMLVideoElement>): [number, number] {
    const b = e.currentTarget.getBoundingClientRect(),
      clamp = (n: number) => Math.max(0, Math.min(1, n))
    return [clamp((e.clientX - b.left) / b.width), clamp((e.clientY - b.top) / b.height)]
  }
  async function start() {
    if (
      !room?.requested ||
      (room.mode === 'video' && !crop) ||
      !video.current ||
      !media.current ||
      !ready ||
      !consent ||
      call.current
    )
      return
    const session = whatsAppCallMedia({
      base: base + '/' + room.ref,
      stream: media.current,
      video: video.current,
      crop: room.mode === 'video' ? crop : undefined,
      attempt: crypto.randomUUID(),
      output: relay,
      status: show,
      stopped: () => {
        call.current = null
        run(false)
        resetCapture()
      },
    })
    call.current = session
    run(true)
    try {
      await session.start()
    } catch (e) {
      show(e instanceof Error ? e.message : 'Der Anruf konnte nicht starten.')
    }
  }
  return (
    <main className="staff-center" style={{ maxWidth: 680, margin: '2rem auto', padding: '0 1rem' }}>
      <p>
        <a href={'/staff/case/' + encodeURIComponent(caseId)}>Zurück zum Fall</a>
      </p>
      <h1>WhatsApp-Anruf mit KI</h1>
      <p>Der Gast erhält den Link zur KI-Kamera direkt im WhatsApp-Chat.</p>
      {waiting.includes('voice') && <p role="status">Der Gast wartet in WhatsApp auf den Link für den Sprachanruf.</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void register().catch(() => show('Verbindung unterbrochen.'))
        }}
      >
        <label>
          Privater WhatsApp-Sprachanruflink für diesen Fall{' '}
          <input
            type="url"
            autoComplete="off"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://call.whatsapp.com/voice/…"
            pattern="https://call\.whatsapp\.com/voice/[A-Za-z0-9_\-]+/?"
            required
            disabled={picking || captured || running}
          />
        </label>
        <button disabled={picking || captured || running || !link.trim()}>Link zuordnen</button>
      </form>
      {rooms.length > 0 && (
        <p>
          <label>
            Anruf{' '}
            <select
              value={selected}
              disabled={picking || captured || running}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">Anruf auswählen</option>
              {rooms.map((r) => (
                <option key={r.ref} value={r.ref}>
                  {r.mode === 'voice' ? 'Sprache' : 'Kamera'} ·{' '}
                  {r.requested ? 'Vom Gast angefragt' : 'Für den Gast bereit'}
                </option>
              ))}
            </select>
          </label>
        </p>
      )}
      {room && (
        <section>
          <h2>Anruf am Mac verbinden</h2>
          <p>
            <a href={room.link} target="_blank" rel="noopener noreferrer">
              WhatsApp-Anruf öffnen
            </a>
          </p>
          <p>
            Öffne den Tontab und schalte dort den Ton ein. Teile diesen Tab im WhatsApp-Anruf mit Tab-Ton. Lass
            das Mac-Mikrofon im WhatsApp-Tab stumm. Beende die Verbindung hier sofort, wenn der Gast geht oder
            eine weitere Person in den WhatsApp-Tab kommt.
          </p>
          <button
            onClick={() => {
              if (output.current && !output.current.closed) {
                output.current.focus()
                return
              }
              nonce.current = crypto.randomUUID()
              output.current = window.open('/whatsapp-call-audio#' + nonce.current, '_blank')
            }}
          >
            Tontab öffnen
          </button>
          <p>
            Wähle hier den WhatsApp-Anruftab mit dem Gast und aktiviere „Tab-Audio teilen“.{' '}
            {room.mode === 'video' && 'Ziehe im Vorschaubild ein Rechteck um die Kamera des Gasts.'}
          </p>
          <button disabled={picking || captured || running} onClick={() => void capture()}>
            WhatsApp-Tab auswählen
          </button>
        </section>
      )}
      <div
        style={{ position: 'relative', width: '100%', lineHeight: 0 }}
        hidden={!captured || room?.mode !== 'video'}
      >
        <video
          ref={video}
          autoPlay
          playsInline
          muted
          style={{ width: '100%', touchAction: 'none' }}
          onPointerDown={(e) => {
            if (running) return
            drag.current = position(e)
            setCrop(undefined)
            allow(false)
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerUp={(e) => {
            if (!drag.current || running) return
            const [x, y] = position(e),
              [a, b] = drag.current
            drag.current = null
            if (Math.abs(a - x) > 0.04 && Math.abs(b - y) > 0.04)
              setCrop({ x: Math.min(a, x), y: Math.min(b, y), width: Math.abs(a - x), height: Math.abs(b - y) })
          }}
        />
        {crop && (
          <span
            style={{
              pointerEvents: 'none',
              position: 'absolute',
              border: '2px solid #44dc87',
              left: crop.x * 100 + '%',
              top: crop.y * 100 + '%',
              width: crop.width * 100 + '%',
              height: crop.height * 100 + '%',
            }}
          />
        )}
      </div>
      {captured && (
        <>
          <p>
            <label>
              <input
                type="checkbox"
                checked={consent}
                disabled={running}
                onChange={(e) => allow(e.target.checked)}
              />{' '}
              Nur der zugehörige Gast ist im WhatsApp-Anruf und hat Gemini für{' '}
              {room?.mode === 'video' ? 'Ton und Kamerabild' : 'Ton'} freigegeben.
            </label>
          </p>
          <button
            disabled={!room?.requested || !consent || !ready || running || (room.mode === 'video' && !crop)}
            onClick={() => void start()}
          >
            KI annehmen lassen
          </button>
          {running && (
            <button onClick={() => void call.current?.handover().catch(() => {})}>Mitarbeiter dazuholen</button>
          )}
          <button
            onClick={() => {
              if (call.current) void call.current.finish()
              else resetCapture()
            }}
          >
            Verbindung beenden
          </button>
        </>
      )}
      <p role="status">{message}</p>
    </main>
  )
}
