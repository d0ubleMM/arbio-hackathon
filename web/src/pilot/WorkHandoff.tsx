import { useRef, useState } from 'react'
import { Feedback } from './Common'
import { post, sessionLabel, useAction, word, type Text } from './api'
import { labelText, operationsUrl, type WorkData } from './workload-api'
import type { ForecastJob } from './WorkloadForecast'

export interface WorkHandoff {
  scope: 'task' | 'conversation'
  transition?: 'requested' | 'accepted' | 'returned'
  ticketId: string
  caseId: string
  at: string
  target: 'agent' | 'human'
  step: 'refresh_forecast' | 'field_work' | 'review'
  actor: 'staff' | 'agent' | 'system'
  actorId?: string
}
const stepNames = {
  refresh_forecast: ['Zeitprognose aktualisieren', 'Refresh forecast'],
  field_work: ['Arbeit vor Ort', 'Field work'],
  review: ['Vorgang prüfen', 'Review the case'],
} as const
export function nextHandoff(data: WorkData, job: ForecastJob) {
  return data.handoffs.filter((h) => [job.ticketId, ...job.aliases].includes(h.ticketId)).at(-1)
}
export function nextLabel(handoff: WorkHandoff | undefined, t: Text) {
  return handoff?.target === 'agent' ? t('Agent', 'AI agent') : t('Mensch', 'Human')
}
function Transfer({
  data,
  job,
  t,
  refresh,
}: {
  data: WorkData
  job: ForecastJob
  t: Text
  refresh: () => Promise<void>
}) {
  const [show, setShow] = useState(false)
  const [step, setStep] = useState<WorkHandoff['step']>('refresh_forecast')
  const [sent, setSent] = useState(false)
  const sending = useAction(),
    requestKey = useRef<{ step: string; id: string } | undefined>(undefined)
  const ticketId = [job.ticketId, ...job.aliases].find((id) => data.handoffEligibleTicketIds?.includes(id))
  const canHandoff = Boolean(ticketId)
  const timeline = data.handoffs.filter(
    (h) => h.scope !== 'conversation' && [job.ticketId, ...job.aliases].includes(h.ticketId),
  )
  const latest = timeline.at(-1)
  const fmt = new Intl.DateTimeFormat(t('de-DE', 'en-GB'), {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  return (
    <section className="pl-work-handoff">
      <div className="pl-work-owner-line">
        <div>
          <small>
            {t('Nächster Schritt', 'Next step')} · {word(job.team, t)}
          </small>
          <strong>
            <span className={'pl-work-actor ' + (latest?.target === 'agent' ? 'agent' : '')}>
              {nextLabel(latest, t)}
            </span>
            {labelText(t, stepNames[latest?.step ?? 'field_work'])}
          </strong>
        </div>
        {canHandoff && (
          <button
            className="pl-text-button"
            aria-expanded={show}
            onClick={() => {
              setShow(!show)
              setSent(false)
            }}
          >
            {t('Übergeben', 'Hand off')}
          </button>
        )}
      </div>
      {show && (
        <form
          className="pl-work-transfer-form"
          onSubmit={(e) => {
            e.preventDefault()
            void sending.run(async () => {
              if (requestKey.current?.step !== step) requestKey.current = { step, id: crypto.randomUUID() }
              await post(
                operationsUrl + '/handoffs',
                {
                  ticketId,
                  target: step === 'refresh_forecast' ? 'agent' : 'human',
                  step,
                  requestId: requestKey.current.id,
                },
                true,
              )
              await refresh()
              requestKey.current = undefined
              setSent(true)
              setShow(false)
            })
          }}
        >
          <label>
            {t('Schritt übergeben an', 'Hand this step to')}
            <select
              value={step}
              onChange={(e) => setStep(e.target.value as WorkHandoff['step'])}
              disabled={sending.busy}
            >
              <option value="refresh_forecast">
                {t('Agent · Zeitprognose aktualisieren', 'AI agent · Refresh forecast')}
              </option>
              <option value="review">{t('Mensch · Vorgang prüfen', 'Human · Review the case')}</option>
              <option value="field_work">{t('Mensch · Arbeit vor Ort', 'Human · Field work')}</option>
            </select>
          </label>
          <button className="pl-button solid" disabled={sending.busy}>
            {sending.busy
              ? t('Übergabe läuft …', 'Handing off …')
              : t('Übergabe bestätigen', 'Confirm handoff')}
          </button>
        </form>
      )}
      <Feedback error={sending.error} t={t} />
      {sent && (
        <p className="pl-success" role="status">
          {t('Übergabe gespeichert.', 'Handoff recorded.')}
        </p>
      )}
      {timeline.length > 0 && (
        <div className="pl-work-transfers">
          <h3>{t('Übergaben', 'Handoff history')}</h3>
          <ol>
            {timeline.map((event, i) => {
              const actor =
                sessionLabel(event.actorId, t) ?? data.roster.find((person) => person.id === event.actorId)?.label ??
                (event.actor === 'agent'
                  ? t('Agent', 'AI agent')
                  : event.actor === 'staff'
                    ? t('Serviceteam', 'Service team')
                    : t('System', 'System'))
              return (
                <li key={event.at + i}>
                  <span>
                    <strong>
                      {actor} → {nextLabel(event, t)}
                    </strong>
                    <small>
                      {labelText(t, stepNames[event.step])}
                      {job.caseIds.length > 1 &&
                        ' · ' + (data.cases.find((c) => c.id === event.caseId)?.unitLabel ?? '')}
                    </small>
                  </span>
                  <time dateTime={event.at}>{fmt.format(new Date(event.at))}</time>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </section>
  )
}
export function WorkHandoffPanel({
  data,
  jobs,
  t,
  refresh,
}: {
  data: WorkData
  jobs: ForecastJob[]
  t: Text
  refresh: () => Promise<void>
}) {
  return (
    <>
      {jobs
        .filter((j) => j.kind === 'ticket')
        .map((job) => (
          <Transfer key={job.ticketId} data={data} job={job} t={t} refresh={refresh} />
        ))}
    </>
  )
}

export function ConversationHandoffs({ data, caseIds, t }: { data: WorkData; caseIds: string[]; t: Text }) {
  const calls = data.handoffs.filter((h) => h.scope === 'conversation' && caseIds.includes(h.caseId))
  if (!calls.length) return null
  return (
    <details className="pl-work-call-transfers">
      <summary>{t('Übergaben im Gästegespräch', 'Guest conversation handoffs')}</summary>
      <ol>
        {calls.map((h, i) => (
          <li key={i}>
            <span>
              {sessionLabel(h.actorId, t) ?? data.roster.find((p) => p.id === h.actorId)?.label ??
                (h.actor === 'staff'
                  ? t('Serviceteam', 'Service team')
                  : h.actor === 'agent'
                    ? t('Agent', 'AI agent')
                    : t('System', 'System'))}{' '}
              ·{' '}
              {h.transition === 'requested'
                ? t('Person angefragt', 'Human assistance requested')
                : h.transition === 'accepted'
                  ? t('Gespräch übernommen', 'Took the conversation')
                  : h.transition === 'returned'
                    ? t('An den Agenten zurückgegeben', 'Returned to the agent')
                    : nextLabel(h, t)}{' '}
              · {data.cases.find((c) => c.id === h.caseId)?.unitLabel}
            </span>{' '}
            <time dateTime={h.at}>
              {new Intl.DateTimeFormat(t('de-DE', 'en-GB'), {
                dateStyle: 'short',
                timeStyle: 'medium',
              }).format(new Date(h.at))}
            </time>
          </li>
        ))}
      </ol>
    </details>
  )
}
