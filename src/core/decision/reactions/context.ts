import { isoTime } from '@core/contracts'
import type {
  Actor,
  AgentMessageKind,
  AgentMessageSent,
  CaseId,
  CaseState,
  CoreDeps,
  EventEnvelope,
  EventPayload,
  FactAssertion,
  FactsAsserted,
  IsoTime,
  NewEvent,
  Playbook,
  PolicySubject,
  PolicyVerdict,
  VerificationPurpose,
  VerificationRequested,
  WorldState,
} from '@core/contracts'
import { say } from './messages'

/** What every reaction gets: the world after the event, the event and the dependencies. */
export interface ReactionInput<P extends EventPayload = EventPayload> {
  world: WorldState
  event: EventEnvelope<P>
  deps: CoreDeps
}

export const DECISION_ACTOR: Actor = { kind: 'agent', component: 'decision' }
export const LIVE_ACTOR: Actor = { kind: 'agent', component: 'live' }

export function emit(input: ReactionInput, payloads: EventPayload[]): NewEvent[] {
  return payloads.map((payload) => ({ actor: DECISION_ACTOR, causedBy: input.event.id, payload }))
}

export function nowOf(deps: CoreDeps): Date {
  return deps.clock.now()
}

export function nowIso(deps: CoreDeps): IsoTime {
  return isoTime(deps.clock.now())
}

export function caseOf(world: WorldState, caseId: CaseId): CaseState | undefined {
  return Object.hasOwn(world.cases, caseId) ? world.cases[caseId] : undefined
}

export function playbookOf(c: CaseState, deps: CoreDeps): Playbook | undefined {
  const id = c.playbookId
  if (id === null || !Object.hasOwn(deps.playbooks.byId, id)) return undefined
  return deps.playbooks.byId[id]
}

/** The time zone the guest lives in during the stay: the building's, else the back office's. */
export function timeZoneOf(c: CaseState, deps: CoreDeps): string {
  return deps.directory.getBuilding(c.buildingId)?.timezone ?? deps.policyRules.backOffice.timezone
}

/** The agent speaks to the guest only while the case is its own: not once a person has it, not after the end. */
export function agentMaySpeak(c: CaseState): boolean {
  return c.status !== 'resolved' && c.status !== 'handed_over' && c.owner.kind === 'agent'
}

export function guestMessage(deps: CoreDeps, c: CaseState, kind: AgentMessageKind, text: string, relatesTo?: AgentMessageSent['relatesTo']): AgentMessageSent {
  return {
    type: 'agent.message_sent',
    caseId: c.id,
    messageId: deps.ids.next('message'),
    kind,
    text,
    ...(relatesTo === undefined ? {} : { relatesTo }),
  }
}

/** Whether the transcript already carries this exact agent message about the same ticket: one message per situation. */
export function alreadySaid(c: CaseState, text: string, ticketId?: string): boolean {
  return c.transcript.some((entry) => entry.from === 'agent' && entry.text === text && (ticketId === undefined || entry.relatesTo?.ticketId === ticketId))
}

export function evaluatePolicy(input: ReactionInput, c: CaseState, subject: PolicySubject): PolicyVerdict | undefined {
  const reservation = input.deps.directory.getReservation(c.reservationId)
  if (reservation === undefined) return undefined
  return input.deps.policy.evaluate({
    subject,
    case: c,
    reservation,
    world: input.world,
    rules: input.deps.policyRules,
    now: nowIso(input.deps),
  })
}

export function verificationPending(c: CaseState, purpose: VerificationPurpose): boolean {
  return c.verifications.some((v) => v.purpose === purpose && v.status === 'requested')
}

/** verification.requested plus the line that tells the guest where the code went. Nothing if one is already pending. */
export function requestVerification(input: ReactionInput, c: CaseState, purpose: VerificationPurpose): EventPayload[] {
  if (verificationPending(c, purpose)) return []
  const request: VerificationRequested = {
    type: 'verification.requested',
    caseId: c.id,
    purpose,
    channel: 'sms',
    effectId: input.deps.ids.next('effect'),
  }
  return [request, guestMessage(input.deps, c, 'info', say('verificationSent', c.language))]
}

export function factsAsserted(caseId: CaseId, source: FactsAsserted['source'], assertions: FactAssertion[]): FactsAsserted {
  return { type: 'facts.asserted', caseId, assertions, source }
}
