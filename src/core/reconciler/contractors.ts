import type { Contractor, ContractorChoice, ContractorId, CoreDeps, TicketState, TimeWindow, WorldState } from '@core/contracts'
import { buildingOf, isFieldWork } from './keys'
import { liveCleaningJob } from '../live-cleanliness'
import { DAY_HOURS, firstWorkingWindow, HOUR_MS, toMs } from './time'

/**
 * Who takes a ticket: the team's contractors that serve the building and have the skill, without those
 * who declined; in-house before external, a partner company before a single person. Available means the
 * contractor's weekly hours (in the building's time zone) contain time between now and the ticket's due
 * time.
 *
 * When nobody is available in time, the choice says so (reason none_in_time) together with the earliest
 * working window anyone has; if one of them offers an after-hours service (contractor.afterHours), that
 * contractor is returned as well, so that the caller can weigh the surcharge against the wait.
 */

const KIND_RANK: Record<NonNullable<Contractor['kind']>, number> = {
  cleaning_partner: 0,
  technician: 0,
  staff: 1,
  cleaner: 2,
  building_management: 3,
}

/** How far ahead the earliest window is searched. */
const LOOKAHEAD_MS = 14 * DAY_HOURS * HOUR_MS
/** Due time assumed for a ticket that has none. */
const DEFAULT_HORIZON_MS = DAY_HOURS * HOUR_MS

export function compareContractors(a: Contractor, b: Contractor): number {
  if (a.external !== b.external) return a.external ? 1 : -1
  const rank = (c: Contractor): number => (c.kind === undefined ? 1 : KIND_RANK[c.kind])
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Contractors who could do the work at all, before declines and hours. */
export function contractorPool(ticket: TicketState, deps: Pick<CoreDeps, 'directory'>): Contractor[] {
  const buildingId = buildingOf(ticket.scope)
  const withSkill = deps.directory.listContractors({ team: ticket.team, buildingId, ...(ticket.skill === undefined ? {} : { skill: ticket.skill }) })
  if (withSkill.length > 0) return withSkill
  // Cleaning partners do every in-flat task of the cleaning team (key checks, restocking), whatever the skill is called.
  if (ticket.team === 'cleaning') return deps.directory.listContractors({ team: 'cleaning', buildingId })
  // Property Management's own people on site (Field Ops, the colleague on call) take its field work, whatever the
  // skill is called: a lock battery, a heater to bring, an emergency at the door. Desk work stays in the office.
  if (ticket.team === 'local_ops' && isFieldWork(ticket)) return deps.directory.listContractors({ team: 'local_ops', buildingId }).filter((c) => c.kind === 'staff')
  return withSkill
}

export function timeZoneOf(ticket: TicketState, deps: Pick<CoreDeps, 'directory' | 'policyRules'>): string {
  return deps.directory.getBuilding(buildingOf(ticket.scope))?.timezone ?? deps.policyRules.backOffice.timezone
}

export function pickContractor(_world: WorldState, ticket: TicketState, deps: CoreDeps): ContractorChoice {
  const pool = contractorPool(ticket, deps)
  if (pool.length === 0) return { reason: 'none_for_team' }
  const candidates = pool.filter((c) => !ticket.declinedBy.includes(c.id)).sort(compareContractors)
  if (candidates.length === 0) return { reason: 'all_declined' }

  const timeZone = timeZoneOf(ticket, deps)
  const now = deps.clock.now().getTime()

  for (const contractor of candidates) {
    const window = windowInTime(contractor, ticket, deps)
    if (window !== undefined) return { contractor, reason: 'available', earliest: window }
  }

  const earliest = earliestWindow(candidates, timeZone, now)
  const afterHours = candidates.find((c) => c.afterHours?.available === true)
  return {
    ...(afterHours === undefined ? {} : { contractor: afterHours }),
    reason: 'none_in_time',
    ...(earliest === undefined ? {} : { earliest }),
  }
}

/** The contractor's first working window between now and the ticket's due time: available in time. */
export function windowInTime(contractor: Contractor, ticket: TicketState, deps: CoreDeps): TimeWindow | undefined {
  const now = deps.clock.now().getTime()
  const guest = liveCleaningJob(ticket) && ticket.brief.access.window
  if (guest) {
    // A previously booked slot must also work for the crew taking over the visit.
    const booked = ticket.window
    const from = booked ? toMs(booked.from) : toMs(guest.from)
    const to = booked ? toMs(booked.to) : toMs(guest.to)
    if (!(from >= toMs(guest.from) && from < toMs(guest.to) && to <= toMs(guest.to) && to >= Math.max(now, from))) return undefined
    const start = Math.max(now, from)
    const slot = firstWorkingWindow(contractor.workingHours, timeZoneOf(ticket, deps), start, to)
    if (!slot || toMs(slot.from) >= toMs(guest.to)) return undefined
    if (booked) return toMs(slot.from) === start && toMs(slot.to) >= to ? booked : undefined
    return { from: slot.from, to: toMs(slot.to) < toMs(guest.to) ? slot.to : guest.to }
  }
  const due = ticket.dueBy === undefined ? now + DEFAULT_HORIZON_MS : Math.max(now, toMs(ticket.dueBy))
  return firstWorkingWindow(contractor.workingHours, timeZoneOf(ticket, deps), now, due)
}

/**
 * The contractor an approval question named (see pinnedContractorId), if the ticket can still go to him:
 * in the ticket's pool and neither declined nor unreachable.
 */
export function namedContractor(ticket: TicketState, contractorId: ContractorId | undefined, deps: CoreDeps): Contractor | undefined {
  if (contractorId === undefined || ticket.declinedBy.includes(contractorId)) return undefined
  return contractorPool(ticket, deps).find((c) => c.id === contractorId)
}

/** Who could come first at the normal rate, and when: the contractor behind the "earliest slot" proposal. */
export function earliestContractor(ticket: TicketState, deps: CoreDeps): { contractor: Contractor; window: TimeWindow } | undefined {
  const timeZone = timeZoneOf(ticket, deps)
  const now = deps.clock.now().getTime()
  let best: { contractor: Contractor; window: TimeWindow } | undefined
  for (const contractor of contractorPool(ticket, deps).filter((c) => !ticket.declinedBy.includes(c.id)).sort(compareContractors)) {
    const window = firstWorkingWindow(contractor.workingHours, timeZone, now, now + LOOKAHEAD_MS)
    if (window !== undefined && (best === undefined || window.from < best.window.from)) best = { contractor, window }
  }
  return best
}

/** The earliest working window of any candidate within the next two weeks. */
export function earliestWindow(candidates: readonly Contractor[], timeZone: string, now: number): TimeWindow | undefined {
  let best: TimeWindow | undefined
  for (const contractor of candidates) {
    const window = firstWorkingWindow(contractor.workingHours, timeZone, now, now + LOOKAHEAD_MS)
    if (window !== undefined && (best === undefined || window.from < best.from)) best = window
  }
  return best
}

/** The earliest working window of one contractor (the "next working slot at the normal rate"). */
export function nextWorkingSlot(contractor: Contractor, timeZone: string, now: number): TimeWindow | undefined {
  return earliestWindow([contractor], timeZone, now)
}
