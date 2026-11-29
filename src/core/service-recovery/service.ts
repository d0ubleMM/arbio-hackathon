import { guestOwnsCase } from '../guest-access'
import type {
  AgentMessageSent, CaseState, Clock, Directory, IdGenerator, Money, NewEvent, PolicyRules,
  QuestionAsked, Reservation, ReservationId, ServiceMessage, WorldState,
} from '../contracts'
import { isoTime } from '../contracts/ids'
import { policyApi } from '../policy'
import { SERVICE_VOUCHER } from '../contracts/service-recovery'
import { hasWithdrawnServiceContact, isServiceFaultReply, reportedIssue, serviceBookingAllows } from './state'

export interface ServiceDeps {
  ids: IdGenerator
  clock: Clock
  directory: Pick<Directory, 'getReservation'>
  policyRules: PolicyRules
}

const actor = { kind: 'agent', component: 'decision' } as const

const hour = 3_600_000
const localized = (c: CaseState, de: string, en: string) => c.language.toLowerCase().startsWith('de') ? de : en

function message(c: CaseState, deps: ServiceDeps, text: string, extra: Partial<Pick<AgentMessageSent, 'kind' | 'relatesTo' | 'makeRightAsk' | 'serviceFollowUp'>> = {}): NewEvent {
  return { actor, payload: { type: 'agent.message_sent', caseId: c.id, messageId: deps.ids.next('message'), kind: 'info', text, ...extra } }
}

function question(c: CaseState, deps: ServiceDeps, key: string, text: string, extra: Partial<QuestionAsked> = {}): NewEvent {
  return { actor, payload: {
    type: 'question.asked', questionId: deps.ids.next('question'), caseIds: [c.id], kind: 'other', subject: { kind: 'free' },
    team: 'guest_experience', urgency: 'now', text, why: localized(c, 'Servicenachbetreuung für diesen Aufenthalt.', 'Service recovery for this stay.'),
    bundleKey: key, scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }, ...extra,
  } }
}

function hasQuestion(world: WorldState, c: CaseState, key: string): boolean {
  return c.questionIds.some(id => world.questions[id]?.bundleKey === key)
}

function voucherAmount(c: CaseState, amount: Money): string {
  return new Intl.NumberFormat(c.language.startsWith('de') ? 'de-DE' : 'en-GB', { style: 'currency', currency: amount.currency }).format(amount.amountMinor / 100)
}

function presentVoucher(c: CaseState, deps: ServiceDeps, amount: Money): NewEvent[] {
  const display = voucherAmount(c, amount)
  return [
    { actor, payload: { type: 'compensation.offered', caseId: c.id, ruleId: SERVICE_VOUCHER, amount } },
    message(c, deps, localized(c, 'Als Wiedergutmachung bieten wir dir einen Gutschein über ' + display + ' an.',
      'We would like to offer you a ' + display + ' voucher to make up for the inconvenience.'),
      { kind: 'offer', relatesTo: { compensationRuleId: SERVICE_VOUCHER } }),
  ]
}

function handleNegativeVoice(world: WorldState, c: CaseState, stay: Reservation, deps: ServiceDeps): NewEvent[] {
  if (!c.serviceRecovery || !reportedIssue(c) || !c.category) return []
  const events: NewEvent[] = []
  const personalService = c.owner.kind === 'staff' || c.status === 'handed_over'
  const askKey = 'service/make-right/' + c.id
  if (c.serviceRecovery === 'negative_voice' && !hasQuestion(world, c, askKey) && c.status !== 'resolved') {
    const ask = localized(c,
      'Was können wir tun, um das für dich wiedergutzumachen?',
      'Is there anything we could do to make this right for you?')
    events.push(personalService
      ? question(c, deps, askKey, localized(c, 'Bitte frage den Gast: ', 'Please ask the guest: ') + ask)
      : message(c, deps, ask, { makeRightAsk: true }))
  }
  const limit = deps.policyRules.money.serviceRecoveryVoucher
  if (!limit || !Number.isSafeInteger(limit.amountMinor) || limit.amountMinor <= 0) return events
  const entry = c.compensation.find(item => item.ruleId === SERVICE_VOUCHER)
  const deliveryKey = 'service/deliver-voucher/' + c.id
  if (entry?.status === 'approved' && entry.amount) {
    const delivery = c.questionIds.map(id => world.questions[id]).find(q => q?.bundleKey === deliveryKey && q.caseIds.length === 1)
    const answer = delivery?.status === 'answered' ? delivery.answer : undefined
    const allowed = serviceBookingAllows(c, stay) && entry.amount.amountMinor > 0 && entry.amount.amountMinor <= limit.amountMinor
    if (answer?.decision === 'reject' || answer?.decision === 'approve' && !allowed) {
      events.push({ actor, payload: { type: 'compensation.decided', caseId: c.id, ruleId: SERVICE_VOUCHER,
        amount: entry.amount, approved: false, by: answer.decision === 'reject' ? answer.staffId : 'policy' } })
    } else if (answer?.decision === 'approve') events.push(...presentVoucher(c, deps, entry.amount))
    return events
  }
  if (entry && entry.status !== 'proposed') return events
  const key = 'service/voucher/' + c.id
  const approval = c.questionIds.map(id => world.questions[id]).find(q =>
    q?.bundleKey === key && q.subject.kind === 'compensation' && q.subject.ruleId === SERVICE_VOUCHER)
  const answer = approval?.status === 'answered' ? approval.answer : undefined
  if (entry && approval && !answer?.decision) return events
  const approvedMinor = answer?.amount?.amountMinor ?? approval?.amount?.amountMinor ?? limit.amountMinor
  if (!Number.isSafeInteger(approvedMinor) || approvedMinor < 0) return events
  const amount: Money = { currency: limit.currency, amountMinor: Math.min(limit.amountMinor, entry?.requested.amountMinor ?? limit.amountMinor, approvedMinor) }
  if (answer?.decision === 'reject' || amount.amountMinor === 0) {
    if (answer) events.push({ actor, payload: { type: 'compensation.decided', caseId: c.id, ruleId: SERVICE_VOUCHER, by: answer.staffId, amount, approved: false } })
    return events
  }
  const verdict = policyApi.evaluate({
    subject: { kind: 'compensation', ruleId: SERVICE_VOUCHER, category: c.category, amount },
    case: c, reservation: stay, world, rules: deps.policyRules, now: isoTime(deps.clock.now()),
  })
  if (verdict.outcome === 'deny' || verdict.outcome === 'needs_guest_verification') return events
  const granted = verdict.clippedTo ?? amount
  if (granted.amountMinor <= 0) return events
  const display = voucherAmount(c, granted)
  if (!entry) events.push({ actor, payload: { type: 'compensation.proposed', caseId: c.id, ruleId: SERVICE_VOUCHER, kind: 'voucher', requested: amount, policy: verdict } })
  const approver = verdict.approverTeam ?? deps.policyRules.money.approvalTeam
  if (verdict.outcome === 'needs_staff_approval' && (!answer?.decision || approval?.team !== approver)) {
    if (!approval) events.push(question(c, deps, key, localized(c,
      'Soll der Servicegutschein über ' + display + ' freigegeben werden?', 'Approve the service recovery voucher of ' + display + '?'), {
      kind: 'approval', subject: { kind: 'compensation', ruleId: SERVICE_VOUCHER }, amount: granted,
      team: approver,
    }))
    return events
  }
  events.push({ actor, payload: { type: 'compensation.decided', caseId: c.id, ruleId: SERVICE_VOUCHER, amount: granted, approved: true, by: answer?.staffId ?? 'policy' } })
  if (personalService) {
    events.push(question(c, deps, deliveryKey, localized(c,
      'Soll der freigegebene Servicegutschein über ' + display + ' dem Gast angeboten werden?',
      'Send the guest the approved service recovery voucher offer of ' + display + '?'),
      { kind: 'approval', options: [
        localized(c, 'Gutschein anbieten', 'Send voucher offer'),
        localized(c, 'Ablehnen', 'Decline'),
      ] }))
  } else events.push(...presentVoucher(c, deps, granted))
  return events
}

const serviceCallbackKey = (reservationId: ReservationId): string => 'service/callback/' + reservationId

export function hasServiceCallback(world: WorldState, stay: Reservation): boolean {
  return Object.values(world.questions).some(q => q.status === 'open' && q.bundleKey === serviceCallbackKey(stay.id) &&
    q.caseIds.some(id => {
      const c = world.cases[id]
      return c?.unitId === stay.unitId && guestOwnsCase(c, stay)
    }))
}

function followUp(world: WorldState, c: CaseState, stay: Reservation, deps: ServiceDeps, contactWithdrawn: boolean): NewEvent[] {
  const follow = c.serviceFollowUp
  if (!follow || (c.status !== 'resolved' && follow.phase !== 'callback_offered')) return []
  const reply = follow.reply
  const noCallback = contactWithdrawn || follow.declinedCallback
  if (noCallback && isServiceFaultReply(reply)) {
    const key = 'service/fault/' + follow.replyMessageId
    if (hasQuestion(world, c, key)) return []
    const fault = question(c, deps, key,
      localized(c, 'Der Gast meldet bei der Nachbetreuung ein Problem. Bitte die Reparatur prüfen und die Kontaktpräferenz beachten.',
        'The guest reported a problem during follow-up. Review the repair and respect the guest’s contact preference.'), { team: 'local_ops' })
    if (c.status === 'resolved') return [
      { actor, payload: { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' } },
      fault,
    ]
    return [fault]
  }
  if (contactWithdrawn) return []
  const say = (service: ServiceMessage, de: string, en: string) => message(c, deps, localized(c, de, en), { serviceFollowUp: service })
  if (follow.phase === 'scheduled') {
    const now = deps.clock.now().getTime()
    const end = Date.parse(stay.checkOut)
    if (!Number.isFinite(end) || now < end - 2 * hour || now > end + 24 * hour) return []
    if (Object.values(world.cases).some(other => other.id !== c.id && other.unitId === stay.unitId &&
      guestOwnsCase(other, stay) && other.serviceFollowUp && other.serviceFollowUp.phase !== 'scheduled')) return []
    return [say({ phase: 'awaiting_response' },
      'Bevor dein Aufenthalt endet: Ist nach der Reparatur alles in Ordnung? Bist du mit unserer Hilfe zufrieden?',
      'Checking in at the end of your stay: is everything working after the fix? Are you satisfied with our help?')]
  }
  if (!reply) return []
  if (reply === 'decline' || reply === 'opt_out') return [say({ phase: 'complete', ...(follow.rating && { rating: follow.rating }) }, 'Danke für deine Rückmeldung.', 'Thank you for letting us know.')]
  if (reply === 'needs_review') {
    const key = 'service/review/' + c.id + '/' + follow.phase
    if (hasQuestion(world, c, key)) return []
    return [question(c, deps, key, localized(c,
      'Bitte prüfe die Sprachnachricht zur Nachbetreuung und kläre die Rückmeldung mit dem Gast.',
      'Please review the spoken checkout reply and follow up with the guest.'), { team: 'guest_comms' })]
  }
  if (reply === 'satisfied') return [say({ phase: 'awaiting_rating' },
    'Wie bewertest du unseren Kundenservice von 1 (schlecht) bis 5 (sehr gut)?',
    'How would you rate our customer service from 1 (poor) to 5 (excellent)?')]
  if (reply === 'dissatisfied' || reply === 'repair_failed' || reply === 'reported_fault' || (typeof reply === 'object' && reply.rating <= 3)) {
    const offer = say({ phase: 'callback_offered', ...(typeof reply === 'object' && { rating: reply.rating }) },
      'Möchtest du so schnell wie möglich einen Rückruf vom Kundenservice? Antworte mit „Bitte zurückrufen“ oder „Kein Rückruf“.',
      'Would you like a customer service representative to call you back as soon as possible? Reply “please call me back” or “no callback”.')
    if ((reply !== 'repair_failed' && reply !== 'reported_fault') || c.status !== 'resolved') return [offer]
    const work: NewEvent[] = [offer, { actor, payload: { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again', fromServiceFollowUp: true } }]
    work.push(question(c, deps, 'service/fault/' + follow.replyMessageId,
      localized(c, 'Der Gast hat bei der Nachbetreuung ein Problem gemeldet. Bitte die aktuelle Nachricht prüfen und die Hilfe koordinieren.',
        'The guest reported a problem during follow-up. Review their latest message and coordinate the repair.'), { team: 'local_ops' }))
    return work
  }
  if (reply === 'callback_already_pending') return [say({ phase: 'callback_requested', ...(follow.rating && { rating: follow.rating }) },
    'Dein Rückruf ist bereits beim Kundenservice.', 'Customer service already has your callback request.')]
  if (reply === 'asap') {
    const actions: NewEvent[] = []
    if (!hasServiceCallback(world, stay)) actions.push(question(c, deps, serviceCallbackKey(c.reservationId), localized(c,
      'Der Gast bittet um einen schnellstmöglichen Rückruf. Bitte ruf über den verifizierten Buchungskontakt zurück und dokumentiere das Ergebnis.',
      'The guest requested an ASAP callback. Please call the verified booking contact and record the outcome.'), { team: 'guest_comms' }))
    actions.push(say({ phase: 'callback_requested', ...(follow.rating && { rating: follow.rating }) },
      'Ich habe deinen Rückrufwunsch an den Kundenservice weitergegeben.', 'I have sent your callback request to our customer service team.'))
    return actions
  }
  return [say({ phase: 'complete', rating: reply.rating }, 'Danke für deine Bewertung!', 'Thank you for rating our service!')]
}

/** Return one case at a time so its grant is folded before another case uses the same reservation budget. */
export function dueServiceWork(world: WorldState, deps: ServiceDeps, eligible?: (c: CaseState) => boolean): NewEvent[] {
  for (const c of Object.values(world.cases)) {
    if ((!c.serviceRecovery && !c.serviceFollowUp) || (eligible && !eligible(c))) continue
    const stay = deps.directory.getReservation(c.reservationId)
    if (!stay || !guestOwnsCase(c, stay) || stay.status === 'cancelled' || stay.status === 'upcoming' || stay.unitId !== c.unitId) continue
    const inRecoveryWindow = deps.clock.now().getTime() <= Date.parse(stay.checkOut) + 24 * hour
    const withdrawn = hasWithdrawnServiceContact(world, stay)
    const events = inRecoveryWindow && !withdrawn ? handleNegativeVoice(world, c, stay, deps) : []
    if (events.length) return events
    const next = followUp(world, c, stay, deps, withdrawn)
    if (next.length) return next
  }
  return []
}
