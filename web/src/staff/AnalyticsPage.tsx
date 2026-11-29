import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, type AnalyticsReport, type AnalyticsRows, type ApiError } from '../api/client'
import { NowProvider, useDemoName } from '../app/context'
import { categoryLabel, formatNumber, formatPercent, TIME_ZONE, type Lang } from '../app/format'
import { errorText, useI18n, type Translate } from '../app/i18n'
import { fixtureFor } from '../fixtures'
import { StaffPage } from './StaffPage'

const REPORTS: AnalyticsReport[] = ['punctuality', 'coverage', 'repeats', 'questions', 'resolution']

function dateInput(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

/** /staff/analytics: the five reports as readable tables. */
export function AnalyticsPage() {
  const demo = useDemoName()
  return <StaffPage demo={demo}>{(signedIn) => <AnalyticsLoader demo={demo} enabled={signedIn} />}</StaffPage>
}

type Loaded = { [R in AnalyticsReport]?: AnalyticsRows[R] }

function AnalyticsLoader({ demo, enabled }: { demo: string | null; enabled: boolean }) {
  const fixture = demo ? fixtureFor(demo, 'staffAnalytics') : null
  const today = fixture ? new Date(fixture.now) : new Date()
  const [range, setRange] = useState({ from: dateInput(new Date(today.getTime() - 27 * 86_400_000)), to: dateInput(today) })
  const [data, setData] = useState<Loaded>(fixture ? fixture.reports : {})
  const [errors, setErrors] = useState<Partial<Record<AnalyticsReport, ApiError>>>({})
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (fixture) {
      setData(fixture.reports)
      return
    }
    if (!enabled) return
    const fromDate = new Date(`${range.from}T00:00:00`)
    const toDate = new Date(`${range.to}T23:59:59`)
    if (!Number.isFinite(fromDate.getTime()) || !Number.isFinite(toDate.getTime()) || fromDate >= toDate) return
    let cancelled = false
    const from = fromDate.toISOString()
    const to = toDate.toISOString()
    void Promise.all(REPORTS.map(async (report) => [report, await api.staffAnalytics(report, { from, to })] as const)).then((results) => {
      if (cancelled) return
      const next: Loaded = {}
      const problems: Partial<Record<AnalyticsReport, ApiError>> = {}
      for (const [report, result] of results) {
        if (result.ok) (next as Record<string, unknown>)[report] = result.data
        else problems[report] = result.error
      }
      setData(next)
      setErrors(problems)
    })
    return () => {
      cancelled = true
    }
  }, [fixture?.name, enabled, attempt])

  return (
    <NowProvider frozen={fixture?.now}>
      <AnalyticsScreen range={range} onRange={setRange} onShow={() => setAttempt((n) => n + 1)} data={data} errors={errors} />
    </NowProvider>
  )
}

interface ScreenProps {
  range: { from: string; to: string }
  onRange: (range: { from: string; to: string }) => void
  onShow: () => void
  data: Loaded
  errors: Partial<Record<AnalyticsReport, ApiError>>
}

const WEEKDAYS: Record<Lang, string[]> = {
  de: ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
}

function AnalyticsScreen({ range, onRange, onShow, data, errors }: ScreenProps) {
  const { t, lang } = useI18n()
  const minutes = (n: number) => t('an.minutes', { n: formatNumber(n, lang) })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onShow()
  }
  return (
    <main className="page">
      <header className="page-head page-head--row">
        <div>
          <h1 className="page-title">{t('an.title')}</h1>
          <p className="quiet">{t('an.intro')}</p>
        </div>
        <form className="range" onSubmit={submit}>
          <label className="field field--inline">
            <span className="field__label">{t('an.from')}</span>
            <input className="input" type="date" value={range.from} onChange={(event) => onRange({ ...range, from: event.target.value })} />
          </label>
          <label className="field field--inline">
            <span className="field__label">{t('an.to')}</span>
            <input className="input" type="date" value={range.to} onChange={(event) => onRange({ ...range, to: event.target.value })} />
          </label>
          <button type="submit" className="btn btn--secondary">
            {t('an.show')}
          </button>
        </form>
      </header>

      <div className="reports">
        <Report title={t('an.punctuality')} error={errors.punctuality} t={t} rows={data.punctuality}
          head={[t('an.col.contractor'), t('an.col.jobs'), t('an.col.accept'), t('an.col.onTime'), t('an.col.reopened')]}
          render={(row) => [row.contractorName ?? <span className="mono">{row.contractorKey}</span>, formatNumber(row.jobs, lang), minutes(row.medianMinutesToAccept), <Share value={row.onTimeShare} lang={lang} good />, <Share value={row.reopenedShare} lang={lang} />]}
        />
        <Report title={t('an.coverage')} error={errors.coverage} t={t} rows={data.coverage}
          head={[t('an.col.team'), t('an.col.slot'), t('an.col.jobs'), t('an.col.accept'), t('an.col.unaccepted')]}
          render={(row) => [t(`team.${row.team}`), `${WEEKDAYS[lang][row.weekday] ?? row.weekday} ${String(row.hour).padStart(2, '0')}:00`, formatNumber(row.jobs, lang), minutes(row.medianMinutesToAccept), <Share value={row.unacceptedShare} lang={lang} />]}
        />
        <Report title={t('an.repeats')} error={errors.repeats} t={t} rows={data.repeats}
          head={[t('an.col.unit'), t('an.col.category'), t('an.col.cases'), t('an.col.reopened')]}
          render={(row) => [
            row.buildingName && row.unitLabel
              ? `${row.buildingName} · ${row.unitLabel}`
              : row.unitLabel ?? row.buildingName ?? `${row.buildingId} · ${row.unitId}`,
            categoryLabel(row.category, lang),
            formatNumber(row.cases, lang),
            formatNumber(row.reopened, lang),
          ]}
        />
        <Report title={t('an.questions')} error={errors.questions} t={t} rows={data.questions}
          head={[t('an.col.week'), t('an.col.cases'), t('an.col.questions'), t('an.col.per100')]}
          render={(row) => [new Intl.DateTimeFormat(lang === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'short' }).format(new Date(row.weekStart)), formatNumber(row.cases, lang), formatNumber(row.questions, lang), formatNumber(row.questionsPer100Cases, lang, 1)]}
        />
        <Report title={t('an.resolution')} error={errors.resolution} t={t} rows={data.resolution}
          head={[t('an.col.category'), t('an.col.cases'), t('an.col.resolve'), t('an.col.autonomous')]}
          render={(row) => [categoryLabel(row.category, lang), formatNumber(row.cases, lang), minutes(row.medianMinutesToResolve), <Share value={row.autonomousShare} lang={lang} good />]}
        />
      </div>
    </main>
  )
}

/** A share with a thin bar; "good" shares are drawn green, the others amber. */
function Share({ value, lang, good }: { value: number; lang: Lang; good?: boolean }) {
  return (
    <span className="share">
      <span className="num">{formatPercent(value, lang)}</span>
      <span className="share__bar" aria-hidden="true">
        <span className={good ? 'is-good' : 'is-bad'} style={{ width: `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` }} />
      </span>
    </span>
  )
}

function Report<T>({ title, head, rows, render, error, t }: { title: string; head: string[]; rows: T[] | undefined; render: (row: T) => ReactNode[]; error?: ApiError; t: Translate }) {
  return (
    <section className="panel report-table" aria-label={title}>
      <h2 className="panel__title">{title}</h2>
      {error ? (
        <p className="quiet" role="alert">
          {errorText(t, error)}
        </p>
      ) : !rows ? (
        <p className="quiet">{t('common.loading')}</p>
      ) : rows.length === 0 ? (
        <p className="quiet">{t('an.empty')}</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {head.map((cell, index) => (
                <th key={index} scope="col" className={index > 0 ? 'is-number' : undefined}>
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {render(row).map((cell, index) => (index === 0 ? <th key={index} scope="row">{cell}</th> : <td key={index} className="is-number">{cell}</td>))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
