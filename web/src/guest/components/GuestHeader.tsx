import { Link } from 'react-router'
import { LanguageToggle, useI18n } from '../../app/i18n'
import { IconArrowLeft } from '../../app/icons'

interface Props {
  /** Link back to the guest's home, on case pages. */
  homeHref?: string
  place?: string
}

export function GuestHeader({ homeHref, place }: Props) {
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
        <LanguageToggle />
      </div>
    </header>
  )
}
