import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'
import type { GuestCaseView } from '@core/contracts'
import { api, urls } from '../api/client'
import { scopeOf, type Scope } from '../api/scope'
import { DemoBar } from '../app/DemoBar'
import { MediaProvider, NowProvider, useDemoName, useNow } from '../app/context'
import { langFromTag, type Lang } from '../app/format'
import { errorText, LanguageScope, useI18n } from '../app/i18n'
import { CaptureSheet, type CaptureMode } from '../capture/CaptureSheet'
import type { CaptureResult } from '../capture/devices'
import { findFixture } from '../fixtures'
import { fixtureMediaUrl } from '../fixtures/media'
import { GuestVoicePlayback } from '../voice/GuestVoicePlayback'
import { IconMic, IconPhone } from '../app/icons'
import { liveEntryShown } from './logic'
import { CaseCard } from './components/CaseCard'
import { Composer } from './components/Composer'
import { Conversation } from './components/Conversation'
import { GuestHeader } from './components/GuestHeader'
import { ReleasedCode } from './components/ReleasedCode'
import { VideoRequest } from './components/VideoRequest'
import { YourTurn } from './components/YourTurn'
import { useGuestCase, type GuestCaseData } from './useGuestCase'

/** The short video's cap when no media ask names one. */
const DEFAULT_VIDEO_SECONDS = 45

/** /c/:token/case/:caseId: data fetching and wiring. Rendering lives in the components. */
export function GuestCasePage() {
  const { token = '', caseId = '' } = useParams()
  const demo = useDemoName()
  const data = useGuestCase(token, caseId, demo)
  const app = useI18n()
  const [manual, setManual] = useState<Lang | null>(null)
  const lang = manual ?? (data.view ? langFromTag(data.view.language) : app.lang)
  const place = usePlace(token, data.demo)
  const resolveMedia = useMemo(() => (data.demo ? fixtureMediaUrl : (mediaId: string) => urls.guestMedia(token, mediaId)), [data.demo, token])

  return (
    <LanguageScope lang={lang} setLang={setManual}>
      <NowProvider frozen={data.now}>
        <MediaProvider resolve={resolveMedia}>
          {data.demo && <DemoBar name={data.demo} />}
          <GuestCaseScreen key={JSON.stringify([token, caseId, data.demo])} token={token} data={data} place={place} />
        </MediaProvider>
      </NowProvider>
    </LanguageScope>
  )
}

/** The flat's name for the header, bound to the link: another link never shows the previous flat. */
function usePlace(token: string, demo: string | null): string | undefined {
  const scope = scopeOf(token, demo)
  const [state, setState] = useState<{ scope: Scope; place: string | undefined }>({ scope, place: undefined })
  useEffect(() => {
    if (demo) {
      const fixture = findFixture(demo)
      setState({ scope, place: fixture && 'place' in fixture ? fixture.place : undefined })
      return
    }
    let cancelled = false
    void api.guestHome(token).then((result) => {
      if (!cancelled && result.ok) setState({ scope, place: result.data.unitLabel })
    })
    return () => {
      cancelled = true
    }
  }, [scope])
  return state.scope === scope ? state.place : undefined
}

function GuestCaseScreen({ token, data, place }: { token: string; data: GuestCaseData; place?: string }) {
  const { t } = useI18n()
  const now = useNow()
  const [params, setParams] = useSearchParams()
  const { hash } = useLocation()
  const askedForVideo = params.get('live') === '1'
  const [capture, setCapture] = useState<{ mode: CaptureMode; maxVideoSeconds: number } | null>(null)
  const { view, actions } = data
  const maxVideoSeconds = view?.pendingAsk?.kind === 'media' ? view.pendingAsk.maxVideoSeconds : DEFAULT_VIDEO_SECONDS

  const homeHref = data.demo ? '/demo/c/demo?demo=guest-home' : `/c/${encodeURIComponent(token)}`
  const withTeam = view?.handledBy === 'team'
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [callFailed, setCallFailed] = useState(false)
  const voiceSummary = useRef<HTMLElement>(null)
  const [focusCall, setFocusCall] = useState(false)
  const visitedCallLink = useRef(false)
  const callLink = hash === '#team-call' && !data.demo && !data.loadError && !!view && !view.resolved && (withTeam || view.canRequestHuman)
  useEffect(() => {
    if (!callLink || visitedCallLink.current) return
    visitedCallLink.current = true
    setVoiceOpen(true)
    setFocusCall(true)
  }, [callLink])
  useEffect(() => {
    if (!focusCall || !voiceOpen || !voiceSummary.current) return
    voiceSummary.current.focus({ preventScroll: true })
    voiceSummary.current.scrollIntoView({ block: 'nearest' })
    setFocusCall(false)
  }, [focusCall, voiceOpen, askedForVideo])
  useEffect(() => { if (withTeam) setVoiceOpen(true) }, [withTeam])

  // A load error wins over any view: after a 401 or 404 nothing of the case stays on screen.
  if (!view || data.loadError) {
    return (
      <>
        <GuestHeader homeHref={homeHref} place={place} />
        <main className="guest">
          {data.loadError ? (
            <section className="case-card case-card--message" role="alert">
              <p className="status status--small">{errorText(t, data.loadError)}</p>
              <button type="button" className="btn btn--secondary" onClick={data.reload}>
                {t('common.retry')}
              </button>
            </section>
          ) : (
            <section className="case-card case-card--loading" aria-busy="true">
              <p className="status status--small">{t('common.loading')}</p>
            </section>
          )}
        </main>
      </>
    )
  }

  const requestVideo = () => void actions.requestVideo()
  const renewal = view.renewWorkCheckText

  const leaveInvite = () => {
    actions.leaveVideoSetup()
    if (!askedForVideo) return
    const next = new URLSearchParams(params)
    next.delete('live')
    setParams(next, { replace: true })
  }
  const openTeamCall = async () => {
    setCallFailed(false)
    if (askedForVideo || data.videoSetup) leaveInvite()
    if (!withTeam && !(await actions.human())) {
      setCallFailed(true)
      return
    }
    setVoiceOpen(true)
    setFocusCall(true)
  }
  const header = <GuestHeader homeHref={homeHref} place={place} callBusy={data.busy} inTeamCall={withTeam}
    onCall={!data.demo && !view.resolved && (view.canRequestHuman || withTeam) ? () => void openTeamCall() : undefined} />

  if (data.videoSetup || (askedForVideo && !callLink)) {
    return (
      <>
        {header}
        <main className="guest guest--case">
          <section className="case-card live-invite" aria-labelledby="live-invite-heading">
            <h1 id="live-invite-heading">{t(view.resolved ? 'guest.resolved' : 'guest.liveInviteTitle')}</h1>
            {view.resolved
              ? <p>{t('guest.liveInviteClosed')}</p>
              : data.videoSetup ? <>
                <p>{t('guest.videoJoinInstructions')}</p>
                <a className="btn btn--live" href={data.videoSetup.sandboxJoinUrl} target="_blank" rel="noopener noreferrer">{t('guest.videoJoinSandbox')}</a>
                <a className="btn btn--secondary" href={data.videoSetup.url} target="_blank" rel="noopener noreferrer">{t('guest.videoSendRequest')}</a>
              </> : <VideoRequest state={data.liveState} onRequest={requestVideo} />}
            <button className="link-button" type="button" onClick={leaveInvite}>{t('guest.liveStayInChat')}</button>
          </section>
        </main>
      </>
    )
  }

  const uploadWithMessage = async (result: CaptureResult): Promise<string | null> => {
    const problem = await actions.upload(result)
    return problem ? errorText(t, problem) : null
  }

  return (
    <>
      {header}
      <main className="guest guest--case">
        {callFailed && data.actionError && <p className="field-hint is-urgent" role="alert">{errorText(t, data.actionError)}</p>}
        <details className="voice-toggle" open={voiceOpen} onToggle={event => setVoiceOpen(event.currentTarget.open)}>
          <summary className="voice-toggle__summary" ref={voiceSummary}>
            {withTeam || callLink ? <IconPhone size={20} /> : <IconMic size={20} />}
            <span>{t(withTeam || callLink ? 'guest.teamCall' : 'guest.voiceToggle')}</span>
          </summary>
          {callLink && !withTeam ? (
            <div className="g-voice">
              <button type="button" className="btn btn--primary" onClick={() => void openTeamCall()} disabled={data.busy}>
                {t('guest.callTeam')}
              </button>
            </div>
          ) : <VoiceSlot token={token} view={view} demo={!!data.demo} />}
        </details>
        {data.notice && (
          <p className="toast" role="status">
            {data.notice === 'demo' ? t('guest.openBookingLink') : data.notice === 'live_demo' ? t('guest.liveDemo') : t('guest.humanAsked')}
          </p>
        )}
        <CaseCard
          view={view}
          now={now}
          stream={data.stream}
          humanBusy={data.busy}
          humanAsked={data.humanAsked}
          onHuman={data.demo ? undefined : () => void openTeamCall()}
          liveState={data.liveState}
          onLive={requestVideo}
        />
        {view.pendingAsk && (
          <YourTurn
            ask={view.pendingAsk}
            plan={view.plan}
            canStartLive={view.canStartLiveSession}
            liveState={data.liveState}
            busy={data.busy}
            error={data.actionError ? errorText(t, data.actionError) : null}
            now={now}
            onAnswer={(request) => void actions.answer(request)}
            onFinding={actions.answer}
            onCapture={(mode, maxVideoSeconds) => setCapture({ mode, maxVideoSeconds })}
            onLive={requestVideo}
            onPlanConfirm={(answers) => void actions.confirmPlan(answers)}
            onPlanCorrect={(text) => void actions.correctPlan(text)}
            onVerificationStart={actions.verificationStart}
            onVerificationCheck={actions.verificationCheck}
          />
        )}
        {renewal && <div>
          <button type="button" className="btn btn--secondary" disabled={data.busy} onClick={() => void actions.message(renewal)}>{renewal}</button>
        </div>}
        {data.actionError && !view.pendingAsk && !callFailed && <p className="field-hint is-urgent" role="alert">{errorText(t, data.actionError)}</p>}
        {!data.demo && view.releases?.map(item => <ReleasedCode key={JSON.stringify([token,view.caseId,item.id])} token={token} caseId={view.caseId} item={item} />)}
        <Conversation messages={view.messages} now={now} />
      </main>
      {data.demo ? <p className="guest quiet">{t('guest.openBookingLink')}</p> : <div className="composer-dock">
        <Composer
          checkId={view.pendingAsk?.kind === 'resolution' ? view.pendingAsk.checkId : undefined}
          busy={data.busy}
          onSend={actions.message}
          onVoice={(result) => void actions.upload(result)}
          onPhoto={() => setCapture({ mode: 'photo', maxVideoSeconds })}
          onVideo={() => setCapture({ mode: 'video', maxVideoSeconds })}
          onLive={liveEntryShown(view) ? requestVideo : undefined}
          liveState={data.liveState}
          maxVideoSeconds={maxVideoSeconds}
        />
      </div>}
      {capture && <CaptureSheet mode={capture.mode} maxVideoSeconds={capture.maxVideoSeconds} onClose={() => setCapture(null)} onSubmit={uploadWithMessage} />}
    </>
  )
}

function VoiceSlot({ token, view, demo }: { token: string; view: GuestCaseView; demo: boolean }) {
  const { t } = useI18n()
  const messages = useMemo(() => view.messages.map((m) => ({ id: m.id as string, from: m.from, text: m.text })), [view.messages])
  if (demo) {
    return (
      <div className="g-voice g-voice--demo">
        <label className="g-voice__row">
          <input type="checkbox" disabled /> {t('guest.voiceDemoAuto')}
        </label>
        <button type="button" className="btn btn--secondary btn--small" disabled>
          {t('guest.voiceDemoReplay')}
        </button>
        <p className="quiet">{t('guest.voiceDemo')}</p>
      </div>
    )
  }
  return (
    <div className="g-voice">
      <GuestVoicePlayback compact token={token} caseId={view.caseId} language={view.language} messages={messages} handledBy={view.handledBy} />
    </div>
  )
}
