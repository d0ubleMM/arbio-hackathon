import { Link } from 'react-router'
import { LanguageToggle, useI18n } from '../../app/i18n'
import { IconArrowLeft, IconPhone } from '../../app/icons'

interface Props {
  /** Link back to the guest's home, on case pages. */
  homeHref?: string
  place?: string
  onCall?: () => void
  callBusy?: boolean
  callExpanded?: boolean
  callControls?: string
  inTeamCall?: boolean
}

export function GuestHeader({ homeHref, place, onCall, callBusy, callExpanded, callControls, inTeamCall }: Props) {
  const { t } = useI18n()
  return (
    <header className="guest-header">
      <div className="guest-header__inner">
        {homeHref ? (
          <Link to={homeHref} className="icon-button icon-button--quiet" aria-label={t('guest.homeCases')}>
            <IconArrowLeft />
          </Link>
        ) : (
          <span className="guest-header__spacer" />
        )}
        <p className="guest-header__brand">
          <span className="wordmark">arbio</span>
          {place && <span className="guest-header__place">{place}</span>}
        </p>
        {onCall && (
          <button type="button" className="btn btn--live btn--small guest-header__call" disabled={callBusy} aria-expanded={callExpanded} aria-controls={callControls} onClick={onCall}>
            <IconPhone size={18} />
            <span>{t(inTeamCall ? 'guest.teamCall' : 'guest.callTeam')}</span>
          </button>
        )}
        <LanguageToggle />
      </div>
    </header>
  )
}
