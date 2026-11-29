import { isCrewReviewRoom, type CrewReviewRoom } from '../../../src/core/contracts/crew-evidence'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { repairImportAccept, repairImportMaxBytes } from '../../../src/shared/repair-import'
import { usePushToTalk } from '../capture/usePushToTalk'
import { HttpError, request } from '../pilot/api'

export interface VisitMediaScope {
  caseId: string
  caseLabel?: string
  visitId: string
  before: { mediaId: string; subject: string }[]
}

type Phase = 'before' | 'progress' | 'after'
type Kind = 'photo' | 'video'
type Evidence = { mediaId: string; phase: Phase; subject: string; description?: string; transcript?: string; visualSummary?: string }
const phases: Record<Phase, string> = { before: 'Vor Beginn', progress: 'Im Verlauf', after: 'Nachher' }
const photoTypes = ['image/jpeg', 'image/png', 'image/heic', 'image/heif']
const photoAccept = [...photoTypes, '.jpg', '.jpeg', '.png', '.heic', '.heif'].join(',')
export function acceptsVisitPhoto(file: Pick<File, 'type' | 'name'>) {
  const mime = file.type.toLowerCase()
  if (!mime || mime === 'application/octet-stream') return /\.(jpe?g|png|heic|heif)$/i.test(file.name)
  return photoTypes.includes(mime)
}
const audioAccept = 'audio/webm,audio/mp4,audio/ogg,audio/wav,.webm,.m4a,.ogg,.wav'
const photoLimit = 10 * 1024 * 1024
const voiceLimit = 3 * 1024 * 1024

function usePreview(blob?: Blob) {
  const [preview, setPreview] = useState<{ blob: Blob; url: string }>()
  useEffect(() => {
    if (!blob) { setPreview(undefined); return }
    const next = URL.createObjectURL(blob)
    setPreview({ blob, url: next })
    return () => URL.revokeObjectURL(next)
  }, [blob])
  return preview?.blob === blob ? preview?.url : undefined
}

function uploadError(error: unknown) {
  if (error instanceof HttpError) {
    if ([401, 403, 404, 409, 410].includes(error.status)) return 'Auftrag oder Anmeldung haben sich geändert. Prüfe die aktuelle Zuweisung.'
    if (error.status === 413) return 'Die Datei ist zu groß. Wähle eine kleinere Aufnahme.'
    if ([400, 415, 422].includes(error.status)) return 'Prüfe Dateiformat, Aufnahmelänge und die Angaben zur Stelle.'
    if (error.status === 429) return 'Die Verarbeitung ist gerade ausgelastet. Versuche es gleich noch einmal.'
  }
  return 'Der Beleg konnte nicht bestätigt werden. Deine Auswahl bleibt für einen erneuten Versuch erhalten.'
}

function FilePick({ label, accept, capture, select }: {
  label: string; accept: string; capture?: boolean; select: (file: File) => void
}) {
  return <label className="crew-file-pick">
    {label}
    <input type="file" accept={accept} capture={capture ? 'environment' : undefined} onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file) select(file)
    }}/>
  </label>
}

function VisitForm({ jobId, scope, cleaning, refresh, close }: {
  jobId: string; scope: VisitMediaScope; cleaning: boolean; refresh: () => Promise<void>; close: () => void
}) {
  const [phase, setPhase] = useState<Phase>(cleaning ? 'before' : 'progress')
  const [kind, setKind] = useState<Kind>('photo')
  const [reference, setReference] = useState('')
  const [subject, setSubject] = useState('')
  const [guestReviewRoom, setGuestReviewRoom] = useState<CrewReviewRoom>()
  const [text, setText] = useState('')
  const [file, setFile] = useState<File>()
  const [voice, setVoice] = useState<Blob>()
  const [unpreviewable, setUnpreviewable] = useState<string>()
  const [saved, setSaved] = useState<Evidence>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef<AbortController | null>(null)
  const requestId = useRef<string | undefined>(undefined)
  const preview = usePreview(file)
  const audioPreview = usePreview(voice)
  const before = scope.before.find(entry => entry.mediaId === reference)
  const label = phase === 'after' ? before?.subject : subject.trim()

  function edited() { requestId.current = undefined; setError('') }
  function selectVoice(blob: Blob) {
    edited()
    if (blob.size > voiceLimit) { setVoice(undefined); setError('Wähle eine Sprachaufnahme bis 3 MB und höchstens einer Minute.'); return }
    setVoice(blob)
  }
  const mic = usePushToTalk(({ blob }) => selectVoice(blob), 60)
  const recording = mic.state === 'opening' || mic.state === 'recording'
  useEffect(() => () => inFlight.current?.abort(), [])

  function changeKind(next: Kind) {
    if (next === kind) return
    edited()
    mic.cancel()
    setGuestReviewRoom(undefined)
    setKind(next)
    setFile(undefined)
    setVoice(undefined)
  }
  function changePhase(next: Phase) {
    edited()
    setGuestReviewRoom(undefined)
    setPhase(next)
    mic.cancel()
    setFile(undefined)
    setVoice(undefined)
    setText('')
    if (next === 'after') {
      changeKind('photo')
      if (!before) setReference(scope.before.length === 1 ? scope.before[0].mediaId : '')
    }
  }
  function changeReference(mediaId: string) {
    edited()
    mic.cancel()
    setReference(mediaId)
    setFile(undefined)
    setVoice(undefined)
    setText('')
  }
  function choose(file: File) {
    edited()
    setGuestReviewRoom(undefined)
    if (kind === 'photo' && !acceptsVisitPhoto(file)) {
      setFile(undefined)
      setError('Wähle ein JPG-, PNG-, HEIC- oder HEIF-Foto.')
      return
    }
    if (file.size > (kind === 'photo' ? photoLimit : repairImportMaxBytes)) {
      setFile(undefined)
      setError(kind === 'photo' ? 'Wähle ein Foto bis 10 MB.' : 'Wähle ein Video bis 64 MB und höchstens 3 Minuten.')
      return
    }
    setFile(file)
  }
  function reset() {
    edited()
    setSaved(undefined)
    setFile(undefined)
    setVoice(undefined)
    setText('')
    setSubject('')
    setGuestReviewRoom(undefined)
    setReference('')
    setPhase('progress')
    setKind('photo')
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (inFlight.current || !file || !label || recording || (phase === 'after' && !before)) return
    const controller = new AbortController()
    inFlight.current = controller
    setBusy(true)
    setError('')
    const body = new FormData()
    requestId.current ??= crypto.randomUUID()
    body.set('requestId', requestId.current)
    body.set('caseId', scope.caseId)
    body.set('visitId', scope.visitId)
    body.set('phase', phase)
    body.set('subject', label)
    if (phase === 'before' && kind === 'photo' && guestReviewRoom) body.set('guestReviewRoom',guestReviewRoom)
    body.set(kind, file)
    if (text.trim()) body.set('text', text.trim())
    if (kind === 'photo' && voice) body.set('audio', voice)
    if (phase === 'after' && before) body.set('beforeMediaId', before.mediaId)
    try {
      const result = await request<{ ok: boolean; evidence: Evidence }>('/api/crew/jobs/' + encodeURIComponent(jobId) + '/visit-media', {
        method: 'POST', body, signal: controller.signal, headers: { 'x-requested-with': 'crew' },
      })
      if (!result?.ok || !result.evidence?.mediaId) throw new Error('incomplete receipt')
      if (!controller.signal.aborted) {
        setSaved(result.evidence)
        setFile(undefined)
        setVoice(undefined)
        void refresh()
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(uploadError(cause))
        if (cause instanceof HttpError && [401, 403, 404, 409, 410].includes(cause.status)) void refresh()
      }
    } finally {
      inFlight.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  if (saved) return <div className="crew-visit-saved">
    <strong role="status">Beleg gespeichert · {saved.subject}</strong>
    {saved.description && <p>{saved.description}</p>}
    {saved.transcript && <p><b>Gesprochen</b> · {saved.transcript}</p>}
    {saved.visualSummary && <p><b>Im Bild</b> · {saved.visualSummary}</p>}
    <div className="crew-actions"><button type="button" onClick={reset}>Weitere Aufnahme</button><button type="button" onClick={close}>Zum Auftrag</button></div>
  </div>

  const photo = kind === 'photo'
  return <form className="crew-form crew-visit-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>Zeitpunkt</legend>
      <div className="crew-visit-phases">{(Object.keys(phases) as Phase[]).map(p => <label key={p}>
        <input type="radio" name="phase" checked={p === phase} disabled={p === 'after' && !scope.before.length} onChange={() => changePhase(p)}/>{phases[p]}
      </label>)}</div>
    </fieldset>
    {phase === 'after' ? <label>Stelle vom Vorher-Foto
      <select required disabled={busy} value={before?.mediaId ?? ''} onChange={event => changeReference(event.target.value)}>
        <option value="" disabled>Vorher-Foto auswählen</option>
        {scope.before.map((entry, i) => <option key={entry.mediaId} value={entry.mediaId}>{entry.subject}{scope.before.filter(other => other.subject === entry.subject).length > 1 ? ' · Foto ' + (i + 1) : ''}</option>)}
      </select>
    </label> : <label>Stelle oder Bauteil
      <input required maxLength={120} value={subject} disabled={busy} placeholder={cleaning ? 'z. B. Waschbecken im Bad' : 'z. B. Thermostat im Wohnzimmer'} onChange={event => { edited(); setSubject(event.target.value) }}/>
    </label>}
    <fieldset disabled={busy || recording}>
      <legend>Aufnahme</legend>
      {phase !== 'after' && <div className="crew-visit-phases">
        <label><input type="radio" name="kind" checked={photo} onChange={() => changeKind('photo')}/>Foto</label>
        <label><input type="radio" name="kind" checked={!photo} onChange={() => changeKind('video')}/>Video mit Originalton</label>
      </div>}
      {phase === 'after' && <p>Fotografiere dieselbe Stelle möglichst aus dem gleichen Blickwinkel.</p>}
      <div className="crew-file-actions">
        <FilePick label={photo ? 'Foto aufnehmen' : 'Video aufnehmen'} accept={photo ? photoAccept : repairImportAccept} capture select={choose}/>
        <FilePick label="Datei auswählen" accept={photo ? photoAccept : repairImportAccept} select={choose}/>
      </div>
      <small>{photo ? 'JPG, PNG oder HEIC/HEIF · bis 10 MB' : 'MP4, MOV oder WebM · bis 3 Min. und 64 MB'}</small>
      {file && preview && (photo
        ? unpreviewable === preview
          ? <p role="status">{file.name} · ausgewählt. Dieses Gerät kann keine Vorschau anzeigen.</p>
          : <img className="crew-visit-preview" src={preview} alt="Ausgewähltes Einsatzfoto" onError={() => setUnpreviewable(preview)}/>
        : <video className="crew-visit-preview" src={preview} playsInline controls preload="metadata" aria-label="Ausgewähltes Video mit Originalton"/>)}
    </fieldset>
    {phase === 'before' && photo && file && <label>Vorherfoto für den KI-Vergleich im Videoanruf dieses Gasts freigeben
      <select value={guestReviewRoom ?? ''} disabled={busy} onChange={event => {
        edited()
        setGuestReviewRoom(isCrewReviewRoom(event.target.value) ? event.target.value : undefined)
      }}>
        <option value="">Nur im Auftrag verwenden</option>
        <option value="kitchen">Küche</option><option value="bathroom">Bad</option><option value="bedroom">Schlafzimmer</option>
        <option value="living_room">Wohnzimmer</option><option value="dining_room">Esszimmer</option>
        <option value="hallway">Flur</option><option value="balcony">Balkon</option>
      </select>
    </label>}
    <label>Beschreibung (optional)
      <textarea rows={2} maxLength={1500} disabled={busy || recording} value={text} onChange={event => { edited(); setText(event.target.value) }}/>
    </label>
    {photo && <fieldset disabled={busy}>
      <legend>Sprachbeschreibung (optional)</legend>
      <div className="crew-file-actions">
        {mic.state !== 'unsupported' && <button className="crew-link" type="button" aria-pressed={recording} onClick={() => {
          if (recording) mic.release()
          else void mic.press()
        }}>{recording ? 'Aufnahme beenden' : 'Beschreibung einsprechen'}</button>}
        {!recording && <FilePick label="Audiodatei wählen" accept={audioAccept} select={selectVoice}/>}
      </div>
      {recording && <small role="status">{mic.state === 'opening' ? 'Mikrofon wird geöffnet …' : 'Aufnahme läuft · maximal 1 Minute'}</small>}
      {mic.state === 'error' && <p role="alert">Das Mikrofon ist nicht verfügbar. Prüfe die Berechtigung oder wähle eine Audiodatei.</p>}
      {mic.state === 'too_short' && <p role="status">Die Aufnahme war zu kurz. Bitte erneut einsprechen.</p>}
      {audioPreview && <><audio src={audioPreview} controls aria-label="Sprachbeschreibung anhören"/><button type="button" className="crew-link" disabled={recording} onClick={() => { edited(); setVoice(undefined) }}>Audio entfernen</button></>}
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    <div className="crew-actions"><button disabled={!file || !label || busy || recording}>{busy ? 'Wird gespeichert …' : 'Beleg speichern'}</button><button type="button" disabled={busy} onClick={close}>Abbrechen</button></div>
  </form>
}

export function CrewVisitMedia({ jobId, scopes, cleaning, refresh, close }: {
  jobId: string; scopes: VisitMediaScope[]; cleaning: boolean; refresh: () => Promise<void>; close: () => void
}) {
  const [chosen, setChosen] = useState('')
  const scope = scopes.length === 1 ? scopes[0] : scopes.find(item => item.caseId === chosen)
  return <section className="crew-visit" aria-label="Einsatz dokumentieren">
    <h3>Einsatz dokumentieren</h3>
    {scopes.length > 1 && <label className="crew-case-picker">Anliegen
      <select value={scope?.caseId ?? ''} onChange={event => setChosen(event.target.value)}>
        <option disabled value="">Anliegen auswählen</option>
        {scopes.map(item => <option key={item.caseId} value={item.caseId}>{item.caseLabel || item.caseId}</option>)}
      </select>
    </label>}
    {scope ? <VisitForm key={scope.caseId + '/' + scope.visitId} jobId={jobId} scope={scope} cleaning={cleaning} refresh={refresh} close={close}/> :
      <button type="button" className="crew-link" onClick={close}>Zurück zum Auftrag</button>}
  </section>
}
