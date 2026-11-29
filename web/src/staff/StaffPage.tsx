import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { StaffCallRow, StaffInboxView } from '@core/contracts'
import { api, urls } from '../api/client'
import { MediaProvider } from '../app/context'
import { fixtureMediaUrl } from '../fixtures/media'
import { releaseContactSession } from './contact-session'
import { StaffShell } from './StaffShell'
import { useStaffSession } from './useStaff'

type Counts = StaffInboxView['counts']
type Calls = StaffCallRow[]
const CountsContext = createContext<(counts: Counts | undefined) => void>(() => {})
const CallsContext = createContext<(calls: Calls) => void>(() => {})

/** How often a page without its own inbox view asks for the calls; the inbox refreshes at the same pace. */
export const CALLS_POLL_MS = 5_000

/** Pages that know the inbox counts publish them to the top bar; with the view's calls, to the calls entry too. */
export function usePublishCounts(counts: Counts | undefined, calls?: Calls) {
  const publish = useContext(CountsContext)
  const publishCalls = useContext(CallsContext)
  useEffect(() => {
    publish(counts)
  }, [counts, publish])
  useEffect(() => {
    if (calls) publishCalls(calls)
  }, [calls, publishCalls])
}

/**
 * Session gate and shell for one back-office page. The child renders once the session is known; it calls
 * `signedOut` when a request of its own came back 401 or 403, and the shell replaces it with the sign-in.
 */
export function StaffPage({ demo, children }: { demo: string | null; children: (signedIn: boolean, signedOut: () => void) => ReactNode }) {
  const session = useStaffSession(demo)
  useEffect(() => {if (session.state.status === 'signed_out') releaseContactSession()}, [session.state.status])
  const [counts, setCounts] = useState<Counts | undefined>(undefined)
  const [calls, setCalls] = useState<Calls>([])
  const published = useRef(0)
  const [publishCalls] = useState(() => (next: Calls) => {
    published.current = Date.now()
    setCalls(current => current.length === 0 && next.length === 0 ? current : next)
  })
  useEffect(() => {
    document.title = 'Arbio · Back Office'
  }, [])
  const signedIn = session.state.status === 'signed_in'
  // Every staff page shows waiting calls. A page with its own inbox view publishes them; the others ask lightly.
  useEffect(() => {
    if (!signedIn) {
      setCalls([])
      return
    }
    if (demo) return
    let stopped = false
    let reading = false
    const read = async () => {
      if (stopped || reading || document.visibilityState === 'hidden' || Date.now() - published.current < CALLS_POLL_MS + 2_000) return
      reading = true
      try {
        const result = await api.staffInbox()
        if (!stopped && result.ok && Date.now() - published.current >= CALLS_POLL_MS + 2_000) setCalls(result.data.calls ?? [])
      } finally {
        reading = false
      }
    }
    const first = setTimeout(() => void read(), 1_000)
    const timer = setInterval(() => void read(), CALLS_POLL_MS)
    return () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [demo, signedIn])
  return (
    <CountsContext.Provider value={setCounts}>
      <CallsContext.Provider value={publishCalls}>
        <StaffShell demo={demo} session={session.state} counts={counts} calls={calls} onLogin={session.login} onLogout={() => {releaseContactSession(); void session.logout()}} onRetry={session.recheck}>
          {children(signedIn, session.expired)}
        </StaffShell>
      </CallsContext.Provider>
    </CountsContext.Provider>
  )
}

export function StaffMedia({ demo, children }: { demo: boolean; children: ReactNode }) {
  return <MediaProvider resolve={demo ? fixtureMediaUrl : urls.staffMedia}>{children}</MediaProvider>
}
