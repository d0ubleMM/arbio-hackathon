import { useCallback, useEffect, useState } from 'react'
import type { StaffCaseView, StaffInboxView, StaffMeResponse } from '@core/contracts'
import { api, urls, type ApiError } from '../api/client'
import { newerView, useEventStream, type StreamStatus } from '../api/useEventStream'
import { fixtureFor } from '../fixtures'

export type SessionState = { status: 'checking' } | { status: 'signed_out' } | { status: 'signed_in'; me: StaffMeResponse } | { status: 'error'; error: ApiError }

const DEMO_ME: StaffMeResponse = { staffId: 'stf-demo', name: 'Lena Hartmann' }

/** Staff session from the HttpOnly cookie; fixture mode is always signed in. */
export function useStaffSession(demo: string | null) {
  const [state, setState] = useState<SessionState>(demo ? { status: 'signed_in', me: DEMO_ME } : { status: 'checking' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (demo) {
      setState({ status: 'signed_in', me: DEMO_ME })
      return
    }
    let cancelled = false
    void api.staffMe().then((result) => {
      if (cancelled) return
      if (result.ok) setState({ status: 'signed_in', me: result.data })
      else if (result.error.code === 'unauthorized' || result.error.code === 'forbidden') setState({ status: 'signed_out' })
      else setState({ status: 'error', error: result.error })
    })
    return () => {
      cancelled = true
    }
  }, [demo, attempt])

  const login = useCallback(async (passcode: string): Promise<ApiError | null> => {
    const result = await api.staffLogin({ passcode })
    if (!result.ok) return result.error
    if (!result.data.ok) return { status: 401, code: 'unauthorized', message: '' }
    setAttempt((n) => n + 1)
    return null
  }, [])

  const logout = useCallback(async () => {
    if (demo) return
    await api.staffLogout()
    setState({ status: 'signed_out' })
  }, [demo])

  return { state, login, logout, recheck: () => setAttempt((n) => n + 1) }
}

/** The inbox: fixture, or initial load plus the "inbox" event stream. */
export function useInbox(demo: string | null, enabled: boolean, kind: 'staffInbox' | 'staffTickets' = 'staffInbox') {
  const fixture = demo ? fixtureFor(demo, kind) : null
  const [view, setView] = useState<StaffInboxView | undefined>(fixture?.view)
  const [error, setError] = useState<ApiError | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (fixture) {
      setView(fixture.view)
      return
    }
    if (!enabled) return
    let cancelled = false
    void api.staffInbox().then((result) => {
      if (cancelled) return
      if (result.ok) setView((current) => newerView(current, result.data))
      else setError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [fixture?.name, enabled, attempt])

  const stream: StreamStatus = useEventStream<StaffInboxView>({
    url: fixture || !enabled ? null : urls.staffInboxStream(),
    event: 'inbox',
    onView: (next) => setView((current) => newerView(current, next)),
    onFatal: () => setAttempt((n) => n + 1),
  })

  return { view, setView, error, stream: fixture ? ('live' as const) : stream, now: fixture?.now, demo: fixture?.name ?? null, reload: () => setAttempt((n) => n + 1) }
}

export function useStaffCase(caseId: string, demo: string | null, enabled: boolean) {
  const fixture = demo ? fixtureFor(demo, 'staffCase') : null
  const [view, setView] = useState<StaffCaseView | undefined>(fixture?.view)
  const [error, setError] = useState<ApiError | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (fixture) {
      setView(fixture.view)
      return
    }
    if (!enabled) return
    let cancelled = false
    const load = () =>
      api.staffCase(caseId).then((result) => {
        if (cancelled) return
        if (result.ok) {
          setView(result.data)
          setError(null)
        } else setError(result.error)
      })
    void load()
    // The case view has no stream of its own; refresh while the page is open.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 8000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [caseId, fixture?.name, enabled, attempt])

  return { view, error, now: fixture?.now, demo: fixture?.name ?? null, reload: () => setAttempt((n) => n + 1) }
}
