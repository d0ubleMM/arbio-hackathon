import { useState } from 'react'
import { categoryNames, labelText, ownerLabel, type WorkData } from './workload-api'
import { displayEta, word, type Text } from './api'

export interface ForecastJob {
  kind: 'ticket' | 'action'
  aliases: string[]
  projectedMemberId: string | null
  ticketId: string
  caseIds: string[]
  team: string
  memberId: string | null
  coordination?: { team: string; memberId: string | null }
  category: string
  priority: string
  status: string
  eta: string | null
  earliestStart: string | null
  serviceMinutes: number
  queueMinutes: number
  similarCases?: {
    ticketId: string
    caseId: string
    durationMinutes: number
    measure: 'service' | 'cycle'
    matchReason: 'same_issue_and_work' | 'same_issue' | 'same_team'
    category: string
    team: string
  }[]
  memberSampleCount: number
  sampleCount: number
  basis: 'similar' | 'category' | 'team' | 'default' | 'provided' | 'cycle'
  confidence: 'low' | 'medium' | 'high'
  blocked:
    | 'part'
    | 'access'
    | 'follow_up'
    | 'guest_confirmation'
    | 'capacity'
    | 'overdue'
    | 'waiting_on_prior_job'
    | 'external_approval'
    | null
}
export interface Resource {
  id: string
  label: string
  team: string
  open: number
  active: number
  queued: number
  blocked: number
  remainingMinutes: number
  capacity: number
  nextAvailable: string | null
}
interface Day {
  date: string
  arrived: number
  completed: number
  team?: string
  id?: string | null
  medianServiceMinutes?: number | null
}
export interface Forecast {
  asOf: string
  jobs: ForecastJob[]
  teams: Resource[]
  members: Resource[]
  history: {
    completed: number
    simulatedExcluded: number
    byMember: {
      id: string
      count: number
      medianServiceMinutes: number | null
      medianQueueMinutes: number | null
    }[]
    byDay: Day[]
    byMemberDay: Day[]
    byTeamDay: Day[]
    byTeam: {
      team: string
      count: number
      medianQueueMinutes: number | null
      medianServiceMinutes: number | null
    }[]
  }
}

export function duration(mins: number | null, t: Text) {
  if (mins === null || !Number.isFinite(mins)) return '–'
  const total = Math.max(0, Math.round(mins)),
    hours = Math.floor(total / 60),
    minutes = total % 60
  if (!hours) return `${minutes} min`
  return t(`${hours} Std.${minutes ? ` ${minutes} Min.` : ''}`, `${hours}h${minutes ? ` ${minutes}m` : ''}`)
}

export function etaLabel(job: ForecastJob, t: Text) {
  if (job.eta) return displayEta(job.eta, t)
  switch (job.blocked) {
    case 'part':
      return t('Ersatzteil fehlt', 'Waiting for part')
    case 'access':
      return t('Zutritt klären', 'Access needed')
    case 'follow_up':
      return t('Folgetermin offen', 'Follow-up needed')
    case 'guest_confirmation':
      return t('Bestätigung ausstehend', 'Awaiting confirmation')
    case 'overdue':
      return t('Rückmeldung überfällig', 'Update overdue')
    case 'waiting_on_prior_job':
      return t(
        'Der vorherige Einsatz dauert länger. Das Team schätzt den Abschluss neu.',
        'The previous visit is running late. The team is updating the estimated finish.',
      )
    case 'capacity':
      return t('Keine freie Kapazität', 'No available capacity')
    case 'external_approval':
      return t('Externe Beauftragung ausstehend', 'Awaiting external assignment')
    default:
      return t('Zeit noch offen', 'Time unknown')
  }
}
function confidence(value: ForecastJob['confidence'], t: Text) {
  return value === 'high'
    ? t('Hoch', 'High')
    : value === 'medium'
      ? t('Mittel', 'Medium')
      : t('Gering', 'Low')
}

export function JobEstimate({ job, forecast, t }: { job: ForecastJob; forecast: WorkData; t: Text }) {
  const basis = {
    similar: t('ähnliche Aufträge', 'similar jobs'),
    category: t('Aufträge dieser Kategorie', 'jobs in this category'),
    team: t('Aufträge des Teams', 'jobs by this team'),
    default: t('Planwert', 'Planning default'),
    provided: t('Manuelle Schätzung', 'Manual estimate'),
    cycle: t('ähnliche Aufträge mit bekannter Gesamtdauer', 'similar jobs with known cycle time'),
  }
  const member = forecast.members.find((person) => person.id === job.memberId)
  const projected = forecast.members.find((person) => person.id === job.projectedMemberId)
  return (
    <div className="pl-work-estimate">
      <div className="pl-item-head">
        <strong>
          {job.coordination && t('Einsatzteam · ', 'Field crew · ')}
          {word(job.team, t)}
          {member ? ' · ' + member.label : ''}
        </strong>
        <span className="pl-source">{word(job.status, t)}</span>
      </div>
      {job.coordination && (
        <p className="pl-source">
          {t('Koordination', 'Coordinator')} ·{' '}
          {ownerLabel({ team: job.coordination.team, memberId: job.coordination.memberId ?? undefined }, forecast, t)}
        </p>
      )}
      <dl className="pl-work-facts">
        <div>
          <dt>{t('Geschätzter Abschluss', 'Estimated finish')}</dt>
          <dd>{etaLabel(job, t)}</dd>
        </div>
        <div>
          <dt>{t('Frühester Start', 'Earliest start')}</dt>
          <dd>{job.earliestStart ? displayEta(job.earliestStart, t) : '–'}</dd>
        </div>
        <div>
          <dt>{t('Wartezeit', 'Queue time')}</dt>
          <dd>{job.eta ? duration(job.queueMinutes, t) : '–'}</dd>
        </div>
        <div>
          <dt>{t('Bearbeitungszeit', 'Service time')}</dt>
          <dd>{duration(job.serviceMinutes, t)}</dd>
        </div>
        <div>
          <dt>{t('Vergleichsbasis', 'Basis')}</dt>
          <dd>
            {['default', 'provided'].includes(job.basis)
              ? basis[job.basis]
              : `${job.sampleCount} ${basis[job.basis]}`}
          </dd>
        </div>
        <div>
          <dt>{t('Verlässlichkeit', 'Confidence')}</dt>
          <dd>{confidence(job.confidence, t)}</dd>
        </div>
      </dl>
      {projected && !member && (
        <p className="pl-source">
          {t('Vorgesehen für', 'Projected for')} {projected.label}
        </p>
      )}
      {job.memberSampleCount >= 3 && (
        <p className="pl-source">
          {job.memberSampleCount}{' '}
          {t(
            'vergleichbare Einsätze der Fachkraft berücksichtigt.',
            'similar jobs by this person contributed to this estimate.',
          )}
        </p>
      )}
      <details className="pl-work-evidence">
        <summary>{t('Warum diese Schätzung?', 'Why this estimate?')}</summary>
        {job.similarCases?.length ? (
          <ul>
            {job.similarCases.map((example) => {
              const historic = forecast.cases.find((c) => c.id === example.caseId)
              const title =
                historic?.headline ||
                (categoryNames[example.category]
                  ? labelText(t, categoryNames[example.category])
                  : word(example.category, t))
              const reason =
                example.matchReason === 'same_issue_and_work'
                  ? t('Gleiches Problem und vergleichbare Arbeiten', 'Same issue and comparable work')
                  : example.matchReason === 'same_issue'
                    ? t('Gleiches Problem', 'Same issue')
                    : t('Gleiches Team', 'Same team')
              return (
                <li key={example.ticketId}>
                  <a href={'/staff/' + encodeURIComponent(example.caseId)}>
                    {title}
                    {historic?.unitLabel && ' · ' + historic.unitLabel} ↗
                  </a>
                  <small>
                    {reason} · {duration(example.durationMinutes, t)}{' '}
                    {example.measure === 'service'
                      ? t('Bearbeitungszeit', 'service time')
                      : t('Gesamtdauer', 'cycle time')}
                  </small>
                </li>
              )
            })}
          </ul>
        ) : (
          <p>
            {job.basis === 'provided'
              ? t(
                  'Die Bearbeitungszeit wurde für diese Aufgabe vorgegeben.',
                  'The service time was entered for this action.',
                )
              : job.basis === 'default'
                ? t(
                    'Es liegen keine vergleichbaren Abschlusszeiten vor. Die Prognose verwendet den Planwert des Teams.',
                    'No comparable completion times are available. The forecast uses the team’s planning default.',
                  )
                : t(
                    'Die Vergleichsbasis stammt aus abgeschlossenen Aufträgen.',
                    'The comparison is based on completed jobs.',
                  )}
          </p>
        )}
      </details>
    </div>
  )
}

export function CapacityOverview({ forecast, t }: { forecast: WorkData; t: Text }) {
  const [tab, setTab] = useState<'teams' | 'members'>('teams')
  const resources = forecast[tab]
  const [historyOwner, setHistoryOwner] = useState('')
  const dayRows = historyOwner
    ? tab === 'teams'
      ? forecast.history.byTeamDay.filter((d) => d.team === historyOwner)
      : forecast.history.byMemberDay.filter((d) => d.id === historyOwner)
    : forecast.history.byDay
  function chooseTab(next: typeof tab) {
    setHistoryOwner('')
    setTab(next)
  }
  return (
    <section className="pl-work-capacity" aria-labelledby="pl-capacity-title">
      <div className="pl-work-section-head">
        <h2 id="pl-capacity-title">{t('Auslastung', 'Capacity')}</h2>
        <div className="pl-tabs" role="group" aria-label={t('Auslastung anzeigen für', 'Show capacity for')}>
          <button aria-pressed={tab === 'teams'} onClick={() => chooseTab('teams')}>
            {t('Teams', 'Teams')}
          </button>
          <button aria-pressed={tab === 'members'} onClick={() => chooseTab('members')}>
            {t('Mitarbeitende', 'People')}
          </button>
        </div>
      </div>
      {resources.length ? (
        <div
          className="pl-capacity-list"
          role="table"
          aria-label={t('Aktuelle Auslastung', 'Current workload')}
        >
          <div className="pl-capacity-row pl-capacity-head" role="row">
            {[
              tab === 'teams' ? t('Team', 'Team') : t('Person', 'Person'),
              t('Offene Fälle', 'Open cases'),
              t('Wartend', 'Queued jobs'),
              t('Arbeitsvorrat', 'Work remaining'),
              t('Historische Dauer¹', 'Past service time¹'),
              t('Wieder verfügbar', 'Next available'),
            ].map((label) => (
              <span key={label} role="columnheader">
                {label}
              </span>
            ))}
          </div>
          {resources.map((resource) => {
            const jobs = forecast.jobs.filter((job) =>
              tab === 'teams' ? job.team === resource.team : job.memberId === resource.id,
            )
            const cases = new Set(jobs.flatMap((job) => job.caseIds))
            for (const assignment of forecast.operations.assignments) {
              if (
                (tab === 'teams' ? assignment.team === resource.team : assignment.memberId === resource.id) &&
                forecast.cases.some((cs) => cs.id === assignment.itemId && cs.status !== 'resolved')
              )
                cases.add(assignment.itemId)
            }
            const history =
              tab === 'teams'
                ? forecast.history.byTeam.find((item) => item.team === resource.team)
                : forecast.history.byMember.find((item) => item.id === resource.id)
            return (
              <div className="pl-capacity-row" role="row" key={resource.id}>
                <div role="cell">
                  <strong>{tab === 'teams' ? word(resource.team, t) : resource.label}</strong>
                  <small>
                    {tab === 'members' ? word(resource.team, t) + ' · ' : ''}
                    {resource.active} {t('in Arbeit', 'active')}
                    {resource.blocked > 0 && ` · ${resource.blocked} ${t('blockiert', 'blocked')}`}
                  </small>
                </div>
                <div role="cell">
                  <span className="pl-capacity-mobile">{t('Offene Fälle', 'Open cases')}</span>
                  {cases.size}
                </div>
                <div role="cell">
                  <span className="pl-capacity-mobile">{t('Wartend', 'Queued jobs')}</span>
                  {resource.queued}
                </div>
                <div role="cell">
                  <span className="pl-capacity-mobile">{t('Arbeitsvorrat', 'Work remaining')}</span>
                  {duration(resource.remainingMinutes, t)}
                </div>
                <div role="cell">
                  <span className="pl-capacity-mobile">{t('Historische Dauer¹', 'Past service time¹')}</span>
                  {history?.count ? duration(history.medianServiceMinutes, t) : '–'}
                  {history?.count ? (
                    <small>
                      {history.count} {t('Abschlüsse', 'completed')}
                    </small>
                  ) : null}
                </div>
                <div role="cell">
                  <span className="pl-capacity-mobile">{t('Wieder verfügbar', 'Next available')}</span>
                  {resource.nextAvailable ? displayEta(resource.nextAvailable, t) : '–'}
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <p className="pl-empty">{t('Keine Einträge für diese Ansicht.', 'No entries for this view.')}</p>
      )}
      <p className="pl-source">
        {t('¹ Median der gemessenen Bearbeitungszeit.', '¹ Median observed service time.')}{' '}
        {forecast.history.completed} {t('abgeschlossene Aufträge', 'completed jobs')}
        {forecast.history.simulatedExcluded > 0 &&
          ` · ${forecast.history.simulatedExcluded} ${t('Simulationen ausgenommen', 'simulated jobs excluded')}`}
      </p>
      {forecast.history.byDay.length > 0 && (
        <details className="pl-work-historical">
          <summary>{t('Aufträge nach Tag', 'Daily workload')}</summary>
          <label>
            {t('Verlauf für', 'History for')}
            <select value={historyOwner} onChange={(e) => setHistoryOwner(e.target.value)}>
              <option value="">{t('Alle Teams', 'All teams')}</option>
              {resources.map((r) => (
                <option key={r.id} value={tab === 'teams' ? r.team : r.id}>
                  {tab === 'teams' ? word(r.team, t) : r.label}
                </option>
              ))}
            </select>
          </label>
          {dayRows.length ? (
            <table>
              <thead>
                <tr>
                  <th>{t('Tag (UTC)', 'Day (UTC)')}</th>
                  <th>{t('Eingegangen', 'Received')}</th>
                  <th>{t('Abgeschlossen', 'Completed')}</th>
                </tr>
              </thead>
              <tbody>
                {[...dayRows]
                  .sort((a, b) => b.date.localeCompare(a.date))
                  .map((day) => (
                    <tr key={day.date}>
                      <td>
                        <time dateTime={day.date}>
                          {new Intl.DateTimeFormat(t('de-DE', 'en-GB'), {
                            dateStyle: 'medium',
                            timeZone: 'UTC',
                          }).format(new Date(day.date + 'T12:00:00Z'))}
                        </time>
                      </td>
                      <td>{day.arrived}</td>
                      <td>{day.completed}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          ) : (
            <p className="pl-muted">
              {t('Keine historischen Aufträge für diese Auswahl.', 'No recorded jobs for this selection.')}
            </p>
          )}
        </details>
      )}
    </section>
  )
}
