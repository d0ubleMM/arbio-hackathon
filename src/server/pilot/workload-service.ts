import { mainCaseFor } from './main-ownership'
import { z } from 'zod'
import type { Team } from '../../core/contracts/common'
import type { Actor, EventEnvelope, NewEvent } from '../../core/contracts/events'
import { asId, isoTime, type CaseId, type StaffId, type TicketId } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import { visitTimeFormat } from './guest-progress'
import type { PilotStore } from './store'
import { forecastWorkload, type ForecastJob } from './workload-forecast'
import { createWorkloadOperations, WorkloadOperationError } from './workload-operations'
import { shortHeadline } from './cases'

const agent = { kind: 'agent', component: 'proactive' } as const
const handoff = z.discriminatedUnion('target', [
  z.strictObject({
    ticketId: z.string().min(1).max(160),
    requestId: z.uuid(),
    target: z.literal('agent'),
    step: z.literal('refresh_forecast'),
  }),
  z.strictObject({
    ticketId: z.string().min(1).max(160),
    requestId: z.uuid(),
    target: z.literal('human'),
    step: z.enum(['field_work', 'review']),
  }),
])
type Step = 'refresh_forecast' | 'field_work' | 'review'
type HandoffRow = {
  ticketId: string
  caseId: string
  at: string
  target: 'agent' | 'human'
  step: Step
  actor: 'staff' | 'agent' | 'system'
  actorId?: string
  scope: 'task' | 'conversation'
  transition?: 'requested' | 'accepted' | 'returned'
}
const estimateKey = (id: string) => 'pilot.workload.estimate.' + id
const announcedKey = (id: string) => 'pilot.workload.announced.' + id
const handoffKey = (id: string) => 'pilot.workload.handoff.' + id
function assertion(store: PilotStore, caseId: CaseId, actor: Actor, key: string, value: string): NewEvent {
  const staff = actor.kind === 'staff'
  return {
    actor,
    payload: {
      type: 'facts.asserted',
      caseId,
      source: staff ? 'staff_answer' : 'lookup',
      assertions: [
        { key, value, at: isoTime(store.clock.now()), provenance: staff ? 'staff_stated' : 'system' },
      ],
    },
  }
}
function timeline(c: CaseState, ledger: EventEnvelope[]): HandoffRow[] {
  const rows: HandoffRow[] = []
  for (const { at, actor, payload: p } of ledger) {
    const by = actor.kind === 'staff' ? 'staff' : actor.kind === 'agent' ? 'agent' : 'system'
    const base = {
      caseId: c.id,
      at,
      actor: by,
      actorId: actor.kind === 'staff' ? actor.staffId : undefined,
    } as const
    if (p.type === 'facts.asserted' && p.caseId === c.id) {
      for (const fact of p.assertions) {
        if (!fact.key.startsWith('pilot.workload.handoff.') || typeof fact.value !== 'string') continue
        const [target, step] = fact.value.split('/')
        if (
          (target === 'agent' || target === 'human') &&
          (step === 'refresh_forecast' || step === 'field_work' || step === 'review')
        )
          rows.push({
            ...base,
            ticketId: fact.key.slice('pilot.workload.handoff.'.length),
            target,
            step,
            scope: 'task',
          })
      }
    } else if (
      (p.type === 'case.handed_over' ||
        p.type === 'case.taken_over' ||
        p.type === 'case.returned_to_agent') &&
      p.caseId === c.id
    ) {
      const returned = p.type === 'case.returned_to_agent'
      rows.push({
        ...base,
        ticketId: '',
        target: returned ? 'agent' : 'human',
        step: 'review',
        scope: 'conversation',
        transition: returned ? 'returned' : p.type === 'case.taken_over' ? 'accepted' : 'requested',
      })
    }
  }
  return rows
}
function guestText(
  de: boolean,
  j: ForecastJob,
  old: string | undefined,
  zone: string | undefined,
  sim: boolean,
) {
  const lead = sim ? 'Simulation · ' : ''
  if (!j.eta) {
    const reason =
      j.blocked === 'external_approval' ? (de ? 'Das Team klärt, wer den Einsatz übernehmen kann.' : 'The team is confirming who can take the job.') : j.blocked === 'waiting_on_prior_job' ? (de ? 'Ein vorheriger Einsatz dauert länger. Das Team prüft die weitere Planung.' : 'An earlier job is taking longer. The team is checking the schedule.') : j.blocked === 'overdue'
        ? de
          ? 'Die bisherige Schätzung ist überschritten.'
          : 'The previous estimate has passed.'
        : j.blocked === 'part'
          ? de
            ? 'Das Team wartet auf ein Ersatzteil.'
            : 'The team is waiting for a replacement part.'
          : j.blocked === 'access'
            ? de
              ? 'Das Team stimmt den Zugang ab.'
              : 'The team is arranging access.'
            : de
              ? 'Das zuständige Team klärt den nächsten Schritt.'
              : 'The team is checking the next step.'
    return (
      lead +
      reason +
      ' ' +
      (de
        ? 'Dein Anliegen bleibt offen. Wir melden uns hier, sobald wir einen neuen Termin abschätzen können.'
        : 'Your request remains open. We’ll update you here when we have a new estimate.')
    )
  }
  const before = old ? Date.parse(old) : NaN,
    date = Date.parse(j.eta)
  const shift = Number.isFinite(before) ? Math.round(Math.abs(date - before) / 60_000) : 0
  const when = visitTimeFormat(de, zone).format(date)
  const movement = shift
    ? de
      ? ' Das sind etwa ' +
        shift +
        ' Minuten ' +
        (date > before ? 'später' : 'früher') +
        ' als zuletzt geschätzt.'
      : ' That is about ' +
        shift +
        ' minutes ' +
        (date > before ? 'later' : 'earlier') +
        ' than our last estimate.'
    : ''
  return (
    lead +
    (de
      ? 'Wir kümmern uns um dein Anliegen. Nach aktueller Einsatzplanung rechnen wir mit der Erledigung bis etwa '
      : 'We’re working on your request. Based on the current workload, we expect completion around ') +
    when +
    '.' +
    movement
  )
}
export function createWorkloadService(
  store: PilotStore,
  directory: Directory,
  thresholdMinutes = 30,
  teamCapacity?: Partial<Record<Team, number>>,
) {
  if (!Number.isFinite(thresholdMinutes) || thresholdMinutes < 1 || thresholdMinutes > 1440)
    throw Error('Forecast notification threshold must be 1–1440 minutes')
  const roster = directory.listContractors()
  const staffMembers = directory
    .listParties({ role: 'staff' })
    .flatMap((p) => (p.team && !p.contractorId ? [{ id: p.id, label: p.name, team: p.team }] : []))
  const people = [...roster.map((c) => ({ id: String(c.id), label: c.name, team: c.team })), ...staffMembers]
  const ops = createWorkloadOperations(store, { directory, members: people })
  function snapshot(world: WorldState) {
    const operations = ops.view(),
      ownerOverrides: Record<string, string> = {},
      teamOverrides: Record<string, Team> = {}
    for (const a of [...operations.assignments.filter(x=>!world.tickets[asId<TicketId>(x.itemId)]),...operations.ticketAssignments]) {
      teamOverrides[a.itemId]=a.team
      ownerOverrides[a.itemId]=a.memberId??''
    }
    const events = new Map<CaseId, EventEnvelope[]>()
    function ledger(id: CaseId) {
      let entries = events.get(id)
      if (!entries) {
        entries = store.engine.eventsOfCase(id)
        events.set(id, entries)
      }
      return entries
    }
    const planningChangedAt: Partial<Record<Team,string>> = {}
    for (const change of operations.audit) {
      if (!['assign','task','complete','supersede','revise','incident'].includes(change.action)) continue
      for (const team of [change.team,change.fromTeam]) {
        if (team && (!planningChangedAt[team] || change.at > planningChangedAt[team]!)) planningChangedAt[team]=change.at
      }
    }
    const forecast = forecastWorkload({
      world,
      now: store.clock.now(),
      eventsOfCase: ledger,
      contractors: roster,
      timezoneFor: (id) => directory.getBuilding(id)?.timezone,
      teamCapacity,
      teamOverrides,
      ownerOverrides,
      members: staffMembers,
      reservations: operations.meetings.flatMap((m) =>
        m.reserveCapacity && m.endedAt
          ? m.participants.map((p) => ({
              team: p.team,
              memberId: p.memberId,
              from: m.startedAt,
              to: m.endedAt!,
            }))
          : [],
      ),
      planningChangedAt,
      incidentGroups: operations.incidents,
      actionItems: operations.tasks
        .filter((t) => t.status === 'open')
        .map((t) => ({
          id: t.id,
          createdAt: t.createdAt,
          category: t.taskKind,
          team: t.team,
          memberId: t.memberId,
          caseIds: t.caseId ? [asId<CaseId>(t.caseId)] : [],
        })),
    })
    return {
      ...forecast,
      operations,
      cases: Object.values(world.cases).map((c) => ({
        id: c.id,
        headline: shortHeadline(c),
        status: c.status,
        unitLabel: directory.getUnit(c.unitId)?.label ?? '',
        buildingId: c.buildingId,
        buildingLabel: directory.getBuilding(c.buildingId)?.name ?? '',
      })),
      roster: people,
      thresholdMinutes,
      handoffEligibleTicketIds: Object.values(world.tickets)
        .filter(
          (t) =>
            t.externalId &&
            !t.mergedInto &&
            !['closed', 'declined'].includes(t.status) &&
            t.caseIds.some((id) => world.cases[id]?.status !== 'resolved'),
        )
        .map((t) => t.id),
      handoffs: Object.values(world.cases)
        .flatMap((c) => timeline(c, ledger(c.id)))
        .sort((a, b) => a.at.localeCompare(b.at)),
    }
  }
  function handToHuman(events: NewEvent[], c: CaseState, job: TicketState) {
    if (c.facts[handoffKey(job.id)]?.value === 'agent/refresh_forecast')
      events.push(assertion(store, c.id, agent, handoffKey(job.id), 'human/field_work'))
  }
  function changes(world: WorldState, jobs: ForecastJob[]) {
    const events: NewEvent[] = []
    for (const row of jobs) {
      if (row.kind !== 'ticket') continue
      const handledCases = new Set<CaseId>()
      for (const alias of row.aliases) {
        const job = world.tickets[asId<TicketId>(alias)]
        if (!job || job.mergedInto || !job.externalId) continue
        for (const caseId of job.caseIds) {
          const c = world.cases[caseId]
          if (!c || c.status === 'resolved' || mainCaseFor(c)) continue
          handToHuman(events, c, job)
          const announced=c.facts[announcedKey(job.id)]?.value
          const previous=typeof announced==='string'?announced:undefined
          const pendingEstimate=row.blocked==='waiting_on_prior_job' && previous && Date.parse(previous)>store.clock.now().getTime() ? previous : undefined
          const current = JSON.stringify({
            eta: pendingEstimate ?? row.eta,
            blocked: row.blocked,
            confidence: row.confidence,
            team: row.team,
          })
          if (c.facts[estimateKey(job.id)]?.value !== current)
            events.push(assertion(store, c.id, agent, estimateKey(job.id), current))
          if (row.blocked === 'guest_confirmation' || pendingEstimate || handledCases.has(caseId)) continue
          handledCases.add(caseId)
          const next = row.eta ?? 'blocked/' + (row.blocked ?? 'follow_up')
          if (
            next === previous ||
            (row.eta &&
              previous &&
              Math.abs(Date.parse(row.eta) - Date.parse(previous)) < thresholdMinutes * 60_000)
          )
            continue
          const simulated = store.engine
            .eventsOfCase(c.id)
            .some(
              (e) =>
                e.payload.type === 'ticket.external_synced' &&
                e.payload.ticketId === job.id &&
                e.payload.operation === 'create' &&
                e.payload.system === 'pilot-simulated',
            )
          events.push(assertion(store, c.id, agent, announcedKey(job.id), next), {
            actor: agent,
            payload: {
              type: 'agent.message_sent',
              caseId,
              kind: 'status',
              messageId: store.ids.next('message'),
              relatesTo: { ticketId: job.id },
              text: guestText(
                c.language.startsWith('de'),
                row,
                previous,
                directory.getBuilding(c.buildingId)?.timezone,
                simulated,
              ),
            },
          })
        }
      }
    }
    return events
  }
  let lastKey = '',
    cachedKey = '',
    cached: ReturnType<typeof snapshot> | undefined
  const stamp = (seq: number) =>
    [seq, store.workloadJournal.revision(), Math.floor(store.clock.now().getTime() / 60_000)].join('/')
  function view() {
    const key = stamp(store.revision())
    if (!cached || cachedKey !== key) {
      cached = snapshot(store.engine.world())
      cachedKey = key
    }
    return cached
  }
  async function refresh() {
    const key = stamp(store.revision())
    if (key === lastKey) return
    const jobs = view().jobs
    await store.transact((current) => {
      if (stamp(current.seq) !== key) return []
      return changes(current, jobs)
    })
    lastKey = key
  }
  async function delegate(staffId: StaffId, input: unknown) {
    const parsed = handoff.safeParse(input)
    if (!parsed.success) throw new WorkloadOperationError(400)
    const o = parsed.data
    const batch = await store.transact(
      (w) => {
        const j = w.tickets[asId<TicketId>(o.ticketId)]
        if (!j || !j.externalId || j.mergedInto || ['closed', 'declined'].includes(j.status))
          throw new WorkloadOperationError(409)
        return j.caseIds
          .filter((id) => w.cases[id]?.status !== 'resolved')
          .map((id) =>
            assertion(store, id, { kind: 'staff', staffId }, handoffKey(j.id), o.target + '/' + o.step),
          )
      },
      'work-handoff/' + staffId + '/' + o.requestId,
    )
    const f = batch[0]?.payload
    if (
      f?.type !== 'facts.asserted' ||
      f.assertions[0].key !== handoffKey(o.ticketId) ||
      f.assertions[0].value !== o.target + '/' + o.step
    )
      throw new WorkloadOperationError(409)
    // The periodic worker retries an interrupted handoff from the saved fact.
    await refresh()
  }
  let lastIncidentCheck = ''
  async function scanIncidents() {
    const key = stamp(store.revision())
    if (key === lastIncidentCheck) return
    await ops.syncIncidents()
    lastIncidentCheck = key
  }
  return {
    view,
    refresh,
    delegate,
    ops,
    scanIncidents,
    guestEstimate(c: CaseState, id: TicketId) {
      if (c.status === 'resolved') return
      const value = c.facts[estimateKey(id)]?.value
      if (typeof value !== 'string') return
      try {
        const { eta, blocked } = JSON.parse(value)
        return (!blocked || (blocked==='waiting_on_prior_job' && Date.parse(eta)>store.clock.now().getTime())) && typeof eta === 'string' && Number.isFinite(Date.parse(eta)) ? eta : undefined
      } catch {
        return
      }
    },
  }
}
