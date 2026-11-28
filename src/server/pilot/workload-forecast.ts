import { CASE_CATEGORIES, type Team, type TicketPriority } from '../../core/contracts/common'
import type { EventEnvelope } from '../../core/contracts/events'
import type { BuildingId, CaseId, TicketId } from '../../core/contracts/ids'
import type { Contractor, WeeklyHours } from '../../core/contracts/reference'
import type { TicketState, WorldState } from '../../core/contracts/state'
import { priorityRank } from '../../core/reconciler/keys'
import { MINUTE_MS, workingIntervals } from '../../core/reconciler/time'
import { pilotIssueContext } from './ticket-card'
import { repairWorkIds } from './repair-video'

export interface ForecastMember {
  id: string; label: string; team: Team; capacity?: number; workingHours?: WeeklyHours
  timezone?: string; buildingIds?: readonly string[]; external?: boolean
}
export interface ForecastAction {
  id: string; caseIds?: readonly CaseId[]; team: Team; memberId?: string; createdAt: string
  priority?: TicketPriority; category?: string; estimatedMinutes?: number
}
export interface ForecastOptions {
  world: WorldState
  eventsOfCase: (id: CaseId) => readonly EventEnvelope[]
  now: Date
  contractors?: readonly Contractor[]
  members?: readonly ForecastMember[]
  timezoneFor?: (buildingId: BuildingId) => string | undefined
  teamCapacity?: Partial<Record<Team, number>>
  memberCapacity?: Readonly<Record<string, number>>
  /** Last staffing/assignment change for each team; estimates otherwise follow ticket events. */
  planningChangedAt?: Partial<Record<Team, string>>
  ownerOverrides?: Readonly<Record<string, string>>
  teamOverrides?: Readonly<Record<string, Team>>
  reservations?: readonly { memberId?: string; team: Team; from: string; to: string }[]
  /** Reporting groups are displayed on the board. Only a persisted ticket merge combines execution. */
  incidentGroups?: readonly { id: string; ticketIds: readonly string[] }[]
  actionItems?: readonly ForecastAction[]
}
export interface ComparableCase {
  ticketId: string; caseId: CaseId; durationMinutes: number; measure: 'service' | 'cycle'
  matchReason: 'same_issue_and_work' | 'same_issue'; category: string; team: Team
}
export interface ForecastJob {
  ticketId: string; aliases: string[]; caseIds: CaseId[]; kind: 'ticket' | 'action'; team: Team
  /** Board responsibility may differ from the crew already dispatched. */
  coordination?: { team: Team; memberId: string | null }
  memberId: string | null; projectedMemberId: string | null; category: string; priority: TicketPriority; status: string
  eta: string | null; earliestStart: string | null; serviceMinutes: number; remainingMinutes: number; queueMinutes: number
  sampleCount: number; memberSampleCount: number; basis: 'similar' | 'category' | 'team' | 'default' | 'provided' | 'cycle'; confidence: 'low' | 'medium' | 'high'
  /** Identifiers for the authenticated staff view; never copy this array into guest or connector DTOs. */
  similarCases?: ComparableCase[]
  blocked: 'part' | 'access' | 'follow_up' | 'guest_confirmation' | 'capacity' | 'overdue' | 'waiting_on_prior_job' | 'external_approval' | null
}
export interface ForecastLoad {
  id: string; label: string; team: Team; open: number; active: number; queued: number; blocked: number
  remainingMinutes: number; projectedMinutes: number; capacity: number; nextAvailable: string | null
  capacitySource: 'configured' | 'roster' | 'assumed'
}
const serviceDefault: Record<Team, number> = { maintenance: 60, cleaning: 45, local_ops: 30, guest_comms: 15,
  guest_experience: 30, central_ops: 30, finance: 30 }
const iso = (ms: number) => new Date(ms).toISOString()
const minute = MINUTE_MS, day = 1440 * minute
const minutes = (ms: number) => Math.max(0, Math.round(ms / minute))
const timestamp = (value?: string) => value ? Date.parse(value) : NaN
const boundedCapacity = (value: number) => Number.isFinite(value) ? Math.min(64, Math.max(0, Math.floor(value))) : 0
function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const i = Math.floor(values.length / 2)
  return values.length % 2 ? values[i] : Math.round((values[i - 1] + values[i]) / 2)
}

interface Sample {
  ticketId: string; caseId?: CaseId; building?: BuildingId
  team: Team; category: string; complexity: string; completedAt: number; cycle: number
  queue: number | null; service: number | null; member?: string
}
interface Work {
  id: string; ids: string[]; caseIds: CaseId[]; team: Team; category: string; complexity: string; kind: ForecastJob['kind']
  member?: string; fieldContractor?: string; coordination?: ForecastJob['coordination']; building?: BuildingId; priority: TicketPriority; created: number; status: string
  activeFrom?: number; scheduled?: number; scheduledEnd?: number; hold: ForecastJob['blocked']; estimate?: number
}
const simulated = (e: EventEnvelope) => e.actor.kind === 'system' && /simulat|demo/i.test(e.actor.component)
const noncompletion = new Set(['merged', 'superseded', 'cancelled', 'no_longer_needed'])
function classification(t: TicketState, ledger: readonly EventEnvelope[]) {
  const concrete = CASE_CATEGORIES.find(k => k === t.category && k !== 'other')
  const creation = ledger.find(e => e.payload.type === 'ticket.created' && e.payload.ticketId === t.id)
  const inferred = !concrete && creation?.payload.type === 'ticket.created' && t.caseIds.length === 1
    ? pilotIssueContext(creation.payload, ledger.filter(e => e.seq < creation.seq)).kind : undefined
  const category = concrete ?? inferred ?? 'other'
  const markers = new Set<string>([t.scope.level === 'building' ? 'building' : 'unit'])
  for (const r of t.reports) {
    if (['partial', 'needs_part', 'no_access', 'not_done'].includes(r.outcome)) markers.add(r.outcome)
    for (const action of repairWorkIds(r.details.workDone ?? '')) markers.add(action)
    for (const reason of (r.details.cause ?? '').split('\n')) {
      if (['Replacement part does not fit', 'Ersatzteil passt nicht'].includes(reason)) markers.add('wrong_part')
      if (['Component damaged or worn', 'Bauteil beschädigt oder verschlissen'].includes(reason)) markers.add('worn')
      if (['Component blocked or clogged', 'Bauteil blockiert oder zugesetzt'].includes(reason)) markers.add('blocked_component')
    }
  }
  return { category, complexity: [...markers].sort().join('/') }
}

/** A closure can follow guest confirmation hours later. Measure to the first successful work
 * receipt of the final cycle. Subtract waits between visits rather than labelling them service. */
function historical(t: TicketState, events: readonly EventEnvelope[], team: Team, category: string, complexity: string): Sample | 'simulation' | undefined {
  if (t.status !== 'closed' || t.mergedInto || noncompletion.has(t.closedReason ?? '')) return
  let start = NaN, firstStart = NaN, finished = NaN, serviceMs = 0, completeTiming = true, syntheticDone = false
  const created = timestamp(t.createdAt), workers = new Set<string>()
  for (const e of events) {
    const p = e.payload
    if (!('ticketId' in p) || p.ticketId !== t.id) continue
    const at = timestamp(e.at)
    if (p.type === 'ticket.reopened') { finished = NaN; syntheticDone = false; start = NaN; continue }
    if (p.type === 'ticket.accepted' && !simulated(e)) start = at
    if (p.type === 'ticket.scheduled' && !simulated(e)) start = Math.max(created, timestamp(p.window.from))
    if (p.type === 'ticket.closed' && e.actor.kind === 'staff' && !workers.size) workers.add(e.actor.staffId)
    if (p.type !== 'ticket.work_reported') continue
    if (simulated(e)) { if (p.outcome === 'done') syntheticDone = true; continue }
    syntheticDone = false
    workers.add(p.contractorId)
    if (Number.isFinite(start) && start < at) {
      serviceMs += at - start
      if (!Number.isFinite(firstStart)) firstStart = start
    } else completeTiming = false
    start = NaN
    finished = p.outcome === 'done' ? at : NaN
  }
  if (syntheticDone) return 'simulation'
  // Office staff can close work directly. This establishes cycle duration only.
  if (!Number.isFinite(finished)) {
    if (t.closedReason !== 'staff_closed' && t.closedReason !== 'guest_confirmed') return
    finished = timestamp(t.closedAt)
    completeTiming = false
  }
  if (!(finished > created)) return
  return { ticketId:t.id, building:t.scope.buildingId, team, category, complexity, completedAt: finished, cycle: minutes(finished - created),
    member: workers.size === 1 ? [...workers][0] : undefined, queue: Number.isFinite(firstStart) ? minutes(firstStart - created) : null,
    service: completeTiming && serviceMs > 0 ? Math.max(1, minutes(serviceMs)) : null }
}

interface Span { from: number; to: number }
type Lane = Span[]
interface Resource extends ForecastMember { lanes: Lane[]; source: ForecastLoad['capacitySource'] }
function resource(member: ForecastMember, capacity: number, source: Resource['source']): Resource {
  return { ...member, lanes: Array.from({ length: boundedCapacity(capacity) }, () => []), source }
}
function mergeWindows(spans: readonly Span[]): Span[] {
  const merged: Span[] = []
  for (const span of [...spans].sort((a,b) => a.from - b.from)) {
    const last = merged.at(-1)
    if (last && last.to >= span.from) last.to = Math.max(last.to,span.to)
    else merged.push({...span})
  }
  return merged
}

function withAppointment(spans: Span[], job: Work) {
  return job.scheduled !== undefined && job.scheduledEnd !== undefined && job.scheduledEnd > job.scheduled
    ? mergeWindows([...spans,{from:job.scheduled,to:job.scheduledEnd}]) : spans
}

function mark(lane: Lane, spans: Span[]) { lane.push(...spans); lane.sort((a, b) => a.from - b.from) }
function overlap(a: Span, b: Span) { return Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from)) }

/** Place the work into free time common to the team and the worker. Shifts, meetings and promised
 * appointments occupy the same calendar. Crossing a break consumes no service minutes. */
function placement(shifts: Span[], busy: Span[], after: number, workMs: number): Span[] | undefined {
  const allocated: Span[] = []
  let remaining = workMs
  busy.sort((a, b) => a.from - b.from)
  for (const shift of shifts) {
    let cursor = Math.max(after, shift.from, allocated.at(-1)?.to ?? -Infinity)
    if (cursor >= shift.to) continue
    for (const occupied of busy) {
      if (occupied.to <= cursor) continue
      if (occupied.from >= shift.to) break
      const free = Math.min(remaining, occupied.from - cursor)
      if (free > 0) { allocated.push({ from: cursor, to: cursor + free }); remaining -= free }
      if (!remaining) return allocated
      cursor = Math.max(cursor, occupied.to)
      if (cursor >= shift.to) break
    }
    const free = Math.min(remaining, shift.to - cursor)
    if (free > 0) { allocated.push({ from: cursor, to: cursor + free }); remaining -= free }
    if (!remaining) return allocated
  }
}

function estimate(w: Work, samples: Sample[]) {
  let basis: ForecastJob['basis'] = 'default'
  const pool = w.kind === 'ticket' ? samples.filter(s => s.team === w.team) : []
  const team = pool.filter(s => s.service !== null)
  const category = team.filter(s => w.category !== 'other' && s.category === w.category)
  const exact = category.filter(s => s.complexity === w.complexity)
  const known = w.complexity.split('/')
  const matching = exact.length ? exact : category.filter(s => known.every(tag => s.complexity.split('/').includes(tag)))
  let chosen = matching.length ? matching : category.length ? category : team
  if (chosen.length) basis = matching.length ? 'similar' : category.length ? 'category' : 'team'
  const personal = chosen.filter(s => w.member && s.member === w.member)
  if (personal.length >= 3) chosen = personal
  let serviceMinutes = median(chosen.flatMap(s => s.service ?? [])) ?? (w.kind === 'action' ? 15 : serviceDefault[w.team])
  let typicalWait = median(chosen.flatMap(s => s.queue ?? [])) ?? 0
  if (!chosen.length && w.kind === 'ticket') {
    // Cycle-only evidence may delay the completion estimate. It never masquerades as measured labor.
    const comparable = pool.filter(s => s.category === w.category && w.category !== 'other')
    if (comparable.length) {
      chosen = comparable
      typicalWait = Math.max(0, median(comparable.map(s => s.cycle))! - serviceMinutes)
      basis = 'cycle'
    }
  }
  if (w.estimate !== undefined && Number.isFinite(w.estimate) && w.estimate > 0) {
    serviceMinutes = Math.ceil(w.estimate); basis = 'provided'; typicalWait = 0
  }
  const confidence: ForecastJob['confidence'] = basis === 'similar' && chosen.length >= 8 ? 'high'
    : (basis === 'similar' || basis === 'category') && chosen.length >= 3 ? 'medium' : 'low'
  const similarCases: ComparableCase[] = []
  if (basis === 'similar' || basis === 'category' || basis === 'cycle') {
    // Show representatives of the data actually used, closest to its median first. Broad team
    // fallbacks and materially different scopes are never presented as comparable incidents.
    const building = known.includes('building'), measure = basis === 'cycle' ? 'cycle' : 'service'
    const representative = median(chosen.flatMap(s => s[measure] ?? [])) ?? 0
    const candidates = chosen.filter(s => s.caseId && s.category === w.category &&
      s.complexity.split('/').includes('building') === building && s[measure] !== null)
      .sort((a,b) => Math.abs(a[measure]! - representative) - Math.abs(b[measure]! - representative) ||
        b.completedAt - a.completedAt || a.ticketId.localeCompare(b.ticketId))
    for (const s of candidates) {
      if (similarCases.some(row => row.caseId === s.caseId)) continue
      similarCases.push({ticketId:s.ticketId,caseId:s.caseId!,durationMinutes:s[measure]!,measure,
        matchReason:basis === 'similar' ? 'same_issue_and_work' : 'same_issue',category:s.category,team:s.team})
      if (similarCases.length === 3) break
    }
  }
  return { basis, serviceMinutes, confidence, typicalWait, similarCases, sampleCount: basis === 'provided' ? 0 : chosen.length,
    memberSampleCount: basis !== 'provided' && personal.length >= 3 ? personal.length : 0 }
}

function isProviderQueue(contractorId: string | undefined, team: Team) {
  return contractorId === 'pilot-operational-queue-' + team || contractorId === 'pilot-external-queue-' + team || contractorId === 'pilot-simulated-queue-' + team
}

function jobWork(t: TicketState, team: Team, category: string, complexity: string, member?: string): Work {
  const last = t.reports.at(-1)
  const scheduled = t.status === 'scheduled' ? timestamp(t.window?.from) : NaN
  const accepted = t.status === 'accepted' ? timestamp(t.acceptedAt) : NaN
  let hold: Work['hold'] = null
  if (t.status === 'done_unconfirmed') hold = 'guest_confirmation'
  else if (t.status === 'awaiting_follow_up') hold = last?.outcome === 'needs_part' ? 'part' : last?.outcome === 'no_access' ? 'access' : 'follow_up'
  else if (t.status === 'declined' || (t.status === 'open' && last?.outcome === 'not_done')) hold = 'follow_up'
  return { id: t.id, ids: [t.id], caseIds: [...t.caseIds], kind: 'ticket', team, category, complexity, member, fieldContractor: t.contractorId,
    building: t.scope.buildingId, priority: t.priority, created: timestamp(t.createdAt), status: t.status, hold,
    scheduled: Number.isFinite(scheduled) ? scheduled : undefined,
    scheduledEnd: Number.isFinite(scheduled) && t.window ? timestamp(t.window.to) : undefined,
    activeFrom: Number.isFinite(scheduled) ? scheduled : Number.isFinite(accepted) ? accepted : undefined }
}

export function forecastWorkload(options: ForecastOptions) {
  const { world } = options
  const now = options.now.getTime()
  if (!Number.isFinite(now)) throw new RangeError('Invalid forecast time')
  const teamClock = new Map<Team, number>()
  function observe(team: Team, at: number) {
    if (Number.isFinite(at) && at <= now) teamClock.set(team, Math.max(teamClock.get(team) ?? -Infinity, at))
  }
  for (const [team, changed] of Object.entries(options.planningChangedAt ?? {})) observe(team as Team, timestamp(changed))
  const members = new Map<string, Resource>(), teams = new Map<Team, Resource>()
  for (const c of options.contractors ?? []) {
    members.set(c.id, { ...resource({ id: c.id, label: c.name, team: c.team, workingHours: c.workingHours,
      buildingIds: c.serviceBuildingIds === 'all' ? undefined : c.serviceBuildingIds },
    options.memberCapacity?.[c.id] ?? 1, options.memberCapacity?.[c.id] === undefined ? 'roster' : 'configured'), external: c.external })
  }
  for (const m of options.members ?? []) {
    // A display roster can also contain a contractor. Preserve their external status and service area.
    const previous = members.get(m.id)
    const capacity = options.memberCapacity?.[m.id] ?? m.capacity ?? previous?.lanes.length ?? 1
    members.set(m.id, { ...resource({ ...previous, ...m }, capacity, 'configured'), external: previous?.external === true || m.external === true })
  }
  const engaged = new Set<string>(Object.values(world.tickets).filter(t => t.status !== 'closed').flatMap(t => t.contractorId ?? []))
  const teamResource = (team: Team) => {
    const saved = teams.get(team)
    if (saved) return saved
    const roster = [...members.values()].filter(m => m.team === team)
    const configured = options.teamCapacity?.[team]
    const counted = roster.filter(m => !m.external || engaged.has(m.id))
    const countedCapacity = counted.reduce((n, m) => n + m.lanes.length, 0)
    const cap = configured ?? (roster.length ? countedCapacity : 1)
    const created = resource({ id: team, label: team, team }, cap, configured !== undefined ? 'configured' : roster.length ? 'roster' : 'assumed')
    teams.set(team, created)
    return created
  }
  for (const m of members.values()) teamResource(m.team)
  for (const team of Object.keys(options.teamCapacity ?? {}) as Team[]) teamResource(team)
  const calendars = new Map<string,{team:Team; memberId?:string; spans:Span[]}>()
  for (const booking of options.reservations ?? []) {
    const span = { from: timestamp(booking.from), to: timestamp(booking.to) }
    if (!(span.from < span.to)) continue
    const key = JSON.stringify([booking.team, booking.memberId])
    const calendar = calendars.get(key) ?? {team:booking.team, memberId:booking.memberId, spans:[]}
    calendar.spans.push(span)
    calendars.set(key,calendar)
  }
  for (const {team,memberId,spans} of calendars.values()) {
    const merged = mergeWindows(spans)
    const member = memberId && members.get(memberId)
    for (const span of merged) {
      if (member && member.team === team) for (const lane of member.lanes) mark(lane,[span])
      const lanes = teamResource(team).lanes
      const lane = [...lanes].sort((a,b) => a.reduce((n,s) => n + overlap(s,span),0) - b.reduce((n,s) => n + overlap(s,span),0))[0]
      if (lane) mark(lane,[span])
    }
  }

  const cache = new Map<CaseId, readonly EventEnvelope[]>()
  function ledger(id: CaseId) {
    if (!cache.has(id)) cache.set(id, options.eventsOfCase(id))
    return cache.get(id)!
  }
  // A board incident can contain several independently authorized visits. Only the reducer's
  // actual ticket lineage shares one execution calendar, ETA and completed duration.
  const mergedAliases = new Map<TicketId, TicketId[]>()
  for (const t of Object.values(world.tickets)) {
    if (!t.mergedInto) continue
    const seen = new Set<TicketId>([t.id])
    let survivor = world.tickets[t.mergedInto]
    while (survivor?.mergedInto && !seen.has(survivor.id)) {
      seen.add(survivor.id)
      survivor = world.tickets[survivor.mergedInto]
    }
    if (survivor && !survivor.mergedInto) {
      const aliases = mergedAliases.get(survivor.id) ?? []
      aliases.push(t.id)
      mergedAliases.set(survivor.id, aliases)
    }
  }
  const pending = new Map<string, Work>(), samples: Sample[] = []
  let simulatedExcluded = 0
  const arrivals = new Map<string, { team: Team; at: number; building?: BuildingId; member?: string; assignedAt?: number }>()
  const progress = new Set(['ticket.created', 'ticket.updated', 'ticket.accepted', 'ticket.dispatched', 'ticket.scheduled',
    'ticket.reopened', 'ticket.closed', 'ticket.work_reported', 'ticket.declined', 'ticket.dispatch_failed'])
  const chronological = Object.values(world.tickets).sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  for (const t of chronological) {
    const events = t.caseIds[0] ? ledger(t.caseIds[0]) : []
    const boardTeam = options.teamOverrides?.[t.id] ?? t.team
    const boardMember = options.ownerOverrides?.[t.id] || undefined
    const team = t.contractorId ? t.team : boardTeam
    const { category, complexity } = classification(t, events)
    observe(team, timestamp(t.createdAt))
    const own = events.filter(e => 'ticketId' in e.payload && e.payload.ticketId === t.id && timestamp(e.at) <= now)
    for (const event of own) if (progress.has(event.payload.type)) observe(team, timestamp(event.at))
    for (const event of events) if (event.payload.type === 'ticket.merged' && event.payload.survivorTicketId === t.id) observe(team, timestamp(event.at))
    if (t.mergedInto || t.closedReason === 'merged') continue
    if (timestamp(t.createdAt) <= now) {
      const assignment = own.find(e => (e.payload.type === 'ticket.accepted' || e.payload.type === 'ticket.dispatched') &&
        members.get(e.payload.contractorId)?.team === team)
      const member = assignment && 'contractorId' in assignment.payload ? assignment.payload.contractorId : undefined
      arrivals.set(t.id, { team, building:t.scope.buildingId, at: timestamp(t.createdAt), member, assignedAt: assignment ? timestamp(assignment.at) : undefined })
    }
    const sample = timestamp(t.closedAt) > now ? undefined : historical(t, own, team, category, complexity)
    if (sample === 'simulation') simulatedExcluded++
    else if (sample && sample.completedAt <= now) {
      sample.caseId = t.caseIds.find(id => world.cases[id]?.status === 'resolved')
      samples.push(sample)
    }
    if (t.status === 'closed' || timestamp(t.createdAt) > now) continue
    const work = jobWork(t, team, category, complexity, t.contractorId ?? boardMember)
    const fieldMember = isProviderQueue(t.contractorId, t.team) ? undefined : t.contractorId
    if (t.contractorId && (options.teamOverrides?.[t.id] !== undefined || options.ownerOverrides?.[t.id] !== undefined)
      && (boardTeam !== t.team || boardMember !== fieldMember)) {
      work.coordination = { team: boardTeam, memberId: boardMember ?? null }
    }
    work.ids.push(...(mergedAliases.get(t.id) ?? []))
    pending.set(t.id, work)
  }
  for (const item of options.actionItems ?? []) {
    const created = timestamp(item.createdAt)
    if (!item.id || !Number.isFinite(created) || created > now || pending.has(item.id)) continue
    const team = options.teamOverrides?.[item.id] ?? item.team
    observe(team, created)
    const buildings = new Set(item.caseIds?.map(id => world.cases[id]?.buildingId))
    const building = buildings.size === 1 ? [...buildings][0] : undefined
    arrivals.set(item.id, { team, building, at: created, member: members.get(item.memberId ?? '')?.id })
    pending.set(item.id, { id: item.id, ids: [item.id], caseIds: [...new Set(item.caseIds)], kind: 'action', building, category: item.category ?? 'action',
      complexity: 'action', team: options.teamOverrides?.[item.id] ?? item.team, member: options.ownerOverrides?.[item.id] ?? item.memberId,
      created, priority: item.priority ?? 'normal', hold: null, status: 'open', estimate: item.estimatedMinutes })
  }

  for (const sample of samples) teamResource(sample.team)
  const jobs: ForecastJob[] = []
  const shiftCache = new Map<string, Span[]>()
  function shifts(member: Resource | undefined, building: BuildingId | undefined, from: number) {
    const start = Math.floor(from / day) * day, end = start + 15 * day
    if (!member?.workingHours) return [{ from, to: Infinity }]
    const home = (building ?? member.buildingIds?.[0]) as BuildingId | undefined
    const tz = member.timezone ?? (home ? options.timezoneFor?.(home) : undefined) ?? 'UTC'
    const key = JSON.stringify([member.id, tz, start])
    if (!shiftCache.has(key)) shiftCache.set(key, workingIntervals(member.workingHours, tz, start, end))
    return shiftCache.get(key)!
  }
  const active = (w: Work) => w.activeFrom !== undefined && w.activeFrom <= (teamClock.get(w.team) ?? now)
  const rank = (w: Work) => active(w) ? 0 : w.scheduled !== undefined ? 1 : 2
  const backlog = [...pending.values()].sort((a,b) => rank(a) - rank(b) ||
    (rank(a) === 1 ? a.scheduled! - b.scheduled! : 0) || priorityRank(b.priority) - priorityRank(a.priority) || a.created - b.created || a.id.localeCompare(b.id))
  const heldLanes = new Set<Lane>()
  for (const w of backlog) {
    // A clock tick cannot push a promise forward. Replan only from a recorded change to this team's work.
    const anchor = teamClock.get(w.team) ?? now
    const team = teamResource(w.team)
    const providerQueue = isProviderQueue(w.fieldContractor, w.team)
    const named = w.member ? members.get(w.member) : undefined
    const assigned = named?.team === w.team && (!named.external || w.fieldContractor === named.id) ? named : undefined
    const plan = estimate(w, samples)
    let elapsed = active(w) ? minutes(anchor - w.activeFrom!) : 0
    if (elapsed && assigned?.workingHours) {
      const tz = assigned.timezone ?? (w.building ? options.timezoneFor?.(w.building) : undefined) ?? 'UTC'
      const intervals = withAppointment(workingIntervals(assigned.workingHours, tz, Math.max(w.activeFrom!, anchor - 14 * day), anchor), w)
      elapsed = minutes(intervals.reduce((n,s) => n + overlap(s,{from:w.activeFrom!,to:anchor}), 0))
    }
    const remaining = w.hold === 'guest_confirmation' ? 0 : Math.max(Math.min(15, plan.serviceMinutes), plan.serviceMinutes - elapsed)
    const row: ForecastJob = { ticketId: w.id, aliases: w.ids, caseIds: w.caseIds, kind: w.kind, team: w.team,
      ...(w.coordination ? {coordination:w.coordination} : {}),
      memberId: w.fieldContractor && !providerQueue ? w.fieldContractor : assigned?.id ?? null, projectedMemberId: null, category: w.category, priority: w.priority, status: w.status,
      eta: null, earliestStart: null, blocked: w.hold, remainingMinutes: remaining, serviceMinutes: plan.serviceMinutes, queueMinutes: 0,
      ...(plan.similarCases.length ? { similarCases: plan.similarCases } : {}),
      sampleCount: plan.sampleCount, memberSampleCount: plan.memberSampleCount, basis: plan.basis, confidence: plan.confidence }
    jobs.push(row)
    if (row.blocked) continue
    const roster = [...members.values()].filter(m => m.team === w.team)
    const internal = roster.filter(m => !m.external)
    const generic = options.teamCapacity?.[w.team] !== undefined
    const awaitingProvider = !w.fieldContractor && (named?.external || (roster.length > 0 && internal.length === 0))
    if (awaitingProvider && !generic) {
      row.blocked = 'external_approval'
      continue
    }
    let available: (Resource | undefined)[]
    if (assigned) available = [assigned]
    // A provider queue does not borrow a named external contractor's shift. It needs team capacity.
    else if (w.fieldContractor && (!providerQueue || (!generic && roster.length && !internal.length))) available = []
    else if (providerQueue || awaitingProvider || !internal.length) available = [undefined]
    else available = internal.filter(m => !w.building || !m.buildingIds || m.buildingIds.includes(w.building))
    const ready = Math.max(anchor, w.scheduled ?? (active(w) ? anchor : w.created + plan.typicalWait * minute))
    let best: { spans: Span[]; teamLane: Lane; memberLane?: Lane; person?: Resource } | undefined
    let waitingOnUpdate = false
    for (const person of available) {
      const windows = withAppointment(shifts(person, w.building, ready), w)
      for (const teamLane of team.lanes) for (const memberLane of person?.lanes ?? [undefined]) {
        if (heldLanes.has(teamLane) || (memberLane && heldLanes.has(memberLane))) { waitingOnUpdate = true; continue }
        const spans = placement(windows, [...teamLane, ...(memberLane ?? [])], ready, remaining * minute)
        if (spans && (!best || spans.at(-1)!.to < best.spans.at(-1)!.to)) best = { spans, teamLane, memberLane, person }
      }
    }
    if (!best) { row.blocked = waitingOnUpdate ? 'waiting_on_prior_job' : 'capacity'; continue }
    mark(best.teamLane, best.spans)
    if (best.memberLane) mark(best.memberLane, best.spans)
    row.projectedMemberId = best.person?.id ?? null
    const finish = best.spans.at(-1)!.to
    if (finish <= now) {
      row.blocked = 'overdue'
      heldLanes.add(best.teamLane)
      if (best.memberLane) heldLanes.add(best.memberLane)
      continue
    }
    if (w.activeFrom !== undefined && w.activeFrom <= now) {
      const worked = best.spans.reduce((n, span) => n + overlap(span, { from: anchor, to: now }), 0)
      row.remainingMinutes = Math.max(1, remaining - minutes(worked))
    }
    row.earliestStart = iso(best.spans[0].from)
    row.eta = iso(finish)
    row.queueMinutes = minutes(best.spans[0].from - now)
  }

  const load = (r: Resource, member: boolean): ForecastLoad => {
    const assigned = jobs.filter(j => member ? j.memberId === r.id : j.team === r.team)
    const planned = jobs.filter(j => member ? j.projectedMemberId === r.id : j.team === r.team)
    const blocked = assigned.filter(j => j.blocked).length
    const running = assigned.filter(j => !j.blocked && j.earliestStart && timestamp(j.earliestStart) <= now &&
      (j.status === 'accepted' || j.status === 'scheduled')).length
    const teamResourceLanes = teamResource(r.team).lanes
    const roster = [...members.values()].filter(m => m.team === r.team)
    const internal = roster.filter(m => !m.external)
    let candidates: (Resource | undefined)[]
    if (member) candidates = r.external && !engaged.has(r.id) ? [] : [r]
    else if (internal.length) candidates = internal
    else candidates = !roster.length || options.teamCapacity?.[r.team] !== undefined ? [undefined] : []
    const frees: number[] = []
    for (const person of candidates) {
      const homeBuilding = person?.buildingIds?.[0] as BuildingId | undefined
      const windows = shifts(person, homeBuilding, now)
      for (const teamLane of teamResourceLanes) for (const personLane of person?.lanes ?? [undefined]) {
        if (heldLanes.has(teamLane) || (personLane && heldLanes.has(personLane))) continue
        const start = placement(windows, [...teamLane, ...(personLane ?? [])], now, minute)?.[0].from
        if (start !== undefined) frees.push(start)
      }
    }
    return { id: r.id, label: r.label, team: r.team, open: assigned.length, active: running, queued: assigned.length - running - blocked,
      blocked, remainingMinutes: assigned.reduce((n, j) => n + j.remainingMinutes, 0), projectedMinutes: planned.reduce((n, j) => n + j.remainingMinutes, 0),
      capacity: r.lanes.length, capacitySource: r.source, nextAvailable: frees.length ? iso(Math.min(...frees)) : null }
  }
  const stats = (own: Sample[]) => ({ count: own.length, serviceSamples: own.filter(s => s.service !== null).length,
    medianQueueMinutes: median(own.flatMap(s => s.queue ?? [])), medianServiceMinutes: median(own.flatMap(s => s.service ?? [])),
    medianCycleMinutes: median(own.map(s => s.cycle)) })
  const byTeam = [...new Set(samples.map(s => s.team))].sort().map(team => ({ team, ...stats(samples.filter(s => s.team === team)) }))
  const byMember = [...members.keys()].flatMap(id => {
    const own = samples.filter(s => s.member === id && s.team === members.get(id)!.team)
    return own.length ? [{ id, ...stats(own) }] : []
  })
  type Day = { date: string; team: Team; id: string | null; arrived: number; ended: Sample[] }
  const teamDays = new Map<string,Day>(), memberDays = new Map<string,Day>()
  const formatters = new Map<string,Intl.DateTimeFormat>()
  function bucket(table: Map<string,Day>, team: Team, id: string | null, at: number, building?: BuildingId) {
    const zone = building && options.timezoneFor?.(building)
    let date = iso(at).slice(0,10)
    if (zone) {
      if (!formatters.has(zone)) formatters.set(zone,new Intl.DateTimeFormat('sv-SE',{timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit'}))
      date = formatters.get(zone)!.format(at)
    }
    const key = JSON.stringify([date,team,id])
    if (!table.has(key)) table.set(key,{date,team,id,arrived:0,ended:[]})
    return table.get(key)!
  }
  for (const arrival of arrivals.values()) {
    bucket(teamDays,arrival.team,null,arrival.at,arrival.building).arrived++
    bucket(memberDays,arrival.team,arrival.member ?? null,arrival.assignedAt ?? arrival.at,arrival.building).arrived++
  }
  for (const sample of samples) {
    bucket(teamDays,sample.team,null,sample.completedAt,sample.building).ended.push(sample)
    const known = sample.member && members.get(sample.member)?.team === sample.team ? sample.member : null
    bucket(memberDays,sample.team,known,sample.completedAt,sample.building).ended.push(sample)
  }
  function daily(table: Map<string,Day>) {
    return [...table.values()].sort((a,b)=>a.date.localeCompare(b.date)||a.team.localeCompare(b.team)||(a.id??'').localeCompare(b.id??''))
      .map(({date,team,id,arrived,ended})=>({date,team,id,arrived,completed:ended.length,...stats(ended)}))
  }
  const byTeamDay = daily(teamDays), byMemberDay = daily(memberDays)
  const days = new Map<string,{date:string;arrived:number;completed:number}>()
  for (const row of byTeamDay) {
    const total = days.get(row.date) ?? {date:row.date,arrived:0,completed:0}
    total.arrived += row.arrived; total.completed += row.completed; days.set(total.date,total)
  }
  return { asOf: iso(now), jobs, teams: [...teams.values()].map(r => load(r,false)), members: [...members.values()].map(r => load(r,true)),
    history: { completed: samples.length, simulatedExcluded, byTeam, byMember, byTeamDay, byMemberDay, byDay: [...days.values()] } }
}
