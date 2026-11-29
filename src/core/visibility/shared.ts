import type {
  CaseId,
  CaseState,
  Directory,
  FactSet,
  KnowledgeScope,
  LanguageTag,
  Money,
  Playbook,
  PlaybookSet,
  PolicyRules,
  QuestionState,
  Scope,
  StaffId,
  TicketState,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { text } from './labels'

/** Small helpers shared by the views. */

export function lookup<V>(record: Readonly<Record<string, V>>, key: string): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export function requireCase(world: WorldState, caseId: CaseId): CaseState {
  const found = lookup(world.cases, caseId)
  if (found === undefined) throw new Error(`case not found: ${caseId}`)
  return found
}

export function caseGuestName(c: CaseState, directory: Directory): string {
  const id = c.guestId === undefined ? directory.getReservation(c.reservationId)?.guestId : c.guestId
  return id ? directory.getGuest(id)?.displayName ?? '' : ''
}

export function playbookOf(c: CaseState, playbooks: PlaybookSet): Playbook | undefined {
  return c.playbookId === null ? undefined : lookup(playbooks.byId, c.playbookId)
}

export function ticketsOf(world: WorldState, c: CaseState): TicketState[] {
  return c.ticketIds.map((id) => lookup(world.tickets, id)).filter((t): t is TicketState => t !== undefined)
}

/** Tickets that still stand for work of their own: merged-away tickets live on in their survivor. */
export function visibleTickets(world: WorldState, c: CaseState): TicketState[] {
  return ticketsOf(world, c).filter((t) => t.mergedInto === undefined)
}

export function questionsOf(world: WorldState, c: CaseState): QuestionState[] {
  return c.questionIds.map((id) => lookup(world.questions, id)).filter((q): q is QuestionState => q !== undefined)
}

export function openQuestionsOf(world: WorldState, c: CaseState): QuestionState[] {
  return questionsOf(world, c).filter((q) => q.status === 'open')
}

export function isActiveTicket(t: TicketState): boolean {
  return t.status !== 'closed' && t.mergedInto === undefined
}

/** A colleague has taken the case over (case.taken_over); until then the back office still sees the take-over action. */
export function takenOverByStaff(c: CaseState): boolean {
  return c.owner.kind === 'staff'
}

/**
 * For the guest: the assistant has stepped back, the case is with the team. That holds while the handover waits
 * for a person (status handed_over, owner still the agent) and once a colleague took it over.
 */
export function handedToTeam(c: CaseState): boolean {
  return c.status === 'handed_over' || takenOverByStaff(c)
}

/** GuestCaseView.teamState: 'waiting' until someone took the case over, then 'with_person'. */
export function teamStateOf(c: CaseState): 'waiting' | 'with_person' | undefined {
  if (!handedToTeam(c)) return undefined
  return takenOverByStaff(c) ? 'with_person' : 'waiting'
}

export function timeZoneOf(buildingId: CaseState['buildingId'], deps: Pick<ViewDeps, 'directory' | 'policyRules'>): string {
  return deps.directory.getBuilding(buildingId)?.timezone ?? deps.policyRules.backOffice.timezone
}

export function unitLabelOf(directory: Directory, unitId: CaseState['unitId']): string {
  return directory.getUnit(unitId)?.label ?? unitId
}

export function buildingNameOf(directory: Directory, buildingId: CaseState['buildingId']): string {
  return directory.getBuilding(buildingId)?.name ?? buildingId
}

export function scopeLabel(scope: Scope, directory: Directory, language: LanguageTag): string {
  if (scope.level === 'building') return buildingNameOf(directory, scope.buildingId)
  const unit = unitLabelOf(directory, scope.unitId)
  return scope.level === 'unit' ? unit : text('scope.reservation', language, { unit })
}

export function knowledgeScopeLabel(scope: KnowledgeScope, directory: Directory, language: LanguageTag): string {
  if (scope.level === 'global') return text('scope.global', language)
  if (scope.level === 'building') return buildingNameOf(directory, scope.buildingId)
  return unitLabelOf(directory, scope.unitId)
}

/** Staff names come from the parties of the reference data (people.json); the id is the fallback. */
export function staffName(directory: Directory, staffId: StaffId): string {
  return directory.listParties({ role: 'staff' }).find((p) => p.id === staffId)?.name ?? staffId
}

export function contractorName(directory: Directory, contractorId: TicketState['contractorId']): string | undefined {
  return contractorId === undefined ? undefined : directory.getContractor(contractorId)?.name
}

export function factIsKnown(facts: FactSet, key: string): boolean {
  const assertion = lookup(facts, key)
  if (assertion === undefined) return false
  const value = assertion.value
  return value !== null && !(typeof value === 'string' && value.trim() === '')
}

export function moneyText(amount: Money, language: LanguageTag): string {
  const locale = language.startsWith('de') ? 'de-DE' : 'en-GB'
  return new Intl.NumberFormat(locale, { style: 'currency', currency: amount.currency }).format(amount.amountMinor / 100)
}

export function oneLine(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

export function latestIso<T extends string>(values: readonly (T | undefined)[]): T | undefined {
  let best: T | undefined
  for (const value of values) {
    if (value !== undefined && (best === undefined || Date.parse(value) > Date.parse(best))) best = value
  }
  return best
}

export function longWaitMinutes(rules: PolicyRules): number {
  return rules.signals.longWaitMinutes
}

export function humanize(id: string): string {
  return id.replace(/[_.]+/g, ' ').trim()
}
