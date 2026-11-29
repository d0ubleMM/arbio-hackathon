import { useState } from 'react'
import { Link } from 'react-router'
import type { StaffCallRow, StaffCaseRow } from '@core/contracts'
import { useDemoName } from '../app/context'
import { categoryLabel, formatDateTime } from '../app/format'
import { errorText, useI18n } from '../app/i18n'
import { IconChevron } from '../app/icons'
import { StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'
import './resident-chats.css'

export function ResidentChatsPage() {
  const demo = useDemoName()
  return <StaffPage demo={demo}>{(enabled, onSignedOut) =>
    <Chats demo={demo} enabled={enabled} onSignedOut={onSignedOut} />
  }</StaffPage>
}

const noCalls: StaffCallRow[] = []

type ChatRow = StaffCaseRow & { chat: NonNullable<StaffCaseRow['chat']> }

function searchable(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

function Chats({ demo, enabled, onSignedOut }: { demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const { t, lang } = useI18n()
  const { view, error, reload } = useInbox(demo, enabled, 'staffChats', onSignedOut)
  usePublishCounts(view?.counts, view ? view.calls ?? noCalls : undefined)
  const [query, setQuery] = useState('')
  const chats = (view?.cases ?? []).filter((row): row is ChatRow => !!row.chat)
    .sort((a, b) => Date.parse(b.chat.at) - Date.parse(a.chat.at) || a.caseId.localeCompare(b.caseId))
  const term = searchable(query.trim())
  const visible = chats.filter(({ chat, unitLabel, buildingName }) =>
    searchable([chat.guestName, unitLabel, buildingName, chat.preview].join(' ')).includes(term))

  return <main className="resident-chats">
    <header className="workspace-heading">
      <h1>{t('staff.nav.chats')}</h1>
      {view && <span className="resident-chats__count"><span className="visually-hidden">{t('chats.total')} </span>{chats.length}</span>}
    </header>
    {error && <p role="alert" className="banner banner--wait">
      {errorText(t, error)} <button type="button" className="link-button" onClick={reload}>{t('common.retry')}</button>
    </p>}
    {!view && !error && <p role="status" className="quiet">{t('common.loading')}</p>}
    {view && <>
      <input className="input resident-chats__search" type="search" value={query} aria-label={t('chats.search')}
        placeholder={t('chats.search')} onChange={event => setQuery(event.target.value)} />
      <p role="status" aria-atomic="true" className={visible.length ? 'visually-hidden' : 'resident-chats__empty'}>
        {visible.length === 0 ? t(chats.length ? 'chats.noResults' : 'chats.empty') : term && `${t('chats.total')} ${visible.length}`}
      </p>
      {visible.length > 0 &&
        <ul className="resident-chats__list">
          {visible.map(row => {
            const { chat } = row
            const name = chat.guestName || t('case.from.guest')
            const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => Array.from(part)[0]).join('')
            return <li key={row.caseId}>
              <Link className="resident-chat" to={staffHref('/staff/case/' + encodeURIComponent(row.caseId), demo) + '#conv-title'}>
                <span className="resident-chat__avatar" aria-hidden="true">{initials}</span>
                <span className="resident-chat__name" dir="auto">{name}</span>
                <time className="resident-chat__time" dateTime={chat.at}>{formatDateTime(chat.at, lang)}</time>
                <span className="resident-chat__unit">{row.unitLabel}{row.category && <> · {categoryLabel(row.category, lang)}</>}</span>
                <span className="resident-chat__preview" dir="auto">
                  {chat.from !== 'guest' && <strong>{t(`case.from.${chat.from}`)} · </strong>}
                  {chat.preview || (chat.hasAttachment ? t('chats.attachment') : row.headline)}
                </span>
                <IconChevron size={17} className="resident-chat__arrow" />
              </Link>
            </li>
          })}
        </ul>}
    </>}
  </main>
}
