import { SERVICE_VOUCHER } from './contracts/service-recovery'
import type { CaseState, CompensationState, EventEnvelope, EventId, PlanStep, Playbook, TranscriptEntry, WorkRule } from './contracts'
import { isGuestTurn } from './guest-turns'

// Match the requested action and its financial object together. Asking for a repair in
// a sentence that also mentions a price, a policy or someone else's refund is common.
const englishObject = String.raw`(?:refund|reimbursement|compensation|discount|voucher|credit|money back|something back|(?:money|fee|fees|payment|costs?) (?:paid )?back|\d+\s*%(?: of (?:my|our|the) (?:stay|booking|payment))? back)`
const modifier = String.raw`(?:(?:a|an|the|my|our|some|any|full|partial|small|nightly|parking|cleaning|stay|hotel|proportional|financial) )*`
const englishRequests = [
  new RegExp(String.raw`\b(?:i|we)(?:'d| would)? (?:really )?(?:like|want|need|expect|demand|request|appreciate|am (?:asking|looking) for|are (?:asking|looking) for) (?:to (?:get|receive|request|claim) )?${modifier}${englishObject}\b`),
  new RegExp(String.raw`\b(?:can|could|may|will|would) (?:i|we) (?:please )?(?:get|have|receive|claim|request) ${modifier}${englishObject}\b`),
  new RegExp(String.raw`\b(?:give|send|offer) (?:me|us) ${modifier}${englishObject}\b`),
  new RegExp(String.raw`^\s*(?:please[, ]+)?${modifier}${englishObject}\s*[, ]+please\b|^\s*please[, ]+${modifier}${englishObject}\b`),
  new RegExp(String.raw`\b(?:i|we) (?:want|need|would like) [^.!?]{1,90}\bor (?:get|receive|have) ${modifier}${englishObject}\b`),
  /^\s*(?:(?:please|kindly)[, ]+)?(?:refund|reimburse|compensate|credit) (?:me|us|my|our)\b/,
  /\b(?:could|can|will|would) you (?:please )?(?:refund|reimburse|compensate) (?:me|us|my|our|the (?:parking|cleaning|booking|deposit|fee|charge|night|stay|payment))\b/,
  /\b(?:i|we) (?:want|expect|ask) you to (?:pay for|cover|reimburse) (?:it|my|our|the (?:hotel|room|expenses))\b/,
  /\b(?:i (?:think|consider)|we (?:think|consider)) \d+\s*% (?:of (?:my|our|the) stay )?back (?:is |seems )?fair\b/,
]
const germanObject = String.raw`(?:rückerstattung|erstattung|entschädigung|gutschrift|rabatt|preisnachlass|(?:geld|gebühr|gebühren|zahlung|kosten|teil|hälfte)\b[^.!?]{0,32}\bzurück)`
const germanModifier = String.raw`(?:(?:eine?|einen|den|das|die|der|mein\w*|unser\w*|teilweise|teilweisen|teilweise\w*|voll\w*|anteilig\w*|finanziell\w*) )*`
const germanRequests = [
  new RegExp(String.raw`\b(?:ich (?:möchte|fordere|beantrage|erwarte|will|wünsche mir|bitte um)|wir (?:möchten|fordern|beantragen|erwarten|wollen|bitten um)|(?:bekomme|erhalte|kann|könnte) ich|(?:bekommen|erhalten|können|könnten) wir) (?:gerne? )?${germanModifier}${germanObject}\b`),
  /\b(?:können|könnten|würden) sie (?:mir|uns) [^.!?]{0,55}\b(?:erstatten|zurückerstatten|rückerstatten|zurückzahlen|zurückgeben)\b/,
  /^(?:\s*bitte )?(?:erstatten|entschädigen) sie (?:mir|mich|uns)\b|\bich bitte (?:sie )?um (?:eine )?(?:erstattung|rückerstattung|entschädigung)\b/,
]
const otherRequests = [
  /\b(?:je (?:voudrais|souhaite|demande|veux)|nous (?:voulons|souhaitons|demandons)) (?:obtenir )?(?:(?:un|une|le|la|mon|notre) )?(?:remboursement|dédommagement|indemnisation)\b|\b(?:pouvez|pourriez)[- ]vous (?:me |nous )?rembourser\b/,
  /\b(?:quiero|quisiera|solicito|pedimos|queremos) (?:que (?:me|nos) devuelvan (?:parte del |el )?dinero|(?:(?:un|el) )?(?:reembolso|descuento|compensación))\b/,
  /\b(?:vorrei|voglio|chiedo|vorremmo) (?:avere |ottenere )?(?:(?:un|il) )?(?:rimborso|risarcimento|buono|sconto)\b/,
]
const financialMention = /refund|reimburs|compensat|discount|voucher|credit|(?:money|something|\d+\s*%) back|(?:rück)?erstatt|entschädig|gutschrift|rabatt|geld.{0,30}zurück|rembours|dédommag|indemnisation|reembols|dinero|rimbor|risarcimento/
const withdrawal = [
  /\b(?:i (?:do not|don't|no longer|never)|we (?:do not|don't|no longer|never)) (?:want|need|expect|request)\b|\b(?:not (?:asking|looking) for|no need for|no (?:refund|reimbursement|compensation|discount|voucher))\b/,
  /\b(?:do not|don't|never|please don't|please do not) (?:refund|compensate|reimburse|credit) (?:me|us|my|our)\b/,
  /\b(?:withdraw|forget|cancel) (?:my |our |the )?(?:request|claim|refund|reimbursement|compensation)\b/,
  /\bkein\w* (?:rückerstattung|erstattung|entschädigung|gutschrift|geld|rabatt)\b|\b(?:ne (?:veux|demande) (?:plus|pas)|no (?:quiero|necesito)|non (?:voglio|chiedo))\b/,
]
const indirect = [
  /\b(?:if|unless|provided that|in case|wenn|falls|sofern|si|se|qualora)\b/,
  /\b(?:coworker|co-worker|colleague|friend|partner|neighbor|neighbour|guest|customer|nachbar\w*|kolleg\w*)\b[^.!?]{0,35}\b(?:said|asked|requested|told|wanted|sagte|will|möchte|wollte)\b|\b(?:i|we) (?:was|were) told\b/,
  /\b(?:policy|policies|terms|richtlinie\w*|bedingungen|non[- ]?refundable|refundable rate)\b/,
  /\b(?:how (?:long|soon)|status of|when (?:will|is)|where (?:is|was)|wo (?:ist|bleibt)|wann (?:kommt|erhalte))\b[^.!?]{0,50}\b(?:my|our|the|mein\w*|unser\w*) (?:refund|reimbursement|erstattung|rückerstattung)\b/,
  /\b(?:they|staff|agent|manager|you|someone) (?:said|promised|told|offered)\b|\b(?:a|another|the) (?:guest|customer) (?:wants?|asked|requested|demanded)\b/,
  /\b(?:whether|if|ob) (?:i|we|you|ich|wir|sie|the booking)\b|\b(?:want|would like|möchte\w*) (?:to know|to understand|wissen)\b/,
]

/** true = requested, false = explicitly withdrawn, undefined = no change to the guest's request. */
export function compensationRequest(text: string): boolean | undefined {
  let stance: boolean | undefined
  const normalized = text.normalize('NFKC').toLowerCase()
    .replace(/“[^”]*”|„[^“]*“|‘[^’]*’|«[^»]*»|"[^"]*"/gu, ' ').replace(/[’‘]/g, "'")
  for (const clause of normalized.split(/[.!?;\n]+|\b(?:but|instead|however|aber|sondern|mais|pero|ma)\b/u)) {
    if (financialMention.test(clause) && withdrawal.some(pattern => pattern.test(clause))) stance = false
    else if (!indirect.some(pattern => pattern.test(clause)) && (
      englishRequests.some(pattern => pattern.test(clause)) ||
      germanRequests.some(pattern => pattern.test(clause)) ||
      otherRequests.some(pattern => pattern.test(clause))
    )) stance = true
  }
  return stance
}

/** The first request since the last withdrawal also identifies repeated asks about the same claim. */
export function compensationRequestTurn(c: Pick<CaseState, 'transcript'>): TranscriptEntry | undefined {
  let request: TranscriptEntry | undefined
  for (let i = c.transcript.length - 1; i >= 0; i--) {
    const entry = c.transcript[i]
    if (!isGuestTurn(entry)) continue
    const stance = compensationRequest(entry.text)
    if (stance === false) break
    if (stance === true) request = entry
  }
  return request
}

export function guestRequestedCompensation(c: Pick<CaseState, 'transcript'>): boolean {
  return compensationRequestTurn(c) !== undefined
}

/** Imported history is renumbered when older messages arrive. Its original timestamp survives re-import. */
export function requestReference(turn: TranscriptEntry): string {
  return turn.historical ? 'history:' + turn.at : turn.id
}

/** A later request never revives an old offer or staff approval created without the guest asking. */
export function currentCompensationEntry(c: CaseState, entry: CompensationState): boolean {
  if (entry.ruleId === SERVICE_VOUCHER) return !!c.serviceRecovery && entry.kind === 'voucher'
  const turn = compensationRequestTurn(c)
  if (!turn) return false
  // Previously materialised snapshots have no reference. Only use documentary evidence predating the entry.
  return entry.requestReference === undefined ? turn.at < entry.at : entry.requestReference === requestReference(turn)
}

/** A current guest claim still awaiting a decision or their answer. */
export function outstandingCompensation(c: CaseState): boolean {
  if (!guestRequestedCompensation(c)) return false
  const current = c.compensation.filter(item => currentCompensationEntry(c, item))
  return current.length === 0 || current.some(item => item.status === 'proposed' || item.status === 'approved' || item.status === 'offered')
}

export function currentServiceVoucher(c: CaseState, status: 'offered' | 'accepted'): CompensationState | undefined {
  return c.compensation.find(entry => entry.ruleId === SERVICE_VOUCHER && entry.status === status && currentCompensationEntry(c, entry))
}

export function serviceVoucherAcceptance(c: CaseState, history: readonly EventEnvelope[]): EventId | undefined {
  const voucher = currentServiceVoucher(c, 'accepted')
  if (!voucher) return
  const answer = history.findLast(e => e.payload.type === 'compensation.answered' && e.payload.caseId === c.id &&
    e.payload.ruleId === SERVICE_VOUCHER && e.payload.accepted && e.actor.kind === 'guest' &&
    e.actor.reservationId === c.reservationId && e.at === voucher.at)
  return answer?.id
}

/** Guest verification is available for the one authorized goodwill offer even without a refund claim. */
export function canVerifyCompensation(c: CaseState): boolean {
  return guestRequestedCompensation(c) || c.compensation.some(entry =>
    entry.ruleId === SERVICE_VOUCHER && (entry.status === 'offered' || entry.status === 'accepted') && currentCompensationEntry(c, entry))
}

export function isCompensationWork(rule: Pick<WorkRule, 'skill'>): boolean {
  return rule.skill === 'compensation' || rule.skill === 'refunds'
}

export function guestPlanSteps(c: CaseState, playbook: Playbook | undefined): PlanStep[] {
  const steps = c.plan?.steps ?? []
  if (guestRequestedCompensation(c)) return steps
  const moneyWork = new Set(playbook?.work.filter(isCompensationWork).map(rule => rule.id))
  return steps.filter(step => step.kind !== 'compensation' && (!step.workRuleId || !moneyWork.has(step.workRuleId)))
}
