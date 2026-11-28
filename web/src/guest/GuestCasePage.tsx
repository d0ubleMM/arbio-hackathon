import { useEffect, useMemo, useState } from 'react'
import { useParams } from 'react-router'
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
import { CaseCard } from './components/CaseCard'
import { Composer } from './components/Composer'
import { Conversation } from './components/Conversation'
import { GuestHeader } from './components/GuestHeader'
import { YourTurn } from './components/YourTurn'
import { useGuestCase, type GuestCaseData } from './useGuestCase'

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
          <GuestHeader homeHref={`/c/${encodeURIComponent(token)}${data.demo ? '?demo=guest-home' : ''}`} place={place} />
          <GuestCaseScreen token={token} data={data} lang={lang} />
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

function GuestCaseScreen({ token, data, lang }: { token: string; data: GuestCaseData; lang: Lang }) {
  const { t } = useI18n()
  const now = useNow()
  const [capture, setCapture] = useState<{ mode: CaptureMode; maxVideoSeconds: number } | null>(null)
  const { view, actions } = data

  // A load error wins over any view: after a 401 or 404 nothing of the case stays on screen.
  if (!view || data.loadError) {
    return (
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
    )
  }

  const uploadWithMessage = async (result: CaptureResult): Promise<string | null> => {
    const problem = await actions.upload(result)
    return problem ? errorText(t, problem) : null
  }

  return (
    <>
      <main className="guest guest--case">
        {data.notice && (
          <p className="toast" role="status">
            {data.notice === 'demo' ? t('common.demoNotSent') : t('guest.humanAsked')}
          </p>
        )}
        <CaseCard view={view} now={now} stream={data.stream} humanBusy={data.busy} humanAsked={data.humanAsked} onHuman={() => void actions.human()} />
        {view.pendingAsk && (
          <YourTurn
            ask={view.pendingAsk}
            plan={view.plan}
            canStartLive={view.canStartLiveSession}
            liveState={data.liveUnavailable ? 'unavailable' : data.busy ? 'starting' : 'idle'}
            busy={data.busy}
            error={data.actionError ? errorText(t, data.actionError) : null}
            now={now}
            onAnswer={(request) => void actions.answer(request)}
            onCapture={(mode, maxVideoSeconds) => setCapture({ mode, maxVideoSeconds })}
            onLive={() => void actions.startLive(lang)}
            onPlanConfirm={(answers) => void actions.confirmPlan(answers)}
            onPlanCorrect={(text) => void actions.correctPlan(text)}
            onVerificationStart={actions.verificationStart}
            onVerificationCheck={actions.verificationCheck}
          />
        )}
        <Conversation messages={view.messages} now={now} voice={<VoiceSlot token={token} view={view} demo={!!data.demo} />} />
      </main>
      <div className="composer-dock">
        <Composer
          busy={data.busy}
          onSend={actions.message}
          onVoice={(result) => void actions.upload(result)}
          onCamera={() => setCapture({ mode: 'photo', maxVideoSeconds: 45 })}
        />
      </div>
      {capture && <CaptureSheet mode={capture.mode} maxVideoSeconds={capture.maxVideoSeconds} onClose={() => setCapture(null)} onSubmit={uploadWithMessage} />}
    </>
  )
}

/** Read-aloud and the guest side of a team call (owned by the voice team), next to the conversation. */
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
      <GuestVoicePlayback token={token} caseId={view.caseId} language={view.language} messages={messages} handledBy={view.handledBy} />
    </div>
  )
}
