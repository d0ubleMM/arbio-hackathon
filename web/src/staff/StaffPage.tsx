import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { StaffInboxView } from '@core/contracts'
import { urls } from '../api/client'
import { MediaProvider } from '../app/context'
import { fixtureMediaUrl } from '../fixtures/media'
import { StaffShell } from './StaffShell'
import { useStaffSession } from './useStaff'

type Counts = StaffInboxView['counts']
const CountsContext = createContext<(counts: Counts | undefined) => void>(() => {})

/** Pages that know the inbox counts publish them to the top bar. */
export function usePublishCounts(counts: Counts | undefined) {
  const publish = useContext(CountsContext)
  useEffect(() => {
    publish(counts)
  }, [counts, publish])
}

/**
 * Session gate and shell for one back-office page. The child renders once the session is known; it calls
 * `signedOut` when a request of its own came back 401 or 403, and the shell replaces it with the sign-in.
 */
export function StaffPage({ demo, children }: { demo: string | null; children: (signedIn: boolean, signedOut: () => void) => ReactNode }) {
  const session = useStaffSession(demo)
  const [counts, setCounts] = useState<Counts | undefined>(undefined)
  useEffect(() => {
    document.title = 'Arbio · Back Office'
  }, [])
  return (
    <CountsContext.Provider value={setCounts}>
      <StaffShell demo={demo} session={session.state} counts={counts} onLogin={session.login} onLogout={() => void session.logout()} onRetry={session.recheck}>
        {children(session.state.status === 'signed_in', session.expired)}
      </StaffShell>
    </CountsContext.Provider>
  )
}

export function StaffMedia({ demo, children }: { demo: boolean; children: ReactNode }) {
  return <MediaProvider resolve={demo ? fixtureMediaUrl : urls.staffMedia}>{children}</MediaProvider>
}
