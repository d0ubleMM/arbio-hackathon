import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useI18n } from '../app/i18n'
import { IconCamera, IconClose, IconVideo } from '../app/icons'
import { inAppBrowser, readVideoDuration, type CaptureResult } from './devices'
import { usePhotoCapture } from './usePhotoCapture'
import { useVideoCapture } from './useVideoCapture'

export type CaptureMode = 'photo' | 'video'

interface Props {
  mode: CaptureMode
  maxVideoSeconds: number
  onClose: () => void
  /** Uploads the take. Resolves to null on success or to a message to show. */
  onSubmit: (result: CaptureResult) => Promise<string | null>
}

const NOTICE_KEY = 'arbio-capture-notice'

function noticeSeen(): boolean {
  try {
    return sessionStorage.getItem(NOTICE_KEY) === '1'
  } catch {
    return false
  }
}

function rememberNotice() {
  try {
    sessionStorage.setItem(NOTICE_KEY, '1')
  } catch {
    // private mode
  }
}

type Stage = 'notice' | 'camera' | 'review' | 'fallback' | 'sending' | 'sent'

/**
 * Full-screen capture for one photo or one short video: a short notice before the first capture, the
 * live preview, review, send. Falls back to the camera app (input with capture) when the page cannot
 * open the camera; such files are marked as not captured live.
 */
export function CaptureSheet({ mode, maxVideoSeconds, onClose, onSubmit }: Props) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const photo = usePhotoCapture()
  const video = useVideoCapture(maxVideoSeconds)
  const camera = mode === 'photo' ? photo : video
  const [stage, setStage] = useState<Stage>(() => (noticeSeen() ? 'camera' : 'notice'))
  const [take, setTake] = useState<CaptureResult | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const inApp = inAppBrowser()

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => {
      photo.stop()
      video.stop()
    }
  }, [])

  // Open the camera as soon as the notice is out of the way.
  useEffect(() => {
    if (stage !== 'camera') return
    if (camera.state === 'idle') void camera.start()
    if (camera.state === 'unsupported' || camera.state === 'error') setStage('fallback')
  }, [stage, camera.state, camera])

  // A finished video take goes to review.
  useEffect(() => {
    if (mode === 'video' && video.state === 'recorded' && video.result) {
      setTake(video.result)
      setStage('review')
    }
  }, [mode, video.state, video.result])

  useEffect(() => {
    if (!take) {
      setPreviewUrl(null)
      return
    }
    const url = URL.createObjectURL(take.blob)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [take])

  const close = () => {
    photo.stop()
    video.stop()
    dialogRef.current?.close()
    onClose()
  }

  const acceptNotice = () => {
    rememberNotice()
    setStage('camera')
  }

  const shoot = async () => {
    const result = await photo.capture()
    if (result) {
      setTake(result)
      setStage('review')
      photo.stop()
    }
  }

  const retake = async () => {
    setTake(null)
    setSendError(null)
    if (mode === 'video' && video.state !== 'unsupported') {
      setStage('camera')
      await video.retake()
    } else if (camera.state === 'unsupported' || camera.state === 'error') {
      setStage('fallback')
    } else {
      setStage('camera')
      await photo.start()
    }
  }

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    const durationSeconds = mode === 'video' ? await readVideoDuration(file) : undefined
    setTake({ blob: file, kind: mode, capturedLive: false, durationSeconds })
    setStage('review')
  }

  const send = async () => {
    if (!take) return
    setStage('sending')
    setSendError(null)
    const problem = await onSubmit(take)
    if (problem) {
      setSendError(problem)
      setStage('review')
      return
    }
    setStage('sent')
    setTimeout(close, 900)
  }

  const title = mode === 'photo' ? t('cap.titlePhoto') : t('cap.titleVideo')
  const recording = mode === 'video' && video.state === 'recording'
  const fallbackText =
    inApp || camera.error === 'unsupported' || camera.error === 'insecure' ? t('cap.inApp') : camera.error === 'denied' ? t('cap.denied') : t('cap.denied')

  return (
    <dialog
      ref={dialogRef}
      className="capture"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div className="capture__bar">
        <span className="capture__title">{recording ? <span className="capture__rec">{t('cap.recording')}</span> : title}</span>
        <button type="button" className="icon-button icon-button--on-dark" onClick={close} aria-label={t('common.close')}>
          <IconClose />
        </button>
      </div>

      {stage === 'notice' && (
        <div className="capture__panel">
          <h2>{t('cap.noticeTitle')}</h2>
          <p>{mode === 'photo' ? t('cap.noticePhoto') : t('cap.noticeVideo')}</p>
          <button type="button" className="btn btn--primary btn--wide" onClick={acceptNotice} autoFocus>
            {mode === 'photo' ? <IconCamera /> : <IconVideo />}
            {t('cap.open')}
          </button>
        </div>
      )}

      {stage !== 'fallback' && (
        <div className={['capture__stage', stage !== 'camera' && 'is-hidden'].filter(Boolean).join(' ')} aria-hidden={stage !== 'camera'}>
          <video ref={camera.videoRef} className="capture__preview" autoPlay muted playsInline />
          {camera.state === 'starting' && <p className="capture__hint">{t('cap.starting')}</p>}
          {camera.state === 'ready' && <p className="capture__hint">{mode === 'photo' ? t('cap.hintPhoto') : t('cap.hintVideo')}</p>}
          {mode === 'video' && video.state === 'interrupted' && (
            <div className="capture__panel capture__panel--overlay" role="alert">
              <p>{t('cap.interrupted')}</p>
              <button type="button" className="btn btn--primary btn--wide" onClick={() => void retake()}>
                {t('cap.retake')}
              </button>
            </div>
          )}
          <div className="capture__controls">
            {mode === 'photo' ? (
              <button type="button" className="shutter" onClick={() => void shoot()} disabled={photo.state !== 'ready'} aria-label={t('cap.shutter')} />
            ) : recording ? (
              <>
                <span className="capture__left num" aria-live="polite">
                  {t('cap.secondsLeft', { s: video.secondsLeft })}
                </span>
                <button type="button" className="shutter shutter--stop" onClick={video.finish} aria-label={t('cap.stop')} />
              </>
            ) : (
              <button type="button" className="shutter shutter--record" onClick={video.record} disabled={video.state !== 'ready'} aria-label={t('cap.record')} />
            )}
          </div>
        </div>
      )}

      {stage === 'fallback' && (
        <div className="capture__panel">
          <p>{fallbackText}</p>
          <label className="btn btn--primary btn--wide">
            {mode === 'photo' ? <IconCamera /> : <IconVideo />}
            {mode === 'photo' ? t('cap.fallbackPhoto') : t('cap.fallbackVideo')}
            <input
              type="file"
              className="visually-hidden"
              accept={mode === 'photo' ? 'image/*' : 'video/*'}
              capture="environment"
              onChange={(event) => void onFile(event)}
            />
          </label>
        </div>
      )}

      {(stage === 'review' || stage === 'sending' || stage === 'sent') && take && previewUrl && (
        <div className="capture__stage">
          {take.kind === 'photo' ? (
            <img className="capture__preview" src={previewUrl} alt="" />
          ) : (
            <video className="capture__preview" src={previewUrl} controls playsInline />
          )}
          <div className="capture__review">
            {sendError && (
              <p className="capture__error" role="alert">
                {sendError}
              </p>
            )}
            {stage === 'sent' ? (
              <p className="capture__done" role="status">
                {t('cap.sent')}
              </p>
            ) : (
              <div className="capture__actions">
                <button type="button" className="btn btn--on-dark" onClick={() => void retake()} disabled={stage === 'sending'}>
                  {t('cap.retake')}
                </button>
                <button type="button" className="btn btn--primary" onClick={() => void send()} disabled={stage === 'sending'}>
                  {stage === 'sending' ? t('cap.sending') : t('cap.use')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </dialog>
  )
}
