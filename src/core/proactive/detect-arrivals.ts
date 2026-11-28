import type { BuildingId, CaseCategory, IssueDetected, IssueState, ProactiveIssueKind, Reservation, ReservationId, Team, TicketState, UnitId } from '@core/contracts'
import { activeReservationsOfUnit, arrivesWithin } from './context'
import type { ScanContext } from './context'
import { PROACTIVE_THRESHOLDS as T } from './thresholds'
import { asCategory } from './vocabulary'

/** A problem at unit or building level that a guest walks into. */
interface OpenProblem {
  ref: string
  category: CaseCategory
  target: { level: 'unit'; unitId: UnitId; buildingId: BuildingId } | { level: 'building'; buildingId: BuildingId }
  /** Reservations the problem already concerns: they are not "another" reservation. */
  concerns: ReservationId[]
}

/** Back-office work that does not touch the guest's stay (listings, payments, refunds). */
const ADMIN_TEAMS: readonly Team[] = ['central_ops', 'finance', 'guest_experience']

/**
 * Issues that only count as an open problem here when nobody else covers the arrival already. The detectors of
 * this module look at arrivals themselves (a low battery, a broken machine), so only issues raised elsewhere
 * (kind other, e.g. a building notice) are taken over.
 */
const ISSUE_SOURCES: readonly ProactiveIssueKind[] = ['other']

function fromTicket(ctx: ScanContext, ticket: TicketState): OpenProblem | undefined {
  if (ticket.status === 'closed' || ticket.mergedInto !== undefined || ADMIN_TEAMS.includes(ticket.team)) return undefined
  const scope = ticket.scope
  if (scope.level === 'reservation') return undefined
  // The guests of the ticket's cases, and every guest an issue of those cases names already (S06: the cleaning
  // conflict of the Hoffmanns names the arriving Bergers; the ticket that moves the cleaning is no news to them).
  const concerns = ticket.caseIds.flatMap((caseId) => {
    const caseState = Object.hasOwn(ctx.world.cases, caseId) ? ctx.world.cases[caseId] : undefined
    if (caseState === undefined) return []
    const named = caseState.issueKeys.flatMap((issueKey) => (Object.hasOwn(ctx.world.issues, issueKey) ? (ctx.world.issues[issueKey]?.reservationIds ?? []) : []))
    return [caseState.reservationId, ...named]
  })
  return { ref: `ticket:${ticket.id}`, category: asCategory(ticket.category) ?? 'other', target: scope, concerns }
}

function fromIssue(ctx: ScanContext, issue: Pick<IssueState, 'issueKey' | 'kind' | 'category' | 'unitId' | 'buildingId' | 'reservationIds'>): OpenProblem | undefined {
  if (!ISSUE_SOURCES.includes(issue.kind)) return undefined
  const unit = issue.unitId === undefined ? undefined : ctx.directory.getUnit(issue.unitId)
  const target =
    unit !== undefined
      ? { level: 'unit' as const, unitId: unit.id, buildingId: unit.buildingId }
      : issue.buildingId !== undefined
        ? { level: 'building' as const, buildingId: issue.buildingId }
        : undefined
  return target === undefined ? undefined : { ref: `issue:${issue.issueKey}`, category: issue.category, target, concerns: issue.reservationIds }
}

function openProblems(ctx: ScanContext, fresh: IssueDetected[]): OpenProblem[] {
  const tickets = Object.values(ctx.world.tickets).flatMap((ticket) => fromTicket(ctx, ticket) ?? [])
  const known = Object.values(ctx.world.issues).filter((issue) => issue.status === 'open')
  const issues = [...known, ...fresh].flatMap((issue) => fromIssue(ctx, issue) ?? [])
  return [...tickets, ...issues]
}

function arrivalsInto(ctx: ScanContext, problem: OpenProblem): Reservation[] {
  const target = problem.target
  const units =
    target.level === 'unit'
      ? [ctx.directory.getUnit(target.unitId)].flatMap((unit) => unit ?? [])
      : ctx.directory.listUnitsInBuilding(target.buildingId)
  return units
    .flatMap((unit) => activeReservationsOfUnit(ctx, unit))
    .filter((reservation) => arrivesWithin(reservation, ctx.nowMs, T.arrivalIntoProblemHours) && !problem.concerns.includes(reservation.id))
}

function targetId(problem: OpenProblem): string {
  return problem.target.level === 'unit' ? problem.target.unitId : problem.target.buildingId
}

/**
 * arrival_into_open_problem: an open building- or unit-scope ticket (or an open issue raised elsewhere) while
 * another reservation arrives in that unit or building within 24 hours (S04 and S02: the front building's
 * central heating is out while Daniel arrives in Studio 11 tonight). One issue per arrival, category and
 * target, with every ticket that shows it as evidence.
 */
export function detectArrivalsIntoOpenProblems(ctx: ScanContext, fresh: IssueDetected[]): IssueDetected[] {
  const byKey = new Map<string, IssueDetected>()
  for (const problem of openProblems(ctx, fresh)) {
    for (const reservation of arrivalsInto(ctx, problem)) {
      const issueKey = `arrival_into_open_problem:${reservation.id}:${problem.category}:${targetId(problem)}`
      const existing = byKey.get(issueKey)
      if (existing !== undefined) {
        byKey.set(issueKey, { ...existing, evidence: [...new Set([...existing.evidence, problem.ref])] })
        continue
      }
      const unit = ctx.directory.getUnit(reservation.unitId)
      byKey.set(issueKey, {
        type: 'issue.detected',
        issueKey,
        kind: 'arrival_into_open_problem',
        category: problem.category,
        unitId: reservation.unitId,
        buildingId: unit?.buildingId ?? problem.target.buildingId,
        reservationIds: [reservation.id],
        priority: 'high',
        summary: `A guest arrives in ${unit?.label ?? reservation.unitId} while a ${problem.category.replace(/_/g, ' ')} problem of the ${problem.target.level} is still open.`,
        evidence: [`reservation:${reservation.id}`, problem.ref, `${problem.target.level}:${targetId(problem)}`],
        actBy: reservation.checkIn,
      })
    }
  }
  return [...byKey.values()]
}
