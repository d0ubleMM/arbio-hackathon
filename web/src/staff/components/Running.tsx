import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { IssueRow, StaffNotice, TicketRow } from '@core/contracts'
import { lastChangeOf } from '../../api/extensions'
import { formatTime, formatWhen, formatWindow } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconChevron } from '../../app/icons'
import { ticketNextStep } from '../ticket-next-step'
import { groupTickets, type OwnerGroup } from '../logic'
import { PriorityChip, ScopeChip } from './Chips'
import { TicketSymbol } from './TicketSymbol'

export function useOwnerLabel() {
  const { t } = useI18n()
  return (group: OwnerGroup): string => {
    if (group === 'agent') return t('owner.agent')
    if (group === 'technician') return t('owner.technician')
    if (group === 'cleaning') return t('owner.cleaning')
    if (group === 'guest') return t('owner.guest')
    return t(`team.${group.slice(5) as 'local_ops'}`)
  }
}

interface TicketItemProps {
  ticket: TicketRow
  now: Date
  caseHref: (caseId: string) => string
  ticketHref?: string
  /** Staff see contractor names; the board shows them, the compact panel too. */
  showContractor?: boolean
}

export function TicketItem({ ticket, now, caseHref, ticketHref, showContractor = true }: TicketItemProps) {
  const { t, lang } = useI18n()
  const change = lastChangeOf(ticket)
  const overdue = ticket.dueBy ? Date.parse(ticket.dueBy) < now.getTime() : false
  return (
    <article data-ticket={ticket.ticketId} className={['ticket', `ticket--${ticket.priority}`].join(' ')}>
      <header className="ticket__top">
        <TicketSymbol ticket={ticket} size="md" />
        <div className="ticket__meta">
          <div className="ticket__meta-row">
            <PriorityChip priority={ticket.priority} />
            {ticket.sourceChannel === 'whatsapp' && <span className="quiet">WhatsApp</span>}
          </div>
          {ticket.window ? (
            <p className="ticket__due num">{t('staff.window', { window: formatWindow(ticket.window, now, lang) })}</p>
          ) : ticket.dueBy ? (
            <p className={['ticket__due', 'num', overdue && 'is-overdue'].filter(Boolean).join(' ')}>{t('staff.due', { time: formatWhen(ticket.dueBy, now, lang) })}</p>
          ) : null}
        </div>
      </header>
      <p className="ticket__chips">
        <ScopeChip level={ticket.scope.level} label={ticket.scopeLabel} />
      </p>
      <h3 className="ticket__title" title={ticketHref ? ticket.title : undefined}>{ticket.title}</h3>
      {ticket.attention && <p className="ticket__next"><strong>{(lang==='de' ?
        {missed_update:'Rückmeldung überfällig',timing_conflict:'Gast bittet um eine andere Zeit',guest_concern:'Gast zeigt sich besorgt'} :
        {missed_update:'Guest update overdue',timing_conflict:'Guest needs a different time',guest_concern:'Guest expresses concern'})[ticket.attention.reason]}</strong>
        {ticket.attention.by && ' · '+formatWhen(ticket.attention.by,now,lang)}</p>}
      {ticket.wifiDiagnostics?.length ? <ul>{ticket.wifiDiagnostics.map(line => <li key={line}>{line}</li>)}</ul> : null}
      <p className="ticket__next">{ticketNextStep(ticket, lang)}</p>
      {showContractor && ticket.contractorName && <p className="ticket__contractor quiet">{ticket.contractorName}</p>}
      {change && (
        <p className="ticket__change">
          <span className="num">{t('staff.changed', { time: formatTime(change.at, lang) })}</span> {change.reason ?? change.text}
        </p>
      )}
      {(ticketHref || ticket.caseIds.length > 0) && (
        <p className="ticket__links">
          {ticketHref && <Link className="link" to={ticketHref}>{lang === 'de' ? 'Ticket öffnen' : 'Open ticket'}</Link>}
          {ticket.caseIds[0] && (
            <Link className="link" to={caseHref(ticket.caseIds[0])}>
              {ticket.caseIds.length === 1 ? t('staff.openCase') : t('staff.cases', { n: ticket.caseIds.length })}
            </Link>
          )}
        </p>
      )}
    </article>
  )
}

interface RunningProps {
  tickets: TicketRow[]
  issues: IssueRow[]
  notices: StaffNotice[]
  now: Date
  caseHref: (caseId: string) => string
  ticketHref: (id: string) => string
}

function ActivityGroup({ label, count, titleId, urgent = 0, overdue = 0, children }: {
  titleId?: string; label: string; count: number; urgent?: number; overdue?: number; children: ReactNode
}) {
  const { lang } = useI18n()
  const details = useRef<HTMLDetailsElement>(null)
  const hasEmergency = urgent > 0
  useLayoutEffect(() => {
    if (hasEmergency && details.current) details.current.open = true
  }, [hasEmergency])
  const alerts = [
    urgent ? urgent + (lang === 'de' ? ' dringend' : ' urgent') : '',
    overdue ? overdue + (lang === 'de' ? ' überfällig' : ' overdue') : '',
  ].filter(Boolean).join(' · ')
  return (
    <details ref={details} className="running-fold">
      <summary id={titleId}>
        <span className="running-fold__name">{label} <span className="workspace-count">{count}</span></span>
        <IconChevron size={15} />
        {alerts && <span className="running-fold__alerts">{alerts}</span>}
      </summary>
      {children}
    </details>
  )
}

/** Right column: tickets grouped by who acts next, then what the system noticed before anyone asked. */
export function RunningPanel({ tickets, issues, notices, now, caseHref, ticketHref }: RunningProps) {
  const { t, lang } = useI18n()
  const ownerLabel = useOwnerLabel()
  const groups = groupTickets(tickets)
  const openIssues = issues.filter((issue) => issue.status === 'open')
  return (
    <aside className="running" aria-labelledby="running-title">
      <h2 id="running-title" className="column-title">
        {t('staff.running')}
      </h2>
      {groups.length === 0 && <p className="quiet">{t('staff.runningEmpty')}</p>}
      {groups.map(({ group, tickets: items }) => (
        <ActivityGroup key={group} label={ownerLabel(group)} count={items.length}
          urgent={items.filter(ticket => ticket.priority === 'emergency').length}
          overdue={items.filter(ticket => (ticket.dueBy && Date.parse(ticket.dueBy) < now.getTime()) || ticket.attention?.reason === 'missed_update').length}>
          <ul className="running__list">
            {items.map((ticket) => (
              <li key={ticket.ticketId}>
                <TicketItem ticket={ticket} now={now} caseHref={caseHref} ticketHref={ticketHref(ticket.ticketId)} />
              </li>
            ))}
          </ul>
        </ActivityGroup>
      ))}

      {openIssues.length > 0 && (
        <ActivityGroup titleId="issues-title" label={t('staff.proactive')} count={openIssues.length}
          urgent={openIssues.filter(issue => issue.priority === 'emergency').length}
          overdue={openIssues.filter(issue => issue.actBy && Date.parse(issue.actBy) < now.getTime()).length}>
          <ul className="running__list">
            {openIssues.map((issue) => (
              <li key={issue.issueKey} className="issue" data-issue={issue.issueKey}>
                <p className="issue__summary">{issue.summary}</p>
                <p className="ticket__chips">
                  <PriorityChip priority={issue.priority} />
                  {issue.unitLabel && <span className="quiet">{issue.unitLabel}</span>}
                  {issue.actBy && <span className="ticket__due num">{t('staff.actBy', { time: formatWhen(issue.actBy, now, lang) })}</span>}
                  {issue.caseIds[0] && (
                    <Link className="link" to={caseHref(issue.caseIds[0])}>
                      {t('staff.openCase')}
                    </Link>
                  )}
                </p>
              </li>
            ))}
          </ul>
        </ActivityGroup>
      )}

      {notices.length > 0 && (
        <ActivityGroup titleId="notices-title" label={t('staff.notices')} count={notices.length}>
          <ul className="notices">
            {notices.map((notice) => (
              <li key={notice.id} className={`notice notice--${notice.kind}`} data-notice={notice.id}>
                <span className="num quiet">{formatTime(notice.at, lang)}</span> {notice.text}
              </li>
            ))}
          </ul>
        </ActivityGroup>
      )}
    </aside>
  )
}
