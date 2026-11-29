import { isGuestTurn } from '../guest-turns'
import type {
  Actor,
  CaseId,
  CaseState,
  CoreDeps,
  EventPayload,
  IsoTime,
  KnowledgeScope,
  NewEvent,
  Playbook,
  Reservation,
  TicketPriority,
  TicketState,
  WorldState,
} from '@core/contracts'
import { isoTime } from '@core/contracts'

/** Everything one turn needs to know about a case, looked up once. */
export interface CaseView {
  world: WorldState
  deps: CoreDeps
  case: CaseState
  playbook: Playbook | null
  reservation: Reservation | undefined
  now: IsoTime
}

export const DECISION_ACTOR: Actor = { kind: 'agent', component: 'decision' }

export function emit(payload: EventPayload): NewEvent {
  return { actor: DECISION_ACTOR, payload }
}

export function findCase(world: WorldState, caseId: CaseId): CaseState | undefined {
  return Object.hasOwn(world.cases, caseId) ? world.cases[caseId] : undefined
}

export function viewOf(world: WorldState, caseId: CaseId, deps: CoreDeps): CaseView | undefined {
  const found = findCase(world, caseId)
  if (found === undefined) return undefined
  const id = found.playbookId
  const playbook = id !== null && Object.hasOwn(deps.playbooks.byId, id) ? (deps.playbooks.byId[id] ?? null) : null
  return {
    world,
    deps,
    case: found,
    playbook,
    reservation: deps.directory.getReservation(found.reservationId),
    now: isoTime(deps.clock.now()),
  }
}

/** The agent may act only on an open case that no person has taken. */
export function isAgentsTurn(c: CaseState): boolean {
  return c.status === 'open' && c.owner.kind === 'agent'
}

export function unitScope(c: CaseState): KnowledgeScope {
  return { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }
}

export function guestMessageCount(c: CaseState): number {
  return c.transcript.filter(isGuestTurn).length
}

/** Whether the agent itself has written to the guest since the system took the case over. */
export function agentHasWritten(c: CaseState): boolean {
  return c.transcript.some(entry => entry.from === 'agent' && entry.historical !== true)
}

/**
 * Facts that show the guest is running into the problem at this moment (S02: standing at the apartment door
 * whose keypad cannot reach the lock). Such a guest is not "unaware": they are told at once what to do.
 */
const GUEST_FACES_IT: readonly string[] = ['access.guest_at_door']

export function guestFacesIt(c: CaseState): boolean {
  return GUEST_FACES_IT.some(key => Object.hasOwn(c.facts, key) && c.facts[key]?.value === true)
}

/**
 * A proactive case the guest knows nothing about yet: nothing may be said that alarms them. Once we have
 * written to the guest (a message or a plan card), they know, and from then on they are told until when.
 */
export function guestUnaware(c: CaseState): boolean {
  if (c.source !== 'proactive' || guestMessageCount(c) > 0 || c.plan !== undefined) return false
  if (guestFacesIt(c)) return false
  return !c.transcript.some(entry => (entry.from === 'agent' || entry.from === 'staff') && entry.historical !== true)
}

export function ticketsOf(view: CaseView): TicketState[] {
  return view.deps.state.ticketsOfCase(view.world, view.case.id)
}

const PRIORITY_RANK: Record<TicketPriority, number> = { emergency: 3, high: 2, normal: 1, low: 0 }

export function higherPriority(a: TicketPriority, b: TicketPriority): TicketPriority {
  return PRIORITY_RANK[a] >= PRIORITY_RANK[b] ? a : b
}

export function isUrgentPriority(priority: TicketPriority): boolean {
  return PRIORITY_RANK[priority] >= PRIORITY_RANK.high
}
