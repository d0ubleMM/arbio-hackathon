import { useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router'
import type { GuestHomeView } from '@core/contracts'
import type { ApiError } from '../api/client'
import { DemoBar } from '../app/DemoBar'
import { NowProvider, useDemoName, useNow } from '../app/context'
import { formatStay, langFromTag, type Lang } from '../app/format'
import { errorText, LanguageScope, useI18n } from '../app/i18n'
import { IconChevron } from '../app/icons'
import type { CaptureResult } from '../capture/devices'
import { PushToTalkButton } from '../capture/PushToTalkButton'
import { GuestHeader } from './components/GuestHeader'
import { statusSubline } from './logic'
import { useGuestHome } from './useGuestCase'

/** /c/:token: the flat, the stay, the guest's cases and a field to describe a problem. */
export function GuestHomePage() {
  const { token = '' } = useParams()
  const demo = useDemoName()
  const data = useGuestHome(token, demo)
  const app = useI18n()
  const [manual, setManual] = useState<Lang | null>(null)
  const lang = manual ?? (data.view ? langFromTag(data.view.language) : app.lang)
  return (
    <LanguageScope lang={lang} setLang={setManual}>
      <NowProvider frozen={data.now}>
        {data.demo && <DemoBar name={data.demo} />}
        <GuestHeader />
        <main className="guest">
          {data.view && !data.loadError ? (
            <HomeScreen
              view={data.view}
              busy={data.busy}
              caseHref={data.caseHref}
              onReport={(text) => data.openCase(text, lang)}
              onVoice={(capture) => data.openCaseWithVoice(capture, lang)}
            />
          ) : (
            <HomeFallback error={data.loadError} onRetry={data.reload} />
          )}
        </main>
      </NowProvider>
    </LanguageScope>
  )
}

function HomeFallback({ error, onRetry }: { error: ApiError | null; onRetry: () => void }) {
  const { t } = useI18n()
  return (
    <section className="case-card case-card--message" role={error ? 'alert' : undefined} aria-busy={!error}>
      <p className="status status--small">{error ? errorText(t, error) : t('common.loading')}</p>
      {error && (
        <button type="button" className="btn btn--secondary" onClick={onRetry}>
          {t('common.retry')}
        </button>
      )}
    </section>
  )
}

interface HomeProps {
  view: GuestHomeView
  busy: boolean
  caseHref: (caseId: string) => string
  onReport: (text: string) => Promise<ApiError | null>
  onVoice: (capture: CaptureResult) => Promise<ApiError | null>
}

function HomeScreen({ view, busy, caseHref, onReport, onVoice }: HomeProps) {
  const { t, lang } = useI18n()
  const now = useNow()
  const [text, setText] = useState('')
  const [error, setError] = useState<ApiError | null>(null)
  const open = view.cases.filter((c) => !c.resolved)
  const done = view.cases.filter((c) => c.resolved)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!text.trim()) return
    setError(await onReport(text.trim()))
  }

  return (
    <>
      <section className="stay-card" aria-labelledby="stay-title">
        <p className="stay-card__eyebrow">{t('guest.homeStay')}</p>
        <h1 id="stay-title" className="stay-card__title">
          {view.unitLabel}
        </h1>
        <p className="stay-card__meta">
          <span>{view.buildingName}</span>
          <span className="num">{formatStay(view.checkIn, view.checkOut, lang)}</span>
        </p>
      </section>

      <section className="report" aria-labelledby="report-title">
        <h2 id="report-title" className="report__title">
          {t('guest.homeDescribe')}
        </h2>
        <p className="quiet">{t('guest.homeDescribeHint')}</p>
        <form className="report__form" onSubmit={(event) => void submit(event)}>
          <label className="visually-hidden" htmlFor="report-text">
            {t('guest.homeDescribe')}
          </label>
          <textarea id="report-text" className="input input--area" rows={3} value={text} onChange={(event) => setText(event.target.value)} maxLength={2000} />
          <div className="report__actions">
            <PushToTalkButton onRecorded={(capture) => void onVoice(capture).then(setError)} label={t('guest.mic')} disabled={busy} />
            <button type="submit" className="btn btn--primary" disabled={busy || !text.trim()}>
              {t('guest.homeStart')}
            </button>
          </div>
          {error && (
            <p className="field-hint is-urgent" role="alert">
              {errorText(t, error)}
            </p>
          )}
        </form>
      </section>

      <section className="home-cases" aria-labelledby="cases-title">
        <h2 id="cases-title" className="section-title">
          {t('guest.homeCases')}
        </h2>
        {view.cases.length === 0 ? (
          <p className="quiet">{t('guest.homeNoCases')}</p>
        ) : (
          <ul className="case-list">
            {[...open, ...done].map((item) => {
              const sub = statusSubline(item, now, lang)
              return (
                <li key={item.caseId}>
                  <Link to={caseHref(item.caseId)} className={['case-link', item.resolved && 'is-resolved'].filter(Boolean).join(' ')}>
                    <span className={['tag', item.resolved ? 'tag--done' : 'tag--wait'].join(' ')}>{item.resolved ? t('guest.homeDone') : t('guest.homeOpen')}</span>
                    <span className="case-link__headline">{item.headline}</span>
                    {sub && <span className="case-link__sub num">{sub}</span>}
                    <IconChevron className="case-link__chevron" />
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </>
  )
}
