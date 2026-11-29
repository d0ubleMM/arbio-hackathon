import { useEffect, useRef, useState } from 'react'
import { FieldJobActions } from './FieldJobActions'
import { Chip, Feedback, Loading } from './Common'
import { RepairLessons, RepairHistory, repairFields, repairResults } from './RepairReport'
import { RepairVideo } from './RepairVideo'
import { RepairEvidence } from './RepairEvidence'
import { ScopedVideo } from './ScopedVideo'
import {
  HttpError,
  request,
  useAction,
  usePoll,
  type Language,
  type RepairDraft,
  type RepairFields,
  type RepairResult,
  type TechnicianJob,
  type Text,
} from './api'

function mediaError(error: unknown, t: Text) {
  if (!(error instanceof HttpError)) return
  if (error.status === 410 && error.code === 'recording_expired')
    return t('Die frühere Aufnahme wurde gelöscht. Bitte ein neues Video aufnehmen.', 'The earlier recording has expired. Please record a new video.')
  if (error.status === 409 && error.code === 'recording_already_used')
    return t(
      'Dieses Video wurde bereits für einen Bericht bestätigt. Nimm für diesen Auftrag ein neues Video auf oder wähle eine andere Aufnahme.',
      'This video was already used in a confirmed report. Record a new video for this job or choose a different clip.',
    )
  if (error.status === 408)
    return t('Die Verarbeitung hat zu lange gedauert. Wähle einen kürzeren Videoausschnitt.', 'Processing timed out. Choose a shorter clip.')
  if (error.status === 429)
    return t('Die Verarbeitung ist gerade ausgelastet. Versuche es in einem Moment erneut.', 'Processing is busy. Try again in a moment.')
  if ([400, 413, 415, 422].includes(error.status))
    return t(
      'Das Video konnte nicht verarbeitet werden. Wähle eine MP4-, MOV- oder WebM-Datei bis 3 Minuten und 64 MB.',
      'This video could not be processed. Choose an MP4, MOV or WebM file up to 3 minutes and 64 MB.',
    )
  if ([401, 403, 404, 410].includes(error.status))
    return t(
      'Dieser Auftragslink ist nicht mehr gültig. Bitte das Serviceteam um einen neuen Link.',
      'This job link is no longer valid. Ask the service team for a new one.',
    )
}

function Review({
  draft,
  onUnavailable,
  suspended,
  signal,
  t,
  api,
  saved,
  replace,
  fields,
  setFields,
}: {
  fields: RepairFields
  setFields: (fields: RepairFields) => void
  draft: RepairDraft
  onUnavailable?: () => void
  suspended: boolean
  signal?: AbortSignal
  t: Text
  api: string
  saved: () => void
  replace: () => void
}) {
  const action = useAction()
  const [watch, setWatch] = useState(false)
  const workRequired = fields.result !== 'no_access'
  const canSave = !suspended && fields.result !== 'unknown' && (!workRequired || fields.workPerformed.trim().length > 0)
  useEffect(() => {
    if (action.error instanceof HttpError && [401,403].includes(action.error.status)) onUnavailable?.()
  }, [action.error, onUnavailable])
  const denied = action.error instanceof HttpError && [401, 403, 404, 410].includes(action.error.status)
  async function submit() {
    const body = {
      mediaId: draft.mediaId,
      ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value.trim()])),
    }
    await request(api + '/report', {
      signal,
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!signal?.aborted) saved()
  }
  return (
    <section className="pl-panel pl-repair-review">
      <h2>{t('Bericht prüfen', 'Review report')}</h2>
      <RepairEvidence analysis={draft} t={t} />
      <details className="pl-review-clip" onToggle={(e) => setWatch(e.currentTarget.open)}>
        <summary>
          {t('Video ansehen', 'Watch video')} <small>· {Math.ceil(draft.durationSeconds)} s</small>
        </summary>
        {watch && (
          <ScopedVideo
            url={draft.videoUrl ?? api + '/media/' + encodeURIComponent(draft.mediaId)}
            t={t}
          />
        )}
      </details>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave) void action.run(submit)
        }}
      >
        {repairFields.map(([key, de, en]) => (
          <label key={key}>
            {t(de, en)}
            {key === 'workPerformed' && workRequired ? ' *' : ''}
            <textarea
              required={key === 'workPerformed' && workRequired}
              rows={key === 'workPerformed' ? 3 : 2}
              maxLength={1200}
              value={fields[key]}
              disabled={action.busy}
              onChange={(event) => setFields({ ...fields, [key]: event.target.value })}
            />
          </label>
        ))}
        {draft.outcomeCheck && (
          <p id="repair-outcome-hint" className="pl-outcome-hint">
            {t(
              'Bei einem früheren Einsatz wurde dieses Ergebnis aus der Sprache falsch erkannt. Bitte wähle das Ergebnis selbst.',
              'On an earlier visit, the voice draft misidentified this outcome. Please select the outcome yourself.',
            )}
          </p>
        )}
        <label>
          {t('Reparaturergebnis', 'Repair outcome')} *
          <select
            aria-describedby={draft.outcomeCheck ? 'repair-outcome-hint' : undefined}
            required
            value={fields.result === 'unknown' ? '' : fields.result}
            disabled={action.busy}
            onChange={(e) => setFields({ ...fields, result: e.target.value as RepairResult })}
          >
            <option disabled value="">
              {t('Ergebnis auswählen', 'Select outcome')}
            </option>
            {Object.entries(repairResults)
              .filter(([key]) => key !== 'unknown')
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {t(...label)}
                </option>
              ))}
          </select>
        </label>
        {denied ? (
          <p className="pl-notice" role="alert">
            {mediaError(action.error, t)}
          </p>
        ) : (
          <Feedback t={t} error={action.error} />
        )}
        <div className="pl-actions">
          <button className="pl-button solid" type="submit" disabled={action.busy || !canSave}>
            {action.busy ? t('Wird gespeichert …', 'Saving …') : t('Bericht bestätigen', 'Confirm report')}
          </button>
          <button className="pl-text-button" type="button" disabled={action.busy} onClick={replace}>
            {t('Anderes Video wählen', 'Choose another video')}
          </button>
        </div>
      </form>
    </section>
  )
}

function ScopedTechnicianView({
  token,
  language,
  t,
  prefer,
  embedded = false,
  onUnavailable,
  suspended = false,
  signal,
}: {
  token: string
  language: Language
  t: Text
  prefer?: (language: Language) => void
  embedded?: boolean
  onUnavailable?: () => void
  suspended?: boolean
  signal?: AbortSignal
}) {
  const api = '/api/t/' + encodeURIComponent(token)
  const job = usePoll<TechnicianJob>(api, 20000, 'omit')
  const upload = useAction()
  const submission = useRef<{ blob: Blob; key: string } | undefined>(undefined)
  const [uploaded, setUploaded] = useState<RepairDraft>()
  const [replacing, setReplacing] = useState(false)
  const [finished, setFinished] = useState('')
  const [edit, setEdit] = useState<{ mediaId: string; fields: RepairFields }>()
  const data = job.data
  useEffect(() => {
    if (data?.language === 'de' || data?.language === 'en') prefer?.(data.language)
  }, [data?.language, prefer])
  const draft = uploaded ?? data?.pending
  const unavailable = job.error instanceof HttpError && [401, 403, 404, 410].includes(job.error.status)
  useEffect(() => {
    if (unavailable || (upload.error instanceof HttpError && [401,403].includes(upload.error.status))) onUnavailable?.()
  }, [unavailable, upload.error, onUnavailable])
  const failure = mediaError(upload.error, t)
  async function prepare(blob: Blob) {
    if (submission.current?.blob !== blob) submission.current = { blob, key: crypto.randomUUID() }
    const next = await request<RepairDraft>(api + '/video', {
      signal,
      method: 'POST',
      credentials: 'omit',
      headers: {
        'content-type': blob.type.split(';')[0],
        'content-language': language,
        'idempotency-key': submission.current.key,
      },
      body: blob,
    })
    if (signal?.aborted) return
    if (next.reviewed || data?.reports.some((report) => report.mediaId === next.mediaId)) {
      setFinished(next.mediaId)
      setUploaded(undefined)
      submission.current = undefined
      void job.refresh()
      return
    }
    setUploaded(next)
    submission.current = undefined
    setReplacing(false)
    setFinished('')
  }
  const Container = embedded ? 'section' : 'main'
  const Heading = embedded ? 'h2' : 'h1'
  return (
    <Container className={embedded ? 'crew-repair-detail' : 'pl-main pl-technician'}>
      {unavailable && !finished ? (
        <section className="pl-panel">
          <Heading>{embedded ? t('Auftrag nicht verfügbar', 'Job unavailable') : t('Link nicht verfügbar', 'Link unavailable')}</Heading>
          <p>
            {embedded ? t('Prüfe deine aktuellen Aufträge in der Auftragsliste.', 'Check your current assignments in the job list.') : t(
              'Bitte das Serviceteam um einen neuen Auftragslink.',
              'Ask the service team for a new job link.',
            )}
          </p>
        </section>
      ) : (
        <>
          {!unavailable && <Feedback t={t} error={job.error} retry={job.refresh} />}
          {!data && !job.error && <Loading t={t} />}
          {data && (
            <header className="pl-hero detail">
              <div>
                <p className="pl-eyebrow">{data.unitLabel}</p>
                <Heading>{data.title}</Heading>
                {data.address && <p>{data.address}</p>}
              </div>
            </header>
          )}
          <div className="pl-column">
            {finished && (
              <section id="repair-report" className="pl-panel callout pl-repair-receipt" role="status">
                <h2>{t('Bericht gespeichert', 'Report saved')}</h2>
                <p>
                  {t(
                    'Dein bestätigter Bericht und das Video liegen dem Serviceteam vor.',
                    'The service team has your confirmed report and video.',
                  )}
                </p>
                {data?.canReport && (
                  <button
                    className="pl-button"
                    onClick={() => {
                      setReplacing(true)
                      setFinished('')
                    }}
                  >
                    {t('Weiteren Einsatz dokumentieren', 'Document another visit')}
                  </button>
                )}
              </section>
            )}
            {data && (
              <>
                {data.fieldJob && <section className="pl-panel">
                  <div className="pl-item-head"><h2>{t('Einsatz', 'Field job')}</h2><Chip status={data.fieldJob.status} t={t}/></div>
                  {data.description && <p>{data.description}</p>}
                  <FieldJobActions onUnavailable={onUnavailable} suspended={suspended} signal={signal} embedded={embedded} job={data.fieldJob} api={api} t={t} refresh={job.refresh}/>
                  {data.mayEnter !== undefined && <p className="pl-source">{data.mayEnter
                    ? t('Unbegleiteter Zutritt ist für das aktuelle Besuchsfenster freigegeben.','The guest authorized unattended entry for the current visit window.')
                    : t('Unbegleiteter Zutritt ist derzeit nicht freigegeben.','Unattended entry is currently unauthorized.')}</p>}
                </section>}
                {!!data.lessons.length && (
                  <section className="pl-panel pl-repair-context">
                    <RepairLessons lessons={data.lessons} t={t} />
                  </section>
                )}
                {data.canReport && !finished && <div id="repair-report">
                  {draft && !replacing ? (
                    <Review
                      key={draft.mediaId}
                      draft={draft}
                      onUnavailable={onUnavailable}
                      suspended={suspended}
                      signal={signal}
                      api={api}
                      t={t}
                      fields={edit?.mediaId === draft.mediaId ? edit.fields : draft.draft}
                      setFields={(fields) => setEdit({ mediaId: draft.mediaId, fields })}
                      replace={() => setReplacing(true)}
                      saved={() => {
                        setFinished(draft.mediaId)
                        setUploaded(undefined)
                        submission.current = undefined
                        void job.refresh()
                      }}
                    />
                  ) : (
                    <>
                      <RepairVideo
                        t={t}
                        busy={upload.busy}
                        allowUpload={!suspended}
                        upload={(blob) => { if (!suspended) void upload.run(() => prepare(blob)) }}
                      />
                      {failure ? (
                        <p className="pl-notice" role="alert">
                          {failure}
                        </p>
                      ) : (
                        <Feedback t={t} error={upload.error} />
                      )}
                      {replacing && draft && (
                        <button
                          className="pl-text-button pl-resume-review"
                          disabled={upload.busy}
                          onClick={() => setReplacing(false)}
                        >
                          {t('Zurück zum Entwurf', 'Return to draft')}
                        </button>
                      )}
                    </>
                  )}
                </div>}
                {!data.canReport && !finished && (
                  <p className="pl-muted">
                    {data.fieldJob?.canAccept ? t('Übernimm den Auftrag, um den Einsatz zu dokumentieren.', 'Accept the job to document the work.') : t(
                      'Für diesen Auftrag können keine weiteren Berichte eingereicht werden.',
                      'This job is no longer accepting reports.',
                    )}
                  </p>
                )}
                {!!data.reports.length && (
                  <section className="pl-panel">
                    <RepairHistory reports={data.reports} t={t} />
                  </section>
                )}
              </>
            )}
          </div>
        </>
      )}
    </Container>
  )
}

export function TechnicianView(props: Parameters<typeof ScopedTechnicianView>[0]) {
  return <ScopedTechnicianView key={props.token} {...props} />
}
