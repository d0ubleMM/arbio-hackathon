import { useEffect, useRef, useState } from 'react'
import { errorMessage, HttpError, request, useAction, type GuestAttachment, type Text } from './api'
import { NarratedVideoCapture } from './NarratedVideoCapture'
import './guest-attachments.css'

interface CaptureProps {
  api: string
  t: Text
  onClose: () => void
  onSent: () => void
  openCamera?: boolean
  routerPhoto?: boolean
}

export function GuestChatAttachment({ api, t, onClose, onSent, openCamera, routerPhoto }: CaptureProps) {
  const action = useAction()
  const [analysisPending, setAnalysisPending] = useState(false)
  const sending = useRef<AbortController | undefined>(undefined)
  const pendingUpload = useRef<{ api: string; blob: Blob; key: string; readRouter: boolean } | undefined>(undefined)
  useEffect(() => () => sending.current?.abort(), [api])
  async function send(blob: Blob) {
    if (pendingUpload.current?.api !== api || pendingUpload.current.blob !== blob) {
      pendingUpload.current = { api, blob, key: crypto.randomUUID(), readRouter: !!routerPhoto && blob.type.startsWith('image/') }
    }
    const controller = new AbortController()
    sending.current = controller
    const receipt = await request<{ mediaId: string; kind: string; analysis?: 'pending' }>(api + '/pilot/media', {
      method: 'POST', signal: controller.signal, body: blob,
      headers: {
        'content-type': blob.type,
        'idempotency-key': pendingUpload.current.key,
        ...(pendingUpload.current.readRouter ? { 'x-arbio-read-router': '1' } : {}),
      },
    })
    if (!receipt?.mediaId || receipt.kind !== (blob.type.startsWith('image/') ? 'photo' : 'video')) throw new Error('Missing attachment receipt')
    if (!controller.signal.aborted) {
      onSent()
      if (receipt.analysis === 'pending') setAnalysisPending(true)
      else onClose()
    }
  }
  let error = action.error && errorMessage(action.error, t)
  if (action.error instanceof HttpError && [413, 415].includes(action.error.status)) {
    error = t('Die Datei konnte nicht gesendet werden. Fotos dürfen bis zu 8 MB groß sein, Videos bis zu 30 Sekunden lang und 16 MB groß.', 'The file could not be sent. Photos can be up to 8 MB, and videos up to 30 seconds and 16 MB.')
  }
  return (
    <div className="pl-attachment-editor" role="group" aria-label={t('Anhang', 'Attachment')} aria-busy={action.busy}>
      <div className="pl-attachment-title">
        <strong>{openCamera ? t('Video mit Ton', 'Video with sound') : t('Foto oder Video', 'Photo or video')}</strong>
        <button type="button" className="pl-attachment-close" aria-label={t('Anhang schließen', 'Close attachment')} onClick={onClose} disabled={action.busy}>×</button>
      </div>
      {analysisPending ? <div>
        <p role="status">{t('Dein Foto ist im Fall gespeichert. Die Routeranalyse ist gerade nicht verfügbar.', 'Your photo is saved in the case. Router analysis is currently unavailable.')}</p>
        <div className="pl-actions">
          <button className="pl-button" type="button" disabled={action.busy} onClick={() => {
            const selection = pendingUpload.current
            if (selection) void action.run(() => send(selection.blob))
          }}>{t('Analyse erneut versuchen', 'Retry analysis')}</button>
          <button className="pl-button" type="button" onClick={onClose}>{t('Zum Chat', 'Back to chat')}</button>
        </div>
      </div> : <NarratedVideoCapture guest routerPhoto={routerPhoto} openCamera={openCamera} t={t} busy={action.busy} selectionChanged={() => { pendingUpload.current = undefined }} upload={blob => void action.run(() => send(blob))} />}
      {typeof error === 'string' && <p className="pl-notice error" role="alert">{error}</p>}
    </div>
  )
}

function duration(value?: number) {
  if (value === undefined || !Number.isFinite(value)) return ''
  const seconds = Math.max(1, Math.ceil(value))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

export function GuestAttachmentBubble({ api, attachment, t }: { api: string; attachment: GuestAttachment; t: Text }) {
  const [attempt, setAttempt] = useState(0)
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const photo = attachment.kind === 'photo'
  const path = api + '/pilot/media/' + encodeURIComponent(attachment.id)

  useEffect(() => {
    if (!attempt) return
    let objectUrl = ''
    const controller = new AbortController()
    async function load() {
      setFailed(false)
      setSrc('')
      const response = await fetch(path, {
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
      })
      if (!response.ok || !response.headers.get('content-type')?.startsWith(photo ? 'image/' : 'video/')) throw new Error('Attachment unavailable')
      const blob = await response.blob()
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setSrc(objectUrl)
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [attempt, path, photo])

  const label = photo ? t('Foto', 'Photo') : t('Video', 'Video')
  if (src && !failed) return photo
    ? <img className="pl-chat-media-preview" src={src} alt={t('Dein Foto zum Problem', 'Your photo of the issue')} onError={() => setFailed(true)} />
    : <video className="pl-chat-media-preview" controls autoPlay playsInline src={src} aria-label={t('Dein Video zum Problem', 'Your video of the issue')} onError={() => setFailed(true)} />
  const loading = attempt > 0 && !failed
  return (
    <button type="button" className="pl-chat-media-link" disabled={loading} onClick={() => setAttempt(n => n + 1)}>
      <span className="pl-media-symbol" aria-hidden="true">{photo ? '▧' : '▶'}</span>
      <span><strong>{label}{!photo && attachment.durationSeconds ? ' · ' + duration(attachment.durationSeconds) : ''}</strong>
        <small>{loading ? t('Wird geladen …', 'Loading …') : failed ? t('Erneut laden', 'Try again') : photo ? t('Foto ansehen', 'View photo') : t('Video abspielen', 'Play video')}</small>
      </span>
    </button>
  )
}
