import { useRef, useState } from 'react'
import { Feedback } from './Common'
import {
  displayEta,
  HttpError,
  request,
  sessionLabel,
  useAction,
  word,
  type FieldJob,
  type Text,
} from './api'

export function FieldJobActions({
  job,
  api,
  staff = false,
  signal,
  embedded = false,
  onUnavailable,
  suspended = false,
  t,
  refresh,
}: {
  job: FieldJob
  api: string
  staff?: boolean
  signal?: AbortSignal
  embedded?: boolean
  onUnavailable?: () => void
  suspended?: boolean
  t: Text
  refresh: () => Promise<void>
}) {
  const action = useAction()
  const [attested, setAttested] = useState<number>()
  const requiresConfirmation = staff && !job.queue
  const confirmed = !requiresConfirmation || attested === job.revision
  const [member, setMember] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [outcome, setOutcome] = useState('done')
  const needsVideo = !staff && job.requireCompletionVideo && outcome === 'done'
  const [note, setNote] = useState('')
  const [notice, setNotice] = useState('')
  const retry = useRef<{ body: string; id: string } | undefined>(undefined)
  function submit(fields: Record<string, unknown>, message: string) {
    if (suspended) return
    if (fields.action !== 'assign' && !confirmed) return
    void action.run(async () => {
      setNotice('')
      const body = JSON.stringify({
        revision: job.revision,
        ...(requiresConfirmation && fields.action !== 'assign' && { confirmedByTeam: true }),
        ...fields,
      })
      if (retry.current?.body !== body) retry.current = { body, id: crypto.randomUUID() }
      const headers = new Headers({ 'content-type': 'application/json', 'idempotency-key': retry.current.id })
      if (staff) headers.set('x-requested-with', 'backoffice')
      try {
        await request(api + '/actions', {
          signal,
          method: 'POST',
          credentials: staff ? 'same-origin' : 'omit',
          headers,
          body,
        })
      } catch (error) {
        if (!signal?.aborted && error instanceof HttpError) {
          if ([401,403].includes(error.status)) onUnavailable?.()
          else if (error.status === 409) await refresh()
        }
        throw error
      }
      if (signal?.aborted) return
      retry.current = undefined
      setNotice(message)
      await refresh()
    })
  }
  const validWindow = start && end && Date.parse(start) < Date.parse(end)
  return (
    <div className="pl-field-job">
      <p>
        {t('Zuständig', 'Responsible')} · <strong>{job.assignee ?? word(job.team, t)}</strong>
        {job.queue && <> · {t('Teamwarteschlange', 'Team queue')}</>}
      </p>
      {job.window && (
        <p>
          {t('Besuch', 'Visit')} · {displayEta(job.window.from, t)} – {displayEta(job.window.to, t)}
        </p>
      )}
      {job.recordedBy?.kind === 'staff' && (
        <p>
          {t('Erfasst von', 'Recorded by')} · {sessionLabel(job.recordedBy.staffId, t)}
        </p>
      )}
      {requiresConfirmation && (job.canAccept || job.canReport) && (
        <label className="pl-team-confirm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setAttested(e.target.checked ? job.revision : undefined)}
          />
          {t(
            'Ich habe diese Rückmeldung vom zuständigen Team erhalten.',
            'I received this update from the assigned team.',
          )}
        </label>
      )}
      {job.latestReport && (
        <p>
          {t('Einsatznotiz', 'Work note')} · {job.latestReport}
        </p>
      )}
      {!!job.candidates?.length && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (member)
              submit({ action: 'assign', contractorId: member }, t('Auftrag zugewiesen.', 'Job assigned.'))
          }}
        >
          <label>
            {t('Einsatz zuweisen', 'Assign field work')}
            <select required value={member} onChange={(e) => setMember(e.target.value)}>
              <option value="">
                {t('Teammitglied oder Partner wählen', 'Select a team member or partner')}
              </option>
              {job.candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <button className="pl-button" disabled={suspended || action.busy || !member}>
            {t('Zuweisen', 'Assign job')}
          </button>
        </form>
      )}
      {job.canAccept && (
        <button
          className="pl-button solid"
          disabled={suspended || action.busy || !confirmed}
          onClick={() => submit({ action: 'accepted' }, t('Auftrag übernommen.', 'Job accepted.'))}
        >
          {t('Auftrag übernehmen', 'Accept job')}
        </button>
      )}
      {job.canReport && (
        <>
          <details>
            <summary>
              {job.window
                ? t('Besuch verschieben', 'Reschedule visit')
                : t('Besuch planen', 'Schedule visit')}
            </summary>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (validWindow)
                  submit(
                    {
                      action: 'scheduled',
                      window: { from: new Date(start).toISOString(), to: new Date(end).toISOString() },
                    },
                    t('Termin gespeichert.', 'Visit scheduled.'),
                  )
              }}
            >
              <label>
                {t('Von', 'From')}
                <input
                  required
                  type="datetime-local"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </label>
              <label>
                {t('Bis', 'Until')}
                <input required type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
              </label>
              <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}</small>
              <button className="pl-button" disabled={suspended || action.busy || !confirmed || !validWindow}>
                {t('Termin bestätigen', 'Confirm visit')}
              </button>
            </form>
          </details>
          <details>
            <summary>{t('Ergebnis melden', 'Report outcome')}</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (needsVideo) return
                submit(
                  { action: outcome, ...(note.trim() && { note: note.trim() }) },
                  t('Rückmeldung gespeichert.', 'Outcome recorded.'),
                )
              }}
            >
              <label>
                {t('Ergebnis', 'Outcome')}
                <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                  <option value="done">{t('Erledigt', 'Work completed')}</option>
                  <option value="no_access">{t('Kein Zugang', 'Could not gain access')}</option>
                  {job.team !== 'cleaning' && (
                    <option value="needs_part">
                      {t('Ersatzteil erforderlich', 'Replacement part needed')}
                    </option>
                  )}
                </select>
              </label>
              {needsVideo ? <a className="pl-button" href="#repair-report" onClick={embedded ? event => {
                event.preventDefault()
                const target = document.getElementById('repair-report')
                target?.scrollIntoView()
                target?.querySelector<HTMLElement>('button, textarea, select')?.focus({preventScroll:true})
              } : undefined}>
                {t('Videobericht zum Abschluss', 'Complete with a video report')}
              </a> : <><label>
                {t('Interne Einsatznotiz', 'Internal work note')}
                <textarea maxLength={1200} rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <button className="pl-button" disabled={suspended || action.busy || !confirmed}>
                {t('Rückmeldung speichern', 'Save outcome')}
              </button></>}
            </form>
          </details>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
      <Feedback error={action.error} t={t} />
    </div>
  )
}
