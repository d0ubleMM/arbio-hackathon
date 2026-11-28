import { useLayoutEffect, useRef, useState } from 'react'
import { openStream, stopStream } from '../capture/devices'

interface Props {
  caseApiBase: string
  language: string
  active: boolean
  onResult: (result: { text: string; handoff: boolean }) => void
}

type Stage = 'idle' | 'opening' | 'preview' | 'capturing' | 'review' | 'sending' | 'handoff'
type Take = { blob: Blob; url: string; key: string; phaseRevision: number }
const maxBytes = 1024 * 1024
const previewStyle = { display: 'block', maxWidth: '100%', maxHeight: 240 }

async function jpegFrame(video: HTMLVideoElement): Promise<Blob> {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight))
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Camera frame unavailable')
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  for (const quality of [0.82, 0.55]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (blob?.type === 'image/jpeg' && blob.size > 0 && blob.size <= maxBytes) return blob
  }
  throw new Error('Camera frame unavailable')
}

export function AssistantCallCamera({ active, ...props }: Props) {
  return active ? <CameraSession key={props.caseApiBase} {...props} /> : null
}

function CameraSession({ caseApiBase, language, onResult }: Omit<Props, 'active'>) {
  const de = language.toLowerCase().startsWith('de')
  const [stage, setStage] = useState<Stage>('idle')
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const previewRevision = useRef<number | null>(null)
  const take = useRef<Take | null>(null)
  const request = useRef<AbortController | null>(null)
  const generation = useRef(0)

  function release() {
    generation.current++
    request.current?.abort()
    request.current = null
    stopStream(stream.current)
    stream.current = null
    previewRevision.current = null
    if (video.current) video.current.srcObject = null
    if (take.current) URL.revokeObjectURL(take.current.url)
    take.current = null
  }

  function close() {
    release()
    setStage(current => current === 'handoff' ? 'handoff' : 'idle')
    setReady(false)
    setError('')
  }

  useLayoutEffect(() => {
    const hidden = () => { if (document.hidden) close() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', close)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', close)
      release()
    }
  }, [])

  function frameUrl(suffix = '') {
    const url = new URL(caseApiBase + '/call/assistant/frame' + suffix, location.href)
    if (url.origin !== location.origin) throw new Error('Invalid case route')
    return url
  }

  async function open() {
    close()
    if (document.hidden) return
    const id = generation.current
    setStage('opening')
    const controller = new AbortController()
    request.current = controller
    try {
      const response = await fetch(frameUrl('/context'), {
        credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok) throw new Error('Call context unavailable')
      const context: unknown = await response.json()
      if (!context || typeof context !== 'object' || !('phaseRevision' in context) ||
          typeof context.phaseRevision !== 'number' || !Number.isSafeInteger(context.phaseRevision) || context.phaseRevision < 0) {
        throw new Error('Invalid call context')
      }
      if (controller.signal.aborted || document.hidden) return
      previewRevision.current = context.phaseRevision
    } catch {
      if (!controller.signal.aborted) {
        close()
        setError(de ? 'Die KI-Kamera ist in diesem Gespräch gerade nicht verfügbar.' : 'The AI camera is unavailable for this conversation right now.')
      }
      return
    } finally {
      if (request.current === controller) request.current = null
    }
    const result = await openStream({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1024 } } })
    if (generation.current !== id || document.hidden) {
      if ('stream' in result) stopStream(result.stream)
      return
    }
    if (!('stream' in result) || !video.current) {
      if ('stream' in result) stopStream(result.stream)
      close()
      setError(de ? 'Die Kamera ist nicht verfügbar. Prüfe die Kamerafreigabe.' : 'Camera unavailable. Check camera permission.')
      return
    }
    stream.current = result.stream
    video.current.srcObject = result.stream
    const track = result.stream.getVideoTracks()[0]
    track?.addEventListener('ended', () => {
      if (stream.current === result.stream) close()
    }, { once: true })
    setStage('preview')
  }

  async function capture() {
    const frame = video.current
    const phaseRevision = previewRevision.current
    if (!frame?.videoWidth || !frame.videoHeight || !ready || document.hidden || phaseRevision === null) return
    const id = generation.current
    setStage('capturing')
    setError('')
    try {
      const blob = await jpegFrame(frame)
      if (id !== generation.current || document.hidden) return
      const shot = { blob, key: crypto.randomUUID(), url: URL.createObjectURL(blob), phaseRevision }
      release()
      take.current = shot
      setStage('review')
    } catch {
      if (id === generation.current) {
        setStage('preview')
        setError(de ? 'Halte die Kamera ruhig und versuche es noch einmal.' : 'Hold the camera steady and try again.')
      }
    }
  }

  async function send() {
    const shot = take.current
    if (!shot || request.current || document.hidden) return
    const controller = new AbortController()
    request.current = controller
    setStage('sending')
    setError('')
    try {
      const url = frameUrl()
      url.searchParams.set('phaseRevision', String(shot.phaseRevision))
      const response = await fetch(url, {
        method: 'POST', body: shot.blob,
        headers: { 'content-type': 'image/jpeg', 'idempotency-key': shot.key },
        credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)]),
      })
      if (controller.signal.aborted || document.hidden) return
      if (!response.ok) {
        if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) throw new Error('Temporarily unavailable')
        close()
        setError(response.status === 409
          ? (de ? 'Das Gespräch hat sich geändert. Nimm bitte ein neues Standbild auf.' : 'The conversation has changed. Please take a new still.')
          : (de ? 'Dieses Standbild kann im Gespräch nicht verwendet werden.' : 'This still cannot be used in this conversation.'))
        return
      }
      const result: unknown = await response.json()
      if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string' ||
        !('handoff' in result) || typeof result.handoff !== 'boolean') throw new SyntaxError('Invalid frame result')
      if (controller.signal.aborted || document.hidden) return
      close()
      if (result.handoff) setStage('handoff')
      onResult({ text: result.text, handoff: result.handoff })
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof SyntaxError) {
          close()
          setError(de ? 'Die Antwort konnte nicht gelesen werden.' : 'The response could not be read.')
        } else {
          setStage('review')
          setError(de ? 'Das Standbild konnte nicht gesendet werden. Versuche es erneut.' : 'The still could not be sent. Try again.')
        }
      }
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  if (stage === 'handoff') return null
  const showCamera = stage === 'opening' || stage === 'preview' || stage === 'capturing'
  return <section aria-label={de ? 'Kamera für den KI-Anruf' : 'Camera for the AI call'}>
    {stage === 'idle' && <button type="button" className="pl-button" onClick={() => void open()}>
      {de ? 'Kameravorschau öffnen' : 'Open camera preview'}
    </button>}
    {showCamera && <p>{de ? 'Die Vorschau bleibt auf deinem Gerät.' : 'The preview stays on your device.'}</p>}
    <video ref={video} autoPlay muted playsInline style={showCamera ? previewStyle : { display: 'none' }} onLoadedData={() => setReady(true)} />
    {showCamera &&
      <button type="button" className="pl-button" disabled={!ready || stage !== 'preview'} onClick={() => void capture()}>
        {de ? 'Standbild aufnehmen' : 'Capture still'}
      </button>
    }
    {take.current && <>
      <img src={take.current.url} alt={de ? 'Dein ausgewähltes Standbild' : 'Your selected still'} style={previewStyle} />
      <button type="button" className="pl-button solid" disabled={stage === 'sending'} onClick={() => void send()}>
        {stage === 'sending' ? (de ? 'Wird gesendet …' : 'Sending …') : (de ? 'Standbild an die KI senden' : 'Send still to AI')}
      </button>
      {stage === 'review' && <button type="button" className="pl-button" onClick={() => void open()}>
        {de ? 'Neu aufnehmen' : 'Retake'}
      </button>}
    </>}
    {stage !== 'idle' && <button type="button" className="pl-button" onClick={close}>{de ? 'Schließen' : 'Close'}</button>}
    {error && <p role="alert">{error}</p>}
  </section>
}
