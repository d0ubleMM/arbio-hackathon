import { useEffect } from 'react'
import { Link } from 'react-router'
import { FIXTURES, fixturePath, type Fixture } from '../fixtures'
import { LanguageToggle, useI18n } from './i18n'

/** /demo: every fixture with a link. */
export function DemoIndex() {
  const { t } = useI18n()
  useEffect(() => {
    document.title = `Arbio · ${t('demo.title')}`
  }, [t])
  const guest = FIXTURES.filter((f) => f.kind === 'guestCase' || f.kind === 'guestHome')
  const staff = FIXTURES.filter((f) => f.kind !== 'guestCase' && f.kind !== 'guestHome')
  return (
    <main className="demo-index">
      <header className="demo-index__head">
        <p className="wordmark">arbio</p>
        <LanguageToggle />
      </header>
      <h1 className="page-title">{t('demo.title')}</h1>
      <p className="quiet demo-index__intro">{t('demo.intro')}</p>
      <div className="demo-index__columns">
        <FixtureList title={t('demo.guest')} items={guest} />
        <FixtureList title={t('demo.staff')} items={staff} />
      </div>
      <section className="demo-index__section">
        <h2 className="column-title">{t('demo.pilot')}</h2>
        <p>
          <Link className="link" to="/pilot">
            /pilot
          </Link>
        </p>
      </section>
    </main>
  )
}

function FixtureList({ title, items }: { title: string; items: Fixture[] }) {
  return (
    <section className="demo-index__section">
      <h2 className="column-title">{title}</h2>
      <ul className="demo-index__list">
        {items.map((fixture) => (
          <li key={fixture.name}>
            <Link to={fixturePath(fixture)} className="demo-index__link">
              <span className="demo-index__title">{fixture.title}</span>
              <code className="demo-index__name">{fixture.name}</code>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}
