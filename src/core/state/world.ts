import type { CaseId, CaseState, EventId, EventType, IsoTime, PayloadOf, QuestionId, QuestionState, TicketId, TicketState, WorldState } from '@core/contracts'
import { lookup, put } from './util'

/**
 * One fold step for one event type. Handlers never mutate the world they receive and never set
 * WorldState.seq or CaseState.lastSeq: both are set in one place, in apply.ts.
 */
export type Handler<T extends EventType> = (world: WorldState, payload: PayloadOf<T>, at: IsoTime, eventId: EventId) => WorldState

export type Handlers = { [T in EventType]: Handler<T> }

export function emptyWorld(): WorldState {
  return { seq: 0, cases: {}, tickets: {}, questions: {}, knowledge: {}, ruleProposals: {}, effects: {}, approvedRules: [], issues: {}, devices: {} }
}

/** Changes one case. An unknown case, or a change that returns the case itself, leaves the world as it is. */
export function changeCase(world: WorldState, caseId: CaseId, change: (current: CaseState) => CaseState): WorldState {
  const current = lookup(world.cases, caseId)
  if (current === undefined) return world
  const next = change(current)
  return next === current ? world : { ...world, cases: put(world.cases, caseId, next) }
}

export function changeCases(world: WorldState, caseIds: readonly CaseId[], change: (current: CaseState) => CaseState): WorldState {
  return caseIds.reduce((next, caseId) => changeCase(next, caseId, change), world)
}

export function putTicket(world: WorldState, ticket: TicketState): WorldState {
  return { ...world, tickets: put(world.tickets, ticket.id, ticket) }
}

export function putQuestion(world: WorldState, question: QuestionState): WorldState {
  return { ...world, questions: put(world.questions, question.id, question) }
}

export function knownCases(world: WorldState, caseIds: readonly CaseId[]): CaseId[] {
  return [...new Set(caseIds)].filter((caseId) => lookup(world.cases, caseId) !== undefined)
}

export function hasTicket(world: WorldState, ticketId: TicketId): boolean {
  return lookup(world.tickets, ticketId) !== undefined
}

export function hasQuestion(world: WorldState, questionId: QuestionId): boolean {
  return lookup(world.questions, questionId) !== undefined
}
