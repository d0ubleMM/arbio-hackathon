import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import type { GuestAnswerRequest, GuestCaseView, GuestHomeView, GuestMessage, MessageId, VerificationPurpose } from '@core/contracts'
import { api, urls, type ApiError, type ApiResult } from '../api/client'
import { newerView, useEventStream, type StreamStatus } from '../api/useEventStream'
import type { Lang } from '../app/format'
import type { CaptureResult } from '../capture/devices'
import { fixtureFor, fixturePath, findFixture, type GuestDemoAction } from '../fixtures'

/** Where the live inspection page is served (same origin, proxied /live). */
export const LIVE_PAGE = '/live/'

export type GuestNotice = 'demo' | 'human' | null

export interface GuestCaseActions {
  answer: (request: GuestAnswerRequest) => Promise<boolean>
  confirmPlan: (answers: Record<string, string>) => Promise<boolean>
  correctPlan: (text: string) => Promise<boolean>
  message: (text: string) => Promise<boolean>
  upload: (capture: CaptureResult) => Promise<ApiError | null>
  human: () => Promise<boolean>
  verificationStart: (purpose: VerificationPurpose) => Promise<boolean>
  verificationCheck: (purpose: VerificationPurpose, code: string) => Promise<boolean>
  startLive: (lang: Lang) => Promise<boolean>
}

export interface GuestCaseData {
  view: GuestCaseView | undefined
  loadError: ApiError | null
  actionError: ApiError | null
  busy: boolean
  stream: StreamStatus
  notice: GuestNotice
  humanAsked: boolean
  liveUnavailable: boolean
  demo: string | null
  now: string | undefined
  actions: GuestCaseActions
  reload: () => void
}

const demoMessage = (text: string, at: string): GuestMessage => ({
  id: `msg-local-${at}` as MessageId,
  from: 'guest',
  text,
  at: at as GuestMessage['at'],
  mediaIds: [],
})

export function useGuestCase(token: string, caseId: string, demoName: string | null): GuestCaseData {
  const navigate = useNavigate()
  const fixture = demoName ? fixtureFor(demoName, 'guestCase') : null
  const [view, setView] = useState<GuestCaseView | undefined>(fixture?.view)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [actionError, setActionError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<GuestNotice>(null)
  const [humanAsked, setHumanAsked] = useState(false)
  const [liveUnavailable, setLiveUnavailable] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // Fixture mode: every fixture switch shows that fixture.
  useEffect(() => {
    if (fixture) {
      setView(fixture.view)
      setActionError(null)
      setHumanAsked(false)
    }
  }, [fixture?.name])

  // Live mode: initial load, then the stream keeps it current.
  useEffect(() => {
    if (fixture) return
    let cancelled = false
    setLoadError(null)
    void api.guestCase(token, caseId).then((result) => {
      if (cancelled) return
      if (result.ok) setView((current) => newerView(current?.caseId === caseId ? current : undefined, result.data))
      else setLoadError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [token, caseId, fixture === null, attempt])

  const stream = useEventStream<GuestCaseView>({
    url: fixture ? null : urls.guestCaseStream(token, caseId),
    event: 'view',
    onView: (next) => setView((current) => newerView(current, next)),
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
    } else {
      flash('demo')
    }
    return true
  }

  const run = useCallback(async (call: () => Promise<ApiResult<GuestCaseView>>): Promise<boolean> => {
    setBusy(true)
    setActionError(null)
    const result = await call()
    setBusy(false)
    if (result.ok) {
      setView((current) => newerView(current, result.data))
      return true
    }
    setActionError(result.error)
    return false
  }, [])

  const actions: GuestCaseActions = {
    answer: async (request) => {
      if (fixture) return demoStep(request.kind === 'fact' ? 'answer' : request.kind)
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
    message: async (text) => {
      if (fixture) {
        const at = new Date(Date.parse(fixture.now) + 30_000).toISOString()
        setView((current) => (current ? { ...current, messages: [...current.messages, demoMessage(text, at)] } : current))
        return demoStep('message', 900)
      }
      return run(() => api.guestMessage(token, caseId, { text }))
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
        setHumanAsked(true)
        flash('human')
        return true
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
      setBusy(true)
      setActionError(null)
      const result = await api.guestVerificationStart(token, caseId, { purpose })
      setBusy(false)
      if (!result.ok) setActionError(result.error)
      return result.ok && result.data.ok
    },
    verificationCheck: async (purpose, code) => {
      if (fixture) {
        demoStep('verification_check')
        return code.length >= 4
      }
      setBusy(true)
      setActionError(null)
      const result = await api.guestVerificationCheck(token, caseId, { purpose, code })
      setBusy(false)
      if (!result.ok) {
        // A wrong code is a normal answer, not an error banner.
        if (result.error.code !== 'invalid_request' && result.error.code !== 'forbidden') setActionError(result.error)
        return false
      }
      return result.data.ok
    },
    startLive: async (lang) => {
      if (fixture) return demoStep('live')
      setBusy(true)
      const result = await api.guestLiveStart(token, caseId)
      setBusy(false)
      if (!result.ok || !result.data.ok || !result.data.sessionToken) {
        setLiveUnavailable(true)
        return false
      }
      // The live page reads its session token from this tab's sessionStorage, so it never appears in a URL.
      try {
        sessionStorage.setItem('live-token', result.data.sessionToken)
      } catch {
        setLiveUnavailable(true)
        return false
      }
      window.location.assign(`${LIVE_PAGE}?lang=${lang}`)
      return true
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
    liveUnavailable,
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
  /** Opens a case without text and attaches a dictated description. */
  openCaseWithVoice: (capture: CaptureResult, lang: Lang) => Promise<ApiError | null>
  busy: boolean
  reload: () => void
}

export function useGuestHome(token: string, demoName: string | null): GuestHomeData {
  const navigate = useNavigate()
  const fixture = demoName ? fixtureFor(demoName, 'guestHome') : null
  const [view, setView] = useState<GuestHomeView | undefined>(fixture?.view)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (fixture) {
      setView(fixture.view)
      return
    }
    let cancelled = false
    setLoadError(null)
    void api.guestHome(token).then((result) => {
      if (cancelled) return
      if (result.ok) setView(result.data)
      else setLoadError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [token, fixture?.name, attempt])

  const caseHref = (caseId: string) => {
    const base = `/c/${encodeURIComponent(token)}/case/${encodeURIComponent(caseId)}`
    if (!fixture) return base
    return `${base}?demo=${fixture.caseLinks[caseId] ?? 'guest-on-the-way'}`
  }

  const openCase = async (text: string, lang: Lang): Promise<ApiError | null> => {
    if (fixture) {
      const first = findFixture('guest-first-message')
      if (first) navigate(fixturePath(first))
      return null
    }
    setBusy(true)
    const result = await api.guestOpenCase(token, { text, language: lang })
    setBusy(false)
    if (!result.ok) return result.error
    navigate(`/c/${encodeURIComponent(token)}/case/${encodeURIComponent(result.data.caseId)}`)
    return null
  }

  const openCaseWithVoice = async (capture: CaptureResult, lang: Lang): Promise<ApiError | null> => {
    if (fixture) return openCase('', lang)
    setBusy(true)
    const opened = await api.guestOpenCase(token, { language: lang })
    if (!opened.ok) {
      setBusy(false)
      return opened.error
    }
    const caseId = opened.data.caseId
    const uploaded = await api.guestMedia(token, caseId, capture.blob, { kind: 'audio', capturedLive: true, durationSeconds: capture.durationSeconds })
    setBusy(false)
    navigate(`/c/${encodeURIComponent(token)}/case/${encodeURIComponent(caseId)}`)
    return uploaded.ok ? null : uploaded.error
  }

  return { view, loadError, demo: fixture?.name ?? null, now: fixture?.now, caseHref, openCase, openCaseWithVoice, busy, reload: () => setAttempt((n) => n + 1) }
}
