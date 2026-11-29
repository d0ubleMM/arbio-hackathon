import type { EventEnvelope, GuestMessageReceived, NewEvent, SignalRaised } from './events'
import type { CaseState } from './state'

import type { VoiceEmotionResult } from './voice-emotion-types'
export type * from './voice-emotion-types'

export function authenticatedGuestEmotion(event: EventEnvelope<GuestMessageReceived>, c: CaseState): VoiceEmotionResult | undefined {
  const { actor, payload: p } = event
  if (p.caseId !== c.id || actor.kind !== 'guest' || actor.reservationId !== c.reservationId) return
  const value = p.voiceEmotion
  if (!value || !['positive', 'calm', 'stressed', 'upset', 'unknown'].includes(value.label) ||
      !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1 ||
      typeof value.model !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(value.model)) return
  if (p.voiceSource === 'call' && p.mediaIds.length === 0 && (p.via === 'voice' || p.via === 'live_session')) return value
  if (p.via === 'voice' && p.mediaIds.length === 1 &&
      c.media.some(media => media.mediaId === p.mediaIds[0] && media.kind === 'audio' && media.origin === 'guest')) return value
}

export function hasNegativeVoiceEmotion(value: VoiceEmotionResult | undefined): boolean {
  return value !== undefined && (value.label === 'stressed' || value.label === 'upset') &&
    Number.isFinite(value.confidence) && value.confidence >= 0.75 && value.confidence <= 1
}

export const acousticDistress = 'Local acoustic indication of guest distress'

export function acousticDistressSignal(c: CaseState): NewEvent<SignalRaised>[] {
  if (c.signals.some(signal => signal.kind === 'negative_tone')) return []
  return [{ actor: { kind: 'agent', component: 'signals' },
    payload: { type: 'signal.raised', caseId: c.id, signal: 'negative_tone', level: 1, evidence: acousticDistress } }]
}
