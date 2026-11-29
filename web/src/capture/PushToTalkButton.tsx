import { useCallback, useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import { useI18n } from '../app/i18n'
import { IconMic } from '../app/icons'
import type { CaptureResult } from './devices'
import { usePushToTalk, type OnRecordingStart } from './usePushToTalk'

interface Props {
  onRecorded: (result: CaptureResult) => void
  onRecordingStart?: OnRecordingStart
  label: string
  releaseLabel?: string
  /** Render style: a round icon button (composer) or a wide button with text (back office). */
  variant?: 'icon' | 'wide'
  /** A letter key that also starts and stops the recording, e.g. "v" (one press each). Ignored while typing in a field. */
  holdKey?: string
  disabled?: boolean
  children?: ReactNode
  className?: string
}

function typingInField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element) return false
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
}

/** Hit testing includes clipping by a scroll panel as well as controls covered by an overlay. */
export function shortcutTargetVisible(element: HTMLElement | null): boolean {
  if (!element) return false
  const rect = element.getBoundingClientRect()
  if (!rect.width || !rect.height) return false
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
  return hit !== null && element.contains(hit)
}

export function PushToTalkButton({ onRecorded, onRecordingStart, label, releaseLabel, variant = 'icon', holdKey, disabled, children, className }: Props) {
  const { t } = useI18n()
  const ptt = usePushToTalk(onRecorded, onRecordingStart)
  const button = useRef<HTMLButtonElement>(null)
  const active = ptt.state === 'opening' || ptt.state === 'recording'
  const toggle = useCallback(() => {
    if (disabled) return
    if (active) ptt.release()
    else {
      button.current?.focus({ preventScroll: true })
      void ptt.press()
    }
  }, [disabled, active, ptt.press, ptt.release])

  useEffect(() => {
    if (!active) return
    window.addEventListener('blur', ptt.cancel)
    return () => window.removeEventListener('blur', ptt.cancel)
  }, [active, ptt.cancel])

  useEffect(() => {
    if ((!holdKey && !active) || disabled) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === 'Escape' && active) {
        ptt.cancel()
        return
      }
      if (!holdKey || event.key.toLowerCase() !== holdKey.toLowerCase() || typingInField(event.target)) return
      if (!active && !shortcutTargetVisible(button.current)) return
      event.preventDefault()
      toggle()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [holdKey, disabled, active, ptt.cancel, toggle])

  const recording = ptt.state === 'recording'
  const status =
    ptt.state === 'recording' ? releaseLabel ?? t('cap.pttRelease') : ptt.state === 'too_short' ? t('cap.pttTooShort') : ptt.state === 'error' ? t('cap.micDenied') : ''
  if (ptt.state === 'unsupported') return null

  return (
    <span className={['ptt', `ptt--${variant}`, recording && 'is-recording', className].filter(Boolean).join(' ')}>
      <button
        ref={button}
        type="button"
        className={variant === 'icon' ? 'icon-button' : 'btn btn--secondary btn--wide'}
        aria-label={variant === 'icon' ? label : undefined}
        aria-pressed={recording}
        disabled={disabled}
        onPointerDown={(event) => {
          // WebKit can otherwise blur the focused mic before delivering its second click.
          if (event.isPrimary && event.button === 0 && event.currentTarget === document.activeElement) event.preventDefault()
        }}
        onClick={toggle}
        onBlur={active ? ptt.cancel : undefined}
        onKeyDown={(event) => {
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
        }}
        style={{ '--level': ptt.level.toFixed(3) } as CSSProperties}
      >
        <span className="ptt__meter" aria-hidden="true" />
        <IconMic />
        {variant === 'wide' && <span>{children ?? label}</span>}
      </button>
      <span className="ptt__status" role="status" aria-live="polite">
        {status}
      </span>
    </span>
  )
}
