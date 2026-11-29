import { guestEmergencyGuidance, type EmergencyGuidance } from '../../guest-emergency'
import { guestUnaware } from '../case-view'
import type {
  CaseHandedOver,
  CaseReopened,
  CaseState,
  CoreDeps,
  FactsAsserted,
  EventPayload,
  HandoverReason,
  HumanOfferAnswered,
  HumanRequested,
  MediaAnalyzed,
  NewEvent,
  SignalKind,
  SignalRaised,
  WorldState,
} from '@core/contracts'
import { caseOf, emit, guestMessage, nowOf, playbookOf, timeZoneOf, type ReactionInput } from './context'
import { hasValue } from './facts'
import { say, type MessageKey } from './messages'
import { describeDeadline, HANDOVER_REPLY_MINUTES, replyBy, type OutOfHours } from './time'

/**
 * Handing a case to a person: once, with a summary that spares the colleague reading the conversation, and
 * with a holding message that tells the guest until when they hear from someone.
 */

const SIGNAL_REASON: Record<SignalKind, HandoverReason> = {
  repeat_contact: 'repeat_contact',
  reopened_after_done: 'repeat_contact',
  negative_tone: 'guest_distress',
  // No handover reason names a missed window or a long wait; a rule of the system hands these over.
  window_missed: 'playbook_rule',
  long_wait: 'playbook_rule',
}

const HOLDING: Partial<Record<HandoverReason, { key: MessageKey; outOfHours: OutOfHours }>> = {
  guest_requested: { key: 'handoverRequested', outOfHours: 'night_phone' },
  guest_distress: { key: 'handoverDistress', outOfHours: 'night_phone' },
  repeat_contact: { key: 'handoverRepeat', outOfHours: 'night_phone' },
  playbook_rule: { key: 'handoverRepeat', outOfHours: 'night_phone' },
  media_suspicious: { key: 'handoverReview', outOfHours: 'next_shift' },
}

const REASON_LABEL: Record<HandoverReason, string> = {
  safety: 'safety',
  always_human: 'a person always handles this kind of case',
  low_confidence: 'the assistant is not sure enough',
  self_help_exhausted: 'self-help is exhausted',
  guest_requested: 'the guest asked for a person',
  guest_distress: 'the guest is distressed',
  no_playbook: 'no playbook fits',
  policy_block: 'the policy stopped the next step',
  media_suspicious: 'the guest media looks suspicious (review neutrally, do not accuse the guest)',
  repeat_contact: 'the guest had to get in touch repeatedly',
  playbook_rule: 'a rule hands the case to a person',
  model_failure: 'the model failed',
}

/** A case is handed over at most once: not while a person has it, not after it was resolved. */
function mayHandOver(c: CaseState): boolean {
  return c.status !== 'handed_over' && c.status !== 'resolved' && c.owner.kind === 'agent'
}

const MAX_FACTS = 10
const MAX_TICKETS = 4

function factLine(c: CaseState): string | undefined {
  const facts = Object.values(c.facts)
    .filter(hasValue)
    .slice(0, MAX_FACTS)
    .map((a) => `${a.key}=${JSON.stringify(a.value)} (${a.provenance})`)
  return facts.length === 0 ? undefined : `Facts: ${facts.join(', ')}`
}

function triedLine(c: CaseState): string | undefined {
  if (c.selfHelp.length === 0) return undefined
  const outcome = (worked: boolean | null | undefined): string => (worked === true ? 'worked' : worked === false ? 'did not work' : 'no clear result')
  return `Tried: ${c.selfHelp.map((a) => `${a.stepId} (${outcome(a.worked)})`).join(', ')}`
}

function ticketLines(world: WorldState, c: CaseState, deps: CoreDeps): string[] {
  return deps.state
    .ticketsOfCase(world, c.id)
    .filter((t) => t.status !== 'closed')
    .slice(0, MAX_TICKETS)
    .map((t) => `Ticket "${t.title}" (${t.team}, ${t.priority}): ${t.status}${t.window === undefined ? '' : `, window ${t.window.from} to ${t.window.to}`}`)
}

/** Internal, English, for the colleague who takes over. Never shown to the guest. */
export function internalSummary(world: WorldState, c: CaseState, deps: CoreDeps, reason: HandoverReason, detail?: string): string[] {
  const playbook = playbookOf(c, deps)
  const topic = playbook?.title.en ?? c.category ?? 'not classified yet'
  const openQuestions = deps.state.openQuestionsOfCase(world, c.id).length
  const lines = [
    `Handed over: ${REASON_LABEL[reason]}${detail === undefined ? '' : ` (${detail})`}.`,
    `Topic: ${topic}. Status before the handover: ${c.status}. Guest contacts: ${c.guestContactCount}. Tone: ${c.tone}.`,
    ...c.guestSummary.slice(0, 4).map((line) => `Guest's situation: ${line}`),
    factLine(c),
    triedLine(c),
    ...ticketLines(world, c, deps),
    openQuestions > 0 ? `Open back-office questions: ${openQuestions}.` : undefined,
    'Guest Communication stays responsible for the guest. Do not promise dates or money a team has not confirmed.',
  ]
  return lines.filter((line): line is string => line !== undefined)
}

export function emergencyHandover(world: WorldState, c: CaseState, deps: CoreDeps, kind: EmergencyGuidance, language = c.language): EventPayload[] {
  const country = deps.directory.getBuilding(c.buildingId)?.address.country
  const guidance = guestEmergencyGuidance(kind, language, country)
  const actions: EventPayload[] = []
  if (kind !== 'fire_or_gas' || !guestUnaware(c)) actions.push(guestMessage(deps, c, 'safety', guidance))
  if (c.status === 'resolved') actions.push({ type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' })
  const detail = kind === 'fire_or_gas' ? 'possible gas or fire hazard identified during assessment' : `possible ${kind} emergency reported by the guest`
  const summary = internalSummary(world, c, deps, 'safety', detail)
  actions.push({ type: 'case.handed_over', caseId: c.id, reason: 'safety', summary })
  return actions
}

export function handOver(input: ReactionInput, c: CaseState, reason: HandoverReason, detail?: string): NewEvent[] {
  if (!mayHandOver(c)) return []
  if (c.playbookId === 'gas_or_fire') return emit(input, emergencyHandover(input.world, c, input.deps, 'fire_or_gas'))
  const handedOver: CaseHandedOver = {
    type: 'case.handed_over',
    caseId: c.id,
    reason,
    summary: internalSummary(input.world, c, input.deps, reason, detail),
  }
  const holding = HOLDING[reason] ?? { key: 'handoverRequested', outOfHours: 'night_phone' }
  const now = nowOf(input.deps)
  const by = replyBy(now, input.deps.policyRules, HANDOVER_REPLY_MINUTES, holding.outOfHours)
  const text = say(holding.key, c.language, { by: describeDeadline(by, now, timeZoneOf(c, input.deps), c.language) })
  return emit(input, [handedOver, guestMessage(input.deps, c, 'holding', text)])
}

/**
 * The guest pressed "talk to a person". On a closed case that is a new contact: the case opens again (a
 * resolved case leaves that status only through case.reopened) and goes to a person.
 */
export function onHumanRequested(input: ReactionInput<HumanRequested>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  if (c === undefined) return []
  if (c.status !== 'resolved') return handOver(input, c, 'guest_requested')
  const reopened: CaseReopened = { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' }
  const asOpen: CaseState = { ...c, status: 'open', owner: { kind: 'agent' } }
  return [...emit(input, [reopened]), ...handOver(input, asOpen, 'guest_requested', 'asked again after the case was closed')]
}

export function onFactsAssertedHandover(input: ReactionInput<FactsAsserted>): NewEvent[] {
  const p = input.event.payload
  if (p.acousticTone) return []
  const c = caseOf(input.world, p.caseId)
  if (c === undefined) return []
  if (p.wantsHuman === true) return handOver(input, c, 'guest_requested')
  if (p.tone === 'distressed') return handOver(input, c, 'guest_distress')
  return []
}

export function onSignalRaised(input: ReactionInput<SignalRaised>): NewEvent[] {
  const p = input.event.payload
  if (p.level !== 2) return []
  const c = caseOf(input.world, p.caseId)
  return c === undefined ? [] : handOver(input, c, SIGNAL_REASON[p.signal], `signal ${p.signal}`)
}

export function onHumanOfferAnswered(input: ReactionInput<HumanOfferAnswered>): NewEvent[] {
  const p = input.event.payload
  if (!p.accepted) return []
  const c = caseOf(input.world, p.caseId)
  return c === undefined ? [] : handOver(input, c, 'guest_requested', 'accepted the offer of a person')
}

export function onMediaAnalyzedHandover(input: ReactionInput<MediaAnalyzed>): NewEvent[] {
  const p = input.event.payload
  if (p.verdict !== 'suspicious') return []
  const c = caseOf(input.world, p.caseId)
  return c === undefined ? [] : handOver(input, c, 'media_suspicious', `media ${p.mediaId}`)
}
