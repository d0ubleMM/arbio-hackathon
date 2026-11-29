import { StaffVoicePlacement } from '../../staff-voice-nav/backoffice'
import { contractorDisplayName, ticketNextStep } from '../ticket-next-step'
import { useContext, useEffect, useId, useRef, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { StaffCaseRow, StaffCaseView, TicketRow } from '@core/contracts'
import { formatWhen, formatWindow } from '../../app/format'
import { useI18n, type Translate } from '../../app/i18n'
import { ownerGroup } from '../logic'
import { useOwnerLabel } from './Running'
import { TicketSymbol } from './TicketSymbol'

const paths = {
  tickets: 'M4 6h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4z M15 7.5v1 M15 11.5v1 M15 15.5v1',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M12 6.8v5.5l3.4 2',
  wrench: 'M20.5 5.5l-4 4-2-2 4-4a6 6 0 0 0-7.4 7.7l-7 7a1.9 1.9 0 0 0 2.7 2.7l7-7a6 6 0 0 0 6.7-8.4z',
  person: 'M15.5 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M5 20v-1.7a7 7 0 0 1 14 0V20',
  flag: 'M5 21V4c4-3 8 3 14 0v10c-6 3-10-3-14 0',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
  chevron: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  search: 'M15.4 9.8a5.6 5.6 0 1 1-11.2 0 5.6 5.6 0 0 1 11.2 0z M14 14l6.5 6.5',
  filters: 'M3 7h7m4 0h7M3 17h11m4 0h3 M10 4v6m6 4v6',
  pin: 'M19 9.8c0 5.1-7 10.7-7 10.7S5 14.9 5 9.8a7 7 0 1 1 14 0z M14 9.8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  building: 'M4 21h16 M6 21V4h11v17 M9 8h1 M13 8h1 M9 12h1 M13 12h1 M10 21v-5h3v5',
  spark: 'M11 3l1.9 5.8L19 11l-6.1 2.2L11 19l-2-5.8L3 11l6-2.2z M19 16v5 M16.5 18.5h5',
  cleaning: 'm15 3-4 8 M9 10l8 4-3.4 6.9L3 18.8l6-8.8z M8 16l-2 3 M11 17l-1.5 3',
  chat: 'M4 5h16v11H9l-5 4z M8 9h8 M8 12h5',
  wallet: 'M4 6h15v3 M4 6l13-3v3 M4 6v13h16V9H6 M20 13h-4v3h4',
  more: 'M5 11.5h.01m6.99 0h.01m6.99 0h.01',
  plus: 'M12 5v14 M5 12h14',
  close: 'm6 6 12 12 M18 6 6 18',
} as const

export type TicketIconName = keyof typeof paths
export function TicketIcon({ name, size = 18 }: { name: TicketIconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={name === 'more' ? 3.6 : 1.6}
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function teamIcon(team: TicketRow['team']): TicketIconName {
  if (team === 'maintenance') return 'wrench'
  if (team === 'cleaning') return 'cleaning'
  if (team === 'guest_comms' || team === 'guest_experience') return 'chat'
  if (team === 'finance') return 'wallet'
  return 'building'
}

export function TicketStatus({ ticket }: { ticket: TicketRow }) {
  const { t, lang } = useI18n()
  const progress = ticket.status === 'open' || ticket.status === 'declined' ? ticket.deskProgress : undefined
  const label =
    progress === 'working'
      ? lang === 'de'
        ? 'In Bearbeitung'
        : 'In progress'
      : progress === 'blocked'
        ? lang === 'de'
          ? 'Wartet'
          : 'Waiting'
        : t(`ticket.${ticket.status}`)
  return (
    <span className={`tw-status tw-status--${progress ?? ticket.status}`}>
      <i aria-hidden="true" />
      {label}
    </span>
  )
}

export function TicketPriority({ priority }: { priority: TicketRow['priority'] }) {
  const { t } = useI18n()
  return (
    <span className={`tw-priority tw-priority--${priority}`}>
      <i aria-hidden="true">
        <b />
        <b />
        <b />
      </i>
      {t(`prio.${priority}`)}
    </span>
  )
}

type CaseHandling = Pick<StaffCaseRow, 'status' | 'handledBy' | 'staffHandler'> & Pick<StaffCaseView, 'staffControl'>

export function caseHandler(row: CaseHandling | undefined, resolved: boolean, t: Translate): string {
  if (!row) return t(resolved ? 'case.resolved' : 'board.handlerUnknown')
  if (row.status === 'resolved') return t('case.resolved')
  if (row.handledBy === 'team') {
    const handler = row.staffHandler
    if (handler?.kind === 'named' && handler.name.trim()) return handler.name
    if (handler?.kind === 'self' || row.staffControl === 'mine') return t('board.handlerSelf')
    if (handler?.kind === 'available' || row.staffControl === 'available') return t('board.handlerAvailable')
    return t('board.teamHasCase')
  }
  return t(row.status === 'handed_over' ? 'board.handoverPending' : 'board.agent')
}

export function TicketResponsibility({ ticket, cases, questionTeam }: { ticket: TicketRow; cases: StaffCaseRow[]; questionTeam?: TicketRow['team'] }) {
  const { t } = useI18n()
  const ownerLabel = useOwnerLabel()
  const names = [...new Set(ticket.caseIds.map(id => caseHandler(
    cases.find(row => row.caseId === id), ticket.resolvedCases?.some(row => row.caseId === id) ?? false, t,
  )))]
  let nextOwner = ownerLabel(ownerGroup(ticket))
  if (ticket.owner === 'agent') nextOwner = t('board.agent')
  if (ticket.owner === 'contractor') nextOwner = contractorDisplayName(ticket) ?? nextOwner
  return (
    <dl className="tw-responsibility">
      {names.length > 0 && <div>
        <dt>{t('board.caseHandling')}</dt>
        <dd>{names.slice(0, 2).join(' · ')}{names.length > 2 && ` +${names.length - 2}`}</dd>
      </div>}
      <div>
        <dt>{t(questionTeam ? 'board.questionTeam' : 'board.nextOwner')}</dt>
        <dd>{questionTeam ? t(`team.${questionTeam}`) : nextOwner}</dd>
      </div>
    </dl>
  )
}

export function TicketAttention({ ticket }: { ticket: TicketRow }) {
  const { lang } = useI18n()
  if (!ticket.attention) return null
  const reasons =
    lang === 'de'
      ? {
          missed_update: 'Rückmeldung überfällig',
          timing_conflict: 'Gast bittet um eine andere Zeit',
          guest_concern: 'Gast zeigt sich besorgt',
        }
      : {
          missed_update: 'Guest update overdue',
          timing_conflict: 'Guest needs a different time',
          guest_concern: 'Guest expresses concern',
        }
  return <>{reasons[ticket.attention.reason]}</>
}

function onBackdrop(event: React.PointerEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
}

export function TicketDrawer({
  title,
  label,
  onDismiss,
  busy = false,
  allowVoice = false,
  children,
}: {
  title: string
  label?: string
  onDismiss: () => void
  busy?: boolean
  allowVoice?: boolean
  children: ReactNode
}) {
  const voiceSlot = useContext(StaffVoicePlacement)
  const dialog = useRef<HTMLDialogElement>(null)
  const backdropPointer = useRef<number | null>(null)
  const titleId = useId()
  const { lang } = useI18n()
  useEffect(() => {
    const el = dialog.current
    const trigger = document.activeElement
    el?.showModal()
    el?.querySelector('h2')?.focus({ preventScroll: true })
    return () => {
      el?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      className="tw-drawer"
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        if (busy && event.cancelable) event.preventDefault()
      }}
      onClose={(event) => {
        const el = event.currentTarget
        if (el.open || !el.isConnected) return
        if (busy) el.showModal()
        else onDismiss()
      }}
      onPointerDown={(event) => {
        backdropPointer.current = event.isPrimary && event.button === 0 && onBackdrop(event) ? event.pointerId : null
      }}
      onPointerUp={(event) => {
        const dismiss = backdropPointer.current === event.pointerId && onBackdrop(event)
        backdropPointer.current = null
        if (dismiss && !busy) event.currentTarget.close()
      }}
      onPointerCancel={() => {
        backdropPointer.current = null
      }}
    >
      <div className="tw-drawer-head">
        <div>
          {label && <p className="tw-section-label">{label}</p>}
          <h2 id={titleId} tabIndex={-1}>
            {title}
          </h2>
        </div>
        <button
          type="button"
          className="tw-icon-btn"
          aria-label={lang === 'de' ? 'Schließen' : 'Dismiss'}
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          <TicketIcon name="close" />
        </button>
      </div>
      <div className="tw-drawer-body">{children}</div>
      {allowVoice && voiceSlot && <div className="staff-voice-placement" ref={voiceSlot} />}
    </dialog>
  )
}

export function TicketDetails({
  ticket,
  cases,
  caseHref,
  now,
}: {
  ticket: TicketRow
  cases: StaffCaseRow[]
  caseHref: (id: string) => string
  now: Date
}) {
  const { t, lang } = useI18n()
  const owner = useOwnerLabel()(ownerGroup(ticket))
  const l = (de: string, en: string) => (lang === 'de' ? de : en)
  const team = t(`team.${ticket.team}`)
  const contractor = contractorDisplayName(ticket)
  const change = ticket.lastChange
  return (
    <>
      <div className="tw-detail-head">
        <TicketSymbol ticket={ticket} size="md" />
        <div className="tw-detail-pills">
          <TicketStatus ticket={ticket} />
          <TicketPriority priority={ticket.priority} />
        </div>
      </div>
      <section className="tw-next">
        <h3>
          <TicketIcon name="arrow" size={16} />
          {l('Nächster Schritt', 'Next step')}
        </h3>
        <p>{ticketNextStep(ticket, lang)}</p>
        {ticket.attention && (
          <p className="tw-attention">
            <TicketAttention ticket={ticket} />
            {ticket.attention.by && ' · ' + formatWhen(ticket.attention.by, now, lang)}
          </p>
        )}
        {ticket.status !== 'closed' && <TicketResponsibility ticket={ticket} cases={cases} />}
      </section>
      <dl className="tw-facts">
        {(team !== owner || ticket.status === 'closed') && (
          <>
            <dt>Team</dt>
            <dd>{team}</dd>
          </>
        )}
        {(ticket.owner !== 'contractor' || ticket.status === 'closed') && contractor && (
          <>
            <dt>{l('Dienstleister', 'Contractor')}</dt>
            <dd>{contractor}</dd>
          </>
        )}
        <dt>{t(`scope.${ticket.scope.level}`)}</dt>
        <dd>{ticket.scopeLabel}</dd>
        {ticket.window && (
          <>
            <dt>{l('Zeitfenster', 'Time window')}</dt>
            <dd>{formatWindow(ticket.window, now, lang)}</dd>
          </>
        )}
        {ticket.dueBy && (
          <>
            <dt>{l('Fällig bis', 'Due by')}</dt>
            <dd>{formatWhen(ticket.dueBy, now, lang)}</dd>
          </>
        )}
        {ticket.sourceChannel === 'whatsapp' && (
          <>
            <dt>{l('Kanal', 'Channel')}</dt>
            <dd>WhatsApp</dd>
          </>
        )}
      </dl>
      {!!ticket.wifiDiagnostics?.length && (
        <section className="tw-detail-group">
          <h3>{l('WLAN-Diagnose', 'Wi-Fi diagnostics')}</h3>
          <ul>
            {ticket.wifiDiagnostics.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      )}
      {change && (
        <section className="tw-detail-group">
          <h3>{l('Letzte Änderung', 'Latest change')}</h3>
          <p>
            <time dateTime={change.at}>{formatWhen(change.at, now, lang)}</time> · {change.reason ?? change.text}
          </p>
        </section>
      )}
      {!!ticket.caseIds.length && (
        <section className="tw-detail-group">
          <h3>{l('Verknüpfte Fälle', 'Linked cases')}</h3>
          <ul className="tw-linked">
            {ticket.caseIds.map((id, index) => {
              const row = cases.find((c) => c.caseId === id)
              const resolved = ticket.resolvedCases?.find(c => c.caseId === id)
              return (
                <li key={id}>
                  <Link to={caseHref(id)}>
                    <span>{row ? row.unitLabel + ' · ' + row.headline : (resolved?.unitLabel ?? l('Fall ', 'Case ') + (index + 1))}
                      {(ticket.caseIds.length > 1 || resolved) && <small className="tw-linked-handler">{caseHandler(row, !!resolved, t)}</small>}
                    </span>
                    <TicketIcon name="chevron" size={15} />
                  </Link>
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </>
  )
}
