import { Link } from 'react-router'
import type { StaffCallRow } from '@core/contracts'
import { NowProvider, useDemoName, useNow } from '../app/context'
import type { Lang } from '../app/format'
import { IconPhone } from '../app/icons'
import { errorText, useI18n } from '../app/i18n'
import { StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'
import { callKindLabel, callSinceText, callsWaitingText, waitingCalls } from './calls-logic'
import './case-workspace.css'
import './calls.css'

const joinText = (lang: Lang) => (lang === 'de' ? 'Jetzt beitreten' : 'Join now')

/** The black pill that joins the call. The WhatsApp AI desk opens in its own tab, as on the case page. */
export function CallJoin({ call, demo }: { call: StaffCallRow; demo: string | null }) {
  const { lang } = useI18n()
  const label = <><IconPhone size={16} />{joinText(lang)}</>
  if (call.kind === 'whatsapp_ai' && !demo)
    return <a className="btn btn--primary call-join" href={call.joinPath} target="_blank" rel="noopener noreferrer">{label}</a>
  return <Link className="btn btn--primary call-join" to={staffHref(call.joinPath, demo)}>{label}</Link>
}

const place = (call: StaffCallRow) => [call.unitLabel, call.buildingName].filter(Boolean).join(' · ')

/** At the top of the inbox while a call waits: how many, the first one, and the way in. */
export function CallStrip({ calls, demo }: { calls: StaffCallRow[] | undefined; demo: string | null }) {
  const { lang } = useI18n()
  const waiting = waitingCalls(calls)
  const first = waiting[0]
  if (!first) return null
  return (
    <section className="call-strip" aria-label={lang === 'de' ? 'Wartende Anrufe' : 'Waiting calls'}>
      <span className="call-strip__icon" aria-hidden="true"><IconPhone size={18} /><span className="call-pulse" /></span>
      <p className="call-strip__text" role="status">
        <strong>{callsWaitingText(waiting.length, lang)}</strong>
        <span>{place(first)}{first.guestName ? ' · ' + first.guestName : ''}</span>
      </p>
      <div className="call-strip__actions">
        <CallJoin call={first} demo={demo} />
        <Link className="call-strip__all" to={staffHref('/staff/calls', demo)}>{lang === 'de' ? 'Alle Anrufe' : 'All calls'}</Link>
      </div>
    </section>
  )
}

function CallCard({ call, now, demo }: { call: StaffCallRow; now: Date; demo: string | null }) {
  const { lang } = useI18n()
  const waiting = call.state === 'waiting'
  return (
    <li className={'call-card' + (waiting ? ' call-card--waiting' : '')}>
      <span className="call-card__icon" aria-hidden="true"><IconPhone size={20} />{waiting && <span className="call-pulse" />}</span>
      <div className="call-card__body">
        <h3>{place(call)}</h3>
        {call.guestName && <p className="call-card__guest">{call.guestName}</p>}
        <p className="call-card__meta">
          <span>{callKindLabel(call.kind, lang)}</span>
          <time dateTime={call.since} className={waiting ? 'call-card__since is-waiting' : 'call-card__since'}>{callSinceText(call, now, lang)}</time>
        </p>
      </div>
      <div className="call-card__actions">
        {waiting && <CallJoin call={call} demo={demo} />}
        <Link className="call-card__case" to={staffHref('/staff/case/' + encodeURIComponent(call.caseId), demo)}>
          {lang === 'de' ? 'Fall öffnen' : 'Open case'}
        </Link>
      </div>
    </li>
  )
}

/** The calls page without data loading, for the route and for tests. */
export function CallsScreen({ calls, now, demo }: { calls: StaffCallRow[] | undefined; now: Date; demo: string | null }) {
  const { lang } = useI18n()
  const waiting = waitingCalls(calls)
  const running = (calls ?? []).filter(call => call.state === 'connected')
  const subline = waiting.length === 0
    ? (lang === 'de' ? 'Wenn ein Gast auf dich wartet, erscheint der Anruf hier.' : 'When a guest is waiting for you, the call appears here.')
    : waiting.length === 1
      ? (lang === 'de' ? 'Hier wartet ein Gast auf dich. Tritt dem Gespräch direkt bei.' : 'A guest is waiting for you here. Join the call right away.')
      : (lang === 'de' ? `Hier warten ${waiting.length} Gäste auf dich. Tritt einem Gespräch direkt bei.` : `${waiting.length} guests are waiting for you here. Join a call right away.`)
  return (
    <main className="calls-workspace">
      <header className="calls-heading">
        <h1>{lang === 'de' ? 'Anrufe' : 'Calls'}</h1>
        <p>{subline}</p>
      </header>
      {waiting.length > 0 ? (
        <section aria-labelledby="calls-waiting">
          <h2 id="calls-waiting" className="calls-section-title">{callsWaitingText(waiting.length, lang)}</h2>
          <ul className="call-list">{waiting.map(call => <CallCard key={call.caseId} call={call} now={now} demo={demo} />)}</ul>
        </section>
      ) : (
        <p className="calls-empty" role="status"><IconPhone size={20} />{lang === 'de' ? 'Gerade wartet kein Anruf.' : 'No call is waiting right now.'}</p>
      )}
      {running.length > 0 && (
        <section aria-labelledby="calls-running">
          <h2 id="calls-running" className="calls-section-title">{lang === 'de' ? 'Läuft gerade' : 'In progress'}</h2>
          <ul className="call-list">{running.map(call => <CallCard key={call.caseId} call={call} now={now} demo={demo} />)}</ul>
        </section>
      )}
    </main>
  )
}

/** /staff/calls: calls on open cases that wait for the team, and the ones running. */
export function CallsPage() {
  const demo = useDemoName()
  return (
    <StaffPage demo={demo}>
      {(signedIn, signedOut) => <Calls key={demo ?? ''} demo={demo} enabled={signedIn} onSignedOut={signedOut} />}
    </StaffPage>
  )
}

function Calls({ demo, enabled, onSignedOut }: { demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const inbox = useInbox(demo, enabled, 'staffCalls', onSignedOut)
  usePublishCounts(inbox.view?.counts, inbox.view ? inbox.view.calls ?? [] : undefined)
  return (
    <NowProvider frozen={inbox.now}>
      <CallsLoaded inbox={inbox} />
    </NowProvider>
  )
}

function CallsLoaded({ inbox }: { inbox: ReturnType<typeof useInbox> }) {
  const { t } = useI18n()
  const now = useNow()
  if (!inbox.view) {
    return (
      <main className="staff-center" role={inbox.error ? 'alert' : undefined}>
        <p className="quiet">{inbox.error ? errorText(t, inbox.error) : t('common.loading')}</p>
        {inbox.error && <button type="button" className="btn btn--secondary" onClick={inbox.reload}>{t('common.retry')}</button>}
      </main>
    )
  }
  return <CallsScreen calls={inbox.view.calls} now={now} demo={inbox.demo} />
}
