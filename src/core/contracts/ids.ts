/**
 * Branded identifiers. A plain string never type-checks as an id, so a unit id cannot be passed where a
 * reservation id is expected. Create ids only through an IdGenerator, or through asId() at system
 * boundaries (database rows, HTTP parameters that were validated).
 */
declare const brandSymbol: unique symbol
export type Brand<T, B extends string> = T & { readonly [brandSymbol]: B }

export type CaseId = Brand<string, 'CaseId'>
export type TicketId = Brand<string, 'TicketId'>
export type QuestionId = Brand<string, 'QuestionId'>
export type KnowledgeId = Brand<string, 'KnowledgeId'>
export type RuleProposalId = Brand<string, 'RuleProposalId'>
export type EventId = Brand<string, 'EventId'>
export type MessageId = Brand<string, 'MessageId'>
export type MediaId = Brand<string, 'MediaId'>
export type PlanId = Brand<string, 'PlanId'>
export type DecisionId = Brand<string, 'DecisionId'>
export type EffectId = Brand<string, 'EffectId'>

export type UnitId = Brand<string, 'UnitId'>
export type BuildingId = Brand<string, 'BuildingId'>
export type ReservationId = Brand<string, 'ReservationId'>
export type GuestId = Brand<string, 'GuestId'>
export type ContractorId = Brand<string, 'ContractorId'>
export type StaffId = Brand<string, 'StaffId'>

/** UTC timestamp, ISO-8601 with milliseconds, e.g. 2026-11-28T13:05:00.000Z. Sorts lexicographically. */
export type IsoTime = Brand<string, 'IsoTime'>

export function asId<T extends Brand<string, string>>(value: string): T {
  return value as T
}

export function isoTime(date: Date): IsoTime {
  return date.toISOString() as IsoTime
}

/** Ids the engine mints itself. Reference ids (unit, reservation, ...) come from the directory. */
export interface IdKinds {
  case: CaseId
  ticket: TicketId
  question: QuestionId
  knowledge: KnowledgeId
  rule: RuleProposalId
  event: EventId
  message: MessageId
  media: MediaId
  plan: PlanId
  decision: DecisionId
  effect: EffectId
}

export interface IdGenerator {
  next<K extends keyof IdKinds>(kind: K): IdKinds[K]
}

/** The only source of time in core code. Core code never calls Date.now() or new Date() without it. */
export interface Clock {
  now(): Date
}

/** The clock of the demo replayer: it only moves forward, except through a reset of the whole system. */
export interface SettableClock extends Clock {
  set(now: Date): void
}
