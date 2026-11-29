import { useEffect, useRef, useState, type FormEvent } from 'react'
import { HttpError, request, type RepairAnalysis, type RepairResult } from '../pilot/api'
import { RepairEvidence, videoTimestamp } from '../pilot/RepairEvidence'
import { RepairVideo } from '../pilot/RepairVideo'

const outcomes = {
  done: 'Erledigt', partial: 'Teilweise erledigt', needs_part: 'Ersatzteil fehlt',
  no_access: 'Kein Zutritt', wrong_team: 'Anderes Team benötigt', not_done: 'Nicht erledigt',
}
const reportOutcome: Record<RepairResult, string> = {
  fixed: 'done', partial: 'partial', needs_part: 'needs_part', no_access: 'no_access', not_fixed: 'not_done', unknown: '',
}
const german = (de: string) => de

// The observations and spoken account keep their provenance when the technician saves the note.
export function suggestedReportNote({ draft, narration, visual }: RepairAnalysis): string {
  const text = narration === 'extracted' ? [
    draft.workPerformed,
    draft.failureReason && 'Fehlerursache: ' + draft.failureReason,
    draft.part && 'Bauteil: ' + draft.part,
    draft.nextAction && 'Nächster Schritt: ' + draft.nextAction,
  ].filter(Boolean).map(line => 'Laut gesprochenem Bericht: ' + line) : []
  for (const observation of visual?.status === 'observed' ? visual.observations : []) {
    text.push(`Im Bild (${videoTimestamp(observation.atSeconds)}): ${observation.label}`)
  }
  return text.join('\n')
}

export function addSuggestedLines(note: string, suggestion: string) {
  const present = new Set(note.split('\n').map(line => line.trim()))
  const added: string[] = []
  for (const line of suggestion.split('\n')) {
    if (!line || present.has(line.trim())) continue
    present.add(line.trim())
    added.push(line)
  }
  const text = added.length ? [note, ...added].filter(Boolean).join('\n') : note
  return { text, added }
}

// Keep handwritten edits when removing the recording, including corrections to a suggested line.
export function removeSuggestedLines(note: string, added: string[]) {
  const remaining = note.split('\n')
  for (const line of added) {
    const index = remaining.lastIndexOf(line)
    if (index !== -1) remaining.splice(index, 1)
  }
  return remaining.join('\n')
}

type CrewAnalysis = RepairAnalysis & { previewId?: string }
type Attachment = { file: Blob; analysis?: CrewAnalysis; addedLines?: string[]; suggestedOutcome?: string }
type Save = (action: { kind: 'report'; outcome: string; note: string }, file: Blob | undefined, requestId: string, previewId?: string) => Promise<void>

export function CrewReportForm({ jobId, allowVideo, requireCompletionVideo, busy, save, cancel }: {
  jobId: string; allowVideo: boolean; requireCompletionVideo: boolean; busy: boolean; save: Save; cancel: () => void
}) {
  const [choosing, setChoosing] = useState(requireCompletionVideo && allowVideo)
  const [processing, setProcessing] = useState(false)
  const [attachment, setAttachment] = useState<Attachment>()
  const [unprocessed, setUnprocessed] = useState<Blob>()
  const [note, setNote] = useState('')
  const [outcome, setOutcome] = useState('')
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  const missingVideo = requireCompletionVideo && outcome === 'done' && !attachment
  const requestKey = useRef<{ note: string; outcome: string; file?: Blob; id: string } | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  async function prepare(file: Blob) {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setProcessing(true)
    setUnprocessed(undefined)
    setError('')
    try {
      const analysis = await request<CrewAnalysis>('/api/crew/jobs/' + encodeURIComponent(jobId) + '/report-preview', {
        method: 'POST', headers: { 'content-type': file.type.split(';')[0], 'x-requested-with': 'crew', 'content-language': 'de' },
        body: file, signal: current.signal,
      })
      if (current.signal.aborted) return
      const proposal = addSuggestedLines(note, suggestedReportNote(analysis))
      const suggestedOutcome = outcome || analysis.narration !== 'extracted' ? undefined : reportOutcome[analysis.draft.result]
      setNote(proposal.text)
      if (suggestedOutcome) setOutcome(suggestedOutcome)
      setAttachment({ file, analysis, addedLines: proposal.added, suggestedOutcome })
      setChoosing(false)
    } catch (e) {
      if (current.signal.aborted) return
      const status = e instanceof HttpError ? e.status : 0
      if (!status || status === 503 || status === 429) setUnprocessed(file)
      setError(status === 415 || status === 413 || status === 400 ? 'Diese Aufnahme lässt sich nicht verarbeiten. Wähle ein MP4-, MOV- oder WebM-Video bis 3 Minuten und 64 MB.'
        : status === 408 ? 'Die Verarbeitung hat zu lange gedauert. Wähle einen kürzeren Videoausschnitt.'
        : [401, 403, 404, 409].includes(status) ? 'Dieser Auftrag ist für die Auswertung nicht mehr verfügbar. Prüfe die aktuelle Zuweisung.'
        : 'Die Auswertung ist gerade nicht verfügbar. Versuche es erneut oder schreibe den Bericht von Hand.')
    } finally {
      if (!current.signal.aborted) setProcessing(false)
    }
  }

  function removeAttachment() {
    if (attachment?.addedLines) setNote(removeSuggestedLines(note, attachment.addedLines))
    if (outcome === attachment?.suggestedOutcome) setOutcome('')
    requestKey.current = null
    setAttachment(undefined)
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (!outcome || !note.trim() || note.length > 1500 || busy || processing || missingVideo) return
    const file = attachment?.file
    let submission = requestKey.current
    if (!submission || submission.outcome !== outcome || submission.note !== note || submission.file !== file) {
      submission = { outcome, note, file, id: crypto.randomUUID() }
      requestKey.current = submission
    }
    void save({ kind: 'report', outcome, note }, file, submission.id, attachment?.analysis?.previewId)
  }

  if (choosing && allowVideo) return <div className="crew-report-video">
    <RepairVideo t={german} busy={processing} upload={file => void prepare(file)} selectionChanged={() => { setUnprocessed(undefined); setError('') }} />
    {error && <p role="alert">{error}</p>}
    {unprocessed && <button type="button" onClick={() => {
      setAttachment({file: unprocessed}); setUnprocessed(undefined); setError(''); setChoosing(false)
    }}>Video ohne Auswertung anhängen</button>}
    <button type="button" className="crew-link" onClick={() => {
      controller.current?.abort(); setProcessing(false); setUnprocessed(undefined); setError(''); setChoosing(false)
    }}>{note || outcome ? 'Zurück zum Bericht' : 'Bericht von Hand schreiben'}</button>
  </div>

  return <form className="crew-form" onSubmit={submit}>
    {allowVideo && (attachment ? <div className="crew-attachment">
      <strong>{attachment.analysis ? 'Entwurf aus Video · ' + videoTimestamp(attachment.analysis.durationSeconds) + ' Min.' : 'Video angehängt'}</strong>
      {attachment.analysis && <RepairEvidence analysis={attachment.analysis} t={german} />}
      <button type="button" className="crew-link" disabled={busy} onClick={removeAttachment}>Video entfernen</button>
    </div> : <button type="button" className="crew-link" disabled={busy} onClick={() => setChoosing(true)}>Video zum Bericht hinzufügen</button>)}
    <label>Ergebnis<select required value={outcome} onChange={e => setOutcome(e.target.value)} disabled={busy}>
      <option value="" disabled>Ergebnis auswählen</option>
      {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {missingVideo && <p role="status">Zum Abschluss gehört ein Video. Ein kurzer gesprochener Bericht reicht.</p>}
    <label>Was hast du vor Ort festgestellt?<textarea required maxLength={1500} value={note} onChange={e => setNote(e.target.value)} disabled={busy} /></label>
    {note.length > 1500 && <p role="alert">Kürze den Bericht auf höchstens 1500 Zeichen.</p>}
    <div className="crew-actions"><button disabled={busy || missingVideo || !outcome || !note.trim() || note.length > 1500}>{busy ? 'Wird gespeichert …' : 'Bericht bestätigen'}</button>
      <button type="button" onClick={cancel} disabled={busy}>Abbrechen</button></div>
  </form>
}
