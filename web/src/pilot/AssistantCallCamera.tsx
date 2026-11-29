import { useLayoutEffect, useRef, useState } from 'react'
import { HttpError, request, type Text } from './api'
import { liveFrame } from './realtime-media'

/** A local preview during a voice call. Only the Send button can upload its frozen frame. */
export function AssistantCallCamera({ url, callId, t, onClose, onShared }: {
  url: string; callId: string; t: Text; onClose(): void; onShared(): void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [shot, setShot] = useState<{ blob: Blob; key: string }>()
  const [preview, setPreview] = useState('')
  const [retake, setRetake] = useState(false)
  const io = useRef<AbortController | undefined>(undefined)

  useLayoutEffect(() => {
    const controller = new AbortController()
    io.current = controller
    let stream: MediaStream | undefined
    const player = video.current
    setReady(false)
    if (!shot && player) {
      const open = async () => {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {facingMode:{ideal:'environment'}, width:{ideal:1024}}, audio:false,
        })
        if (controller.signal.aborted || document.hidden) {
          stream.getTracks().forEach(track => track.stop())
          return
        }
        const ended = () => { setReady(false); setError(t('Die Kamera wurde getrennt.', 'The camera disconnected.')) }
        stream.getVideoTracks()[0]?.addEventListener('ended', ended, {signal:controller.signal})
        player.srcObject = stream
        await player.play()
      }
      void open().catch(() => {
        stream?.getTracks().forEach(track => track.stop())
        if (!controller.signal.aborted) setError(t('Die Kamera ist nicht verfügbar.', 'Camera unavailable.'))
      })
    }
    const objectUrl = shot && URL.createObjectURL(shot.blob)
    setPreview(objectUrl ?? '')
    return () => {
      controller.abort()
      stream?.getTracks().forEach(track => track.stop())
      if (player) player.srcObject = null
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [attempt, shot, url, callId])

  async function capture() {
    const controller = io.current
    if (!controller || !ready || !video.current || busy) return
    setBusy(true)
    try {
      const blob = await liveFrame(video.current, document.createElement('canvas'), true)
      if (controller.signal.aborted || document.hidden) return
      if (!blob) throw new Error('Frame unavailable')
      setRetake(false)
      setShot({blob, key:crypto.randomUUID()})
      setError('')
    } catch {
      if (!controller.signal.aborted) setError(t('Bitte nimm das Bild erneut auf.', 'Please retake the picture.'))
    } finally { if (!controller.signal.aborted) setBusy(false) }
  }
  async function send() {
    const controller = io.current
    if (!controller || !shot || busy || document.hidden) return
    setBusy(true)
    setError('')
    try {
      const result = await request<{shared:boolean}>(url + '/still', {
        method:'POST', body:shot.blob, headers:{'content-type':'image/jpeg','x-call-id':callId,'idempotency-key':shot.key},
        signal:AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)]),
      })
      if (controller.signal.aborted || document.hidden) return
      if (result?.shared === true) onShared()
      else if (result?.shared === false) {
        setRetake(true)
        setError(t('Richte die Kamera nur auf das Gerät. Personen, Codes und persönliche Texte dürfen nicht im Bild sein.',
          'Show just the device. Keep people, codes and personal text out of the picture.'))
      } else throw new Error('Missing frame receipt')
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err instanceof HttpError && err.code === 'speech_changed') {
          setError(t('Ich höre dir zu. Dein Bild wurde noch nicht geteilt. Du kannst es nach deinem Satz senden.',
            'I’m listening. Your picture hasn’t been shared yet. You can send it after you finish speaking.'))
        } else if (err instanceof HttpError && [401,403,404,410].includes(err.status)) onClose()
        else if (err instanceof HttpError && err.status === 503) {
          setError(t('Die Bildprüfung ist gerade nicht verfügbar. Versuche es mit demselben Bild erneut.',
            'Image checking is currently unavailable. Try sending this picture again.'))
        }
        else if (err instanceof HttpError && [409,413,415].includes(err.status)) {
          setRetake(true)
          setError(t('Nimm bitte ein neues Bild auf.', 'Please take a new picture.'))
        } else setError(t('Das Senden konnte nicht bestätigt werden. Du kannst dasselbe Bild erneut senden.',
          'Delivery could not be confirmed. You can send the same picture again.'))
      }
    } finally { if (!controller.signal.aborted) setBusy(false) }
  }

  function captureOrReopen() {
    if (ready) void capture()
    else { setError(''); setAttempt(n => n + 1) }
  }

  return <section className="rt-still" aria-label={t('Einzelbild zeigen','Share a single picture')}>
    {shot ? preview && <img src={preview} alt={t('Ausgewähltes Einzelbild', 'Selected still')}/> :
      <video ref={video} autoPlay muted playsInline onLoadedData={()=>setReady(true)} aria-label={t('Private Kameravorschau','Private camera preview')}/>}
    <p>{t('Nur das Bild, das du sendest, wird für die KI geprüft.', 'Only the picture you send is checked for sharing with the AI.')}</p>
    {error && <p role="alert">{error}</p>}
    <div className="rt-controls">
      {shot ? <>
        <button type="button" disabled={busy || retake} onClick={()=>void send()}>{t('Bild an die KI senden','Send picture to AI')}</button>
        <button type="button" disabled={busy} onClick={()=>{setShot(undefined);setError('')}}>{t('Neu aufnehmen','Retake')}</button>
      </> : <button type="button" disabled={busy || (!ready && !error)} onClick={captureOrReopen}>
        {ready || !error ? t('Bild aufnehmen','Capture picture') : t('Kamera erneut öffnen','Reopen camera')}
      </button>}
      <button type="button" onClick={()=>{io.current?.abort();onClose()}}>{t('Abbrechen','Cancel')}</button>
    </div>
  </section>
}
