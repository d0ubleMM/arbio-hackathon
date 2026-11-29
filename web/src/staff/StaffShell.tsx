import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, NavLink, useLocation } from 'react-router'
import type { StaffCallRow, StaffInboxView } from '@core/contracts'
import type { ApiError } from '../api/client'
import { EntryPhoto, WorkspaceBrand } from '../app/WorkspaceBrand'
import { IconArrowLeft, IconChart, IconChat, IconChevron, IconClose, IconExit, IconHandbook, IconInbox, IconMenu, IconPartners, IconPhone, IconTickets } from '../app/icons'
import { DemoBar } from '../app/DemoBar'
import { errorText, LanguageToggle, useI18n } from '../app/i18n'
import { demoStaffLink } from '../fixtures'
import { StaffVoiceDock, StaffVoicePlacement, type StaffVoiceDockProps } from '../staff-voice-nav/backoffice'
import type { SessionState } from './useStaff'
import { callsShortText, waitingCalls } from './calls-logic'

interface ShellProps {
  demo: string | null
  session: SessionState
  counts?: StaffInboxView['counts']
  /** Calls on open cases; the waiting ones show on the calls entry from every page. */
  calls?: StaffCallRow[]
  onLogin: (passcode: string) => Promise<ApiError | null>
  onLogout: () => void
  onRetry: () => void
  children: ReactNode
  voice?: StaffVoiceDockProps
}

export function staffHref(path: string, demo: string | null): string {
  return demo ? demoStaffLink(path) : path
}

export function StaffShell({ demo, session, counts, calls, onLogin, onLogout, onRetry, children, voice }: ShellProps) {
  const { t, lang } = useI18n()
  const { pathname } = useLocation()
  const signedIn = session.status === 'signed_in'
  const [expanded, setExpanded] = useState(false)
  const [voiceSlot, setVoiceSlot] = useState<HTMLDivElement | null>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const callsWaiting = waitingCalls(calls).length
  const groups = [
    { title: t('staff.nav.workspace'), links: [
      { to: '/staff/calls', label: t('staff.nav.calls'), icon: IconPhone, count: callsWaiting, ringing: callsWaiting > 0 },
      { to: '/staff/tickets', label: t('staff.nav.tickets'), icon: IconTickets, count: counts?.openTickets },
      { to: '/staff', label: t('staff.nav.inbox'), icon: IconInbox, count: counts?.questionsOpen },
      { to: '/staff/chats', label: t('staff.nav.chats'), icon: IconChat },
    ] },
    { title: t('staff.nav.manage'), links: [
      { to: '/staff/crew', label: t('staff.nav.team'), icon: IconPartners },
      { to: '/staff/knowledge', label: t('staff.nav.knowledge'), icon: IconHandbook },
      { to: '/staff/analytics', label: t('staff.nav.analytics'), icon: IconChart },
    ] },
  ]
  const current = groups.flatMap(group => group.links).find(link => (demo ? '/demo' : '') + link.to === pathname)
  if (session.status === 'checking') {
    return <main className="workspace-theme workspace-loading" lang={lang} aria-busy="true">
      <p role="status">{t('common.loading')}</p>
    </main>
  }
  if (session.status === 'error') {
    return <main className="workspace-theme workspace-loading" lang={lang}>
      <div className="workspace-load-error">
        <Link to="/" aria-label={t('staff.nav.choose')}><WorkspaceBrand /></Link>
        <p role="alert">{errorText(t, session.error)}</p>
        <button type="button" className="btn btn--secondary" onClick={onRetry}>{t('common.retry')}</button>
      </div>
    </main>
  }
  return (
    <div lang={lang} className={'staff workspace-theme' + (signedIn ? ' staff--workspace' : ' staff--entry')}>
      {demo && <DemoBar name={demo} />}
      {signedIn ? (
        <div className="workspace-layout">
          <aside className="workspace-rail" onKeyDown={event => {
            if (event.key === 'Escape' && expanded) { setExpanded(false); menuButton.current?.focus() }
          }}>
            <div className="rail-mast">
              <Link to="/" aria-label={t('staff.nav.choose')}><WorkspaceBrand /></Link>
              <span className="rail-product">Service Desk</span>
              {callsWaiting > 0 && <Link className="rail-call-alert" to={staffHref('/staff/calls', demo)}>
                <IconPhone size={15} /><span className="call-pulse" aria-hidden="true" />{callsShortText(callsWaiting, lang)}
              </Link>}
              <button type="button" className="rail-toggle" ref={menuButton} onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded} aria-controls="workspace-navigation" aria-label={t('staff.nav.menu')}>
                {expanded ? <IconClose size={19} /> : <IconMenu size={19} />}
              </button>
            </div>
            <div className={'rail-body' + (expanded ? ' rail-body--open' : '')} id="workspace-navigation">
              <nav aria-label={t('staff.nav.menu')} className="rail-nav">
                {groups.map(group => <div className="rail-group" key={group.title}>
                  <p>{group.title}</p>
                  {group.links.map(item => <NavLink key={item.to} to={staffHref(item.to, demo)} end={item.to === '/staff'}
                    onClick={() => setExpanded(false)} className={({isActive}) => 'rail-link' + (isActive ? ' is-active' : '')}>
                    <item.icon size={18}/><span>{item.label}</span>
                    {'ringing' in item && item.ringing && <span className="call-pulse rail-call-pulse" aria-hidden="true" />}
                    {'count' in item && typeof item.count === 'number' && item.count > 0 && <span className={'rail-count num' + ('ringing' in item && item.ringing ? ' rail-count--call' : '')}
                      {...('ringing' in item && item.ringing ? { 'aria-label': callsShortText(item.count, lang) } : {})}>{item.count}</span>}
                  </NavLink>)}
                </div>)}
              </nav>
              <div className="rail-footer">
                <LanguageToggle />
                <button className="rail-link" type="button" onClick={onLogout}><IconExit size={17}/>{t('staff.logout')}</button>
              </div>
            </div>
          </aside>
          <div className="workspace-content">
            <header className="workspace-crumb">
              <span>{t('staff.product')}</span><IconChevron size={13}/><strong>{current?.label ?? t('staff.caseLabel')}</strong>
              {counts && counts.waitingGuests > 0 && <span className="workspace-wait">{t('staff.countWaiting', {n: counts.waitingGuests})}</span>}
            </header>
            <StaffVoicePlacement.Provider value={voice ? setVoiceSlot : null}>
              {children}
            </StaffVoicePlacement.Provider>
            {voice && <StaffVoiceDock key={session.me.staffId} slot={voiceSlot} {...voice} />}
          </div>
        </div>
      ) : (
        <div className="entry-layout">
          <div className="entry-column">
            <header className="entry-header"><Link to="/" aria-label={t('staff.nav.choose')}><WorkspaceBrand /></Link><LanguageToggle /></header>
            <Login onLogin={onLogin} />
            <Link className="entry-return" to="/"><IconArrowLeft size={16}/>{t('staff.nav.choose')}</Link>
          </div>
          <div className="entry-visual"><EntryPhoto /></div>
        </div>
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
    <main className="entry-form-wrap">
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
