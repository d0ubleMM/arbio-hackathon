import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import { useI18n } from '../app/i18n'
import { IconMic } from '../app/icons'
import type { CaptureResult } from './devices'
import { usePushToTalk } from './usePushToTalk'

interface Props {
  onRecorded: (result: CaptureResult) => void
  label: string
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

export function PushToTalkButton({ onRecorded, label, variant = 'icon', holdKey, disabled, children, className }: Props) {
  const { t } = useI18n()
  const ptt = usePushToTalk(onRecorded)
  // The microphone is a toggle: one click (or key press) starts the recording, the next one stops and sends it.
  // Nobody has to hold anything. The hook stops by itself at its maximum length.
  const active = useRef(false)
  active.current = ptt.state === 'recording' || ptt.state === 'opening'
  const toggle = useRef<() => void>(() => undefined)
  toggle.current = () => {
    if (disabled) return
    if (active.current) ptt.release()
    else void ptt.press()
  }

  useEffect(() => {
    if (!holdKey || disabled) return
    const key = holdKey.toLowerCase()
    const down = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== key || event.repeat || event.metaKey || event.ctrlKey || event.altKey || typingInField(event.target)) return
      event.preventDefault()
      toggle.current()
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && active.current) ptt.release()
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keydown', escape)
    }
  }, [holdKey, disabled, ptt.release])

  const recording = ptt.state === 'recording'
  const status =
    ptt.state === 'recording' ? t('cap.pttRelease') : ptt.state === 'too_short' ? t('cap.pttTooShort') : ptt.state === 'error' ? t('cap.micDenied') : ''
  if (ptt.state === 'unsupported') return null

  return (
    <span className={['ptt', `ptt--${variant}`, recording && 'is-recording', className].filter(Boolean).join(' ')}>
      <button
        type="button"
        className={variant === 'icon' ? 'icon-button' : 'btn btn--secondary btn--wide'}
        aria-label={variant === 'icon' ? label : undefined}
        aria-pressed={recording}
        disabled={disabled}
        onClick={() => toggle.current()}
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
