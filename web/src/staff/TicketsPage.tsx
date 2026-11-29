import { contractorDisplayName, currentTicketQuestion, ticketDecision, ticketNextStep } from './ticket-next-step'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { StaffCaseRow, TicketRow } from '@core/contracts'
import { compareTicketUrgency } from '../../../src/core/ticket-urgency'
import { NowProvider, useDemoName, useNow } from '../app/context'
import { categoryLabel, formatSince, formatWhen, formatWindow } from '../app/format'
import { errorText, useI18n } from '../app/i18n'
import { TicketDesk, type DeskMode } from './components/TicketDesk'
import { TicketArtwork } from './components/TicketArtwork'
import { useOwnerLabel } from './components/Running'
import {
  TicketAttention,
  TicketIcon,
  TicketPriority,
  TicketResponsibility,
  TicketStatus,
  type TicketIconName,
} from './components/TicketPresentation'
import { TicketSymbol } from './components/TicketSymbol'
import { OWNER_ORDER, ownerGroup, type OwnerGroup } from './logic'
import { StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'
import './ticket-workspace.css'

export function TicketsPage() {
  const demo = useDemoName()
  return (
    <StaffPage demo={demo}>
      {(signedIn, signedOut) => <Board key={demo ?? 'live'} demo={demo} enabled={signedIn} onSignedOut={signedOut} />}
    </StaffPage>
  )
}

function Board({ demo, enabled, onSignedOut }: { demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const inbox = useInbox(demo, enabled, 'staffTickets', onSignedOut)
  usePublishCounts(inbox.view?.counts, inbox.view ? inbox.view.calls ?? [] : undefined)
  return (
    <NowProvider frozen={inbox.now}>
      <BoardScreen inbox={inbox} />
    </NowProvider>
  )
}

type QueueFilter = 'all' | 'priority' | 'contractor' | 'guest'
const filters: QueueFilter[] = ['all', 'priority', 'contractor', 'guest']
function matchesFilter(ticket: TicketRow, filter: QueueFilter) {
  if (filter === 'priority') return ticket.priority === 'high' || ticket.priority === 'emergency'
  return filter === 'all' || ticket.owner === filter
}

function ToolsMenu({ select }: { select: (mode: DeskMode) => void }) {
  const { lang } = useI18n()
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const closeOutside = (e: PointerEvent) => {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.open = false
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [])
  const choose = (mode: DeskMode) => {
    if (menu.current) {
      menu.current.open = false
      menu.current.querySelector('summary')?.focus()
    }
    select(mode)
  }
  return (
    <details
      ref={menu}
      className="tw-tools"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && menu.current?.open) {
          menu.current.open = false
          menu.current.querySelector('summary')?.focus()
        }
      }}
    >
      <summary className="tw-icon-btn" aria-label={lang === 'de' ? 'Weitere Aktionen' : 'More actions'}>
        <TicketIcon name="more" />
      </summary>
      <div className="tw-tool-list">
        <button type="button" onClick={() => choose('guest')}>
          {lang === 'de' ? 'Gästelink & WhatsApp' : 'Guest link & WhatsApp'}
        </button>
        <button type="button" onClick={() => choose('archive')}>
          {lang === 'de' ? 'Geschlossene Tickets' : 'Closed tickets'}
        </button>
        <a href="/workload">{lang === 'de' ? 'Einsatzplanung öffnen' : 'Open field planning'} ↗</a>
      </div>
    </details>
  )
}

function BoardScreen({ inbox }: { inbox: ReturnType<typeof useInbox> }) {
  const { t, lang } = useI18n()
  const l = (de: string, en: string) => (lang === 'de' ? de : en)
  const now = useNow()
  const ownerLabel = useOwnerLabel()
  const location = useLocation()
  const navigate = useNavigate()
  const [localDesk, setLocalDesk] = useState<DeskMode | null>(null)
  const [unavailable, setUnavailable] = useState<string | null>(null)
  const clearingEntry = useRef<string | null>(null)
  const linkedId = new URLSearchParams(location.search).get('ticket')
  const linkedTicket = linkedId
    ? inbox.view?.tickets.find((row) => row.ticketId === linkedId && row.status !== 'closed')
    : undefined
  // A native close, a receipt and an inbox event can all arrive before the first popstate.
  useEffect(() => {
    if (clearingEntry.current !== location.key) clearingEntry.current = null
  }, [location.key])
  const closeLink = useCallback(() => {
    if (clearingEntry.current === location.key) return
    clearingEntry.current = location.key
    if (location.state?.ticketBoardFrom && window.history.state?.idx > 0) {
      void navigate(-1)
      return
    }
    const updated = new URLSearchParams(location.search)
    updated.delete('ticket')
    void navigate(
      { pathname: location.pathname, search: updated.toString(), hash: location.hash },
      {
        replace: true,
        preventScrollReset: true,
        state: location.state,
      },
    )
  }, [location, navigate])
  useEffect(() => {
    if (!inbox.view || linkedId === null || linkedTicket || clearingEntry.current === location.key) return
    setUnavailable(location.key)
    closeLink()
  }, [inbox.view, linkedId, linkedTicket, location.key, closeLink])
  const [tab, setTab] = useState<'tickets' | 'cases'>(() => new URLSearchParams(location.search).get('view') === 'cases' ? 'cases' : 'tickets')
  const [query, setQuery] = useState('')
  const [owner, setOwner] = useState<OwnerGroup | ''>('')
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [limit, setLimit] = useState(15)
  const queue = useRef<HTMLElement>(null)
  const caseHref = (id: string) => staffHref('/staff/case/' + encodeURIComponent(id), inbox.demo)
  if (!inbox.view)
    return (
      <main className="staff-center" role={inbox.error ? 'alert' : undefined}>
        <p className="quiet">{inbox.error ? errorText(t, inbox.error) : t('common.loading')}</p>
        {inbox.error && (
          <button className="btn btn--secondary" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        )}
      </main>
    )
  const { tickets, cases, updatedAt } = inbox.view
  const open = tickets
    .filter((row) => row.status !== 'closed')
    .sort((a, b) => compareTicketUrgency(a, b) || a.title.localeCompare(b.title, lang))
  const next = open[0]
  const question = next && currentTicketQuestion(next, inbox.view.questions)
  const decision = question && ticketDecision(question, lang)
  const linkedCases = next && cases.filter(row => next.caseIds.includes(row.caseId))
  const linkedCategory = linkedCases?.[0]?.category
  const category = next?.category ?? (linkedCategory && linkedCases?.length === next?.caseIds.length &&
    linkedCases.every(row => row.category === linkedCategory) ? linkedCategory : undefined)
  const subjectLabel = category && category !== 'other' ? categoryLabel(category, lang) : undefined
  const lower = (s: string) => s.toLocaleLowerCase(lang)
  const term = lower(query.trim())
  const matchedTickets = open.filter(
    (row) =>
      matchesFilter(row, filter) &&
      (!owner || ownerGroup(row) === owner) &&
      lower(
        [
          row.title,
          row.scopeLabel,
          row.contractorName,
          row.ticketId,
          ticketNextStep(row, lang),
          ownerLabel(ownerGroup(row)),
          t(`team.${row.team}`),
        ].join(' '),
      ).includes(term),
  )
  const matchedCases = cases.filter((row) =>
    lower([row.unitLabel, row.headline, row.buildingName, categoryLabel(row.category, lang), row.caseId].join(' ')).includes(
      term,
    ),
  )
  const metricNames: Record<QueueFilter, string> = {
    all: l('Offene Tickets', 'Open tickets'),
    priority: l('Hohe Priorität', 'High priority'),
    contractor: l('Beim Dienstleister', 'With contractors'),
    guest: l('Warten auf Gast', 'Waiting on guests'),
  }
  const metricIcons: Record<QueueFilter, TicketIconName> = {
    all: 'tickets',
    priority: 'flag',
    contractor: 'wrench',
    guest: 'person',
  }
  const visibleTickets = matchedTickets.filter((row, index) => index < limit || row.attention)
  const count = tab === 'tickets' ? matchedTickets.length : matchedCases.length
  const shownCount = tab === 'tickets' ? visibleTickets.length : Math.min(limit, count)
  const chooseTab = (value: typeof tab) => {
    setTab(value)
    setQuery('')
    setLimit(15)
  }
  const reset = () => {
    setQuery('')
    setOwner('')
    setFilter('all')
    setLimit(15)
  }
  const applyMetric = (value: QueueFilter) => {
    chooseTab('tickets')
    setOwner('')
    setFilter(value)
    queue.current?.focus({ preventScroll: true })
    queue.current?.scrollIntoView({ block: 'nearest' })
  }
  // Keep archived records local to the archive's authorized lookup. URL selections must remain in the board snapshot.
  const selected = linkedId !== null ? (linkedTicket ?? null) : localDesk
  const selectDesk = (value: DeskMode | null) => {
    const id = value && typeof value === 'object' && value.status !== 'closed' ? value.ticketId : undefined
    setLocalDesk(id ? null : value)
    setUnavailable(null)
    if (!id) {
      if (linkedId !== null) closeLink()
      return
    }
    if (id === linkedId) return
    const updated = new URLSearchParams(location.search)
    updated.set('ticket', id)
    void navigate(
      { pathname: location.pathname, search: updated.toString(), hash: location.hash },
      {
        replace: linkedId !== null,
        preventScrollReset: true,
        state: linkedId !== null ? location.state : { ...location.state, ticketBoardFrom: location.key },
      },
    )
  }
  return (
    <main className="ticket-workspace">
      <header className="tw-page-head">
        <div>
          <h1>Tickets</h1>
          <p>
            {l('Zuletzt aktualisiert', 'Last updated')} <time dateTime={updatedAt}>{formatWhen(updatedAt, now, lang)}</time>
          </p>
        </div>
        {!inbox.demo && (
          <div className="tw-head-actions">
            <button className="tw-primary" type="button" onClick={() => selectDesk('new')}>
              <TicketIcon name="plus" size={16} />
              {l('Ticket anlegen', 'New ticket')}
            </button>
            <ToolsMenu select={selectDesk} />
          </div>
        )}
      </header>
      {unavailable && (
        <p className="tw-unavailable" role="status">
          {l(
            'Dieses Ticket ist in der aktuellen Auftragsliste nicht verfügbar.',
            'This ticket is unavailable in your current queue.',
          )}
        </p>
      )}
      {inbox.error && (
        <p className="banner banner--wait" role="alert">
          {errorText(t, inbox.error)}{' '}
          <button className="link-button" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        </p>
      )}
      <div className="tw-overview">
        <div className="tw-metrics">
          {filters.map((key) => (
            <button key={key} type="button" className={`tw-metric tw-metric--${key}`} onClick={() => applyMetric(key)}>
              <span className="tw-metric-name">
                {metricNames[key]}
                <TicketIcon name={metricIcons[key]} size={17} />
              </span>
              <span className="tw-metric-value">{open.filter((row) => matchesFilter(row, key)).length}</span>
            </button>
          ))}
        </div>
        <section className="tw-context" aria-labelledby="tw-context-title">
          <h2 id="tw-context-title">
            <span className="tw-context-mark">
              <TicketIcon name="spark" size={14} />
            </span>
            {l('Nächster Handlungsbedarf', 'Next action')}
          </h2>
          {next ? (
            <>
              <TicketArtwork ticket={next} category={category} question={question} live={!inbox.demo} />
              <div className="tw-context-main">
                <p className="tw-context-place">
                  <TicketIcon name="pin" size={13} />
                  {[next.scopeLabel, t(`prio.${next.priority}`), subjectLabel].filter(Boolean).join(' · ')}
                </p>
                {decision && !decision.includes(next.title) && <p className="tw-context-subject" title={next.title}>{next.title}</p>}
                <h3 className={question?.afterHoursCallOut ? undefined : 'tw-context-excerpt'} title={decision ?? next.title}>
                  {decision ?? next.title}
                </h3>
                {!decision && <p className="tw-context-step">{ticketNextStep(next, lang)}</p>}
                {next.attention && <p className="tw-context-attention">
                  <TicketIcon name="flag" size={13} /><TicketAttention ticket={next} />
                </p>}
              </div>
              <div className="tw-context-foot">
                <TicketResponsibility ticket={next} cases={cases} questionTeam={question?.contactCall ? undefined : question?.team} />
                <button type="button" title={next.title} onClick={() => selectDesk(next)}>
                  {l('Ticket öffnen', 'Open ticket')}
                  <TicketIcon name="arrow" size={15} />
                </button>
              </div>
            </>
          ) : (
            <div className="tw-context-main">
              <h3>{l('Keine offenen Tickets', 'No open tickets')}</h3>
            </div>
          )}
        </section>
      </div>
      <section className="tw-queue" ref={queue} tabIndex={-1} aria-labelledby="tw-queue-title">
        <div className="tw-queue-top">
          <h2 id="tw-queue-title">{l('Arbeitsliste', 'Work queue')}</h2>
          <div className="tw-tabs" role="group" aria-label={l('Ansicht', 'View')}>
            <button aria-pressed={tab === 'tickets'} onClick={() => chooseTab('tickets')}>
              Tickets <span>{open.length}</span>
            </button>
            <button aria-pressed={tab === 'cases'} onClick={() => chooseTab('cases')}>
              {l('Fälle', 'Cases')} <span>{cases.length}</span>
            </button>
          </div>
        </div>
        <div className="tw-filters">
          <label className="tw-search">
            <TicketIcon name="search" size={17} />
            <input
              type="search"
              aria-label={tab === 'tickets' ? l('Tickets suchen', 'Search tickets') : l('Fälle suchen', 'Search cases')}
              placeholder={l('Suchen …', 'Search…')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setLimit(15)
              }}
            />
          </label>
          {tab === 'tickets' && (
            <>
              <label className="tw-select">
                <TicketIcon name="filters" size={15} />
                <select
                  aria-label={l('Zuständigkeit', 'Owner')}
                  value={owner}
                  onChange={(e) => {
                    setOwner(e.target.value as OwnerGroup | '')
                    setLimit(15)
                  }}
                >
                  <option value="">{l('Alle Zuständigen', 'All owners')}</option>
                  {OWNER_ORDER.filter((group) => owner === group || open.some((row) => ownerGroup(row) === group)).map(
                    (group) => (
                      <option key={group} value={group}>
                        {ownerLabel(group)}
                      </option>
                    ),
                  )}
                </select>
                <TicketIcon name="down" size={13} />
              </label>
              {filter !== 'all' && (
                <button
                  className="tw-filter-clear"
                  aria-label={l('Filter entfernen', 'Clear filter') + ' · ' + metricNames[filter]}
                  onClick={() => {
                    setFilter('all')
                    setLimit(15)
                  }}
                >
                  {metricNames[filter]}
                  <TicketIcon name="close" size={12} />
                </button>
              )}
            </>
          )}
        </div>
        {count === 0 ? (
          <div className="tw-empty">
            <TicketIcon name={term ? 'search' : 'tickets'} size={24} />
            <p>{l('Keine passenden Einträge', 'No matching entries')}</p>
            {(term || (tab === 'tickets' && (owner || filter !== 'all'))) && (
              <button className="link-button" onClick={reset}>
                {l('Filter zurücksetzen', 'Clear filters')}
              </button>
            )}
          </div>
        ) : tab === 'tickets' ? (
          <div className="tw-ticket-list">
            <div className="tw-ticket-cols" aria-hidden="true">
              <span>Ticket</span>
              <span>{l('Zuständig', 'Owner')}</span>
              <span>Status</span>
              <span>{l('Priorität', 'Priority')}</span>
              <span />
            </div>
            <ul>
              {visibleTickets.map((row) => (
                <li key={row.ticketId}>
                  <button type="button" className="tw-ticket-row" onClick={() => selectDesk(row)}>
                    <span className="tw-ticket-identity">
                      <TicketSymbol ticket={row} size="sm" />
                      <span className="tw-ticket-text">
                        <strong>{row.title}</strong>
                        <small>
                          {row.scopeLabel}
                          {row.window && ' · ' + formatWindow(row.window, now, lang)}
                        </small>
                        {row.attention ? (
                          <small className="tw-row-attention">
                            <TicketIcon name="flag" size={12} />
                            <TicketAttention ticket={row} />
                            {row.attention.by && ' · ' + formatWhen(row.attention.by, now, lang)}
                          </small>
                        ) : (
                          <small className="tw-row-step">{ticketNextStep(row, lang)}</small>
                        )}
                      </span>
                    </span>
                    <span className="tw-owner">
                      <span className={`tw-person-mark tw-person-mark--${row.owner}`} aria-hidden="true" />
                      <span>
                        {ownerLabel(ownerGroup(row))}
                        {contractorDisplayName(row) && (
                          <small>
                            {row.owner !== 'contractor' && l('Auftrag an ', 'Assigned to ')}
                            {contractorDisplayName(row)}
                          </small>
                        )}
                      </span>
                    </span>
                    <span className="tw-row-status">
                      <TicketStatus ticket={row} />
                    </span>
                    <span className="tw-row-priority">
                      <TicketPriority priority={row.priority} />
                    </span>
                    <span className="tw-row-arrow">
                      <TicketIcon name="chevron" size={15} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <CaseRows cases={matchedCases.slice(0, limit)} now={now} caseHref={caseHref} />
        )}
        {count > 0 && (
          <footer className="tw-list-foot">
            <span>
              {shownCount} {l('von', 'of')} {count} {tab === 'tickets' ? 'Tickets' : l('Fällen', 'cases')}
            </span>
            {shownCount < count && (
              <button className="link-button" type="button" onClick={() => setLimit((n) => n + 15)}>
                {l('Mehr anzeigen', 'Show more')}
              </button>
            )}
          </footer>
        )}
      </section>
      <TicketDesk
        mode={selected}
        select={selectDesk}
        onConfirmedClose={() => setUnavailable(entry => entry === location.key ? null : entry)}
        cases={cases}
        callQuestions={inbox.view.questions.filter(q => q.contactCall)}
        refresh={inbox.reload}
        now={now}
        caseHref={caseHref}
        readOnly={!!inbox.demo}
      />
    </main>
  )
}

function CaseRows({ cases, now, caseHref }: { cases: StaffCaseRow[]; now: Date; caseHref: (id: string) => string }) {
  const { t, lang } = useI18n()
  return (
    <div className="tw-cases">
      <table>
        <thead>
          <tr>
            <th scope="col">{t('an.col.unit')}</th>
            <th scope="col">{t('board.headline')}</th>
            <th scope="col">{t('an.col.category')}</th>
            <th scope="col">{t('board.status')}</th>
            <th scope="col">{t('case.signals')}</th>
            <th scope="col">{t('board.waiting')}</th>
          </tr>
        </thead>
        <tbody>
          {cases.map((row) => (
            <tr key={row.caseId}>
              <td>
                <Link to={caseHref(row.caseId)}>{row.unitLabel}</Link>
              </td>
              <td>{row.headline}</td>
              <td>{categoryLabel(row.category, lang)}</td>
              <td>{t(`case.${row.status}`)}</td>
              <td>{row.signals.map((signal) => t(`signal.${signal}`)).join(', ') || '–'}</td>
              <td>{row.waitingSince ? formatSince(row.waitingSince, now, lang) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
