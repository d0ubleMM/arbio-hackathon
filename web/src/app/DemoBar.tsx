import { Link } from 'react-router'
import { findFixture, fixturePath, HEATING_STORY } from '../fixtures'
import { useI18n } from './i18n'

/** A slim strip above fixture pages: which fixture, previous/next in the heating story, all fixtures. */
export function DemoBar({ name }: { name: string }) {
  const { t } = useI18n()
  const fixture = findFixture(name)
  const index = HEATING_STORY.indexOf(name)
  const previous = index > 0 ? findFixture(HEATING_STORY[index - 1]!) : undefined
  const next = index >= 0 && index < HEATING_STORY.length - 1 ? findFixture(HEATING_STORY[index + 1]!) : undefined
  return (
    <div className="demo-bar" role="note">
      <span className="demo-bar__badge">{t('common.demoBadge')}</span>
      <span className="demo-bar__title">{fixture?.title ?? name}</span>
      <span className="demo-bar__nav">
        {previous && (
          <Link to={fixturePath(previous)} aria-label="previous state">
            ‹
          </Link>
        )}
        {next && (
          <Link to={fixturePath(next)} aria-label="next state">
            ›
          </Link>
        )}
        <Link to="/demo">{t('demo.title')}</Link>
        {fixture?.kind.startsWith('staff') && <Link to={fixture.kind === 'staffChats' ? '/staff/chats' : fixture.kind === 'staffInbox' ? '/staff' : '/staff/tickets'}>{t('demo.openWorkspace')}</Link>}
      </span>
    </div>
  )
}
