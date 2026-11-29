import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Feedback } from './Common'
import { post, request, useAction, type Text } from './api'

type Session = { sessionId: string; mode: 'tap' | 'visual' }
type Result = 'present' | 'absent' | 'unsure'
type Props = { routerPhoto?: boolean; api: string; practiceApi: string; t: Text; refresh: () => void }
const choiceRow: CSSProperties = { display:'flex', alignItems:'flex-start', gap:'0.6rem', marginTop:8 }
const choiceControl: CSSProperties = { width:'1rem', height:'1rem', flexShrink:0, margin:'0.25rem 0 0', accentColor:'var(--green)' }

export function GuidedInspection(props: Props) { return <CameraCheck key={props.api} {...props} /> }

function CameraCheck({ api, practiceApi, t, refresh, routerPhoto }: Props) {
  const [session,setSession] = useState<Session>()
  const [stream,setStream] = useState<MediaStream>()
  const [opening,setOpening] = useState(false)
  const [ready,setReady] = useState(false)
  const [cameraError,setCameraError] = useState(false)
  const [shot,setShot] = useState<{blob: Blob; url: string; mediaId?: string}>()
  const [answer,setAnswer] = useState<Result>()
  const [askTeam,setAskTeam] = useState(false)
  const [saved,setSaved] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const source = useRef<MediaStream | undefined>(undefined)
  const preview = useRef<string | undefined>(undefined)
  const mounted = useRef(true)
  const generation = useRef(0)
  const action = useAction()
  function release() {
    generation.current++
    source.current?.getTracks().forEach(track => track.stop())
    source.current = undefined
    if (video.current) video.current.srcObject = null
    if (mounted.current) { setStream(undefined); setOpening(false); setReady(false) }
  }
  function discardShot() {
    if (preview.current) URL.revokeObjectURL(preview.current)
    preview.current = undefined
    if (mounted.current) setShot(undefined)
  }
  useEffect(() => {
    mounted.current = true
    const hidden = () => { if (document.hidden) release() }
    document.addEventListener('visibilitychange',hidden)
    return () => {
      mounted.current = false
      document.removeEventListener('visibilitychange',hidden)
      release()
      discardShot()
    }
  },[])
  useEffect(() => {
    if (video.current && stream) video.current.srcObject = stream
  },[stream])

  async function enableCamera() {
    release()
    const id = generation.current
    setOpening(true); setCameraError(false)
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:960}},audio:false,
      })
      if (!mounted.current || generation.current !== id) { media.getTracks().forEach(track => track.stop()); return }
      source.current = media
      media.getVideoTracks()[0]?.addEventListener('ended',() => {
        if (source.current === media) { release(); setCameraError(true) }
      },{once:true})
      setStream(media)
    } catch { if (mounted.current && generation.current === id) setCameraError(true) }
    finally { if (mounted.current && generation.current === id) setOpening(false) }
  }
  async function start() {
    const result = await post<Session>(practiceApi + '/pilot/inspection/start',{})
    if (!mounted.current) return
    setSession(result); setAnswer(undefined); setAskTeam(false); setSaved(false)
    void enableCamera()
  }
  function capture() {
    const frame = video.current
    if (!frame?.videoWidth || !frame.videoHeight || frame.readyState < 2) return
    const canvas = document.createElement('canvas')
    const scale = Math.min(1,1280/Math.max(frame.videoWidth,frame.videoHeight))
    canvas.width = Math.max(1,Math.round(frame.videoWidth*scale))
    canvas.height = Math.max(1,Math.round(frame.videoHeight*scale))
    const pen = canvas.getContext('2d')
    if (!pen) return
    pen.drawImage(frame,0,0,canvas.width,canvas.height)
    const id = generation.current
    canvas.toBlob(blob => {
      if (!mounted.current || generation.current !== id || !blob) return
      release(); discardShot()
      const url = URL.createObjectURL(blob)
      preview.current = url
      setShot({blob,url})
    },'image/jpeg',0.85)
  }
  async function finish(cancel = false) {
    if (!session || (!cancel && !answer)) return
    release()
    let id = cancel ? undefined : shot?.mediaId
    if (!cancel && shot && !id) {
      const receipt = await request<{mediaId: string}>(api + '/pilot/media',{method:'POST',headers:{'content-type':'image/jpeg',...(routerPhoto ? {'x-arbio-read-router':'1'} : {})},body:shot.blob})
      id = receipt.mediaId
      if (mounted.current) setShot({...shot,mediaId:id})
    }
    await post(api + '/pilot/inspection/finish',{sessionId:session.sessionId,observation:cancel ? 'cancel' : answer,stillIds:id ? [id] : [],askTeam:!cancel && askTeam})
    if (mounted.current) { discardShot(); setSession(undefined); setSaved(!cancel); refresh() }
  }
  const tap = session?.mode === 'tap'
  const answers: [Result,string][] = [
    ['present', tap ? t('Nach zehn Sekunden tropft der geschlossene Hahn weiter.','After ten seconds, the closed tap still drips.') : t('Das Problem ist gerade sichtbar.','I can see the issue right now.')],
    ['absent', tap ? t('Nach dem Schließen habe ich zehn Sekunden lang keinen Tropfen gesehen.','After closing the tap, I saw no drops for ten seconds.') : t('Das Problem ist gerade nicht sichtbar.','I cannot see the issue right now.')],
    ['unsure',t('Ich kann es nicht beurteilen.','I can’t tell.')],
  ]
  return <section className="pl-panel">
    <h2>{t('Mit der Kamera prüfen','Check with your camera')}</h2>
    {!session ? <>
      {saved && <p role="status" className="pl-success">{t('Deine Beobachtung wurde im Fall gespeichert.','Your observation was saved to the case.')}</p>}
      <p>{t('Die Vorschau bleibt auf deinem Gerät. Du entscheidest, ob du dem Team ein Standbild mitsendest.','The preview stays on your device. You choose whether to share a still with the team.')}</p>
      <button className="pl-button" disabled={action.busy} onClick={() => void action.run(start)}>{t('Kameraprüfung starten','Start camera check')}</button>
    </> : <>
      <p>{routerPhoto ? t('Zeige die Leuchten vorne am Router. Wenn du ein Standbild mitsendest, wertet der Assistent die sichtbaren Anzeigen aus.', 'Show the lights on the front of the router. If you send a still, the assistant will interpret the visible lights.') : tap ? t('Schließe den Hahn ohne Kraft. Beobachte den Auslauf zehn Sekunden lang.','Gently close the tap. Watch the spout for ten seconds.')
        : t('Schau dir die betroffene Stelle an. Für ein Standbild halte die Kamera kurz ruhig.','Look at the affected area. Hold the camera steady if you want to capture a still.')}</p>
      {shot ? <img src={shot.url} alt={t('Dein ausgewähltes Standbild','Your selected still')} style={{display:'block',maxWidth:'100%',maxHeight:320,borderRadius:8}} />
        : stream && <video ref={video} autoPlay muted playsInline onLoadedData={() => setReady(true)} style={{display:'block',width:'100%',maxHeight:320,borderRadius:8}} />}
      {cameraError && <p role="status">{t('Die Kamera ist nicht verfügbar. Du kannst deine Beobachtung ohne Bild speichern.','Camera unavailable. You can still save your observation without a photo.')}</p>}
      <div className="pl-actions" style={{marginTop:8}}>
        {shot ? <button className="pl-button" disabled={action.busy} onClick={() => {discardShot();void enableCamera()}}>{t('Neu aufnehmen','Retake')}</button>
          : stream ? <button className="pl-button" disabled={!ready || action.busy} onClick={capture}>{t('Standbild aufnehmen','Capture still')}</button>
          : <button className="pl-button" disabled={opening || action.busy} onClick={() => void enableCamera()}>{opening ? t('Kamera öffnet …','Opening camera …') : t('Kamera einschalten','Turn camera on')}</button>}
        {shot && <button className="pl-button" disabled={action.busy} onClick={discardShot}>{t('Bild weglassen','Remove still')}</button>}
        {stream && <button className="pl-button" disabled={action.busy} onClick={release}>{t('Kamera aus','Turn camera off')}</button>}
      </div>
      <fieldset disabled={action.busy} style={{border:0,padding:0,margin:'1rem 0'}}>
        <legend><strong>{t('Was hast du beobachtet?','What did you observe?')}</strong></legend>
        {answers.map(([key,label]) => <label key={key} style={choiceRow}>
          <input type="radio" name={'inspection-'+session.sessionId} checked={answer===key} onChange={() => setAnswer(key)} style={choiceControl} /><span>{label}</span></label>)}
      </fieldset>
      <label style={choiceRow}><input type="checkbox" checked={askTeam} disabled={action.busy}
        onChange={e => setAskTeam(e.target.checked)} style={choiceControl} /><span>{t('Eine Person aus dem Team soll meinen Fall ansehen.','I’d like someone from the team to review my case.')}</span></label>
      <div className="pl-actions" style={{marginTop:12}}>
        <button className="pl-button solid" disabled={!answer || action.busy} onClick={() => void action.run(() => finish())}>
          {shot ? t('Beobachtung und Standbild senden','Send observation and still') : t('Beobachtung senden','Send observation')}</button>
        <button className="pl-button" disabled={action.busy} onClick={() => void action.run(() => finish(true))}>{t('Abbrechen','Cancel')}</button>
      </div>
    </>}
    <Feedback t={t} error={action.error} />
  </section>
}
