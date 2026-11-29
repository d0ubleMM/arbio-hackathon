import { useEffect, useRef, useState } from 'react'
import type { Text } from './api'
import { repairImportAccept, repairImportMaxBytes, repairImportMaxSeconds } from '../../../src/shared/repair-import'

const guestLimit = 16 * 1024 * 1024
const formats = ['video/webm;codecs=vp8,opus', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/webm', 'video/mp4']
type Mode = 'idle' | 'opening' | 'ready' | 'recording'
type Notice = 'camera' | 'file' | 'interrupted'

type Props = { t: Text; busy: boolean; allowUpload?: boolean; upload: (blob: Blob) => void; guest?: boolean; openCamera?: boolean; routerPhoto?: boolean; selectionChanged?: () => void }

export function NarratedVideoCapture({ t, busy, allowUpload = true, upload, guest = false, openCamera = false, routerPhoto = false, selectionChanged }: Props) {
  const limit = guest ? guestLimit : repairImportMaxBytes
  const maxSeconds = guest ? 30 : repairImportMaxSeconds
  const [mode, setMode] = useState<Mode>('idle')
  const [take, setTake] = useState<Blob>()
  const [preview, setPreview] = useState('')
  const photo = take?.type.startsWith('image/') === true
  const [remaining, setRemaining] = useState(maxSeconds)
  const [notice, setNotice] = useState<Notice>()
  const player = useRef<HTMLVideoElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const stream = useRef<MediaStream | undefined>(undefined)
  const recorder = useRef<MediaRecorder | undefined>(undefined)
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof window.setInterval> | undefined>(undefined)
  const deadline = useRef<ReturnType<typeof window.setTimeout> | undefined>(undefined)
  const supported = !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined'

  function release() {
    generation.current++
    window.clearInterval(timer.current)
    window.clearTimeout(deadline.current)
    const recording = recorder.current
    recorder.current = undefined
    if (recording && recording.state !== 'inactive') recording.stop()
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = undefined
    if (player.current) player.current.srcObject = null
  }

  function interrupt() {
    release()
    setMode('idle')
    setNotice('interrupted')
  }

  useEffect(() => {
    function hidden() {
      if (document.hidden && (stream.current || player.current?.dataset.opening === 'true')) interrupt()
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      release()
    }
  }, [])

  useEffect(() => {
    if (!take) {
      setPreview('')
      return
    }
    const url = URL.createObjectURL(take)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [take])

  function select(clip: Blob) {
    selectionChanged?.()
    const type = clip.type.split(';')[0].toLowerCase()
    const isPhoto = guest && ['image/jpeg', 'image/png', 'image/webp'].includes(type)
    const isVideo = ['video/mp4', 'video/webm'].includes(type) || (!guest && type === 'video/quicktime')
    if ((!isPhoto && !isVideo) || !clip.size || clip.size > (isPhoto ? limit / 2 : limit)) {
      setTake(undefined)
      setNotice('file')
      return
    }
    setNotice(undefined)
    setTake(clip)
  }

  async function open() {
    release()
    const id = generation.current
    setMode('opening')
    setNotice(undefined)
    try {
      const source = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: guest ? 'environment' : 'user' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: { echoCancellation: true },
      })
      if (id !== generation.current) {
        source.getTracks().forEach((track) => track.stop())
        return
      }
      stream.current = source
      if (!source.getAudioTracks().length || !source.getVideoTracks().length) throw new Error('missing track')
      source.getTracks().forEach((track) => {
        track.addEventListener('mute', () => {
          if (stream.current === source && recorder.current?.state === 'recording') interrupt()
        })
        track.addEventListener(
          'ended',
          () => {
            if (stream.current === source) interrupt()
          },
          { once: true },
        )
      })
      if (player.current) player.current.srcObject = source
      setMode('ready')
    } catch {
      if (generation.current === id) {
        release()
        setMode('idle')
        setNotice('camera')
      }
    }
  }

  useEffect(() => {
    if (!openCamera || !supported) return
    const timer = window.setTimeout(() => void open(), 0)
    return () => window.clearTimeout(timer)
  }, [openCamera, supported])

  function record() {
    const source = stream.current
    if (!source || recorder.current) return
    const id = generation.current
    try {
      const mimeType = formats.find((type) => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('unsupported recorder')
      const active = new MediaRecorder(source, {
        mimeType,
        videoBitsPerSecond: 1800000,
        audioBitsPerSecond: 96000,
      })
      const chunks: Blob[] = []
      let recordedBytes = 0
      recorder.current = active
      active.ondataavailable = (event) => {
        if (!event.data.size) return
        chunks.push(event.data)
        recordedBytes += event.data.size
        // Some devices exceed the requested bitrate. Leave room for the recorder's final chunk.
        if (!guest && active.state === 'recording' && recordedBytes + Math.max(limit * 0.15, event.data.size * 2) >= limit) active.stop()
      }
      active.onerror = () => {
        if (id === generation.current) interrupt()
      }
      active.onstop = () => {
        if (id !== generation.current) return
        release()
        setMode('idle')
        select(new Blob(chunks, { type: active.mimeType }))
      }
      active.start(1000)
      setMode('recording')
      setRemaining(maxSeconds)
      // Allow the recorder to flush its final frame within the upload's duration limit.
      const recordingMs = maxSeconds * 1000 - 300
      const end = performance.now() + recordingMs
      timer.current = window.setInterval(
        () => setRemaining(Math.max(0, Math.ceil((end - performance.now()) / 1000))),
        200,
      )
      deadline.current = window.setTimeout(() => {
        if (active.state === 'recording') active.stop()
      }, recordingMs)
    } catch {
      release()
      setMode('idle')
      setNotice('camera')
    }
  }

  return (
    <section className={guest ? 'pl-guest-capture' : 'pl-panel pl-repair-capture'}>
      {guest ? (
        <p className="pl-capture-help">{t(
          'Zeig uns das Problem und erzähl kurz, was passiert.',
          'Show us the issue and tell us what happens.',
        )}</p>
      ) : <>
        <h2>{t('Reparatur dokumentieren', 'Document the repair')}</h2>
        <p>{t(
          'Erzähl kurz, was du gemacht hast und was offen ist. Oder wähle ein Einsatzvideo von Handy, Kamera oder Kamerabrille.',
          'Tell us what you did and what still needs attention. Or choose footage from your phone, camera or smart glasses.',
        )}</p>
      </>}
      <video
        ref={player}
        data-opening={mode === 'opening'}
        hidden={mode !== 'ready' && mode !== 'recording'}
        className="pl-repair-video"
        autoPlay
        playsInline
        muted
        aria-label={t('Kameravorschau', 'Camera preview')}
      />
      {preview && photo && <img className="pl-repair-video" src={preview} alt={t('Fotovorschau', 'Photo preview')} />}
      {preview && !photo && (
        <video
          className="pl-repair-video"
          controls
          playsInline
          src={preview}
          preload="metadata"
          aria-label={t('Video mit Ton prüfen', 'Review video with sound')}
          onLoadedMetadata={(e) => {
            if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > maxSeconds) {
              setNotice('file')
              setTake(undefined)
            }
          }}
        />
      )}
      {notice && (
        <p className="pl-notice" role="alert">
          {notice === 'camera'
            ? t(
                'Kamera oder Mikrofon ist nicht verfügbar. Prüfe die Berechtigung oder wähle eine Videodatei.',
                'Camera or microphone unavailable. Check permissions or choose a video file.',
              )
            : notice === 'interrupted'
              ? t(
                  'Aufnahme unterbrochen. Starte eine neue Aufnahme oder wähle ein Video.',
                  'Recording interrupted. Start again or choose a video.',
                )
              : guest
                ? t('Wähle ein JPG-, PNG- oder WebP-Foto bis 8 MB oder ein MP4-/WebM-Video bis 30 Sekunden und 16 MB.', 'Choose a JPG, PNG or WebP photo up to 8 MB, or an MP4/WebM video up to 30 seconds and 16 MB.')
                : t('Wähle ein MP4-, MOV- oder WebM-Video bis 3 Minuten und 64 MB.', 'Choose an MP4, MOV or WebM video up to 3 minutes and 64 MB.')}
        </p>
      )}
      {take && !guest && <p className="pl-muted">{t(
        'Sprache wird lokal ausgewertet. Ist Gemini aktiviert, erhält es datenschutzgeprüfte Einzelbilder. Das Video bleibt beim Auftrag.',
        'Speech is analyzed locally. When enabled, Gemini receives privacy-screened still images. The video stays with the job.',
      )}</p>}
      <div className="pl-actions">
        {take ? (
          <>
            <button className="pl-button solid" disabled={busy || !allowUpload} onClick={() => upload(take)}>
              {guest
                ? busy ? t('Wird gesendet …', 'Sending …') : photo && routerPhoto ? t('Routerfoto senden und auswerten', 'Send and analyze router photo') : photo ? t('Foto senden', 'Send photo') : t('Video senden', 'Send video')
                : busy ? t('Entwurf wird erstellt …', 'Preparing draft …') : t('Bericht aus Video erstellen', 'Draft report from video')}
            </button>
            <button
              className="pl-button"
              disabled={busy}
              onClick={() => {
                selectionChanged?.()
                setTake(undefined)
                setNotice(undefined)
              }}
            >
              {photo ? t('Foto verwerfen', 'Discard photo') : t('Video verwerfen', 'Discard video')}
            </button>
          </>
        ) : mode === 'recording' ? (
          <>
            <button
              className="pl-button solid"
              onClick={() => {
                if (recorder.current?.state === 'recording') recorder.current.stop()
              }}
            >
              {t('Aufnahme beenden', 'Stop recording')}
            </button>
            <span className="pl-recording-clock" role="timer">
              {t(`Noch ${remaining} s`, `${remaining} sec left`)}
            </span>
          </>
        ) : mode === 'ready' || mode === 'opening' ? (
          <>
            <button className="pl-button solid" disabled={mode === 'opening'} onClick={record}>
              {mode === 'opening'
                ? t('Kamera öffnet …', 'Opening camera …')
                : t('Aufnahme starten', 'Start recording')}
            </button>
            <button
              className="pl-button"
              onClick={() => {
                release()
                setMode('idle')
              }}
            >
              {t('Abbrechen', 'Cancel')}
            </button>
          </>
        ) : (
          <>
            {supported && (
              <button className="pl-button solid" onClick={() => void open()}>
                {guest ? t('Kamera und Mikrofon öffnen', 'Open camera and microphone') : t('Kurzbericht aufnehmen', 'Record a quick update')}
              </button>
            )}
            <button
              className={'pl-button' + (supported ? '' : ' solid')}
              onClick={() => picker.current?.click()}
            >
              {guest ? t('Aus Galerie wählen', 'Choose from gallery') : t('Einsatzvideo auswählen', 'Choose work video')}
            </button>
          </>
        )}
      </div>
      <input
        ref={picker}
        type="file"
        hidden
        accept={guest ? 'image/jpeg,image/png,image/webp,video/mp4,video/webm,.webm,.mp4' : repairImportAccept}
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) {
            const inferred = /\.mp4$/i.test(file.name) || (!guest && /\.m4v$/i.test(file.name))
              ? 'video/mp4'
              : /\.webm$/i.test(file.name)
                ? 'video/webm'
                : !guest && /\.mov$/i.test(file.name) ? 'video/quicktime' : ''
            const photoType = guest && /\.jpe?g$/i.test(file.name) ? 'image/jpeg'
              : guest && /\.png$/i.test(file.name) ? 'image/png'
              : guest && /\.webp$/i.test(file.name) ? 'image/webp' : ''
            const generic = !file.type || (!guest && ['application/octet-stream', 'video/x-m4v'].includes(file.type))
            select(generic && (inferred || photoType) ? file.slice(0, file.size, inferred || photoType) : file)
          }
          e.target.value = ''
        }}
      />
      {mode === 'idle' && (
        <>
          {!take && (
            <small className="pl-muted">
              {guest ? t('Videos bis 30 Sekunden · 16 MB', 'Videos up to 30 seconds · 16 MB') :
                t('MP4, MOV oder WebM · bis 3 Min. und 64 MB', 'MP4, MOV or WebM · up to 3 min and 64 MB')}
            </small>
          )}
        </>
      )}
    </section>
  )
}
