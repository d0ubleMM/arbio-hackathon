import type {
  Actor,
  BuildingId,
  CaseState,
  KnowledgeScope,
  Scope,
  ScopeLevel,
  Team,
  TicketPriority,
  TicketState,
  UnitId,
} from '@core/contracts'

/** Every event of this module is written by the reconciler. */
export const RECONCILER: Actor = { kind: 'agent', component: 'reconciler' }

/** workRuleId of a ticket that a craftsman passed on to another team ("wrong team"). */
export const REFERRAL_RULE_ID = 'contractor_referral'

/**
 * Teams whose work goes out to crews by WhatsApp. local_ops when a crew member has the skill, and its field
 * work (isFieldWork) to its own people on site.
 */
export const CREW_TEAMS: ReadonlySet<Team> = new Set<Team>(['maintenance', 'cleaning'])

/** Teams that do the work themselves in the back office: no craftsman ever reports it done. */
export const OFFICE_TEAMS: ReadonlySet<Team> = new Set<Team>(['guest_comms', 'guest_experience', 'central_ops', 'finance'])

/** HOW_WE_WORK #11: work on the building's own systems belongs to the building management. */
export const BUILDING_MANAGEMENT_SKILL = 'building_management'

const PRIORITY_RANK: Record<TicketPriority, number> = { emergency: 3, high: 2, normal: 1, low: 0 }

export function priorityRank(priority: TicketPriority): number {
  return PRIORITY_RANK[priority]
}

/** Back-office urgency for a question about a ticket of this priority. */
export function urgencyFor(priority: TicketPriority): 'now' | 'next_shift' {
  return priority === 'emergency' || priority === 'high' ? 'now' : 'next_shift'
}

export function scopeTarget(scope: Scope): string {
  switch (scope.level) {
    case 'reservation':
      return scope.reservationId
    case 'unit':
      return scope.unitId
    case 'building':
      return scope.buildingId
  }
}

export function dedupeKey(input: { workRuleId: string; category: string; scope: Scope }): string {
  return `${input.scope.level}:${scopeTarget(input.scope)}|${input.category}|${input.workRuleId}`
}

/** A referral keeps the key of the work it continues, so that the work is not created a second time. */
export function referralKey(base: string, team: Team): string {
  return `${base}|referral:${team}`
}

export function continuesKey(ticketKey: string, key: string): boolean {
  return ticketKey === key || ticketKey.startsWith(`${key}|referral:`)
}

export function scopeFor(level: ScopeLevel, c: CaseState): Scope {
  switch (level) {
    case 'reservation':
      return { level: 'reservation', reservationId: c.reservationId, unitId: c.unitId, buildingId: c.buildingId }
    case 'unit':
      return { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }
    case 'building':
      return { level: 'building', buildingId: c.buildingId }
  }
}

export function sameScope(a: Scope, b: Scope): boolean {
  return a.level === b.level && scopeTarget(a) === scopeTarget(b)
}

export function buildingOf(scope: Scope): BuildingId {
  return scope.buildingId
}

export function unitOf(scope: Scope): UnitId | undefined {
  return scope.level === 'building' ? undefined : scope.unitId
}

export function knowledgeScopeOf(scope: Scope): KnowledgeScope {
  return scope.level === 'building'
    ? { level: 'building', buildingId: scope.buildingId }
    : { level: 'unit', unitId: scope.unitId, buildingId: scope.buildingId }
}

export function isOpenTicket(ticket: TicketState): boolean {
  return ticket.status !== 'closed'
}

/**
 * Work for which someone has to go, or has to act now: it needs the flat, or it is urgent or high ("at once",
 * "within 2 hours": HOW_WE_WORK, "How fast"). Medium and low work that needs nobody on site (owner matters,
 * chasing a repair, a quality review) is desk work and stays on the team's board. Never work on the building's
 * own systems, which belongs to the building management.
 */
export function isFieldWork(ticket: Pick<TicketState, 'skill' | 'needsAccess' | 'priority'>): boolean {
  if (ticket.skill === BUILDING_MANAGEMENT_SKILL) return false
  return ticket.needsAccess || ticket.priority === 'emergency' || ticket.priority === 'high'
}

export function isReferral(ticket: TicketState): boolean {
  return ticket.derivedFrom.workRuleId === REFERRAL_RULE_ID
}

/** Tickets in a stable order: oldest first, then by id. */
export function byAge(a: TicketState, b: TicketState): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}
