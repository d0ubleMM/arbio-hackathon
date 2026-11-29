import type { CaseId, CaseState, CompensationAnswered, EventEnvelope, EventId, GuestAsk } from '@core/contracts'
import { compensationRequestTurn, currentCompensationEntry, requestReference } from '../../core/compensation-request'
import { compensationOffer as offerWords } from '../../core/decision/messages'
import { authenticatedGuestEmotion, hasNegativeVoiceEmotion } from '@core/contracts/voice-emotion'
import { SERVICE_VOUCHER } from '@core/contracts/service-recovery'
import { fingerprint } from './store'

export interface WhatsAppCompensationOffer {
  caseId: CaseId
  ruleId: string
  sourceId: EventId
  claim: string
  key: string
  prompt: string
}

/** Match the guest's visible ask to the exact offer in the case ledger. A rule may be offered again. */
export function compensationOffer(
  ask: GuestAsk | undefined,
  cs: CaseState,
  events: readonly EventEnvelope[],
): WhatsAppCompensationOffer | undefined {
  if (ask?.kind !== 'compensation' || (cs.status === 'resolved' && ask.ruleId !== SERVICE_VOUCHER) ||
      events.at(-1)?.seq !== cs.lastSeq) return
  const entry = cs.compensation.findLast(item => item.status === 'offered' && item.amount && currentCompensationEntry(cs, item))
  const amount = entry?.amount
  if (!entry || entry.ruleId !== ask.ruleId || !amount ||
    amount.currency !== ask.amount.currency || amount.amountMinor !== ask.amount.amountMinor ||
    !Number.isSafeInteger(amount.amountMinor) || amount.amountMinor <= 0) return

  const source = events.findLast(event => event.payload.type === 'compensation.offered' &&
    event.payload.caseId === cs.id && event.payload.ruleId === entry.ruleId)
  if (!source || source.payload.type !== 'compensation.offered' || source.at !== entry.at ||
    source.payload.amount.amountMinor !== amount.amountMinor || source.payload.amount.currency !== amount.currency) return
  let claim: string
  if (entry.ruleId === SERVICE_VOUCHER) {
    const acoustic = events.find(event => event.seq < source.seq && event.payload.type === 'guest.message_received' &&
      hasNegativeVoiceEmotion(authenticatedGuestEmotion({ ...event, payload: event.payload }, cs)))
    if (!acoustic) return
    claim = 'service:' + acoustic.id
  } else {
    const turn = compensationRequestTurn(cs)
    if (!turn || turn.at > source.at) return
    const requestedBeforeOffer = events.some(event => {
      if (event.seq >= source.seq) return false
      const p = event.payload
      if (turn.historical) return p.type === 'case.history_imported' && p.caseId === cs.id &&
        p.messages.some(m => m.from === 'guest' && m.at === turn.at && m.text === turn.text)
      return p.type === 'guest.message_received' && p.caseId === cs.id && p.messageId === turn.id
    })
    if (!requestedBeforeOffer) return
    claim = requestReference(turn)
  }
  const key = 'compensation/' + fingerprint(JSON.stringify([cs.id, source.id, entry.ruleId, entry.kind, amount.amountMinor, amount.currency, claim]))
  const instruction = cs.language.startsWith('de') ? 'Antworte mit ANNEHMEN oder ABLEHNEN.' : 'Reply ACCEPT or DECLINE.'
  return { caseId: cs.id, ruleId: entry.ruleId, sourceId: source.id, claim, key, prompt: offerWords(entry.kind, amount, cs.language) + ' ' + instruction }
}

/** Only one unqualified choice. The channel rechecks the submitted prompt key against the current offer. */
export function compensationAnswer(
  offer: WhatsAppCompensationOffer | undefined,
  text: string,
  deliveredKey: string | null | undefined,
): CompensationAnswered | undefined {
  if (!offer || offer.key !== deliveredKey) return
  const answer = text.trim().replace(/[.!]+$/u, '').trim().toLowerCase()
  const accepted = ['annehmen', 'accept', 'ja', 'yes'].includes(answer)
  if (!accepted && !['ablehnen', 'decline', 'nein', 'no'].includes(answer)) return
  return { type: 'compensation.answered', caseId: offer.caseId, ruleId: offer.ruleId, accepted }
}
