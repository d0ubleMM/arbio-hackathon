import { useRef, type FormEvent } from 'react'
import { IconMic, IconSend } from '../app/icons'
import type { Text } from './api'

export function GuestChatComposer({ t, message, change, send, attach, disabled, microphone, opening, start, stop, suspend, humanCall }: {
  t: Text
  message: string
  change: (text: string) => void
  send: (event: FormEvent) => void
  attach: () => void
  disabled: boolean
  humanCall?: 'waiting' | 'staff'
  microphone: boolean
  opening: boolean
  start: () => void
  stop: () => void
  suspend: boolean
}) {
  const form = useRef<HTMLFormElement>(null)
  const typing = Boolean(message.trim())
  return <>
    {humanCall && !suspend && <div className="gc-team-call">
      <strong role="status">{humanCall === 'waiting' ? t('Das Serviceteam wird gerufen …', 'Ringing the service team …')
        : t('Das Serviceteam hat angenommen.', 'The service team has answered.')}</strong>
      <p>{microphone || opening ? (opening ? t('Audio wird verbunden …', 'Joining audio …')
        : t('Dein Mikrofon ist an. Deine Beiträge werden transkribiert.', 'Your microphone is on. Your words are transcribed.'))
        : t('Wenn du teilnimmst, hört dich dein Gegenüber und deine Beiträge werden transkribiert.', 'When you join, the other person can hear you and your words are transcribed.')}</p>
      {microphone || opening
        ? <button type="button" onClick={stop}>{t('Mikrofon ausschalten', 'Turn off microphone')}</button>
        : <button type="button" className="gc-join-team" onClick={start} disabled={disabled}><IconMic size={18}/>{t('Am Teamgespräch teilnehmen', 'Join the team call')}</button>}
    </div>}
    <form className="gc-composer" ref={form} onSubmit={send}>
      <button type="button" className="gc-clip" aria-label={t('Foto oder Video anhängen', 'Attach a photo or video')} title={t('Foto oder Video anhängen', 'Attach a photo or video')} onClick={attach} disabled={disabled || suspend}>
        <svg width="23" height="23" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m8.5 13.5 6.4-6.4a2.5 2.5 0 0 1 3.5 3.5l-8.3 8.3a4.7 4.7 0 0 1-6.6-6.6l8.4-8.4a3.5 3.5 0 0 1 5-.1" /></svg>
      </button>
      <textarea rows={1} maxLength={2000} aria-label={t('Nachricht', 'Message')} placeholder={t('Nachricht schreiben …', 'Write a message …')} value={message}
        onChange={e => change(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (typing && !disabled && !suspend) form.current?.requestSubmit()
          }
        }} />
      <button type="submit" className="gc-send" title={t('Nachricht senden', 'Send message')} aria-label={t('Nachricht senden', 'Send message')}
        disabled={!typing || disabled || suspend}><IconSend size={22} /></button>
    </form>
  </>
}
