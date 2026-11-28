import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { GuestCaseView } from '@core/contracts'
import type { StreamStatus } from '../../api/useEventStream'
import { formatTime } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconLive, IconPerson, IconSpark, IconVideo } from '../../app/icons'
import { liveEntryInCard, statusSubline, whoLine } from '../logic'
import type { LiveState } from '../useGuestCase'
import { StepTrack } from './StepTrack'

interface Props {
  view: GuestCaseView
  now: Date
  stream: StreamStatus
  humanBusy: boolean
  humanAsked: boolean
  onHuman: () => void
  liveState: LiveState
  onLive: () => void
  /** The fallback when live is not possible: a short video. */
  onVideo: () => void
}

/** The object the guest holds: what is happening, who is on it, and the steps. */
export function CaseCard({ view, now, stream, humanBusy, humanAsked, onHuman, liveState, onLive, onVideo }: Props) {
  const { t, lang } = useI18n()
  const sub = statusSubline(view, now, lang)
  const previous = useRef(view.headline)
  const [settling, setSettling] = useState(false)

  useLayoutEffect(() => {
    if (previous.current !== view.headline) {
      previous.current = view.headline
      setSettling(true)
    }
  }, [view.headline])

  const who = whoLine(view)
  const team = who.team
  // When something is asked of the guest, the card tightens so the "your turn" card starts on the first screen.
  const compact = !!view.pendingAsk && !view.resolved
  const showLive = liveEntryInCard(view)
  return (
    <section className={['case-card', view.resolved && 'is-resolved', compact && 'case-card--compact'].filter(Boolean).join(' ')} aria-labelledby="case-status">
      <div className="case-card__meta">
        {view.resolved ? <span className="tag tag--done">{t('guest.resolved')}</span> : <span />}
        <span className={['case-card__updated', 'num', stream === 'reconnecting' && 'is-warning'].filter(Boolean).join(' ')} role="status">
          {stream === 'reconnecting' ? t('common.reconnecting') : t('guest.updated', { time: formatTime(view.updatedAt, lang) })}
        </span>
      </div>

      <h1 id="case-status" className={['status', settling && 'is-settling'].filter(Boolean).join(' ')} onAnimationEnd={() => setSettling(false)}>
        {view.headline}
      </h1>
      {sub && <p className="status__sub num">{sub}</p>}

      {view.safetyNote && (
        <p className="safety" role="alert">
          {view.safetyNote}
        </p>
      )}

      <div className="who">
        <span className={['who__avatar', team && 'is-team'].filter(Boolean).join(' ')} aria-hidden="true">
          {team ? <IconPerson size={20} /> : <IconSpark size={20} />}
        </span>
        <div>
          <p className="who__name">{t(who.name)}</p>
          <p className="who__sub">{t(who.sub)}</p>
        </div>
      </div>

      <StepTrack steps={view.steps} now={now} compact={compact} />

      {(showLive || (view.canRequestHuman && !view.resolved)) && (
        <div className="case-card__human">
          {showLive && <LiveEntry state={liveState} onLive={onLive} onVideo={onVideo} />}
          {view.canRequestHuman &&
            !view.resolved &&
            (humanAsked ? (
              <p className="quiet" role="status">
                {t('guest.humanAsked')}
              </p>
            ) : (
              <button type="button" className="link-button" onClick={onHuman} disabled={humanBusy}>
                <IconPerson size={18} />
                {t('guest.talkToHuman')}
              </button>
            ))}
        </div>
      )}
    </section>
  )
}

/** "Live zeigen (Videoanruf)": the guest shows the problem with the camera while the assistant looks along. */
export function LiveEntry({ state, onLive, onVideo }: { state: LiveState; onLive: () => void; onVideo: () => void }) {
  const { t } = useI18n()
  const subId = useId()
  return (
    <div className="live-entry">
      <button type="button" className="btn btn--live btn--wide live-entry__button" onClick={onLive} disabled={state === 'starting'} aria-describedby={subId}>
        <span className="live-mark" aria-hidden="true">
          <IconLive />
        </span>
        {state === 'starting' ? t('guest.liveStarting') : t('guest.liveCall')}
      </button>
      {state === 'unavailable' ? (
        <p className="field-hint live-entry__sub" role="status" id={subId}>
          {t('guest.liveUnavailable')}{' '}
          <button type="button" className="link-button link-button--small live-entry__video" onClick={onVideo}>
            <IconVideo size={16} />
            {t('cap.titleVideo')}
          </button>
        </p>
      ) : (
        <p className="quiet live-entry__sub" id={subId}>
          {t('guest.liveCallSub')}
        </p>
      )}
    </div>
  )
}
