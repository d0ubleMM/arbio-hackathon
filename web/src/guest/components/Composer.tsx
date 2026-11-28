import { useState, type FormEvent, type KeyboardEvent } from 'react'
import type { CaptureResult } from '../../capture/devices'
import { PushToTalkButton } from '../../capture/PushToTalkButton'
import { useI18n } from '../../app/i18n'
import { IconCamera, IconSend } from '../../app/icons'

interface Props {
  busy: boolean
  placeholder?: string
  onSend: (text: string) => Promise<boolean>
  onVoice: (result: CaptureResult) => void
  onCamera: () => void
}

/** Text, microphone (hold to talk) and camera, at the bottom of the guest page. */
export function Composer({ busy, placeholder, onSend, onVoice, onCamera }: Props) {
  const { t } = useI18n()
  const [text, setText] = useState('')

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    const value = text.trim()
    if (!value || busy) return
    if (await onSend(value)) setText('')
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends on hardware keyboards; Shift+Enter is a new line. Phones keep Enter as a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
      event.preventDefault()
      void submit()
    }
  }

  const hasText = text.trim().length > 0
  return (
    <form className="composer" onSubmit={(event) => void submit(event)}>
      <button type="button" className="icon-button" onClick={onCamera} aria-label={t('guest.camera')} disabled={busy}>
        <IconCamera />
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
        onChange={(event) => setText(event.target.value)}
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
  )
}
