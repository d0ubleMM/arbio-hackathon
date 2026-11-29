import { isGuestTurn } from '../../guest-turns'
import type { CaseNote, CaseState, CoreDeps, ExternalMessageInterpreted, FactAssertion, FactsAsserted, HeatingNotice, NewEvent, QuestionAsked } from '@core/contracts'
import { addMinutes, clock, describeDeadline } from './time'
import { agentMaySpeak, emit, guestMessage, type ReactionInput } from './context'
import { say } from '../messages'

const KEY = 'building.heating_notice'
const OVERRUN = 'building.heating_notice_overrun'

export function heatingNotice(c: CaseState, deps: CoreDeps): HeatingNotice | undefined {
  const category = c.category
  if (category !== 'hot_water' && category !== 'heating') return undefined
  if (deps.directory.getUnit(c.unitId)?.attributes[category + '.scope'] !== 'building') return undefined
  if (c.resolution.reportedWorked === true || c.facts[category + '.restored']?.value === true) return undefined
  const notices = deps.directory.getBuilding(c.buildingId)?.heatingNotices ?? []
  const now = deps.clock.now().getTime()
  const recorded = c.facts[KEY]?.provenance === 'system' ? c.facts[KEY].value : undefined
  return notices.filter(n => Date.parse(n.received) <= now && Date.parse(n.start) <= now && (now <= Date.parse(n.end) || n.id === recorded))
    .sort((a, b) => b.start.localeCompare(a.start))[0]
}

export function noticeFacts(c: CaseState, deps: CoreDeps, at: FactAssertion['at'], sourceEventId: FactAssertion['sourceEventId']): FactAssertion[] {
  const notice = heatingNotice(c, deps)
  if (!notice) return []
  const facts: FactAssertion[] = []
  if (c.facts[KEY]?.value !== notice.id) facts.push({ key: KEY, value: notice.id, provenance: 'system', at, sourceEventId })
  const report = c.transcript.findLast(isGuestTurn)
  if (!c.facts[OVERRUN]?.value && report && Date.parse(report.at) > Date.parse(notice.end) &&
    /\b(?:still cold|still no (?:hot water|heating)|new notice|no hot water|no heating|weiterhin kalt|neue[rns]? aushang|immer noch kalt|kein warmwasser)\b/i.test(report.text)) {
    facts.push({ key: OVERRUN, value: true, provenance: 'system', at, sourceEventId })
  }
  return facts
}

export function noticeReply(c: CaseState, deps: CoreDeps, notice: HeatingNotice): string {
  const now = deps.clock.now()
  const zone = deps.directory.getBuilding(c.buildingId)?.timezone ?? deps.policyRules.backOffice.timezone
  const expired = now.getTime() > Date.parse(notice.end)
  const words = expired ? {
    en: 'The original estimate of {{end}} has passed. We are checking the new timing with building management and arranging help for tonight. We will update you {{by}}.',
    de: 'Die ursprünglich genannten {{end}} Uhr sind vorbei. Wir klären den neuen Zeitplan mit der Hausverwaltung und organisieren Hilfe für heute Abend. Du hörst {{by}} von uns.',
  } : {
    en: 'I’m sorry we didn’t tell you sooner. The building’s central heating is under maintenance, which also cuts off the hot water. Building management expects the work to finish around {{end}}. We will update you {{by}}.',
    de: 'Es tut mir leid, dass du erst jetzt davon erfährst. Wegen Wartungsarbeiten an der Zentralheizung fallen auch Heizung und Warmwasser aus. Die Hausverwaltung rechnet mit einem Ende gegen {{end}} Uhr. Du hörst {{by}} von uns.',
  }
  return say(words, c.language, { end: clock(new Date(notice.end), zone), by: describeDeadline(addMinutes(now, 30), now, zone, c.language) })
}

/** Tell the other affected stays as soon as the old estimate no longer holds, including tonight's arrivals. */
export function notifyOtherStaysOfOverrun(input: ReactionInput<FactsAsserted>): NewEvent[] {
  const original = input.world.cases[input.event.payload.caseId]
  if (!original) return []
  const ticket = input.deps.state.ticketsOfCase(input.world, original.id).find(t => t.status !== 'closed' && t.skill === 'building_management' && t.scope.level === 'building')
  if (!ticket) return []
  const now = input.deps.clock.now()
  return emit(input, ticket.caseIds.flatMap(id => {
    const c = input.world.cases[id]
    if (id === original.id || !c || !agentMaySpeak(c) || c.transcript.some(turn => turn.relatesTo?.ticketId === ticket.id && turn.relatesTo.factKey === OVERRUN)) return []
    const stay = input.deps.directory.getReservation(c.reservationId)
    if (!stay || stay.status === 'cancelled' || stay.status === 'checked_out' || Date.parse(stay.checkOut) < now.getTime()) return []
    const zone = input.deps.directory.getBuilding(c.buildingId)?.timezone ?? input.deps.policyRules.backOffice.timezone
    const text = say({
      en: 'The central heating and hot water in your building have been reported out beyond the original estimate. We are checking when they will return and what help is available tonight. We will update you {{by}}.',
      de: 'Heizung und Warmwasser in deinem Haus sind laut aktueller Meldung länger ausgefallen als angekündigt. Wir klären den neuen Zeitplan und welche Hilfe es für heute Abend gibt. Du hörst {{by}} von uns.',
    }, c.language, { by: describeDeadline(addMinutes(now, 30), now, zone, c.language) })
    return [guestMessage(input.deps, c, 'status', text, { ticketId: ticket.id, factKey: OVERRUN })]
  }))
}

/** An unanswered management call is evidence of the contact attempt, never of a confirmed repair date. */
export function onManagementRecording(input: ReactionInput<ExternalMessageInterpreted>, cases: CaseState[], note?: CaseNote): NewEvent[] {
  if (note?.partyRole !== 'building_management' || !note.text.startsWith('phone:')) return []
  const requesting = cases.find(c => c.status !== 'resolved' && heatingNotice(c, input.deps))
  if (!requesting) return []
  const ticket = input.deps.state.ticketsOfCase(input.world, requesting.id).find(t => t.status !== 'closed' && t.scope.level === 'building' && t.skill === 'building_management')
  if (!ticket || ticket.scope.level !== 'building') return []
  const scope = { level: 'building' as const, buildingId: ticket.scope.buildingId }
  const bundleKey = input.deps.knowledge.bundleKey({ kind: 'exception', topic: 'building_management_unavailable:' + ticket.id, scope })
  if (input.deps.knowledge.findOpenQuestion(input.world, bundleKey)) return []
  const referral = /heating company|heizungsfirma|heizungsbetrieb/i.test(note.text)
  const lead = input.deps.state.ticketsOfCase(input.world, requesting.id).find(t => t.status !== 'closed' && t.scope.level === 'building' && t.skill === 'on_call_lead')
  const question: QuestionAsked = {
    type: 'question.asked', questionId: input.deps.ids.next('question'), caseIds: ticket.caseIds, ...(lead ? { ticketId: lead.id } : {}),
    kind: 'exception', team: 'local_ops', urgency: 'now', subject: { kind: 'free' }, scopeHint: scope, bundleKey,
    text: referral ? 'Welche Überbrückung genehmigt die diensthabende Leitung für heute Abend und soll sie die Heizungsfirma aus der Ansage hinzuziehen?' :
      'Welche Überbrückung genehmigt die diensthabende Leitung, solange die Hausverwaltung nicht erreichbar ist?',
    why: 'Der Anruf bei der Hausverwaltung erreichte nur eine Ansage. Es gibt keinen bestätigten Reparaturtermin.',
  }
  const guests = ticket.caseIds.flatMap(id => {
    const c = input.world.cases[id]
    if (!c || !agentMaySpeak(c)) return []
    const zone = input.deps.directory.getBuilding(c.buildingId)?.timezone ?? input.deps.policyRules.backOffice.timezone
    const now = input.deps.clock.now()
    const text = say({
      en: 'We reached only a recording at building management. We have no confirmed time for the heating or hot water to return. Our team is deciding what help we can provide tonight. We will update you {{by}}.',
      de: 'Wir haben bei der Hausverwaltung nur eine Ansage erreicht. Wann Heizung und Warmwasser wieder funktionieren, ist noch offen. Unser Team entscheidet, welche Hilfe es heute Abend gibt. Du hörst {{by}} von uns.',
    }, c.language, { by: describeDeadline(addMinutes(now, 30), now, zone, c.language) })
    return [guestMessage(input.deps, c, 'status', text, { ticketId: ticket.id })]
  })
  return emit(input, [question, ...guests])
}
