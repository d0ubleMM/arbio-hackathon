import type { MediaKind } from '@core/contracts'
import { useI18n } from './i18n'

export function MessageAttachment({ src, kind }: { src: string; kind?: MediaKind | undefined }) {
  const { t } = useI18n()
  const label = t('guest.attachment')
  if (kind === 'video') return <video controls playsInline preload="metadata" src={src} aria-label={label} />
  if (kind === 'audio') return <audio controls preload="metadata" src={src} aria-label={label} />
  return <img src={src} alt={label} loading="lazy" decoding="async" />
}
