import { useEffect, useRef, useState, type FormEvent } from 'react'
import { IconClose, IconMic, IconPerson, IconVideo } from '../app/icons'
import { openCallMicrophone, type CallMicrophone } from '../voice/turnCapture'
import { HttpError, request, type Text } from './api'
import { base64Blob, liveFrame, LiveSpeaker } from './realtime-media'
import { AssistantCallCamera } from './AssistantCallCamera'
import './realtime-call.css'

type Event = {seq:number} & (
  {type:'audio';data:string;rate:number} | {type:'text'|'reframe';text:string} |
  {type:'interrupted'|'turn_end'|'handoff'|'ended'|'unavailable'|'frame_clear'}
)
type Stage = 'ready' | 'connecting' | 'live' | 'failed' | 'handed' | 'ended'
type Device = 'off' | 'opening' | 'on' | 'failed'
interface Session {
  id?: string
  stopped: boolean
  io: AbortController
  output: LiveSpeaker
  mic?: CallMicrophone
  camera?: MediaStream
  micVersion: number
  cameraVersion: number
  cameraUpload?: AbortController
  frameTimer?: number
  speaking: boolean
  voiceQueue: Promise<void>
  queuedTurns: number
}

const endRequest = (url: string, sessionId: string) => fetch(url + '/end', {
  method:'POST', body:JSON.stringify({sessionId}), headers:{'content-type':'application/json'},
  keepalive:true, credentials:'omit', cache:'no-store', redirect:'error',
}).catch(() => {})

export function RealtimeGuestCall({ api, practiceApi, t, onClose, onHandoff }: {
  api: string; practiceApi?: string; t: Text; onClose(): void; onHandoff(): void
}) {
  const url = api + '/pilot/realtime'
  const dialog = useRef<HTMLDialogElement>(null)
  const preview = useRef<HTMLVideoElement>(null)
  const session = useRef<Session | undefined>(undefined)
  const mounted = useRef(true)
  const [stage, setStage] = useState<Stage>('ready')
  const [mic, setMic] = useState<Device>('off')
  const [camera, setCamera] = useState<Device>('off')
  const [speaking, setSpeaking] = useState(false)
  const [hearing, setHearing] = useState(false)
  const [target, setTarget] = useState('')
  const [reframe, setReframe] = useState('')
  const [caption, setCaption] = useState('')
  const [text, setText] = useState('')
  const [notice, setNotice] = useState('')
  const [askingTeam, setAskingTeam] = useState(false)
  const [fallback, setFallback] = useState(false)
  const [soundPaused, setSoundPaused] = useState(false)
  const [sentPicture, setSentPicture] = useState(false)
  const [stillOpen, setStillOpen] = useState(false)
  const [withCamera, setWithCamera] = useState(!!practiceApi)
  const [sendingText, setSendingText] = useState(false)
  const active = (s:Session) => !s.stopped && session.current === s
  const stopCamera = (s:Session) => {
    s.cameraVersion++
    window.clearTimeout(s.frameTimer)
    s.cameraUpload?.abort()
    s.camera?.getTracks().forEach(track => track.stop())
    s.camera = undefined
    if (preview.current) preview.current.srcObject = null
  }
  function stop(s: Session) {
    if (s.stopped) return
    s.stopped = true
    s.io.abort()
    s.micVersion++
    stopCamera(s)
    void s.mic?.stop(false)
    s.output.close()
    if (s.id) void endRequest(url,s.id)
    if (session.current === s) session.current = undefined
  }
  function finish(s:Session, terminal: Stage) {
    if (!active(s)) return
    stop(s)
    if (mounted.current) {
      setStage(terminal); setMic('off'); setCamera('off'); setSpeaking(false); setHearing(false)
      if (terminal === 'handed') onHandoff()
    }
  }
  useEffect(() => {
    const el = dialog.current
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    mounted.current = true
    el?.showModal()
    function leave() {
      const s = session.current
      if (s) finish(s,'ended')
    }
    function hidden() { if (document.hidden && session.current) leave() }
    window.addEventListener('pagehide',leave)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide',leave)
      document.removeEventListener('visibilitychange', hidden)
      if (session.current) stop(session.current)
      el?.close()
      if (opener?.isConnected) opener.focus({preventScroll:true})
    }
  }, [url])

  function command<T>(s:Session, op:string, body:object, signal = s.io.signal) {
    return request<T>(url + '/' + op, {
      method:'POST', headers:{'content-type':'application/json'}, signal:AbortSignal.any([signal,AbortSignal.timeout(op === 'poll' ? 10000 : 35000)]),
      body:JSON.stringify({sessionId:s.id, ...body}),
    })
  }
  function failedSend(s:Session, error:unknown, message:string) {
    if (!active(s)) return
    if (error instanceof HttpError && [401,403,404,409,410].includes(error.status)) finish(s,'ended')
    else setNotice(message)
  }
  async function openMic(s:Session) {
    const version = ++s.micVersion
    setMic('opening')
    try {
      const device = await openCallMicrophone(blob => {
        if (!active(s) || version !== s.micVersion) return
        s.speaking = false
        setHearing(false)
        if (!s.id) return
        if (s.queuedTurns >= 3) {
          setNotice(t('Die Verbindung holt auf. Bitte wiederhole deinen letzten Satz.', 'The connection is catching up. Please repeat your last sentence.'))
          return
        }
        s.queuedTurns++
        s.voiceQueue = s.voiceQueue.then(async () => {
          if (!active(s)) return
          const data = await base64Blob(blob)
          if (active(s)) await command(s,'send',{kind:'audio', data})
        }).catch(err => failedSend(s,err,t('Dein Satz konnte nicht verarbeitet werden. Bitte wiederhole ihn oder tippe ihn ein.', 'Your sentence could not be processed. Please repeat or type it.'))).finally(() => {s.queuedTurns--})
      }, () => {
        if (active(s) && version === s.micVersion) {
          s.micVersion++; void s.mic?.stop(false); s.mic = undefined
          setMic('failed'); setHearing(false); s.speaking = false
        }
      }, () => {
        if (!active(s) || !s.id || version !== s.micVersion) return
        s.speaking = true
        setHearing(true)
        s.output.interrupt()
        void command(s,'send',{kind:'interrupt'}).catch(() => {})
      })
      if (!active(s) || version !== s.micVersion) { await device.stop(false); return }
      s.mic = device
      setMic('on')
    } catch {
      if (active(s) && version === s.micVersion) { setMic('failed'); setFallback(true) }
    }
  }

  async function openCamera(s:Session) {
    if (!practiceApi) return
    const version = ++s.cameraVersion
    setCamera('opening')
    setSentPicture(false)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video:{facingMode:{ideal:'environment'},width:{ideal:960},height:{ideal:720},frameRate:{ideal:15,max:24}},audio:false,
      })
      if (!active(s) || version !== s.cameraVersion || !preview.current) { stream.getTracks().forEach(track => track.stop()); return }
      s.camera = stream
      const video = preview.current
      video.srcObject = stream
      await video.play()
      if (!active(s) || version !== s.cameraVersion) return
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (active(s) && version === s.cameraVersion) { stopCamera(s); setCamera('failed') }
      }, {once:true})
      setCamera('on')
      const canvas = document.createElement('canvas')
      const io = new AbortController()
      s.cameraUpload = io
      const current = () => active(s) && s.cameraVersion === version
      async function tick() {
        if (!current()) return
        const began = performance.now()
        try {
          if (s.id) {
            const frame = await liveFrame(video,canvas)
            if (frame && current()) {
              const data = await base64Blob(frame)
              if (current()) {
                await command(s,'send',{kind:'frame',data},io.signal)
                if (current()) setSentPicture(true)
              }
            }
          }
        } catch (err) {
          if (current() && !(err instanceof HttpError && err.status === 429)) failedSend(s, err, t('Ein Kamerabild konnte nicht übertragen werden.', 'A camera frame could not be delivered.'))
        } finally {
          if (current()) s.frameTimer = window.setTimeout(() => void tick(), Math.max(10,1000 - (performance.now() - began)))
        }
      }
      void tick()
    } catch {
      if (active(s) && version === s.cameraVersion) { stopCamera(s); setCamera('failed') }
    }
  }

  async function poll(s:Session) {
    let after = 0, phrase = '', failures = 0
    while (active(s)) {
      try {
        const result = await command<{events:Event[]}>(s,'poll',{after})
        if (!active(s)) return
        failures = 0
        for (const e of result.events) {
          if (!Number.isSafeInteger(e.seq) || e.seq <= after) continue
          after = e.seq
          if (e.type === 'audio' && !s.speaking) s.output.play(e.data,e.rate)
          if (e.type === 'text') { phrase = (phrase + e.text).slice(-1500); setCaption(phrase) }
          if (e.type === 'reframe') setReframe(e.text)
          if (e.type === 'frame_clear') setReframe('')
          if (e.type === 'turn_end') phrase = ''
          if (e.type === 'interrupted') { s.output.interrupt(); phrase = '' }
          if (e.type === 'handoff') { finish(s,'handed'); return }
          if (e.type === 'unavailable') { finish(s,'failed'); return }
          if (e.type === 'ended') { finish(s,'ended'); return }
        }
      } catch (err) {
        if (!active(s)) return
        if (err instanceof HttpError && [401,403,404,409,410].includes(err.status)) { finish(s,'ended'); return }
        if (++failures >= 3) { finish(s,'failed'); return }
        await new Promise(resolve => window.setTimeout(resolve,300 * failures))
      }
    }
  }
  function closeCall() {
    if (session.current) stop(session.current)
    onClose()
  }
  async function start() {
    if (session.current) return
    setStillOpen(false); setNotice(''); setReframe(''); setCaption(''); setTarget(''); setFallback(false); setAskingTeam(false); setSentPicture(false)
    let context:AudioContext
    try { context = new AudioContext() } catch { setStage('failed'); return }
    const resumed = context.resume()
    const s:Session = {
      stopped:false, io:new AbortController(), output:new LiveSpeaker(context,value => {if (mounted.current) setSpeaking(value)}),
      micVersion:0, cameraVersion:0, speaking:false, voiceQueue:Promise.resolve(), queuedTurns:0,
    }
    session.current = s
    const soundState = () => { if (active(s)) setSoundPaused(context.state !== 'running') }
    context.onstatechange = soundState
    soundState()
    setStage('connecting')
    void resumed.catch(() => { if (active(s)) setNotice(t('Der Browser hat die Tonausgabe pausiert.', 'Your browser paused audio playback.')) })
    try {
      const {sessionId,target:goal} = await request<{sessionId:string; target?:string}>((practiceApi ?? api) + '/pilot/realtime/start', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({consent:true,key:crypto.randomUUID(),mode:practiceApi?'camera':'audio'}),
        signal:AbortSignal.timeout(20000),
      })
      if (!active(s)) { void endRequest(url, sessionId); return }
      s.id = sessionId
      void openMic(s)
      if (practiceApi && withCamera) void openCamera(s)
      setTarget(goal ?? '')
      setStage('live')
      void poll(s)
    } catch {
      if (active(s)) finish(s,'failed')
    }
  }
  async function handoff() {
    const s = session.current
    if (!s?.id || askingTeam) return
    setAskingTeam(true)
    try { await command(s,'send',{kind:'handoff'}); if (active(s)) finish(s,'handed') }
    catch (err) { failedSend(s,err,t('Die Übergabe konnte nicht bestätigt werden.', 'The handover could not be confirmed.')); setAskingTeam(false) }
  }
  async function sendText(e:FormEvent) {
    e.preventDefault()
    const s = session.current, value=text.trim()
    if (!s?.id || !value || sendingText) return
    setSendingText(true)
    s.output.interrupt()
    try { await command(s,'send',{kind:'text',text:value}); if (active(s)) setText('') }
    catch (err) { failedSend(s,err,t('Dein Text konnte nicht gesendet werden.', 'Your message could not be sent.')) }
    finally { if (active(s)) setSendingText(false) }
  }
  function toggleMic() {
    const s=session.current
    if (!s) return
    if (mic==='on' || mic==='opening') {
      ++s.micVersion; void s.mic?.stop(false); s.mic=undefined; s.speaking=false; setHearing(false); setMic('off')
    } else void openMic(s)
  }
  function toggleCamera() {
    const s=session.current
    if (!s) return
    if (camera==='on' || camera==='opening') {stopCamera(s);setCamera('off');setSentPicture(false)}
    else void openCamera(s)
  }
  const running = stage === 'connecting' || stage === 'live'
  const label = stage==='connecting' ? t('Verbindung wird aufgebaut …','Connecting …') : stage==='failed'
    ? t('Der Live-Assistent ist gerade nicht erreichbar.', 'The live assistant is currently unavailable.') : stage==='handed'
    ? t('Dein Fall ist beim Serviceteam.', 'Your case is with the service team.') : stage==='ended'
    ? t('Anruf beendet', 'Call ended') : speaking ? t('Assistent spricht', 'Assistant speaking')
    : hearing ? t('Du sprichst', 'You’re speaking') : t('Verbunden', 'Connected')
  return <dialog ref={dialog} className="rt-call" aria-labelledby="rt-title" onCancel={closeCall}>
    <header><div><span className="rt-wordmark">arbio</span><h2 id="rt-title">{practiceApi ? t('Live-Assistent', 'Live assistant') : t('Sprachassistent', 'Voice assistant')}</h2></div>
      <button type="button" className="rt-close" onClick={closeCall} aria-label={t('Schließen', 'Close')}><IconClose size={20}/></button></header>
    {stage==='ready' && <div className="rt-consent">
      {practiceApi ? <>
        <p>{t('Zeig mir das Gerät und sag mir, was passiert. Ich schlage dir während des Gesprächs den nächsten Schritt für deinen Fall vor.', 'Show me the device and tell me what happens. I’ll guide you through the next step for your case while we talk.')}</p>
        <label><input type="checkbox" checked={withCamera} onChange={e=>setWithCamera(e.target.checked)}/>{t('Mit Kamera starten', 'Start with camera')}</label>
        <p className="rt-note">{t('Bei aktiver Kamera erhält die KI laufend Gerätebilder. Halte Personen, private Unterlagen und Zugangscodes aus dem Bild. Deine Sprache wird auf dem Arbio-Server transkribiert.', 'While the camera is on, the AI receives live device images. Keep people, personal documents and access codes out of view. Your speech is transcribed on the Arbio server.')}</p>
      </> : <>
        <p>{t('Erzähl dem Sprachassistenten, was passiert ist. Du kannst im Gespräch auch tippen oder um eine Person bitten.', 'Tell the voice assistant what happened. During the call you can also type or ask for a person.')}</p>
        <p className="rt-note">{t('Arbio transkribiert deine Sprache für das Gespräch.', 'Arbio transcribes your speech for this call.')}</p>
      </>}
      <button type="button" className="rt-main" onClick={()=>void start()}>{withCamera?<IconVideo size={20}/>:<IconMic size={20}/>}
        {withCamera?t('Videoanruf starten','Start video call'):t('Sprachanruf starten','Start voice call')}</button>
    </div>}
    {practiceApi && <div className={'rt-preview' + (camera==='on' || camera==='opening' ? ' visible' : '')} aria-hidden={camera!=='on'}>
      <video ref={preview} muted playsInline autoPlay aria-label={t('Live-Kamerabild', 'Live camera preview')}/>
      {camera==='on' && <span>{sentPicture ? t('Kamera live','Camera live') : t('Kamera startet …','Starting camera …')}</span>}
    </div>}
    {stage!=='ready' && <>
      <div className="rt-status" role="status"><i data-mode={speaking?'speaking':stage}/>{label}</div>
      {running && soundPaused && <button type="button" onClick={() => { void session.current?.output.resume().catch(() => {}) }}>{t('Gesprächston einschalten', 'Enable call audio')}</button>}
      {running && target && <div className="rt-target"><small>{t('Wir prüfen gerade', 'Checking now')}</small><p>{target}</p></div>}
      {running && camera==='on' && reframe && <p className="rt-reframe" role="status">{reframe}</p>}
      {running && caption && <p className="rt-caption" aria-label={t('Antwort des Assistenten', 'Assistant reply')}>{caption}</p>}
      {running && <div className="rt-controls">
        <button type="button" onClick={toggleMic} aria-pressed={mic==='on'} disabled={stage==='connecting'}><IconMic size={20}/>{mic==='on'?t('Stumm','Mute'):mic==='opening'?t('Öffnet …','Opening …'):t('Mikro an','Mic on')}</button>
        {practiceApi && <button type="button" onClick={toggleCamera} aria-pressed={camera==='on'} disabled={stage==='connecting' || stillOpen}><IconVideo size={20}/>{camera==='on'?t('Kamera aus','Camera off'):camera==='opening'?t('Öffnet …','Opening …'):t('Live-Kamera an','Live camera on')}</button>}
        <button type="button" className="rt-end" onClick={closeCall}>{t('Auflegen','Hang up')}</button>
      </div>}
      {running && (notice || camera==='failed' || mic==='failed') && <p className="rt-notice" role="alert">{notice || (mic==='failed'
        ? t('Mikrofon nicht verfügbar. Du kannst deine Frage auch tippen.', 'Microphone unavailable. You can also type your question.')
        : t('Kamera nicht verfügbar. Du kannst im Gespräch bleiben.', 'Camera unavailable. You can stay on the call.'))}</p>}
      {practiceApi && stage==='live' && stillOpen && session.current?.id && <AssistantCallCamera url={url} callId={session.current.id} t={t}
        onClose={()=>setStillOpen(false)} onShared={() => {setStillOpen(false); setNotice('')}}/>}
      {stage==='live' && <div className="rt-secondary">
        {practiceApi && !stillOpen && (camera==='off' || camera==='failed') && <button type="button" onClick={()=>setStillOpen(true)}>{t('Einzelbild zeigen','Share one picture')}</button>}
        <button type="button" onClick={()=>setFallback(value=>!value)} aria-expanded={fallback}>{t('Frage tippen', 'Type a question')}</button>
        <button type="button" onClick={()=>void handoff()} disabled={askingTeam}><IconPerson size={16}/>{t('Person hinzuholen','Ask for a person')}</button></div>}
      {stage==='live' && fallback && <form className="rt-input" onSubmit={sendText}><input aria-label={t('Frage an den Assistenten', 'Question for the assistant')} value={text} maxLength={1200} onChange={e=>setText(e.target.value)}/><button disabled={sendingText || !text.trim()}>{t('Senden','Send')}</button></form>}
      {!running && <button type="button" className="rt-main" onClick={closeCall}>{t('Zurück zum Chat', 'Back to chat')}</button>}
    </>}
  </dialog>
}
