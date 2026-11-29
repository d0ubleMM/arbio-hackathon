import { useEffect, useRef, useState } from 'react'
import { VoiceHandover } from '../voice/VoiceHandover'
import { AppointmentStatus } from './Appointment'
import { StaffEntryStatus } from './EntryConsent'
import { TechnicianOffer } from './TechnicianOffer'
import { FieldJobActions } from './FieldJobActions'
import { StaffRepair } from './RepairReport'
import { Workload } from './Workload'
import { StaffServiceQuestions } from './ServiceActions'
import { Chip, Feedback, Loading, Modal, ShareLink, Transcript } from './Common'
import {
  displayEta,
  HttpError,
  post,
  privateLink,
  sessionLabel,
  useAction,
  usePoll,
  word,
  type Desk,
  type Language,
  type StaffCase,
  type Text,
} from './api'

export function Login({ t, signedIn }: { t: Text; signedIn: () => void }) {
  const [code, setCode] = useState('')
  const action = useAction()
  return (
    <main className="pl-login">
      <div className="pl-login-art" aria-hidden="true">
        <div className="pl-window">
          <i />
          <i />
          <i />
        </div>
      </div>
      <div className="pl-login-form">
        <p className="pl-eyebrow">{t('Interner Zugang', 'Staff access')}</p>
        <h1>{t('Willkommen im Team.', 'Welcome to the service desk.')}</h1>
        <p className="pl-lede">
          {t('Melde dich mit dem Zugangscode deines Teams an.', 'Sign in with your team passcode.')}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void action.run(async () => {
              await post('/api/pilot/login', { passcode: code }, true)
              setCode('')
              signedIn()
            })
          }}
        >
          <label>
            {t('Team-Zugangscode', 'Team passcode')}
            <input
              type="password"
              required
              maxLength={512}
              autoComplete="current-password"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <Feedback error={action.error} t={t} />
          <button disabled={action.busy || !code} className="pl-button solid">
            {t('Anmelden', 'Sign in')} <span aria-hidden="true">→</span>
          </button>
        </form>
      </div>
    </main>
  )
}

function CreateCase({
  shareOrigin, reservations,
  language,
  t,
  done,
  close,
}: {
  shareOrigin?: string
  reservations: Desk['reservations']
  language: Language
  t: Text
  done: () => void
  close: () => void
}) {
  const [reservationId, setReservation] = useState(''),
    [guestLang, setGuestLang] = useState(language)
  const requestKey = useRef<{ selection: string; key: string } | undefined>(undefined)
  const [created, setCreated] = useState<{ id: string; link: string }>()
  const action = useAction()
  return (
    <Modal
      t={t}
      title={created ? t('Fall eröffnet', 'Case opened') : t('Neuen Fall eröffnen', 'Open a new case')}
      close={close}
    >
      {created ? (
        <>
          <ShareLink link={created.link} t={t} />
          <a href={'/staff/' + encodeURIComponent(created.id)} className="pl-back">
            {t('Zum Fall', 'View case')} →
          </a>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void action.run(async () => {
              const selection = JSON.stringify([reservationId, guestLang])
              if (requestKey.current?.selection !== selection)
                requestKey.current = { selection, key: crypto.randomUUID() }
              const res = await post<{ caseId: string; guestUrl: string }>(
                '/api/pilot/cases',
                { reservationId, language: guestLang },
                true,
                requestKey.current.key,
              )
              setCreated({ id: res.caseId, link: privateLink(res.guestUrl, '/g/', shareOrigin) })
              done()
            })
          }}
        >
          <label>
            {t('Buchung', 'Reservation')}
            <select value={reservationId} required onChange={(e) => setReservation(e.target.value)}>
              <option value="" disabled>
                {t('Buchung auswählen', 'Select a reservation')}
              </option>
              {reservations.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.unitLabel} · {r.buildingLabel} · {r.id}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('Sprache des Gastes', 'Guest language')}
            <select value={guestLang} onChange={(e) => setGuestLang(e.target.value as Language)}>
              <option value="de">Deutsch</option>
              <option value="en">English</option>
            </select>
          </label>
          <Feedback t={t} error={action.error} />
          <button className="pl-button solid" disabled={!reservationId || action.busy}>
            {t('Fall und Gästelink erstellen', 'Create case and guest link')}
          </button>
        </form>
      )}
    </Modal>
  )
}

export function StaffWorkspace({
  id, workload, t, language, login,
}: {
  id?: string
  workload?: boolean
  t: Text
  language: Language
  login: () => void
}) {
  const desk = usePoll<Desk>('/api/pilot/desk')
  if (desk.error instanceof HttpError && desk.error.status === 401) return <Login t={t} signedIn={login} />
  const calls = desk.data?.ownershipUnavailable ? [] : desk.data?.cases.filter((c) => !c.mainCaseId && (c.phase === 'waiting' || c.claimable) && c.id !== id) ?? []
  const inCall = desk.data?.cases.some((c) => c.id === id && c.phase === 'staff')
  return (
    <>
      <div className="pl-incoming" aria-live="polite" aria-relevant="additions">
        {calls.length > 0 && (
          <ul className="pl-message" aria-label={t('Eingehende Gästeanrufe', 'Incoming guest calls')}>
            {calls.map((c) => (
              <li key={c.id}>
                <span>
                  <strong>{c.claimable
                    ? c.phase === 'staff' ? t('Anruf braucht eine neue Ansprechperson', 'Call needs a new operator') :
                      t('Gesprächsnachbereitung übernehmen', 'Call review needs an operator')
                    : t('Eingehender Gästeanruf', 'Incoming guest call')}</strong>
                  <small>{c.unitLabel} · {c.headline}</small>
                </span>
                <a
                  className="pl-button"
                  href={'/staff/' + encodeURIComponent(c.id)}
                  target={inCall ? '_blank' : undefined}
                  rel={inCall ? 'noreferrer' : undefined}
                  aria-label={t('Zum Gespräch', 'View call') + ' · ' + c.unitLabel + (inCall ? t(' (neuer Tab)', ' (new tab)') : '')}
                >
                  {t('Zum Gespräch', 'View call')} <span aria-hidden="true">{inCall ? '↗' : '→'}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
      {workload ? (
        <Workload t={t} login={login} />
      ) : id ? (
        <StaffDetail id={id} language={language} t={t} login={login} />
      ) : (
        <DeskInbox t={t} language={language} desk={desk} />
      )}
      {desk.data?.staffActor && <footer className="pl-message pl-source" title={desk.data.staffActor}>
        {sessionLabel(desk.data.staffActor, t)}
      </footer>}
    </>
  )
}

export { StaffWorkspace as DeskView }

function DeskInbox({
  t, language, desk,
}: {
  t: Text
  language: Language
  desk: ReturnType<typeof usePoll<Desk>>
}) {
  const [tab, setTab] = useState<'all' | 'team'>('all'),
    [term, setTerm] = useState(''),
    [creating, setCreating] = useState(false)
  const data = desk.data
  useEffect(() => {
    if (data?.ownershipUnavailable) setCreating(false)
  }, [data?.ownershipUnavailable])
  const needle = term.trim().toLocaleLowerCase(language)
  const teamCases =
    data?.cases.filter(
      (c) => c.claimable || ['waiting', 'staff'].includes(c.phase) || ['waiting_staff', 'handed_over'].includes(c.status),
    ) ?? []
  const cases = (tab === 'team' ? teamCases : (data?.cases ?? [])).filter((c) =>
    [c.headline, c.unitLabel, word(c.status, t), word(c.phase, t)].some((x) =>
      x?.toLocaleLowerCase(language).includes(needle),
    ),
  )
  return (
    <main className="pl-main">
      <header className="pl-hero">
        <div>
          <p className="pl-eyebrow">{t('Teamarbeitsplatz', 'Team workspace')}</p>
          <h1>{t('Posteingang', 'Inbox')}</h1>
        </div>
        <div className="pl-actions">
          <a className="pl-button" href="/practice">{t('Übungsanruf', 'Practice call')}</a>
          <a className="pl-button" href="/workload">{t('Einsatzplanung', 'Workload')} ↗</a>
          {!data?.ownershipUnavailable && <button
            className="pl-button solid"
            disabled={!data?.reservations.length}
            onClick={() => setCreating(true)}
          >
            <span aria-hidden="true">＋</span>
            {t('Fall eröffnen', 'Open case')}
          </button>}
        </div>
      </header>
      {data?.source && (
        <p className="pl-source">
          {t('Buchungsdaten', 'Reservation data')} · {word(data.source, t)}
        </p>
      )}
      {data?.ownershipUnavailable && <p className="pl-message" role="status">
        {t('Die Zuständigkeit wird geprüft. Du kannst bestehende Fälle lesen. Neue Fälle lassen sich im Moment nicht eröffnen.',
          'Case ownership is being checked. You can read existing cases. Opening new cases is temporarily unavailable.')}
      </p>}
      <Feedback error={desk.error} t={t} retry={desk.refresh} />
      {!data && !desk.error && <Loading t={t} />}
      {data && (
        <section className="pl-ledger">
          <div className="pl-toolbar">
            <div className="pl-tabs">
              <button aria-pressed={tab === 'all'} onClick={() => setTab('all')}>
                {t('Alle Fälle', 'All cases')} <span>{data.cases.length}</span>
              </button>
              <button aria-pressed={tab === 'team'} onClick={() => setTab('team')}>
                {t('Beim Team', 'With the team')} <span>{teamCases.length}</span>
              </button>
            </div>
            <input
              className="pl-search"
              type="search"
              aria-label={t('Liste durchsuchen', 'Search list')}
              placeholder={t('Liste durchsuchen …', 'Search list …')}
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
          </div>
          <div className="pl-list">
            <div aria-hidden="true" className="pl-row headings">
              <span>{t('Fall', 'Case')}</span>
              <span>{t('Unterkunft', 'Apartment')}</span>
              <span>Status</span>
              <span />
            </div>
            {cases.map((c) => (
              <a className="pl-row" key={c.id} href={'/staff/' + encodeURIComponent(c.id)}>
                <strong>{c.headline || t('Neuer Gästefall', 'New guest case')}</strong>
                <span className="pl-row-meta">{c.unitLabel}</span>
                {c.mainCaseId ? <span>{t('Im Hauptsystem', 'In main system')}</span> :
                  <Chip status={c.phase === 'waiting' || c.phase === 'staff' ? c.phase : c.status} t={t} />}
                <span className="pl-arrow" aria-hidden="true">
                  ↗
                </span>
              </a>
            ))}
            {!cases.length && (
              <p className="pl-empty">
                {needle
                  ? t('Keine passenden Fälle.', 'No matching cases.')
                  : t(
                      'Sobald du einen Fall eröffnest, erscheint er hier.',
                      'When you open a case, it appears here.',
                    )}
              </p>
            )}
          </div>
        </section>
      )}
      {creating && data && !data.ownershipUnavailable && (
        <CreateCase
          shareOrigin={data?.shareOrigin}
          reservations={data.reservations}
          language={language}
          t={t}
          done={() => void desk.refresh()}
          close={() => setCreating(false)}
        />
      )}
    </main>
  )
}

export function StaffDetail({
  id,
  t,
  language,
  login,
}: {
  id: string
  t: Text
  language: Language
  login: () => void
}) {
  const api = '/api/pilot/cases/' + encodeURIComponent(id),
    record = usePoll<StaffCase>(api),
    share = useAction(), wifiAction = useAction()
  const [link, setLink] = useState(''),
    [showLink, setShowLink] = useState(false)
  const data = record.data
  if (record.error instanceof HttpError && record.error.status === 401)
    return <Login t={t} signedIn={login} />
  if (data?.mainCaseId || data?.ownershipUnavailable) return (
    <main className="pl-main">
      <a className="pl-back" href="/">← {t('Posteingang', 'Inbox')}</a>
      <h1>{data.mainCaseId ? t('Das Hauptsystem betreut diesen Fall', 'Handled in the main system') :
        data.headline || t('Gästefall', 'Guest case')}</h1>
      {data.mainCaseId && <p>{data.headline}</p>}
      {data.ownershipUnavailable && <p role="status">{t('Die Zuständigkeit ist im Moment nicht verfügbar. Der Verlauf bleibt lesbar.',
        'Case ownership is temporarily unavailable. You can still read the conversation.')}</p>}
      {data.mainCaseId && data.mainCaseUrl && <a className="pl-button primary" href={data.mainCaseUrl}>
        {t('Hauptfall öffnen', 'Open main case')} ↗
      </a>}
      {data.questions.length > 0 && <section className="pl-panel">
        <h2>{t('Offene Rückfragen', 'Open questions')}</h2>
        <ul>{data.questions.map(q => <li key={q.id}>{q.text}</li>)}</ul>
        {!data.ownershipUnavailable && <a className="pl-button" href={'/workload?case=' + encodeURIComponent(id)}>
          {t('In der Einsatzplanung bearbeiten', 'Review in workload planning')} ↗
        </a>}
      </section>}
      <Transcript messages={data.transcript} t={t} />
    </main>
  )
  return (
    <main className="pl-main">
      <a className="pl-back" href="/">
        ← {t('Posteingang', 'Inbox')}
      </a>
      <Feedback error={record.error} t={t} retry={record.refresh} />
      {!data && !record.error && <Loading t={t} />}
      {data && (
        <>
          <header className="pl-hero detail">
            <div>
              <p className="pl-eyebrow">{data.unitLabel}</p>
              <h1>{data.headline || t('Gästefall', 'Guest case')}</h1>
            </div>
            <div className="pl-actions">
              <a className="pl-button" href={'/workload?case=' + encodeURIComponent(id)}>{t('Einsatzplanung', 'Workload')} ↗</a>
              <button
                className="pl-button"
                disabled={share.busy}
                onClick={() =>
                  void share.run(async () => {
                    if (!link) {
                      const r = await post<{ guestUrl: string }>(api + '/invite', {}, true)
                      setLink(privateLink(r.guestUrl, '/g/', data.shareOrigin))
                    }
                    setShowLink(true)
                  })
                }
              >
                {t('Gästelink teilen', 'Share guest link')} ↗
              </button>
            </div>
          </header>
          <Feedback error={share.error} t={t} />
          <div className="pl-split">
            <div className="pl-column">
              <VoiceHandover caseId={id} basePath={api + '/call'} language={language} onPhaseChange={record.refresh} />
              <section className="pl-panel">
                <h2>{t('Gesprächsverlauf', 'Conversation')}</h2>
                <Transcript messages={data.transcript} t={t} />
              </section>
            </div>
            <aside className="pl-column">
              <StaffServiceQuestions key={api} questions={data.questions} api={api} language={language} t={t} refresh={record.refresh} />
              <section className="pl-panel">
                <h2>{t('Auftragsstatus', 'Job status')}</h2>
                {data.jobs.length ? (
                  <ul className="pl-jobs">
                    {data.jobs.map((j) => (
                      <li key={j.id}>
                        <div className="pl-item-head">
                          <strong>{j.title}</strong>
                          <Chip status={j.status} t={t} />
                        </div>
                        <small>{word(j.team, t)}</small>
                        {j.wifiDiagnostics?.map(line => <p key={line}>{line}</p>)}
                        {j.externalId && (
                          <p>
                            {j.ticketSource === 'operational' ? t('Auftragsnummer','Job reference') : t('Externe Referenz', 'External reference')} · {j.externalId}
                          </p>
                        )}
                        {j.eta && (
                          <p>
                            {t('Voraussichtlich vor Ort', 'Expected on site')} · {displayEta(j.eta, t)}
                          </p>
                        )}
                        {j.ticketSource && (
                          <span className="pl-source">
                            {j.ticketSource === 'simulated'
                              ? t('Simulierte Rückmeldung', 'Simulated update')
                              : j.ticketSource === 'operational' ? t('Arbio · Einsatzteam','Arbio · Field team') : j.ticketSource === 'internal' ? t('Arbio · Zentrales Serviceteam','Arbio · Central operations') : j.wifiDiagnostics && !j.externalId
                                ? t('Übermittlung an externes Ticketsystem ausstehend','Pending external ticket acknowledgement') : t('Externes Ticketsystem', 'External ticket system')}
                          </span>
                        )}
                        {j.ticketSource === 'internal' && j.wifiRevision !== undefined && ['open','accepted'].includes(j.status) && (
                          <div>
                            {j.wifiAcceptedBy && <p>{t('Übernommen von', 'Accepted by')} {sessionLabel(j.wifiAcceptedBy,t)}</p>}
                            <button className="pl-button" disabled={wifiAction.busy} onClick={() => void wifiAction.run(async () => {
                              await post(api + '/jobs/' + encodeURIComponent(j.id) + '/wifi-status',
                                {action:j.status === 'open' ? 'accept' : 'done',revision:j.wifiRevision}, true, crypto.randomUUID())
                              await record.refresh()
                            })}>{j.status === 'open' ? t('WLAN-Ticket übernehmen','Accept Wi-Fi ticket') : t('Gast um Bestätigung bitten','Ask guest to confirm')}</button>
                            <Feedback error={wifiAction.error} t={t}/>
                          </div>
                        )}
                        {j.fieldJob && <FieldJobActions job={j.fieldJob} staff api={api+'/jobs/'+encodeURIComponent(j.id)} t={t} refresh={record.refresh} />}
                        <StaffRepair shareOrigin={data.shareOrigin} job={j} api={api} t={t} />
                        {data.appointments?.filter(item => item.ticketId === j.id).map(item =>
                          <AppointmentStatus key={item.offerId} item={item} t={t} />)}
                        {data.entryConsents?.filter(entry => entry.ticketId === j.id).map(entry =>
                          <StaffEntryStatus key={entry.visitId} entry={entry} api={api} t={t} />)}
                        {j.ticketSource === 'simulated' && j.externalId && j.team === 'maintenance' &&
                          !['closed', 'done_unconfirmed', 'done', 'completed', 'declined'].includes(j.status) &&
                          <TechnicianOffer url={api + '/jobs/' + encodeURIComponent(j.id) + '/offer'} t={t} refresh={record.refresh} />}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="pl-muted">
                    {t(
                      'Für diesen Fall gibt es bisher keine Aufträge.',
                      'There are no jobs for this case yet.',
                    )}
                  </p>
                )}
              </section>
              {!!data.partnerJobs?.length && (
                <section className="pl-panel">
                  <h2>{t('Arbeitsplan der Buchung', 'Reservation work schedule')}</h2>
                  <ul className="pl-jobs">
                    {data.partnerJobs.map((job, i) => (
                      <li key={i}>
                        <div className="pl-item-head">
                          <strong>{job.title}</strong>
                          <Chip status={job.status} t={t} />
                        </div>
                        {job.when && <small>{displayEta(job.when, t)}</small>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {!!data.media?.length && (
                <section className="pl-panel">
                  <h2>{t('Aufnahmen vom Gast', 'Guest files')}</h2>
                  <div className="pl-photos">
                    {data.media.map((m) => {
                      const url = new URL(m.url, location.href)
                      if (url.origin !== location.origin) return null
                      if (m.kind === 'video' || m.kind === 'narrated_video')
                        return (
                          <video
                            key={m.id}
                            aria-label={t('Video zum Fall', 'Case video')}
                            controls
                            playsInline
                            preload="metadata"
                            src={url.href}
                          />
                        )
                      return (
                        <a key={m.id} href={url.href} target="_blank" rel="noreferrer">
                          <img src={url.href} alt={t('Foto zum Fall', 'Case photo')} loading="lazy" />
                        </a>
                      )
                    })}
                  </div>
                </section>
              )}
            </aside>
          </div>
          {showLink && link && (
            <Modal t={t} title={t('Gästelink teilen', 'Share guest link')} close={() => setShowLink(false)}>
              <ShareLink link={link} t={t} />
            </Modal>
          )}
        </>
      )}
    </main>
  )
}
