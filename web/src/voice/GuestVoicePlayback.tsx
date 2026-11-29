import { useLayoutEffect, useRef, useState } from 'react'
import { VoiceHandover } from './VoiceHandover'
import { CasePlayback, type CaseHandler, type PlaybackStatus, type VoiceMessage } from './playback'

interface VoiceProps {
  compact?: boolean
  token: string
  caseId: string
  caseApiBase?: string
  language: string
  messages: readonly VoiceMessage[]
  handledBy?: CaseHandler
  available?: boolean
}

const copy = {
  de: {
    label: 'Sprachausgabe', auto: 'Neue Antworten vorlesen', replay: 'Letzte Antwort anhören',
    stop: 'Vorlesen stoppen', blocked: 'Tippe auf „Letzte Antwort anhören“, um die Wiedergabe zu starten.',
    unavailable: 'Sprachausgabe ist gerade nicht verfügbar. Du kannst die Antwort im Chat lesen.',
    team: 'Die Sprachausgabe des Assistenten pausiert.',
  },
  en: {
    label: 'Voice playback', auto: 'Read new replies aloud', replay: 'Play latest reply',
    stop: 'Stop reading', blocked: 'Tap “Play latest reply” to start playback.',
    unavailable: 'Voice playback is currently unavailable. You can read the reply in the chat.',
    team: 'Assistant voice playback is paused.',
  },
}

/** Mount after the initial GuestCaseView is loaded; an existing conversation opens silently. */
export function GuestVoicePlayback(props: VoiceProps) {
  return <GuestCall key={JSON.stringify([props.token, props.caseId, props.caseApiBase])} {...props} />
}

function GuestCall(props: VoiceProps) {
  const [phase, setPhase] = useState<'assistant' | 'waiting' | 'staff'>('assistant')
  return <>
    <GuestPlaybackControls {...props} handledBy={phase === 'assistant' ? props.handledBy : 'team'} />
    <VoiceHandover guestCaseHandler={props.handledBy ?? 'assistant'} compact={props.compact} caseId={props.caseId} token={props.token} language={props.language}
      basePath={props.caseApiBase ? props.caseApiBase + '/call' : undefined} onPhaseChange={setPhase} />
  </>
}

export function GuestPlaybackControls({ token, caseId, caseApiBase, language, messages, handledBy = 'assistant', available = true }: VoiceProps) {
  const t = language.toLowerCase().startsWith('de') ? copy.de : copy.en
  const [automatic, setAutomatic] = useState(false)
  const [status, setStatus] = useState<PlaybackStatus>('idle')
  const [latest, setLatest] = useState<string>()
  const player = useRef<CasePlayback | null>(null)
  const paused = handledBy === 'team'

  useLayoutEffect(() => {
    const control = new CasePlayback(token, caseId, setStatus, () => new Audio(), caseApiBase)
    player.current = control
    return () => {
      control.stop()
      player.current = null
    }
  }, [token, caseId, caseApiBase])

  useLayoutEffect(() => {
    if (available) return
    player.current?.setAutomatic(false)
    setAutomatic(false)
  }, [available])
  useLayoutEffect(() => { setLatest(player.current?.update(messages, handledBy)) }, [messages, handledBy])

  if (paused && !caseApiBase) return null
  const feedback = paused ? t.team : !available || status === 'unavailable' ? t.unavailable : status === 'blocked' ? t.blocked : ''
  return (
    <section aria-label={t.label} className="guest-voice-playback">
      <label>
        <input type="checkbox" checked={automatic} disabled={!available || paused} onChange={event => {
          const enabled = event.currentTarget.checked
          player.current?.setAutomatic(enabled)
          setAutomatic(enabled)
        }} /> {t.auto}
      </label>
      {status === 'playing'
        ? <button type="button" onClick={() => player.current?.stop()}>{t.stop}</button>
        : <button type="button" disabled={!available || paused || !latest} onClick={() => latest && player.current?.replay(latest)}>{t.replay}</button>}
      <span role="status">{feedback}</span>
    </section>
  )
}
