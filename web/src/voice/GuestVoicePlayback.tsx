import { useEffect, useRef, useState } from 'react'
import { CasePlayback, type PlaybackStatus, type VoiceMessage } from './playback'

interface VoiceProps {
  token: string
  caseId: string
  language: string
  messages: readonly VoiceMessage[]
  available?: boolean
}

const copy = {
  de: {
    label: 'Sprachausgabe', auto: 'Neue Antworten vorlesen', replay: 'Letzte Antwort anhören',
    stop: 'Vorlesen stoppen', blocked: 'Tippe auf „Letzte Antwort anhören“, um die Wiedergabe zu starten.',
    unavailable: 'Sprachausgabe ist gerade nicht verfügbar. Du kannst die Antwort im Chat lesen.',
  },
  en: {
    label: 'Voice playback', auto: 'Read new replies aloud', replay: 'Play latest reply',
    stop: 'Stop reading', blocked: 'Tap “Play latest reply” to start playback.',
    unavailable: 'Voice playback is currently unavailable. You can read the reply in the chat.',
  },
}

/** Mount after the initial GuestCaseView is loaded; an existing conversation opens silently. */
export function GuestVoicePlayback(props: VoiceProps) {
  return <CaseControls key={JSON.stringify([props.token, props.caseId])} {...props} />
}

function CaseControls({ token, caseId, language, messages, available = true }: VoiceProps) {
  const t = language.toLowerCase().startsWith('de') ? copy.de : copy.en
  const [automatic, setAutomatic] = useState(false)
  const [status, setStatus] = useState<PlaybackStatus>('idle')
  const player = useRef<CasePlayback | null>(null)
  const latest = messages.findLast(message => message.from === 'assistant' && message.text.trim())

  useEffect(() => {
    const control = new CasePlayback(token, caseId, setStatus, () => new Audio())
    player.current = control
    return () => {
      control.stop()
      player.current = null
    }
  }, [token, caseId])

  useEffect(() => {
    if (available) return
    player.current?.setAutomatic(false)
    setAutomatic(false)
  }, [available])
  useEffect(() => { player.current?.update(messages) }, [messages])

  const feedback = !available || status === 'unavailable' ? t.unavailable : status === 'blocked' ? t.blocked : ''
  return (
    <section aria-label={t.label} className="guest-voice-playback">
      <label>
        <input type="checkbox" checked={automatic} disabled={!available} onChange={event => {
          const enabled = event.currentTarget.checked
          player.current?.setAutomatic(enabled)
          setAutomatic(enabled)
        }} /> {t.auto}
      </label>
      {status === 'playing'
        ? <button type="button" onClick={() => player.current?.stop()}>{t.stop}</button>
        : <button type="button" disabled={!available || !latest} onClick={() => latest && player.current?.replay(latest.id)}>{t.replay}</button>}
      <span role="status">{feedback}</span>
    </section>
  )
}
