import { useLayoutEffect, useRef, useState } from 'react'
import type { GuestCaseView } from '@core/contracts'
import type { StreamStatus } from '../../api/useEventStream'
import { formatTime } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconPerson, IconSpark } from '../../app/icons'
import { liveEntryInCard, statusSubline, whoLine, type LiveState } from '../logic'
import { VideoRequest } from './VideoRequest'
import { StepTrack } from './StepTrack'

interface Props {
  view: GuestCaseView
  now: Date
  stream: StreamStatus
  humanBusy: boolean
  humanAsked: boolean
  onHuman?: () => void
  liveState: LiveState
  onLive: () => void
}

/** The object the guest holds: what is happening, who is on it, and the steps. */
export function CaseCard({ view, now, stream, humanBusy, humanAsked, onHuman, liveState, onLive }: Props) {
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
  const canContactTeam = onHuman && view.canRequestHuman && !view.resolved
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

      {(showLive || canContactTeam) && (
        <div className="case-card__human">
          {showLive && <VideoRequest state={liveState} onRequest={onLive} />}
          {canContactTeam &&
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
