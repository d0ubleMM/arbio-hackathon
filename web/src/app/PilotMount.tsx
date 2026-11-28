import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import { Route, Routes, useNavigate, useParams } from 'react-router'
import { post, useAction, usePoll, type Language, type Text } from '../pilot/api'
import { Feedback, Loading } from '../pilot/Common'
import { GuestView } from '../pilot/Guest'
import { Login, StaffWorkspace } from '../pilot/Staff'
import { TechnicianView } from '../pilot/Technician'
import '../pilot/pilot.css'

/*
 * The integrated pilot prototype (web/src/pilot, owned by another team) mounted under /pilot/* without
 * changing it. Its own App reads location.pathname from the site root, so this shell mirrors that App
 * (pilot/App.tsx: the same header, login gate, StaffWorkspace, GuestView and TechnicianView) under the prefix
 * and rewrites the prototype's root-relative links to stay inside /pilot. The pilot's two links that are not
 * under a prefix, /workload and /t/:token (docs/PILOT-HANDOFF.md), are mounted at the root by PilotWorkload
 * and PilotTechnician. Keep it in step with pilot/App.tsx.
 */

const PREFERENCE = 'arbio-pilot-language'

function savedLanguage(): Language | undefined {
  try {
    const value = localStorage.getItem(PREFERENCE)
    return value === 'de' || value === 'en' ? value : undefined
  } catch {
    return undefined
  }
}

function Locale({ language, choose, t }: { language: Language; choose: (value: Language) => void; t: Text }) {
  return (
    <div role="group" className="pl-languages" aria-label={t('Sprache', 'Language')}>
      <button lang="de" aria-label="Deutsch" aria-pressed={language === 'de'} onClick={() => choose('de')}>
        DE
      </button>
      <button lang="en" aria-label="English" aria-pressed={language === 'en'} onClick={() => choose('en')}>
        EN
      </button>
    </div>
  )
}

function Branding({ guest, technician, t }: { guest: boolean; technician?: boolean; t: Text }) {
  return (
    <div className="pl-brand">
      <span className="pl-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="pl-name">arbio</span>
      <span className="pl-brand-divider" />
      <span className="pl-brand-role">
        {technician ? t('Haustechnik', 'Maintenance') : guest ? t('Gästeservice', 'Guest service') : 'Service Desk'}
      </span>
    </div>
  )
}

function StaffArea({
  id,
  workload,
  t,
  language,
  choose,
}: {
  id?: string
  workload?: boolean
  t: Text
  language: Language
  choose: (value: Language) => void
}) {
  const auth = usePoll<{ authenticated: boolean }>('/api/pilot/me', 0)
  const logout = useAction()
  const signOut = () =>
    void logout.run(async () => {
      await post('/api/pilot/logout', {}, true)
      await auth.refresh()
    })
  return (
    <>
      <header className="pl-top">
        <div className="pl-top-inner">
          <Branding guest={false} t={t} />
          <div className="pl-actions">
            <Locale t={t} language={language} choose={choose} />
            {auth.data?.authenticated && (
              <button className="pl-text-button" disabled={logout.busy} onClick={signOut}>
                {t('Abmelden', 'Sign out')}
              </button>
            )}
          </div>
        </div>
      </header>
      <div className="pl-message">
        <Feedback error={auth.error || logout.error} t={t} retry={auth.refresh} />
      </div>
      {!auth.data ? (
        !auth.error && (
          <main className="pl-main">
            <Loading t={t} />
          </main>
        )
      ) : !auth.data.authenticated ? (
        <Login t={t} signedIn={() => void auth.refresh()} />
      ) : (
        <StaffWorkspace id={id} workload={workload} t={t} language={language} login={() => void auth.refresh()} />
      )}
    </>
  )
}

function StaffDetailRoute(props: { t: Text; language: Language; choose: (value: Language) => void }) {
  const { id = '' } = useParams()
  return <StaffArea id={id} {...props} />
}

function GuestRoute({ t, language, choose, prefer }: { t: Text; language: Language; choose: (value: Language) => void; prefer: (value: Language) => void }) {
  const { token = '', id = '' } = useParams()
  return (
    <>
      <header className="pl-top">
        <div className="pl-top-inner">
          <Branding guest t={t} />
          <Locale t={t} choose={choose} language={language} />
        </div>
      </header>
      <GuestView id={id} token={token} t={t} language={language} prefer={prefer} />
    </>
  )
}

function TechnicianRoute({ t, language, choose, prefer }: { t: Text; language: Language; choose: (value: Language) => void; prefer: (value: Language) => void }) {
  const { token = '' } = useParams()
  return (
    <>
      <header className="pl-top">
        <div className="pl-top-inner">
          <Branding guest={false} technician t={t} />
          <Locale t={t} choose={choose} language={language} />
        </div>
      </header>
      <TechnicianView key={token} token={token} language={language} t={t} prefer={prefer} />
    </>
  )
}

/** Language, title and link handling shared by every pilot mount. */
function usePilotShell(title: (t: Text) => string) {
  const navigate = useNavigate()
  const [manual, setManual] = useState<Language | undefined>(savedLanguage)
  const [fallback, setFallback] = useState<Language>('de')
  const language = manual ?? fallback
  const t: Text = (de, en) => (language === 'de' ? de : en)
  const choose = useCallback((value: Language) => {
    setManual(value)
    try {
      localStorage.setItem(PREFERENCE, value)
    } catch {
      // private mode
    }
  }, [])

  useEffect(() => {
    document.documentElement.lang = language
    document.title = title(t)
  }, [language])

  // Keep the prototype's root-relative links ("/", "/staff/:id") inside /pilot.
  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const anchor = (event.target as HTMLElement).closest('a')
    if (!anchor || anchor.target === '_blank') return
    const url = new URL(anchor.href, location.href)
    if (url.origin !== location.origin || url.pathname.startsWith('/pilot')) return
    if (url.pathname === '/' || url.pathname.startsWith('/staff/') || url.pathname.startsWith('/g/')) {
      event.preventDefault()
      navigate(`/pilot${url.pathname === '/' ? '' : url.pathname}${url.search}`)
    } else if (url.pathname === '/workload' || url.pathname.startsWith('/t/')) {
      // Mounted at the root as the pilot links them.
      event.preventDefault()
      navigate(`${url.pathname}${url.search}`)
    }
  }

  return { language, t, choose, setFallback, onClickCapture }
}

export default function PilotMount() {
  const { language, t, choose, setFallback, onClickCapture } = usePilotShell(() => 'Arbio · Pilot')
  return (
    <div className="pilot-app" onClickCapture={onClickCapture}>
      <Routes>
        <Route index element={<StaffArea t={t} language={language} choose={choose} />} />
        <Route path="staff/:id" element={<StaffDetailRoute t={t} language={language} choose={choose} />} />
        <Route path="g/:token/:id" element={<GuestRoute t={t} language={language} choose={choose} prefer={setFallback} />} />
        <Route path="workload" element={<StaffArea workload t={t} language={language} choose={choose} />} />
        <Route path="t/:token" element={<TechnicianRoute t={t} language={language} choose={choose} prefer={setFallback} />} />
        <Route
          path="*"
          element={
            <main className="pl-main">
              <h1>{t('Link nicht verfügbar', 'Link unavailable')}</h1>
            </main>
          }
        />
      </Routes>
    </div>
  )
}

/** /workload: the pilot's planning dashboard, behind the pilot's own staff sign-in. */
export function PilotWorkload() {
  const { language, t, choose, onClickCapture } = usePilotShell(() => 'Arbio · Service Desk')
  return (
    <div className="pilot-app" onClickCapture={onClickCapture}>
      <StaffArea workload t={t} language={language} choose={choose} />
    </div>
  )
}

/** /t/:token: the technician's job link (repair video and report). */
export function PilotTechnician() {
  const { language, t, choose, setFallback, onClickCapture } = usePilotShell((t) => t('Reparaturbericht · Arbio', 'Repair report · Arbio'))
  return (
    <div className="pilot-app" onClickCapture={onClickCapture}>
      <TechnicianRoute t={t} language={language} choose={choose} prefer={setFallback} />
    </div>
  )
}
