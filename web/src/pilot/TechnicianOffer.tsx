import { useEffect, useRef, useState } from 'react'
import { Feedback } from './Common'
import { HttpError, post, request, useAction, type Text } from './api'

function playableAudio(type: string) {
  return ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg'].includes(
    type.split(';')[0],
  )
}

/** Notes stay in the browser until the operator sends them through the simulated job channel. */
export function TechnicianOffer({ url, t, refresh }: { url: string; t: Text; refresh: () => Promise<void> }) {
  const [text, setText] = useState('')
  const [audio, setAudio] = useState<Blob>()
  const [preview, setPreview] = useState('')
  const [recording, setRecording] = useState(false)
  const [opening, setOpening] = useState(false)
  const [notice, setNotice] = useState('')
  const mounted = useRef(false)
  const recorder = useRef<MediaRecorder | undefined>(undefined)
  const file = useRef<HTMLInputElement>(null)
  const submission = useRef<{ content: Blob | string; key: string } | undefined>(undefined)
  const stopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const action = useAction()

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(stopTimer.current)
      const active = recorder.current
      if (active && active.state !== 'inactive') active.stop()
      active?.stream.getTracks().forEach((track) => track.stop())
    }
  }, [])
  useEffect(() => {
    if (!audio) {
      setPreview('')
      return
    }
    const src = URL.createObjectURL(audio)
    setPreview(src)
    return () => URL.revokeObjectURL(src)
  }, [audio])

  function chooseAudio(note?: Blob) {
    setNotice('')
    if (!note) {
      setAudio(undefined)
      return
    }
    if (!playableAudio(note.type) || !note.size || note.size > 2 * 1024 * 1024) {
      setNotice(t('Wähle eine kurze Audiodatei bis 2 MB.', 'Choose a short audio file up to 2 MB.'))
      return
    }
    setAudio(note)
  }

  async function record() {
    if (opening || recorder.current) return
    setOpening(true)
    setNotice('')
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((type) =>
        MediaRecorder.isTypeSupported(type),
      )
      const active = new MediaRecorder(
        stream,
        mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : undefined,
      )
      const chunks: Blob[] = []
      recorder.current = active
      active.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data)
      }
      active.onstop = () => {
        clearTimeout(stopTimer.current)
        active.stream.getTracks().forEach((track) => track.stop())
        recorder.current = undefined
        if (!mounted.current) return
        setRecording(false)
        chooseAudio(new Blob(chunks, { type: active.mimeType }))
      }
      active.start()
      setRecording(true)
      stopTimer.current = setTimeout(() => {
        if (active.state === 'recording') active.stop()
      }, 20000)
    } catch {
      stream?.getTracks().forEach((track) => track.stop())
      recorder.current = undefined
      if (mounted.current)
        setNotice(
          t(
            'Mikrofon nicht verfügbar. Du kannst die Nachricht schreiben oder eine Audiodatei wählen.',
            'Microphone unavailable. Type the message or choose an audio file.',
          ),
        )
    } finally {
      if (mounted.current) setOpening(false)
    }
  }

  async function submit() {
    setNotice('')
    const content = audio ?? text.trim()
    if (submission.current?.content !== content) submission.current = { content, key: crypto.randomUUID() }
    const requestId = submission.current.key
    try {
      if (audio) {
        await request(url, {
          method: 'POST',
          headers: {
            'content-type': audio.type.split(';')[0],
            'x-requested-with': 'backoffice',
            'idempotency-key': requestId,
          },
          body: audio,
        })
      } else {
        await post(url, { text: text.trim() }, true, requestId)
      }
    } catch (e) {
      if (e instanceof HttpError && [400, 415, 422].includes(e.status)) {
        setNotice(
          t(
            'Die Zeiten waren unklar. Gib den Besuchstag und zwei Uhrzeiten an.',
            'The times were unclear. Include the visit day and two times.',
          ),
        )
        return
      }
      throw e
    }
    setAudio(undefined)
    submission.current = undefined
    setText('')
    if (file.current) file.current.value = ''
    setNotice(t('Die Rückmeldung ist eingegangen.', 'The reply was received.'))
    await refresh()
  }

  return (
    <details className="pl-offer-input">
      <summary>{t('Technikerantwort simulieren', 'Simulate a technician reply')}</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void action.run(submit)
        }}
      >
        <p className="pl-field-hint">
          {t(
            'Nenne den Tag und zwei Startzeiten. Pro Besuch sind 30 Minuten vorgesehen.',
            'Give the day and two start times. Each visit has a 30-minute slot.',
          )}
        </p>
        {!audio && (
          <label>
            {t('Nachricht der Haustechnik', 'Maintenance message')}
            <textarea
              rows={3}
              maxLength={1500}
              value={text}
              disabled={recording || action.busy}
              placeholder={t(
                'Das Ersatzteil ist da. Ich kann morgen um 14 oder um 17 Uhr.',
                'The part is here. I can come tomorrow at 14:00 or 17:00.',
              )}
              onChange={(e) => {
                setText(e.target.value)
                setNotice('')
              }}
            />
          </label>
        )}
        {preview && audio && (
          <div className="pl-audio-note">
            <audio aria-label={t('Sprachnachricht anhören', 'Play voice note')} controls src={preview} />
            <button
              type="button"
              className="pl-text-button"
              disabled={action.busy}
              onClick={() => {
                chooseAudio(undefined)
                if (file.current) file.current.value = ''
              }}
            >
              {t('Verwerfen', 'Discard')}
            </button>
          </div>
        )}
        {!audio && (
          <div className="pl-actions">
            {typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices && (
              <button
                type="button"
                className="pl-button"
                disabled={action.busy || opening}
                onClick={() => {
                  if (recording) recorder.current?.stop()
                  else void record()
                }}
              >
                {recording
                  ? t('Aufnahme beenden', 'Stop recording')
                  : t('Sprachnachricht aufnehmen', 'Record a voice note')}
              </button>
            )}
            <button
              type="button"
              className="pl-text-button"
              disabled={action.busy || opening || recording}
              onClick={() => file.current?.click()}
            >
              {t('Audiodatei wählen', 'Choose audio file')}
            </button>
            <input
              type="file"
              hidden
              accept="audio/*"
              ref={file}
              onChange={(e) => {
                const selected = e.target.files?.[0]
                if (selected) chooseAudio(selected)
              }}
            />
          </div>
        )}
        {recording && (
          <p className="pl-field-hint" role="status">
            {t('Aufnahme läuft · maximal 20 Sekunden', 'Recording · maximum 20 seconds')}
          </p>
        )}
        <button
          type="submit"
          className="pl-button"
          disabled={action.busy || opening || recording || (!text.trim() && !audio)}
        >
          {action.busy
            ? t('Wird verarbeitet …', 'Processing …')
            : t('Rückmeldung einspielen', 'Submit reply')}
        </button>
        {notice && <p role="status">{notice}</p>}
        <Feedback error={action.error} t={t} />
      </form>
    </details>
  )
}
