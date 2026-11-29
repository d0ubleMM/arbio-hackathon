import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { GuestCaseActions } from '../useGuestCase'
import type { CaptureResult } from '../../capture/devices'
import { PushToTalkButton } from '../../capture/PushToTalkButton'
import { useI18n } from '../../app/i18n'
import { IconCamera, IconClose, IconLive, IconMic, IconSend, IconVideo } from '../../app/icons'
import { videoRequestCopy, type LiveState } from '../logic'

interface Props {
  busy: boolean
  placeholder?: string
  checkId?: string
  onSend: GuestCaseActions['message']
  onVoice: (result: CaptureResult) => void
  onPhoto: () => void
  onVideo: () => void
  /** Video call; left out when the case does not offer it (resolved). */
  onLive?: () => void
  liveState: LiveState
  maxVideoSeconds: number
}

/**
 * Text, microphone (hold to talk) and a media button at the bottom of the guest page. The media button opens a
 * small menu: photo, short video, show it live (video call), and where the voice message is.
 */
export function Composer({ busy, placeholder, checkId, onSend, onVoice, onPhoto, onVideo, onLive, liveState, maxVideoSeconds }: Props) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const draftCheck = useRef<string | undefined>(undefined)
  const [menu, setMenu] = useState(false)
  const menuId = useId()
  const dockRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)

  // The menu closes on Escape and on a tap anywhere else.
  useEffect(() => {
    if (!menu) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMenu(false)
      toggleRef.current?.focus()
    }
    const onPointer = (event: PointerEvent) => {
      if (dockRef.current && event.target instanceof Node && !dockRef.current.contains(event.target)) setMenu(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [menu])

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    const value = text.trim()
    if (!value || busy) return
    const result = await onSend(value, draftCheck.current)
    if (result === true || result === 'stale_completion') setText(current => current === text ? '' : current)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends on hardware keyboards; Shift+Enter is a new line. Phones keep Enter as a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
      event.preventDefault()
      void submit()
    }
  }

  const choose = (action: () => void) => () => {
    setMenu(false)
    action()
  }

  const hasText = text.trim().length > 0
  const videoCopy = videoRequestCopy(liveState)
  return (
    <div className="composer-wrap" ref={dockRef}>
      {menu && (
        <div className="media-menu" id={menuId} role="group" aria-label={t('guest.mediaTitle')}>
          <p className="media-menu__title">{t('guest.mediaTitle')}</p>
          <button type="button" className="media-menu__item" onClick={choose(onPhoto)} disabled={busy}>
            <IconCamera />
            <span>{t('guest.takePhoto')}</span>
          </button>
          <button type="button" className="media-menu__item" onClick={choose(onVideo)} disabled={busy}>
            <IconVideo />
            <span>{t('guest.shortVideo', { s: maxVideoSeconds })}</span>
          </button>
          {onLive && (
            <button type="button" className="media-menu__item media-menu__item--live" onClick={choose(onLive)} disabled={liveState === 'starting' || liveState === 'disabled'}>
              <IconLive />
              <span>
                {t(videoCopy.label)}
                <small>{t(videoCopy.hint)}</small>
              </span>
            </button>
          )}
          <p className="media-menu__hint">
            <IconMic size={18} />
            <span>{t('guest.voiceHint')}</span>
          </p>
        </div>
      )}
      <form className="composer" onSubmit={(event) => void submit(event)}>
        <button
          ref={toggleRef}
          type="button"
          className={['icon-button', menu && 'is-open'].filter(Boolean).join(' ')}
          onClick={() => setMenu((open) => !open)}
          aria-label={t('guest.camera')}
          aria-expanded={menu}
          aria-controls={menu ? menuId : undefined}
          disabled={busy}
        >
          {menu ? <IconClose /> : <IconCamera />}
        </button>
        <label className="visually-hidden" htmlFor="composer-text">
          {t('guest.composerLabel')}
        </label>
        <textarea
          id="composer-text"
          className="composer__input"
          rows={1}
          value={text}
          placeholder={placeholder ?? t('guest.composerPlaceholder')}
          onChange={(event) => {
            if (!text.trim()) draftCheck.current = checkId
            setText(event.target.value)
          }}
          onKeyDown={onKeyDown}
          maxLength={2000}
          enterKeyHint="send"
        />
        {hasText ? (
          <button type="submit" className="icon-button icon-button--primary" aria-label={t('common.send')} disabled={busy}>
            <IconSend />
          </button>
        ) : (
          <PushToTalkButton onRecorded={onVoice} label={t('guest.mic')} disabled={busy} />
        )}
      </form>
    </div>
  )
}
