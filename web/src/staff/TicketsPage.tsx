import { WhatsAppInvite } from './components/WhatsAppInvite'
import { useState } from 'react'
import type { TicketRow } from '@core/contracts'
import { TicketDesk } from './components/TicketDesk'
import { Link } from 'react-router'
import { NowProvider, useDemoName, useNow } from '../app/context'
import { categoryLabel, formatSince } from '../app/format'
import { errorText, useI18n } from '../app/i18n'
import { TicketItem, useOwnerLabel } from './components/Running'
import { groupTickets, type OwnerGroup } from './logic'
import { StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'

const ALWAYS: OwnerGroup[] = ['agent', 'technician', 'cleaning', 'team:local_ops', 'guest']

/** /staff/tickets: columns by who has to act next. */
export function TicketsPage() {
  const demo = useDemoName()
  return <StaffPage demo={demo}>{(signedIn, signedOut) => <Board demo={demo} enabled={signedIn} onSignedOut={signedOut} />}</StaffPage>
}

function Board({ demo, enabled, onSignedOut }: { demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const inbox = useInbox(demo, enabled, 'staffTickets', onSignedOut)
  usePublishCounts(inbox.view?.counts)
  return (
    <NowProvider frozen={inbox.now}>
      <BoardScreen inbox={inbox} />
    </NowProvider>
  )
}

function BoardScreen({ inbox }: { inbox: ReturnType<typeof useInbox> }) {
  const { t, lang } = useI18n()
  const now = useNow()
  const ownerLabel = useOwnerLabel()
  const [manage,setManage] = useState<'new'|'archive'|'guest'|TicketRow|null>(null)
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, inbox.demo)
  if (!inbox.view) {
    return (
      <main className="staff-center" role={inbox.error ? 'alert' : undefined}>
        <p className="quiet">{inbox.error ? errorText(t, inbox.error) : t('common.loading')}</p>
        {inbox.error && (
          <button type="button" className="btn btn--secondary" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        )}
      </main>
    )
  }
  const columns = groupTickets(inbox.view.tickets, { keepEmpty: ALWAYS })
  return (
    <main className="board-page">
      <header className="page-head">
        <h1 className="page-title">{t('board.title')}</h1>
        <p className="quiet">{t('board.intro')}</p>
      </header>
      {!inbox.demo && <WhatsAppInvite/>}
      {!inbox.demo && <TicketDesk mode={typeof manage === 'object' && manage ? inbox.view.tickets.find(row=>row.ticketId===manage.ticketId) ?? manage : manage}
        select={setManage} cases={inbox.view.cases} refresh={inbox.reload} now={now} caseHref={caseHref}/>}
      {inbox.error && (
        <p className="banner banner--wait" role="alert">
          {errorText(t, inbox.error)}{' '}
          <button type="button" className="link-button link-button--small" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        </p>
      )}
      <div className="board" role="list">
        {columns.map(({ group, tickets }) => (
          <section key={group} className="board__column" role="listitem" aria-labelledby={`col-${group}`}>
            <h2 id={`col-${group}`} className="board__title">
              {ownerLabel(group)} <span className="num quiet">{tickets.length}</span>
            </h2>
            {tickets.length === 0 ? (
              <p className="board__empty quiet">{t('board.empty')}</p>
            ) : (
              <ul className="board__list">
                {tickets.map((ticket) => (
                  <li key={ticket.ticketId}>
                    <TicketItem ticket={ticket} now={now} caseHref={caseHref} />
                    {!inbox.demo && <button className="link-button desk-manage" onClick={()=>{setManage(ticket);document.querySelector('.desk-tools')?.scrollIntoView({block:'start'})}}>
                      {lang === 'de' ? 'Ticket bearbeiten' : 'Manage ticket'}</button>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>

      <section className="cases-table" aria-labelledby="cases-title">
        <h2 id="cases-title" className="column-title">
          {t('board.cases')}
        </h2>
        <table className="table">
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
            {inbox.view.cases.map((row) => (
              <tr key={row.caseId}>
                <td>
                  <Link className="link" to={caseHref(row.caseId)}>
                    {row.unitLabel}
                  </Link>
                </td>
                <td>{row.headline}</td>
                <td className="quiet">{categoryLabel(row.category, lang)}</td>
                <td>
                  <span className={['tag', row.handledBy === 'team' ? 'tag--wait' : 'tag--neutral'].join(' ')}>{t(`case.${row.status}`)}</span>
                </td>
                <td className="quiet">{row.signals.map((signal) => t(`signal.${signal}`)).join(', ') || '–'}</td>
                <td className="num quiet">{row.waitingSince ? formatSince(row.waitingSince, now, lang) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  )
}
