import { useRef, useState } from 'react'
import './workload.css'
import { Feedback, Loading } from './Common'
import { HttpError, displayEta, post, sessionLabel, useAction, usePoll, word, type Text } from './api'
import { ConversationHandoffs, WorkHandoffPanel, nextHandoff, nextLabel } from './WorkHandoff'
import { WorkActivity } from './WorkActivity'
import { WorkloadAction } from './WorkloadActions'
import { CapacityOverview, JobEstimate, etaLabel, type ForecastJob } from './WorkloadForecast'
import {
  labelText,
  categoryNames,
  decisionNames,
  minuteNames,
  jobTitle,
  operationsUrl,
  ownerLabel,
  taskTitle,
  taskStatus,
  workOrderLabel,
  type Meeting,
  type Owner,
  type WorkData,
  type WorkIncident,
  type WorkTask,
} from './workload-api'

type ActionForm = 'assign' | 'decide' | 'task' | 'meeting'
interface WorkItem {
  id: string
  title: string
  location: string
  caseIds: string[]
  jobs: ForecastJob[]
  owner?: Owner
  task?: WorkTask
  incident?: WorkIncident
}
function nextActorForItem(item: WorkItem, data: WorkData, t: Text) {
  const actors = new Set(item.jobs.filter((job) => job.kind === 'ticket').map((job) => nextLabel(nextHandoff(data, job), t)))
  return actors.size > 1 ? t('Je nach Auftrag', 'Varies by work order') : actors.values().next().value
}
function itemsFor(data: WorkData, t: Text) {
  const items: WorkItem[] = []
  const grouped = new Set<string>()
  const explicit = (id: string) => data.operations.assignments.find((a) => a.itemId === id)
  function location(ids: string[]) {
    return Array.from(new Set(data.cases.filter((c) => ids.includes(c.id)).map((c) => c.unitLabel))).join(
      ' · ',
    )
  }
  for (const incident of data.operations.incidents.filter((i) => i.status === 'open')) {
    const jobs = data.jobs.filter(
      (j) => j.kind !== 'action' && [j.ticketId, ...j.aliases].some((id) => incident.ticketIds.includes(id)),
    )
    jobs.forEach((j) => grouped.add(j.ticketId))
    const building =
      data.cases.find((c) => c.buildingId === incident.buildingId)?.buildingLabel ?? incident.buildingId
    items.push({
      id: incident.id,
      title:
        incident.kind === 'hot_water'
          ? t('Warmwasser im Gebäude prüfen', 'Check building hot water')
          : categoryNames[incident.kind]
            ? labelText(t, categoryNames[incident.kind])
            : t('Gebäudevorfall prüfen', 'Review building incident'),
      location: building,
      caseIds: incident.caseIds,
      jobs,
      owner: explicit(incident.id) ?? { team: incident.team },
      incident,
    })
  }
  for (const job of data.jobs) {
    if (grouped.has(job.ticketId)) continue
    const task = data.operations.tasks.find((a) => a.id === job.ticketId)
    items.push({
      id: job.ticketId,
      title: jobTitle(job, data, t),
      location: location(job.caseIds),
      caseIds: job.caseIds,
      jobs: [job],
      owner: explicit(job.ticketId) ?? {
        team: job.coordination?.team ?? job.team,
        memberId: (job.coordination ? job.coordination.memberId : job.memberId) ?? undefined,
      },
      task,
    })
  }
  for (const task of data.operations.tasks) {
    if (task.status !== 'open' || items.some((item) => item.id === task.id)) continue
    const caseIds = task.caseId ? [task.caseId] : []
    items.push({
      id: task.id,
      title: taskTitle(task, t),
      location: location(caseIds),
      caseIds,
      jobs: [],
      owner: explicit(task.id) ?? task,
      task,
    })
  }
  for (const cs of data.cases)
    if (cs.status !== 'resolved' && !items.some((item) => item.caseIds.includes(cs.id)))
      items.push({
        id: cs.id,
        title: cs.headline || t('Gästefall', 'Guest case'),
        location: cs.unitLabel,
        caseIds: [cs.id],
        jobs: [],
        owner: explicit(cs.id),
      })
  return items
}
function MeetingList({ data, t, edit }: { data: WorkData; t: Text; edit: (m: Meeting) => void }) {
  return (
    <section className="pl-work-capacity">
      <div className="pl-work-section-head">
        <h2>{t('Besprechungen', 'Meetings')}</h2>
      </div>
      {data.operations.meetings.length ? (
        [...data.operations.meetings]
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
          .map((meeting: Meeting) => (
            <article className="pl-work-meeting" key={meeting.id}>
              <div>
                <h3>{displayEta(meeting.startedAt, t)}</h3>
                <button className="pl-text-button" onClick={() => edit(meeting)}>{t('Korrigieren', 'Correct meeting')}</button>
                {meeting.revision > 1 && <p className="pl-muted">{t('Korrigiert', 'Corrected')} · {t('Version', 'Version')} {meeting.revision}{meeting.importedBy && ' · ' + (sessionLabel(meeting.importedBy, t) ?? meeting.importedBy)}</p>}
                {meeting.reserveCapacity && <p>{t('Zeit in der Einsatzplanung reserviert', 'Time reserved in the work schedule')}</p>}
                <p className="pl-muted">
                  {meeting.participants.map((p) => ownerLabel(p, data, t)).join(' · ')}
                </p>
              </div>
              {!!meeting.minutes?.length && (
                <ul>
                  {meeting.minutes.map((m) => (
                    <li key={m}>{labelText(t, minuteNames[m])}</li>
                  ))}
                </ul>
              )}
              {meeting.taskIds.length > 0 ? (
                <ul>
                  {data.operations.tasks
                    .filter((task) => meeting.taskIds.includes(task.id))
                    .map((task) => (
                      <li key={task.id}>
                        <strong>{taskTitle(task, t)}</strong> · {ownerLabel(task, data, t)} ·{' '}
                        {taskStatus(task.status, t)}
                      </li>
                    ))}
                </ul>
              ) : (
                <p className="pl-muted">
                  {t('Keine Aufgaben aus dieser Besprechung.', 'No actions from this meeting.')}
                </p>
              )}
            </article>
          ))
      ) : (
        <p className="pl-empty">{t('Noch keine Besprechungen importiert.', 'No meetings imported yet.')}</p>
      )}
    </section>
  )
}

export function Workload({ t, login }: { t: Text; login: () => void }) {
  const state = usePoll<WorkData>(operationsUrl, 6500)
  const [tab, setTab] = useState<'cases' | 'capacity' | 'meetings'>('cases')
  const [selectedId, select] = useState('')
  const [initialCase] = useState(() => new URLSearchParams(location.search).get('case') ?? '')
  const [form, setForm] = useState<ActionForm>()
  const [editMeeting, setEditMeeting] = useState<Meeting>()
  const [formItem, setFormItem] = useState<WorkItem>()
  const [recommendation, setRecommendation] = useState<{ team: string; itemId: string }>()
  const detail = useRef<HTMLElement>(null)
  const [term, setTerm] = useState('')
  const [success, setSuccess] = useState<'change' | 'meeting' | 'correction' | 'complete'>()
  const complete = useAction(),
    key = useRef<{ itemId: string; id: string } | undefined>(undefined)
  const data = state.data
  const items = data ? itemsFor(data, t) : []
  const needle = term.trim().toLocaleLowerCase()
  const visible = items.filter((item) =>
    [item.title, item.location, item.owner && data ? ownerLabel(item.owner, data, t) : ''].some((value) =>
      value.toLocaleLowerCase().includes(needle),
    ),
  )
  const item =
    visible.find((i) => i.id === selectedId) ??
    visible.find((i) => i.caseIds.includes(initialCase)) ??
    visible[0]
  function open(mode: ActionForm, meeting?: Meeting) {
    setEditMeeting(meeting)
    setFormItem(mode === 'meeting' ? undefined : item)
    setSuccess(undefined)
    setRecommendation(undefined)
    setForm(mode)
  }
  function changeTab(next: typeof tab) {
    setSuccess(undefined)
    setTab(next)
  }
  async function completeTask(id: string) {
    if (key.current?.itemId !== id) key.current = { itemId: id, id: crypto.randomUUID() }
    await post(
      operationsUrl + '/decisions',
      { kind: 'complete', itemId: id, requestId: key.current.id },
      true,
    )
    key.current = undefined
    setSuccess('complete')
    await state.refresh()
  }
  const itemIds = item
    ? new Set([item.id, ...item.caseIds, ...item.jobs.flatMap((job) => [job.ticketId, ...job.aliases])])
    : new Set<string>()
  const tasks =
    data?.operations.tasks.filter(
      (task) =>
        task.id !== item?.id &&
        ((!!task.caseId && itemIds.has(task.caseId)) || (!!task.ticketId && itemIds.has(task.ticketId))),
    ) ?? []
  const suggestion = data?.operations.ownerSuggestions?.find((s) => itemIds.has(s.itemId))
  const decisions =
    data?.operations.decisions
      .filter((event) => itemIds.has(event.itemId))
      .sort((a, b) => b.at.localeCompare(a.at)) ?? []
  return (
    <main className="pl-main pl-workload">
      <a className="pl-back" href="/">
        ← {t('Posteingang', 'Inbox')}
      </a>
      <header className="pl-hero">
        <div>
          <h1>{t('Einsatzplanung', 'Workload')}</h1>
        </div>
        {data && (
          <button className="pl-button" onClick={() => open('meeting')}>
            {t('Besprechung importieren', 'Import meeting')} ↗
          </button>
        )}
      </header>
      {state.error instanceof HttpError && state.error.status === 401 ? (
        <p className="pl-notice" role="alert">
          {t('Deine Sitzung ist abgelaufen.', 'Your session expired.')}{' '}
          <button className="pl-text-button" onClick={login}>
            {t('Anmelden', 'Sign in')}
          </button>
        </p>
      ) : (
        <Feedback error={state.error} t={t} retry={state.refresh} />
      )}
      {!data && !state.error && <Loading t={t} />}
      {data && (
        <>
          <nav className="pl-work-nav" aria-label={t('Einsatzplanung', 'Workload')}>
            <div className="pl-tabs">
              <button aria-pressed={tab === 'cases'} onClick={() => changeTab('cases')}>
                {t('Fälle & Aufgaben', 'Cases & actions')}
              </button>
              <button aria-pressed={tab === 'capacity'} onClick={() => changeTab('capacity')}>
                {t('Auslastung', 'Capacity')}
              </button>
              <button aria-pressed={tab === 'meetings'} onClick={() => changeTab('meetings')}>
                {t('Besprechungen', 'Meetings')}
              </button>
            </div>
            <time className="pl-source" dateTime={data.asOf}>
              {t('Stand', 'As of')} {displayEta(data.asOf, t)}
            </time>
          </nav>
          {success && (
            <p className="pl-success" role="status">
              {success === 'complete'
                ? t('Aufgabe abgeschlossen.', 'Action completed.')
                : success === 'meeting'
                  ? t('Besprechung importiert.', 'Meeting imported.')
                  : success === 'correction' ? t('Besprechung korrigiert.', 'Meeting corrected.') : t('Änderung gespeichert.', 'Change saved.')}
            </p>
          )}
          <Feedback error={complete.error} t={t} />
          {tab === 'capacity' ? (
            <CapacityOverview forecast={data} t={t} />
          ) : tab === 'meetings' ? (
            <MeetingList data={data} t={t} edit={(m) => open('meeting', m)} />
          ) : (
            <div className="pl-work-split">
              <section className="pl-work-queue">
                <div className="pl-work-queue-head">
                  <h2>{t('Offene Arbeit', 'Open work')}</h2>
                  <small>{items.length}</small>
                </div>
                {items.length > 0 && (
                  <input
                    className="pl-search"
                    type="search"
                    placeholder={t('Fall, Gebäude oder Person …', 'Case, building or person …')}
                    aria-label={t('Arbeit durchsuchen', 'Search work')}
                    value={term}
                    onChange={(e) => setTerm(e.target.value)}
                  />
                )}
                <div className="pl-work-entries">
                  {visible.map((row) => (
                    <button
                      className="pl-work-entry"
                      key={row.id}
                      aria-pressed={row.id === item?.id}
                      onClick={() => {
                        select(row.id)
                        setSuccess(undefined)
                        if (matchMedia('(max-width:780px)').matches)
                          requestAnimationFrame(() => detail.current?.scrollIntoView({ block: 'start' }))
                      }}
                    >
                      {row.location && <small>{row.location}</small>}
                      <strong>{row.title}</strong>
                      <span>
                        {row.incident
                          ? `${row.caseIds.length} ${t('Fälle im Gebäude', 'cases in building')}`
                          : row.owner
                            ? ownerLabel(row.owner, data, t)
                            : t('Zuständigkeit offen', 'Unassigned')}
                      </span>
                      {row.jobs[0]?.kind === 'ticket' && (
                        <span className="pl-work-next">
                          {t('Nächster Schritt', 'Next step')} ·{' '}
                          {nextActorForItem(row, data, t)}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
                {!visible.length && (
                  <p className="pl-empty">
                    {term
                      ? t('Keine Treffer.', 'No matches.')
                      : t('Aktuell keine offenen Fälle oder Aufgaben.', 'No open cases or actions.')}
                  </p>
                )}
              </section>
              {item && (
                <section className="pl-panel pl-work-detail" ref={detail} key={item.id}>
                  <header>
                    <p className="pl-eyebrow">
                      {item.incident
                        ? t('Gebäudevorfall', 'Building incident')
                        : item.task
                          ? t('Aufgabe', 'Action')
                          : t('Fallplanung', 'Case planning')}
                      {item.location && ' · ' + item.location}
                    </p>
                    <h2>{item.title}</h2>
                  </header>
                  {item.incident && (
                    <p className="pl-work-group-note">
                      {item.caseIds.length}{' '}
                      {item.incident.kind === 'hot_water'
                        ? t(
                            'Fälle mit Warmwasserproblemen im selben Gebäude',
                            'cases with hot-water issues in the same building',
                          )
                        : t('betroffene Fälle im selben Gebäude', 'affected cases in the same building')}{' '}
                      ·{' '}
                      {item.incident.confidence === 'corroborated'
                        ? t('Zusammenhang belegt', 'Corroborated')
                        : t('Zusammenhang wahrscheinlich', 'Probable connection')}
                    </p>
                  )}
                  <div className="pl-work-owner-line">
                    <div>
                      <small>{t('Verantwortlich', 'Responsible owner')}</small>
                      <strong>
                        {item.owner
                          ? ownerLabel(item.owner, data, t)
                          : t('Noch nicht zugewiesen', 'Unassigned')}
                      </strong>
                    </div>
                    <button className="pl-text-button" onClick={() => open('assign')}>
                      {t('Zuweisung ändern', 'Reassign')}
                    </button>
                  </div>
                  {suggestion && (
                    <div className="pl-work-suggestion">
                      <p>
                        <strong>
                          {t('Teamvorschlag', 'Suggested team')} · {word(suggestion.team, t)}
                        </strong>
                        <small>
                          {suggestion.sampleCount}{' '}
                          {t(
                            'vergleichbare abgeschlossene Aufträge mit bestätigter Zuständigkeit.',
                            'comparable completed jobs with a recorded owner.',
                          )}
                        </small>
                      </p>
                      <button
                        className="pl-text-button"
                        onClick={() => {
                          open('assign')
                          setRecommendation(suggestion)
                        }}
                      >
                        {t('Vorschlag prüfen', 'Review suggestion')}
                      </button>
                    </div>
                  )}
                  <ConversationHandoffs data={data} caseIds={item.caseIds} t={t} />
                  {item.jobs.map((job) => (
                    <section className="pl-work-order" key={job.ticketId}>
                      {item.jobs.length > 1 && <h3>{workOrderLabel(job, data, t)}</h3>}
                      <WorkHandoffPanel data={data} jobs={[job]} t={t} refresh={state.refresh} />
                      <JobEstimate job={job} forecast={data} t={t} />
                    </section>
                  ))}
                  {!item.jobs.length && (
                    <p className="pl-muted">
                      {t(
                        'Für diesen Vorgang gibt es noch keine Zeitprognose.',
                        'No completion forecast is available for this item yet.',
                      )}
                    </p>
                  )}
                  <div className="pl-actions">
                    <button className="pl-button" onClick={() => open('decide')}>
                      {t('Entscheidung festhalten', 'Log decision')}
                    </button>
                    <button className="pl-button" onClick={() => open('task')}>
                      {t('Aufgabe anlegen', 'Create follow-up')}
                    </button>
                    {item.task?.status === 'open' && (
                      <button
                        className="pl-button solid"
                        disabled={complete.busy}
                        onClick={() => void complete.run(() => completeTask(item.id))}
                      >
                        {t('Aufgabe abschließen', 'Complete action')}
                      </button>
                    )}
                  </div>
                  {tasks.length > 0 && (
                    <section className="pl-work-sub">
                      <h3>{t('Zugehörige Aufgaben', 'Linked actions')}</h3>
                      <ul>
                        {tasks.map((task) => (
                          <li key={task.id}>
                            <div>
                              <strong>{taskTitle(task, t)}</strong>
                              <small>
                                {ownerLabel(task, data, t)}
                                {task.dueAt && ' · ' + displayEta(task.dueAt, t)}
                              </small>
                            </div>
                            {task.status !== 'open' ? (
                              <small>{taskStatus(task.status, t)}</small>
                            ) : (
                              <button
                                className="pl-text-button"
                                disabled={complete.busy}
                                onClick={() => void complete.run(() => completeTask(task.id))}
                              >
                                {t('Abschließen', 'Complete')}
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {decisions.length > 0 && (
                    <section className="pl-work-sub">
                      <h3>{t('Entscheidungen', 'Decisions')}</h3>
                      <ul>
                        {decisions.map((decision, index) => (
                          <li key={index}>
                            <div>
                              <strong>{labelText(t, decisionNames[decision.decision])}</strong>
                              <small>
                                {ownerLabel(decision, data, t)} · {sessionLabel(decision.by, t) ?? decision.by}
                              </small>
                            </div>
                            <time>{displayEta(decision.at, t)}</time>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  <WorkActivity data={data} ids={new Set([...itemIds, ...tasks.map((a) => a.id)])} t={t} />
                  {item.caseIds.length > 0 && (
                    <div className="pl-work-links">
                      {data.cases
                        .filter((cs) => item.caseIds.includes(cs.id))
                        .map((cs) => (
                          <a key={cs.id} href={'/staff/' + encodeURIComponent(cs.id)}>
                            {t('Zum Fall', 'Open case')} · {cs.unitLabel} ↗
                          </a>
                        ))}
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
          {form && (
            <WorkloadAction
              key={form + (editMeeting?.id ?? formItem?.id ?? '')}
              meeting={editMeeting}
              mode={form}
              t={t}
              data={data}
              itemId={recommendation?.itemId ?? formItem?.id}
              owner={recommendation ? { team: recommendation.team } : formItem?.owner}
              jobs={formItem?.jobs}
              caseId={formItem?.caseIds.length === 1 ? formItem.caseIds[0] : undefined}
              close={() => { setForm(undefined); void state.refresh() }}
              done={() => {
                setSuccess(form === 'meeting' ? (editMeeting ? 'correction' : 'meeting') : 'change')
                if (form === 'meeting') setTab('meetings')
                setForm(undefined)
                void state.refresh()
              }}
            />
          )}
        </>
      )}
    </main>
  )
}
