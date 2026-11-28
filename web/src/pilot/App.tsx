import { useCallback, useEffect, useState } from 'react'
import { Login, StaffWorkspace } from './Staff'
import { GuestView } from './Guest'
import { TechnicianView } from './Technician'
import { Feedback, Loading } from './Common'
import { post, useAction, usePoll, type Language, type Text } from './api'
import { PracticeDesk } from '../practice/PracticeCall'
import './pilot.css'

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

function Branding({ guest, technician, t }: { guest?: boolean; technician?: boolean; t: Text }) {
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

function StaffPage({
  id,
  workload,
  practice,
  t,
  language,
  choose,
}: {
  id?: string
  workload?: boolean
  practice?: boolean
  t: Text
  language: Language
  choose: (value: Language) => void
}) {
  const auth = usePoll<{ authenticated: boolean }>('/api/pilot/me', 0)
  const logout = useAction()
  if (practice && auth.data?.authenticated) return <PracticeDesk owner="pilot" onSignedOut={auth.refresh}/>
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

function readRoute():
  | { role: 'desk' }
  | { role: 'practice' }
  | { role: 'workload' }
  | { role: 'staff'; id: string }
  | { role: 'guest'; id: string; token: string }
  | { role: 'technician'; token: string }
  | { role: 'missing' } {
  try {
    const parts = location.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (parts.length === 1 && parts[0] === 'practice') return { role: 'practice' }
    if (!parts.length) return { role: 'desk' }
    if (parts[0] === 'workload' && parts.length === 1) return { role: 'workload' }
    if (parts[0] === 'staff' && parts.length === 2) return { role: 'staff', id: parts[1]! }
    if (parts[0] === 't' && parts.length === 2) return { role: 'technician', token: parts[1]! }
    if (parts[0] === 'g' && parts.length === 3) return { role: 'guest', token: parts[1]!, id: parts[2]! }
  } catch {
    /* malformed private link */
  }
  return { role: 'missing' }
}

const preferenceKey = 'arbio-pilot-language'
function savedLanguage(): Language | undefined {
  try {
    const v = localStorage.getItem(preferenceKey)
    return v === 'de' || v === 'en' ? v : undefined
  } catch {
    return undefined
  }
}
export function App() {
  const [manual, setManual] = useState<Language | undefined>(savedLanguage),
    [defaultLang, setDefault] = useState<Language>('de')
  const language = manual ?? defaultLang,
    t: Text = (de, en) => (language === 'de' ? de : en)
  const choose = useCallback((value: Language) => {
    setManual(value)
    try {
      localStorage.setItem(preferenceKey, value)
    } catch {
      /* private browsing */
    }
  }, [])
  const route = readRoute()
  useEffect(() => {
    if (route.role === 'practice') return
    document.documentElement.lang = language
    document.title =
      route.role === 'guest' ? t('Gästeservice · Arbio', 'Guest service · Arbio')
        : route.role === 'technician' ? t('Reparaturbericht · Arbio', 'Repair report · Arbio') : 'Arbio · Service Desk'
  }, [language, route.role])
  if (route.role === 'practice' && document.getElementById('app')?.dataset.localPractice === 'true') return <PracticeDesk owner="local" />
  return (
    <div className="pilot-app">
      {route.role === 'guest' ? (
        <GuestView id={route.id} token={route.token} t={t} language={language} prefer={setDefault} localeControl={<Locale t={t} choose={choose} language={language}/>} />
      ) : route.role === 'technician' ? (
        <>
          <header className="pl-top"><div className="pl-top-inner">
            <Branding technician t={t} /><Locale t={t} choose={choose} language={language} />
          </div></header>
          <TechnicianView key={route.token} token={route.token} language={language} t={t} prefer={setDefault} />
        </>
      ) : route.role === 'missing' ? (
        <main className="pl-main">
          <h1>{t('Link nicht verfügbar', 'Link unavailable')}</h1>
          <p>
            {t(
              'Prüfe den Link oder bitte das Serviceteam um einen neuen.',
              'Check the link or ask the team for a new one.',
            )}
          </p>
        </main>
      ) : (
        <StaffPage
          practice={route.role === 'practice'}
          id={route.role === 'staff' ? route.id : undefined}
          workload={route.role === 'workload'}
          t={t}
          language={language}
          choose={choose}
        />
      )}
    </div>
  )
}
export default App
