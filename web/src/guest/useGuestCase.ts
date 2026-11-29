import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import type { GuestAnswerRequest, GuestCaseView, GuestHomeView, GuestVideoEntry, VerificationPurpose } from '@core/contracts'
import { api, urls, type ApiError, type ApiResult } from '../api/client'
import { applyResult, applyView, emptyScoped, readScoped, scopeOf, type Scope, type ScopedState } from '../api/scope'
import { newerView, useEventStream, type StreamStatus } from '../api/useEventStream'
import type { Lang } from '../app/format'
import type { CaptureResult } from '../capture/devices'
import { fixtureFor, fixturePath, findFixture, type GuestDemoAction } from '../fixtures'
import { videoChatEntry, withFindingAnswer, type LiveState } from './logic'

export type GuestNotice = 'demo' | 'human' | 'live_demo' | null

/** How long fixture mode pretends to connect before it says where the call would start. */
const DEMO_LIVE_MS = 1200

export interface GuestCaseActions {
  answer: (request: GuestAnswerRequest) => Promise<boolean>
  confirmPlan: (answers: Record<string, string>) => Promise<boolean>
  correctPlan: (text: string) => Promise<boolean>
  message: (text: string, checkId?: string) => Promise<boolean | 'stale_completion'>
  upload: (capture: CaptureResult) => Promise<ApiError | null>
  human: () => Promise<boolean>
  verificationStart: (purpose: VerificationPurpose) => Promise<boolean>
  verificationCheck: (purpose: VerificationPurpose, code: string) => Promise<boolean>
  requestVideo: () => Promise<boolean>
  leaveVideoSetup: () => void
}

export interface GuestCaseData {
  view: GuestCaseView | undefined
  loadError: ApiError | null
  actionError: ApiError | null
  busy: boolean
  stream: StreamStatus
  notice: GuestNotice
  humanAsked: boolean
  liveState: LiveState
  videoSetup: (GuestVideoEntry & { sandboxJoinUrl: string }) | null
  demo: string | null
  now: string | undefined
  actions: GuestCaseActions
  reload: () => void
}

/** Applies a pushed or returned view, unless it was started for another scope or describes another case. */
export function applyGuestCaseView(state: ScopedState<GuestCaseView>, from: Scope, current: Scope, caseId: string, next: GuestCaseView): ScopedState<GuestCaseView> {
  if (next.caseId !== caseId) return state
  return applyView(state, from, current, next, newerView)
}

/** Applies the answer of a load, unless it was requested for another scope or describes another case. */
export function applyGuestCaseLoad(state: ScopedState<GuestCaseView>, requested: Scope, current: Scope, caseId: string, result: ApiResult<GuestCaseView>): ScopedState<GuestCaseView> {
  if (result.ok && result.data.caseId !== caseId) return state
  return applyResult(state, requested, current, result, newerView)
}

export function useGuestCase(token: string, caseId: string, demoName: string | null): GuestCaseData {
  const navigate = useNavigate()
  const fixture = demoName ? fixtureFor(demoName, 'guestCase') : null
  // Everything private is bound to this scope: a switch to another link or case shows nothing of the old one.
  const scope = scopeOf(token, caseId, fixture?.name)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [state, setState] = useState<ScopedState<GuestCaseView>>(() => emptyScoped(scope, fixture?.view))
  // Before the state caught up with a new fixture scope, the fixture itself is the view; live mode shows nothing.
  const { view: scopedView, error: loadError } = readScoped(state, scope)
  const view = state.scope === scope ? scopedView : fixture?.view
  const setView = useCallback(
    (from: Scope, next: GuestCaseView) => setState((current) => applyGuestCaseView(current, from, scopeRef.current, caseId, next)),
    [caseId],
  )
  const [actionError, setActionError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<GuestNotice>(null)
  const [humanAsked, setHumanAsked] = useState(false)
  const [liveState, setLiveState] = useState<LiveState>('idle')
  const [videoSetup, setVideoSetup] = useState<GuestCaseData['videoSetup']>(null)
  const videoRequest = useRef<AbortController | null>(null)
  useEffect(() => () => {
    videoRequest.current?.abort()
    videoRequest.current = null
  }, [scope])
  const [attempt, setAttempt] = useState(0)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // Fixture mode: every fixture switch shows that fixture.
  useEffect(() => {
    if (fixture) {
      setState(emptyScoped(scope, fixture.view))
      setActionError(null)
      setHumanAsked(false)
    }
  }, [fixture?.name])

  // A new scope starts without the old one's errors, notices and flags.
  useEffect(() => {
    setActionError(null)
    setBusy(false)
    setNotice(null)
    setHumanAsked(false)
    setLiveState('idle')
    setVideoSetup(null)
  }, [scope])

  // Live mode: initial load, then the stream keeps it current.
  useEffect(() => {
    if (fixture) return
    let cancelled = false
    const requested = scope
    void api.guestCase(token, caseId).then((result) => {
      if (cancelled) return
      setState((current) => applyGuestCaseLoad(current, requested, scopeRef.current, caseId, result))
    })
    return () => {
      cancelled = true
    }
  }, [token, caseId, fixture === null, attempt])

  const stream = useEventStream<GuestCaseView>({
    url: fixture ? null : urls.guestCaseStream(token, caseId),
    event: 'view',
    readView: signal => api.guestCase(token, caseId, signal),
    onView: (next) => setView(scope, next),
    onFatal: () => setAttempt((n) => n + 1),
  })

  useEffect(() => () => clearTimeout(noticeTimer.current), [])
  const flash = (value: GuestNotice) => {
    setNotice(value)
    clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(null), 2600)
  }

  /** Fixture mode: follow the scripted next fixture, or say that nothing was sent. */
  const demoStep = (action: GuestDemoAction, delayMs = 0): boolean => {
    const nextName = fixture?.next?.[action]
    const next = nextName ? findFixture(nextName) : undefined
    if (next) {
      const go = () => navigate(fixturePath(next))
      if (delayMs) setTimeout(go, delayMs)
      else go()
      return true
    }
    flash('demo')
    return false
  }

  const run = useCallback(async (call: () => Promise<ApiResult<GuestCaseView>>, onError?: (error: ApiError) => void): Promise<boolean> => {
    const from = scopeRef.current
    setBusy(true)
    setActionError(null)
    const result = await call()
    // The guest moved on to another link or case while this was running: its answer belongs to the old one.
    if (scopeRef.current !== from) return false
    setBusy(false)
    if (result.ok) {
      setView(from, result.data)
      return true
    }
    setActionError(result.error)
    onError?.(result.error)
    return false
  }, [setView])

  const actions: GuestCaseActions = {
    answer: async (request) => {
      if (fixture) {
        // "Ist es das?" is answered on the card itself; the fixture remembers it like the server would.
        if (request.kind === 'finding') {
          const { mediaId, index, confirmed } = request
          setState((current) => (current.scope === scope && current.view ? { ...current, view: withFindingAnswer(current.view, mediaId, index, confirmed) } : current))
          return true
        }
        return demoStep(request.kind === 'fact' ? 'answer' : request.kind)
      }
      return run(() => api.guestAnswer(token, caseId, request))
    },
    confirmPlan: async (answers) => {
      if (fixture) return demoStep('plan_confirm')
      const plan = view?.plan
      if (!plan) return false
      return run(() => api.guestPlanConfirm(token, caseId, { planId: plan.planId, version: plan.version, answers }))
    },
    correctPlan: async (text) => {
      if (fixture) return demoStep('plan_correct')
      const plan = view?.plan
      if (!plan) return false
      return run(() => api.guestPlanCorrect(token, caseId, { planId: plan.planId, version: plan.version, text }))
    },
    message: async (text, checkId) => {
      if (fixture) return false
      let stale = false
      const sent = await run(() => api.guestMessage(token, caseId, { text, ...(checkId && { checkId }) }),
        error => { stale = error.code === 'completion_changed' })
      return stale ? 'stale_completion' : sent
    },
    upload: async (capture) => {
      if (fixture) {
        demoStep('media', 400)
        return null
      }
      const result = await api.guestMedia(token, caseId, capture.blob, { kind: capture.kind, capturedLive: capture.capturedLive, durationSeconds: capture.durationSeconds })
      if (result.ok && result.data.ok) return null
      return result.ok ? { status: 200, code: 'invalid_request', message: result.data.reason ?? '' } : result.error
    },
    human: async () => {
      if (fixture) {
        flash('demo')
        return false
      }
      const ok = await run(() => api.guestHuman(token, caseId))
      if (ok) {
        setHumanAsked(true)
        flash('human')
      }
      return ok
    },
    verificationStart: async (purpose) => {
      if (fixture) return true
      const from = scopeRef.current
      setBusy(true)
      setActionError(null)
      const result = await api.guestVerificationStart(token, caseId, { purpose })
      if (scopeRef.current !== from) return false
      setBusy(false)
      if (!result.ok) setActionError(result.error)
      return result.ok && result.data.ok
    },
    verificationCheck: async (purpose, code) => {
      if (fixture) {
        demoStep('verification_check')
        return code.length >= 4
      }
      const from = scopeRef.current
      setBusy(true)
      setActionError(null)
      const result = await api.guestVerificationCheck(token, caseId, { purpose, code })
      if (scopeRef.current !== from) return false
      setBusy(false)
      if (!result.ok) {
        // A wrong code is a normal answer, not an error banner.
        if (result.error.code !== 'invalid_request' && result.error.code !== 'forbidden') setActionError(result.error)
        return false
      }
      return result.data.ok
    },
    leaveVideoSetup: () => setVideoSetup(null),
    requestVideo: async () => {
      const from = scopeRef.current
      if (fixture) {
        // Fixture mode: a short fake "connecting", then the scripted next state or a note where the call would start.
        setLiveState('starting')
        setTimeout(() => {
          if (scopeRef.current !== from) return
          setLiveState('idle')
          if (fixture.next?.live) demoStep('live')
          else flash('live_demo')
        }, DEMO_LIVE_MS)
        return true
      }
      if (!(view?.browserVideoAvailable || view?.whatsappVideoAvailable) || view.resolved || videoRequest.current) return false
      const controller = new AbortController()
      videoRequest.current = controller
      setLiveState('starting')
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
        const result = await api.guestLiveStart(token, caseId, signal)
        if (scopeRef.current !== from || controller.signal.aborted) return false
        const entry = videoChatEntry(result.ok ? result.data : undefined)
        if (!entry) {
          setLiveState('unavailable')
          return false
        }
        if (entry.step === 'browser') {
          try { window.opener = null } catch { /* ignore */ }
          const invite = new URLSearchParams(new URL(entry.url, location.origin).hash.slice(1)).get('invite')
          sessionStorage.setItem('live-browser-case', JSON.stringify({ invite, token, caseId }))
        }
        setLiveState(entry.step === 'pair' ? 'pairing' : 'idle')
        if (entry.sandboxJoinUrl) setVideoSetup({ ...entry, sandboxJoinUrl: entry.sandboxJoinUrl })
        else window.location.assign(entry.url)
        return true
      } catch {
        if (!controller.signal.aborted && scopeRef.current === from) setLiveState('unavailable')
        return false
      } finally {
        if (videoRequest.current === controller) videoRequest.current = null
      }
    },
  }

  return {
    view,
    loadError,
    actionError,
    busy,
    stream: fixture ? 'live' : stream,
    notice,
    humanAsked,
    videoSetup: !fixture && view?.whatsappVideoAvailable && !view.resolved ? videoSetup : null,
    liveState: fixture && liveState === 'idle' ? 'demo' : !fixture && !(view?.browserVideoAvailable || view?.whatsappVideoAvailable) ? 'disabled'
      : liveState === 'idle' && view?.whatsappVideoAvailable && !view.browserVideoAvailable ? 'whatsapp' : liveState,
    demo: fixture?.name ?? null,
    now: fixture?.now,
    actions,
    reload: () => setAttempt((n) => n + 1),
  }
}

export interface GuestHomeData {
  view: GuestHomeView | undefined
  loadError: ApiError | null
  demo: string | null
  now: string | undefined
  caseHref: (caseId: string) => string
  openCase: (text: string, lang: Lang) => Promise<ApiError | null>
  callTeam: (existing: GuestCaseView | undefined, text: string, lang: Lang) => Promise<ApiError | null>
  /** Opens a case without text and attaches a dictated description. */
  openCaseWithVoice: (capture: CaptureResult, lang: Lang) => Promise<ApiError | null>
  busy: boolean
  reload: () => void
}

export function useGuestHome(token: string, demoName: string | null): GuestHomeData {
  const navigate = useNavigate()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const fixture = demoName ? fixtureFor(demoName, 'guestHome') : null
  // The stay, the flat and the cases belong to this link: another link never shows them, not even briefly.
  const scope = scopeOf(token, fixture?.name)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const [state, setState] = useState<ScopedState<GuestHomeView>>(() => emptyScoped(scope, fixture?.view))
  const { view: scopedView, error: loadError } = readScoped(state, scope)
  const view = state.scope === scope ? scopedView : fixture?.view
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setBusy(false)
    if (fixture) {
      setState(emptyScoped(scope, fixture.view))
      return
    }
    let cancelled = false
    const requested = scope
    void api.guestHome(token).then((result) => {
      if (cancelled) return
      setState((current) => applyResult(current, requested, scopeRef.current, result))
    })
    return () => {
      cancelled = true
    }
  }, [token, fixture?.name, attempt])

  const caseHref = (caseId: string) => {
    const base = `/c/${encodeURIComponent(token)}/case/${encodeURIComponent(caseId)}`
    if (!fixture) return base
    const example = findFixture(fixture.caseLinks[caseId] ?? '')
    return example?.kind === 'guestCase' && example.view.caseId === caseId ? fixturePath(example) : '/demo/unavailable'
  }

  const openCase = async (text: string, lang: Lang): Promise<ApiError | null> => {
    if (fixture) {
      const first = findFixture('guest-first-message')
      if (first) navigate(fixturePath(first))
      return null
    }
    const from = scopeRef.current
    setBusy(true)
    const result = await api.guestOpenCase(token, { text, language: lang })
    if (!mounted.current || scopeRef.current !== from) return null
    setBusy(false)
    if (!result.ok) return result.error
    navigate(`/c/${encodeURIComponent(token)}/case/${encodeURIComponent(result.data.caseId)}`)
    return null
  }

  const callTeam: GuestHomeData['callTeam'] = async (existing, text, lang) => {
    if (fixture) {
      const waiting = findFixture('guest-handed-over-waiting')
      if (waiting) navigate(fixturePath(waiting))
      return null
    }
    if (!existing) return openCase(text, lang)
    if (existing.handledBy !== 'team' && existing.canRequestHuman && !existing.resolved) {
      const from = scopeRef.current
      setBusy(true)
      const requested = await api.guestHuman(token, existing.caseId)
      if (!mounted.current || scopeRef.current !== from) return null
      setBusy(false)
      if (!requested.ok) return requested.error
    }
    navigate(caseHref(existing.caseId))
    return null
  }

  const openCaseWithVoice = async (capture: CaptureResult, lang: Lang): Promise<ApiError | null> => {
    if (fixture) return openCase('', lang)
    const from = scopeRef.current
    setBusy(true)
    const opened = await api.guestOpenCase(token, { language: lang })
    if (!mounted.current || scopeRef.current !== from) return null
    if (!opened.ok) {
      setBusy(false)
      return opened.error
    }
    const caseId = opened.data.caseId
    const uploaded = await api.guestMedia(token, caseId, capture.blob, { kind: 'audio', capturedLive: true, durationSeconds: capture.durationSeconds })
    if (!mounted.current || scopeRef.current !== from) return null
    setBusy(false)
    navigate(`/c/${encodeURIComponent(token)}/case/${encodeURIComponent(caseId)}`)
    return uploaded.ok ? null : uploaded.error
  }

  return { view, loadError, demo: fixture?.name ?? null, now: fixture?.now, caseHref, openCase, callTeam, openCaseWithVoice, busy, reload: () => setAttempt((n) => n + 1) }
}
