import { useCallback, useEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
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
  /** A letter key that also works as push-to-talk while held, e.g. "v". Ignored while typing in a field. */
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
  const holding = useRef(false)
  const button = useRef<HTMLButtonElement>(null)

  const cancelHold = useCallback(() => {
    if (!holding.current) return
    holding.current = false
    ptt.cancel()
  }, [ptt.cancel])
  useEffect(() => {
    window.addEventListener('blur', cancelHold)
    return () => window.removeEventListener('blur', cancelHold)
  }, [cancelHold])

  useEffect(() => {
    if (!holdKey || disabled) return
    const key = holdKey.toLowerCase()
    const down = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== key || event.repeat || event.metaKey || event.ctrlKey || event.altKey || typingInField(event.target)) return
      if (!shortcutTargetVisible(button.current)) return
      event.preventDefault()
      holding.current = true
      void ptt.press()
    }
    const up = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== key || !holding.current) return
      holding.current = false
      ptt.release()
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [holdKey, disabled, ptt.press, ptt.release])

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (disabled || event.button !== 0) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    holding.current = true
    void ptt.press()
  }
  const onPointerEnd = () => {
    if (!holding.current) return
    holding.current = false
    ptt.release()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
      event.preventDefault()
      holding.current = true
      void ptt.press()
    }
  }
  const onKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'Enter') onPointerEnd()
  }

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
        onPointerDown={onPointerDown}
        onPointerUp={onPointerEnd}
        onPointerCancel={cancelHold}
        onLostPointerCapture={cancelHold}
        onBlur={cancelHold}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onContextMenu={(event) => event.preventDefault()}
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
