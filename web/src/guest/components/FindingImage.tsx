import type { NormalizedBox } from '@core/contracts'

interface Props {
  src: string
  alt: string
  box?: NormalizedBox
  label?: string
  /** Pulse the box once when it first appears. */
  pulse?: boolean
  className?: string
}

/** A still with one marked area. Box coordinates are relative (0..1) to the image. */
export function FindingImage({ src, alt, box, label, pulse = true, className }: Props) {
  return (
    <figure className={['finding-image', className].filter(Boolean).join(' ')}>
      <img src={src} alt={alt} loading="lazy" decoding="async" />
      {box && (
        <span
          className={['finding-image__box', pulse && 'is-pulsing'].filter(Boolean).join(' ')}
          style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
          aria-hidden="true"
        />
      )}
      {label && <figcaption>{label}</figcaption>}
    </figure>
  )
}
