import { hasNegativeVoiceEmotion } from '../contracts/voice-emotion'
import type { CaseState, FollowUpReply, GuestMessageReceived, IsoTime, Reservation, ServiceFollowUp, ServiceReplyContext, WorldState } from '../contracts'
import { guestOwnsCase } from '../guest-access'
import { workCheckReference } from '../guest-turns'
import { classifyGuestTurn, explicitlyRefusesContact, hasIndependentContactWording, onlyNonImmediateContact } from '../../shared/human-call-intent'

export function serviceBookingAllows(c: CaseState | undefined, stay: Reservation | undefined): boolean {
  return !!c && !!stay && guestOwnsCase(c, stay) && c.unitId === stay.unitId &&
    stay.status !== 'cancelled' && stay.status !== 'upcoming' && stay.serviceContactAllowed !== false
}

export function hasWithdrawnServiceContact(world: WorldState, stay: Reservation): boolean {
  return stay.serviceContactAllowed === false || Object.values(world.cases).some(c =>
    c.serviceContactWithdrawn && c.unitId === stay.unitId && guestOwnsCase(c, stay))
}

export function acceptsServiceReply(c: CaseState): boolean {
  const phase = c.serviceFollowUp?.phase
  return !c.serviceContactWithdrawn && (phase === 'callback_offered' ||
    c.status === 'resolved' && (phase === 'awaiting_response' || phase === 'awaiting_rating'))
}

export const incidentCategories: ReadonlySet<string> = new Set([
  'heating', 'hot_water', 'tap', 'water_leak', 'electricity', 'appliance', 'wifi', 'access', 'cleanliness',
  'missing_item', 'noise', 'mould', 'pests', 'smoke_detector', 'double_booking', 'compensation_claim', 'gas_or_fire',
])

type IssueCase = Pick<CaseState, 'source' | 'guestContactCount' | 'category' | 'facts'> & Partial<Pick<CaseState, 'transcript'>>

const withoutNegatedFault = (text: string) => text.replace(/[’‘]/g, "'").replace(/\b(?:nothing (?:is|was) broken|(?:is not|isn't|wasn't) (?:broken|leaking)|nichts (?:ist )?(?:kaputt|defekt)|nicht (?:kaputt|defekt))\b/giu, '')

/** Administrative categories can also contain a reported fault or disputed charge. */
export function reportsProblem(text: string): boolean {
  const report = withoutNegatedFault(text)
  return /\b(?:broken|(?:is |are )?leaking|water (?:is )?(?:coming|dripping|pouring) (?:in |through)|wasser (?:kommt|läuft|tropft) (?:durch|aus)|malfunction(?:ing)?|does(?:n't| not) work|not working|charged (?:twice|incorrectly)|double[- ]charged|unauthori[sz]ed charge|kaputt|defekt|funktioniert nicht|doppelt (?:berechnet|abgebucht)|falsch (?:berechnet|abgebucht))\b/iu.test(report)
}

export function reportedIssue(c: IssueCase): boolean {
  if (c.source === 'proactive' && !c.guestContactCount) return false
  if (c.category && incidentCategories.has(c.category)) return true
  if (c.category === 'parking' && (c.facts['parking.topic']?.value === 'garage_access' || c.facts['parking.could_not_use']?.value === true)) return true
  return c.transcript?.some(turn => turn.from === 'guest' && reportsProblem(turn.text)) === true
}

export function scheduleAfterResolution(c: CaseState, by: 'guest' | 'staff' | 'timeout', at: IsoTime): ServiceFollowUp | undefined {
  if (c.serviceContactWithdrawn) return
  if (c.serviceFollowUp) return c.serviceFollowUp
  if (by === 'timeout' || !reportedIssue(c)) return
  return { phase: 'scheduled', at }
}

const contactClauses = (text: string): string[] => text.normalize('NFKC').replace(/[’‘]/g, "'")
  .split(/[.!?;]+|,(?!\s*(?:please|bitte)\b)/iu)
  .flatMap(sentence => sentence.split(/\b(?:but|aber|and|und)\b/iu)
    .filter((clause, index, parts) => index === 0 || hasIndependentContactWording(clause, parts[0])))
  .map(clause => clause.trim().replace(/,\s*(?=(?:please|bitte)\b)/iu, ' ')).filter(Boolean)

const serviceOptOut = [
  /^(?:please )?(?:unsubscribe|stop(?: (?:messaging|texting|contacting) (?:me|us))?)$/iu,
  /^(?:please )?(?:do not|don't|never) (?:contact|message|text) (?:me|us)(?: again| anymore)?$/iu,
  /^(?:please )?no (?:more|further) (?:messages|texts|follow[- ]ups)(?: please)?$/iu,
  /^(?:bitte )?(?:abbestellen|stopp?|keine (?:weiteren |neuen )?(?:nachrichten|nachbetreuung))$/iu,
  /^(?:bitte )?(?:(?:kontaktieren|schreiben) sie|kontaktier(?:t|e)?|schreib(?:t|e)?) (?:mich|mir|uns) (?:bitte )?nicht (?:mehr|erneut)$/iu,
  /^(?:bitte )?nicht (?:mehr|erneut) kontaktieren$/iu,
]
const decline = /^(?:no thanks|no thank you|no callback|cancel (?:the |my )?callback|nein danke|kein(?:en)? rückruf|bitte nicht anrufen)$/iu

export function serviceContactPreference(text: string): 'opt_out' | 'decline' | undefined {
  const clauses = contactClauses(text)
  if (clauses.some(clause => serviceOptOut.some(pattern => pattern.test(clause)))) return 'opt_out'
  if (decline.test(text.trim().replace(/[,\s]+/g, ' ').replace(/[.!?]+$/, '')) ||
      clauses.some(clause => decline.test(clause) || explicitlyRefusesContact(clause))) return 'decline'
}

export const isServiceFaultReply = (reply: FollowUpReply | undefined): reply is 'repair_failed' | 'reported_fault' =>
  reply === 'repair_failed' || reply === 'reported_fault'

function signalsAcousticDistress(p: Pick<GuestMessageReceived, 'text' | 'voiceEmotion'>): boolean {
  return hasNegativeVoiceEmotion(p.voiceEmotion) && classifyGuestTurn(p.text, true) !== null
}

const unresolvedRepair = /\b(?:still (?:broken|not working|does(?:n't| not) (?:work|close|open))|(?:(?:it|the repair) (?:isn.t|is not) |it.s not )fixed|not fixed|immer noch (?:kaputt|defekt)|funktioniert (?:noch )?nicht|nicht (?:behoben|repariert))\b/iu
const negative = /\b(?:dissatisfied|unhappy|not (?:at all |very |really |entirely )?(?:satisfied|happy|fixed|resolved)|still (?:broken|unresolved|not working)|unsatisfied|unzufrieden|nicht (?:wirklich |sehr |ganz )?(?:zufrieden|behoben|gelöst)|immer noch (?:kaputt|defekt))\b/iu
const positive = /^(?:(?:yes|ja)[, .]+)?(?:(?:i(?:'m| am) |we(?:'re| are) )?(?:very |really |quite )?(?:satisfied|happy|pleased)(?: (?:now|with (?:your|the) (?:help|service|support|repair)))?|all (?:good|fixed)|everything (?:works|is fine)|(?:ich bin |wir sind )?(?:sehr |wirklich )?zufrieden(?: mit (?:dem service|der hilfe))?|alles (?:gut|in ordnung)|es funktioniert(?: wieder)?|ja|yes)(?:[,.! ]+(?:thanks|thank you|danke)(?: (?:very much|schön))?)?[.! ]*$/iu

const ratingWords: Readonly<Record<string, number>> = {
  one: 1, ein: 1, eins: 1, einen: 1, two: 2, zwei: 2, three: 3, drei: 3, four: 4, vier: 4, five: 5, fünf: 5,
}

const ratingPattern = /^(?:(?:rating|bewertung)[:\s]*)?([1-5]|one|two|three|four|five|ein(?:s|en)?|zwei|drei|vier|fünf)(?:\s*(?:\/|of|out of|von)\s*(?:5|five|fünf)|\s*(?:stars?|sterne?))?[.! ]*$/iu

export function interpretServiceReply(phase: ServiceFollowUp['phase'], p: Pick<GuestMessageReceived, 'text' | 'voiceEmotion'>): FollowUpReply | undefined {
  const text = p.text.normalize('NFKC').replace(/[’‘]/g, "'").replace(/,\s*/g, ' ').replace(/\s+/g, ' ').trim()
  // A guest can report a fault and decline contact in the same turn.
  if (unresolvedRepair.test(text)) return 'repair_failed'
  if (reportsProblem(text)) return 'reported_fault'
  const preference = serviceContactPreference(p.text)
  const rating = ratingPattern.exec(text) ??
    (preference ? contactClauses(p.text).map(clause => ratingPattern.exec(clause)).find(Boolean) : undefined)
  if (rating && (phase !== 'callback_offered' || preference)) {
    const value = ratingWords[rating[1].toLowerCase()] ?? Number(rating[1])
    return { rating: value }
  }
  if (preference) return preference
  if (phase === 'callback_offered') {
    if (/^(?:no|nein)[.! ]*$/iu.test(text)) return 'decline'
    if (/^(?:yes(?: please)?|ja(?: bitte)?|asap|sofort|baldmöglichst|so schnell wie möglich|as soon as possible|(?:please )?call me(?: back)?|bitte zurückrufen)[.! ]*$/iu.test(text)) return 'asap'
    return
  }
  if (negative.test(text)) return 'dissatisfied'
  if (/^(?:no|nein)[.! ]*$/iu.test(text)) return phase === 'awaiting_response' ? 'dissatisfied' : 'decline'
  const response = withoutNegatedFault(text).replace(/^[\s,.!;:-]+|[\s,.!;:-]+$/g, '')
  if (phase === 'awaiting_response' && (positive.test(response) ||
      /^(?:yes[,!. ]+|ja[,!. ]+)?(?:it(?:'s| is| was) (?:great|good|fixed)|(?:everything|it) (?:is working|works) (?:again|now)|the service was (?:excellent|great|good)|(?:es (?:klappt|läuft)|alles funktioniert) wieder|der service war (?:gut|super|toll))(?:[,!. ]+(?:thank you|thanks|danke))?[.! ]*$/iu.test(response))) return 'satisfied'
  if (signalsAcousticDistress(p)) return 'dissatisfied'
}

export function serviceReplyContext(c: CaseState, nativeCallbackPending = false): ServiceReplyContext | undefined {
  const follow = c.serviceFollowUp
  if (follow && acceptsServiceReply(c)) {
    return { phase: follow.phase, at: follow.at, ...(nativeCallbackPending && { nativeCallbackPending: true }) }
  }
}

export function serviceReplyTo(c: CaseState, p: GuestMessageReceived): FollowUpReply | undefined {
  if (!acceptsServiceReply(c) || !c.serviceFollowUp || p.structured || p.arrivalReply || workCheckReference(c, p)) return
  const follow = c.serviceFollowUp
  const context = p.serviceReply
  if (context === false || (c.channel === 'whatsapp' && !context)) return
  if (context && (context.phase !== follow.phase || context.at !== follow.at)) return
  const reply = interpretServiceReply(follow.phase, p)
  if (c.status !== 'resolved' && follow.phase === 'callback_offered' &&
      !/\b(?:call(?:back)?|rückruf|zurückrufen)\b/iu.test(p.text) && !serviceContactPreference(p.text)) return
  if (reply === 'asap' && context?.nativeCallbackPending) return 'callback_already_pending'
  return reply ?? (context && c.status === 'resolved' && p.via === 'voice' && p.text.trim() && !onlyNonImmediateContact(p.text) ? 'needs_review' : undefined)
}

export function serviceGuestUpdate(c: CaseState, p: GuestMessageReceived): Partial<CaseState> {
  if (p.structured || p.arrivalReply || workCheckReference(c, p)) return {}
  const preference = serviceContactPreference(p.text)
  const withdrawn = c.serviceContactWithdrawn || preference === 'opt_out'
  const update: Partial<CaseState> = withdrawn ? { serviceContactWithdrawn: true } : {}
  const follow = c.serviceFollowUp
  const reply = serviceReplyTo(c, p)
  if (follow && reply !== undefined) {
    if (preference && !isServiceFaultReply(reply)) {
      const rating = typeof reply === 'object' ? reply.rating : follow.rating
      return { ...update, serviceFollowUp: { phase: 'complete', at: follow.at, ...(rating !== undefined && { rating }), replyMessageId: p.messageId } }
    }
    return { ...update, serviceFollowUp: { ...follow, reply, replyMessageId: p.messageId,
      ...(preference && { declinedCallback: true }) } }
  }
  if (preference === 'opt_out' && follow && contactClauses(p.text).every(clause => serviceContactPreference(clause) === 'opt_out')) {
    return { ...update, serviceFollowUp: { phase: 'complete', at: follow.at, replyMessageId: p.messageId } }
  }
  if (c.status !== 'resolved' && !c.serviceRecovery && !withdrawn && !preference &&
      signalsAcousticDistress(p)) update.serviceRecovery = 'negative_voice'
  return update
}
