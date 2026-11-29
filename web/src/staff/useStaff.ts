import { useCallback, useEffect, useRef, useState } from 'react'
import type { StaffCaseView, StaffInboxView, StaffMeResponse } from '@core/contracts'
import { api, urls, type ApiError } from '../api/client'
import { applyResult, applyView, emptyScoped, isSessionLost, readScoped, scopeOf, type ScopedState } from '../api/scope'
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

  /** A page got 401 or 403 for a request that needs the session: show the sign-in instead of the page. */
  const expired = useCallback(() => {
    if (demo) return
    setState({ status: 'signed_out' })
  }, [demo])

  return { state, login, logout, expired, recheck: () => setAttempt((n) => n + 1) }
}

/**
 * The inbox: fixture, or initial load plus the "inbox" event stream. The view is bound to the signed-in page it was
 * loaded for: a confirmed 401 or 403 removes it at once (nothing private stays on screen) and calls onSignedOut,
 * so the page shows the sign-in; a server error keeps the last view next to the error.
 */
export function useInbox(demo: string | null, enabled: boolean, kind: 'staffInbox' | 'staffTickets' = 'staffInbox', onSignedOut?: () => void) {
  const fixture = demo ? fixtureFor(demo, kind) : null
  const scope = scopeOf('staff-inbox', kind, fixture?.name)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [state, setState] = useState<ScopedState<StaffInboxView>>(() => emptyScoped(scope, fixture?.view))
  const { view: scopedView, error } = readScoped(state, scope)
  const view = state.scope === scope ? scopedView : fixture?.view
  const [attempt, setAttempt] = useState(0)
  const signedOut = useRef(onSignedOut)
  signedOut.current = onSignedOut

  useEffect(() => {
    if (fixture) {
      setState(emptyScoped(scope, fixture.view))
      return
    }
    if (!enabled) {
      // Signed out: nothing of the private inbox stays in memory for the next sign-in to flash.
      setState(emptyScoped(scope))
      return
    }
    let cancelled = false
    const requested = scope
    void api.staffInbox().then((result) => {
      if (cancelled) return
      setState((current) => applyResult(current, requested, scopeRef.current, result, newerView))
      if (!result.ok && isSessionLost(result.error) && requested === scopeRef.current) signedOut.current?.()
    })
    return () => {
      cancelled = true
    }
  }, [fixture?.name, enabled, attempt])

  const stream: StreamStatus = useEventStream<StaffInboxView>({
    url: fixture || !enabled ? null : urls.staffInboxStream(),
    event: 'inbox',
    readView: signal => api.staffInbox(signal),
    onView: (next) => setState((current) => applyView(current, scope, scopeRef.current, next, newerView)),
    // A stream that keeps failing reloads; a 401 or 403 on that load signs out.
    onFatal: () => setAttempt((n) => n + 1),
  })

  /** Local change after an action (e.g. an answered question leaves the queue); only on this page's own view. */
  const setView = useCallback(
    (update: (current: StaffInboxView | undefined) => StaffInboxView | undefined) =>
      setState((current) => {
        if (current.scope !== scopeRef.current) return current
        const next = update(current.view)
        return next === current.view ? current : { ...current, view: next }
      }),
    [],
  )

  return { view, setView, error, stream: fixture ? ('live' as const) : stream, now: fixture?.now, demo: fixture?.name ?? null, reload: () => setAttempt((n) => n + 1) }
}

export function useStaffCase(caseId: string, demo: string | null, enabled: boolean, onSignedOut?: () => void) {
  const fixture = demo ? fixtureFor(demo, 'staffCase') : null
  // The case view belongs to this case id: opening another case never shows the previous guest's details.
  const scope = scopeOf(caseId, fixture?.name)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [state, setState] = useState<ScopedState<StaffCaseView>>(() => emptyScoped(scope, fixture?.view))
  const { view: scopedView, error } = readScoped(state, scope)
  const view = state.scope === scope ? scopedView : fixture?.view
  const [attempt, setAttempt] = useState(0)
  const signedOut = useRef(onSignedOut)
  signedOut.current = onSignedOut

  useEffect(() => {
    if (fixture) {
      setState(emptyScoped(scope, fixture.view))
      return
    }
    if (!enabled) return
    let cancelled = false
    const requested = scope
    let nextRequest = 0, applied = 0
    const load = async () => {
      const request = ++nextRequest
      const result = await api.staffCase(caseId)
      if (cancelled || request < applied || requested !== scopeRef.current) return
      if (result.ok && result.data.caseId !== caseId) return
      applied = request
      setState(current => applyResult(current, requested, scopeRef.current, result, (previous, next) =>
        (previous?.timeline.at(-1)?.seq ?? 0) > (next.timeline.at(-1)?.seq ?? 0) ? previous! : next))
      if (!result.ok && isSessionLost(result.error)) signedOut.current?.()
    }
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
