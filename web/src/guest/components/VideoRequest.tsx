import { useId } from 'react'
import { useI18n } from '../../app/i18n'
import { IconLive } from '../../app/icons'
import { videoRequestCopy, type LiveState } from '../logic'

/** Opens the camera call for the guest's case. The isolated training flow simulates the request. */
export function VideoRequest({ state, onRequest, busy }: { state: LiveState; onRequest: () => void; busy?: boolean }) {
  const { t } = useI18n()
  const hint = useId()
  const copy = videoRequestCopy(state)
  if (state === 'disabled') return <p className="field-hint" role="status">{t('guest.liveUnavailable')}</p>
  return (
    <div className="live-entry">
      <button type="button" className="btn btn--live btn--wide live-entry__button" onClick={onRequest}
        disabled={busy || state === 'starting'} aria-busy={state === 'starting'} aria-describedby={hint}>
        <span className="live-mark" aria-hidden="true"><IconLive /></span>
        {t(copy.label)}
      </button>
      {state === 'unavailable'
        ? <p id={hint} className="field-hint live-entry__sub" role="alert">{t('guest.liveStartFailed')}</p>
        : <p id={hint} className="quiet live-entry__sub">{t(copy.hint)}</p>}
    </div>
  )
}
