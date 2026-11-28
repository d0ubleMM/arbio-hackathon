import { useState, type FormEvent, type ReactNode } from 'react'
import { NavLink } from 'react-router'
import type { StaffInboxView } from '@core/contracts'
import type { ApiError } from '../api/client'
import { DemoBar } from '../app/DemoBar'
import { errorText, LanguageToggle, useI18n } from '../app/i18n'
import { demoStaffLink } from '../fixtures'
import type { SessionState } from './useStaff'

interface ShellProps {
  demo: string | null
  session: SessionState
  counts?: StaffInboxView['counts']
  onLogin: (passcode: string) => Promise<ApiError | null>
  onLogout: () => void
  onRetry: () => void
  children: ReactNode
}

export function staffHref(path: string, demo: string | null): string {
  return demo ? demoStaffLink(path) : path
}

/** Top bar, navigation and the passcode gate around every back-office page. */
export function StaffShell({ demo, session, counts, onLogin, onLogout, onRetry, children }: ShellProps) {
  const { t } = useI18n()
  const nav = [
    { to: '/staff', label: t('staff.nav.inbox'), count: counts?.questionsOpen, end: true },
    { to: '/staff/tickets', label: t('staff.nav.tickets'), count: counts?.openTickets },
    { to: '/staff/knowledge', label: t('staff.nav.knowledge') },
    { to: '/staff/crew', label: 'Partnerzugang' },
    { to: '/staff/analytics', label: t('staff.nav.analytics') },
  ]
  return (
    <div className="staff">
      {demo && <DemoBar name={demo} />}
      <header className="staff-top">
        <p className="staff-top__brand">
          <span className="wordmark">arbio</span>
          <span className="staff-top__product">{t('staff.product')}</span>
        </p>
        {session.status === 'signed_in' && (
          <nav className="staff-nav" aria-label={t('staff.product')}>
            {nav.map((item) => (
              <NavLink key={item.to} to={staffHref(item.to, demo)} end={item.end} className={({ isActive }) => ['staff-nav__link', isActive && 'is-active'].filter(Boolean).join(' ')}>
                {item.label}
                {item.count !== undefined && item.count > 0 && <span className="staff-nav__count num">{item.count}</span>}
              </NavLink>
            ))}
          </nav>
        )}
        <div className="staff-top__end">
          {counts && session.status === 'signed_in' && <span className="staff-top__waiting num">{t('staff.countWaiting', { n: counts.waitingGuests })}</span>}
          <LanguageToggle />
          {session.status === 'signed_in' && (
            <button type="button" className="link-button link-button--small" onClick={onLogout}>
              {t('staff.logout')}
            </button>
          )}
        </div>
      </header>
      {session.status === 'signed_in' ? (
        children
      ) : session.status === 'signed_out' ? (
        <Login onLogin={onLogin} />
      ) : session.status === 'error' ? (
        <main className="staff-center" role="alert">
          <p>{errorText(t, session.error)}</p>
          <button type="button" className="btn btn--secondary" onClick={onRetry}>
            {t('common.retry')}
          </button>
        </main>
      ) : (
        <main className="staff-center" aria-busy="true">
          <p className="quiet">{t('common.loading')}</p>
        </main>
      )}
    </div>
  )
}

function Login({ onLogin }: { onLogin: (passcode: string) => Promise<ApiError | null> }) {
  const { t } = useI18n()
  const [passcode, setPasscode] = useState('')
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!passcode) return
    setBusy(true)
    const problem = await onLogin(passcode)
    setBusy(false)
    setError(problem)
    if (problem) setPasscode('')
  }
  return (
    <main className="staff-center">
      <form className="login" onSubmit={(event) => void submit(event)}>
        <h1 className="login__title">{t('staff.loginTitle')}</h1>
        <p className="quiet">{t('staff.loginIntro')}</p>
        <label className="field">
          <span className="field__label">{t('staff.passcode')}</span>
          <input className="input" type="password" autoComplete="current-password" value={passcode} onChange={(event) => setPasscode(event.target.value)} autoFocus />
        </label>
        {error && (
          <p className="field-hint is-urgent" role="alert">
            {error.code === 'unauthorized' || error.code === 'forbidden' ? t('staff.loginWrong') : errorText(t, error)}
          </p>
        )}
        <button type="submit" className="btn btn--primary btn--wide" disabled={busy || !passcode}>
          {t('staff.login')}
        </button>
      </form>
    </main>
  )
}
