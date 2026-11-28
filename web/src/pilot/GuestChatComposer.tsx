import { useRef, useState, type FormEvent } from 'react'
import { IconMic, IconSend } from '../app/icons'
import type { Text } from './api'

export function GuestChatComposer({ t, message, change, send, attach, disabled, microphone, opening, start, stop, suspend, humanCall }: {
  t: Text
  message: string
  change: (text: string) => void
  send: (event: FormEvent) => void
  attach: () => void
  disabled: boolean
  humanCall: boolean
  microphone: boolean
  opening: boolean
  start: () => void
  stop: () => void
  suspend: boolean
}) {
  const [askMic, setAskMic] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const typing = Boolean(message.trim())
  return <>
    {humanCall && !suspend && (askMic || microphone || opening) && <div className="gc-mic-panel">
      {microphone || opening ? <>
        <span role="status">{opening ? t('Mikrofon wird geöffnet …', 'Opening microphone …') : t('Mikrofon an · Deine Worte werden transkribiert.', 'Microphone on · Your words are being transcribed.')}</span>
        <button type="button" onClick={stop}>{t('Ausschalten', 'Turn off')}</button>
      </> : <>
        <p>{t('Wir schreiben deine Worte im Chat mit. Im Teamgespräch hört dich dein Gegenüber.', 'Your words appear in the chat. During a team call, the other person can hear you.')}</p>
        <div><button type="button" onClick={() => { setAskMic(false); start() }}>{t('Am Teamgespräch teilnehmen', 'Join the team call')}</button>
        <button type="button" onClick={() => setAskMic(false)}>{t('Abbrechen', 'Cancel')}</button></div>
      </>}
    </div>}
    <form className="gc-composer" ref={form} onSubmit={send}>
      <button type="button" className="gc-clip" aria-label={t('Foto oder Video anhängen', 'Attach a photo or video')} title={t('Foto oder Video anhängen', 'Attach a photo or video')} onClick={() => { setAskMic(false); attach() }} disabled={disabled || suspend}>
        <svg width="23" height="23" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m8.5 13.5 6.4-6.4a2.5 2.5 0 0 1 3.5 3.5l-8.3 8.3a4.7 4.7 0 0 1-6.6-6.6l8.4-8.4a3.5 3.5 0 0 1 5-.1" /></svg>
      </button>
      <textarea rows={1} maxLength={2000} aria-label={t('Nachricht', 'Message')} placeholder={t('Nachricht schreiben …', 'Write a message …')} value={message}
        onChange={e => change(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            if (typing && !disabled && !suspend) form.current?.requestSubmit()
          }
        }} />
      {typing || !humanCall ? <button type="submit" className="gc-send" title={t('Nachricht senden', 'Send message')} aria-label={t('Nachricht senden', 'Send message')} disabled={!typing || disabled || suspend}><IconSend size={22} /></button>
        : <button type="button" className="gc-send" title={t('Mikrofon', 'Microphone')} aria-label={microphone || opening ? t('Mikrofon ausschalten', 'Turn off microphone') : t('Am Teamgespräch teilnehmen', 'Join the team call')}
          aria-pressed={microphone} disabled={disabled || suspend} onClick={() => { if (microphone || opening) stop(); else setAskMic(x => !x) }}><IconMic size={21} /></button>}
    </form>
  </>
}
