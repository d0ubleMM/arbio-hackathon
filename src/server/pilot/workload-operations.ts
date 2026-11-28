import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { CASE_CATEGORIES, type Team } from '../../core/contracts/common'
import type { NewEvent } from '../../core/contracts/events'
import { clusterToMerge } from '../../core/reconciler/incidents'
import { isConfirmed } from '../../core/contracts/facts'
import {
  asId,
  type BuildingId,
  type CaseId,
  type QuestionId,
  type StaffId,
  type TicketId,
} from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import type { PilotStore } from './store'

export const workloadTeams = [
  'guest_comms',
  'local_ops',
  'maintenance',
  'cleaning',
  'central_ops',
  'guest_experience',
  'finance',
] as const
export const workloadTaskKinds = [
  'inspect_hot_water',
  'contact_building_management',
  'arrange_repair',
  'schedule_cleaning',
  'prepare_arrival',
  'update_guest',
  'review_payment',
  'coordinate_access',
  'review_capacity',
  'follow_up',
] as const
const team = z.enum(workloadTeams)
const id = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/)
  .refine((s) => !Object.hasOwn(Object.prototype, s))
const time = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString())
const ownerFields = { team, memberId: id.optional() }
const owner = z.strictObject(ownerFields)
type Owner = z.infer<typeof owner>
const actionFields = {
  taskKind: z.enum(workloadTaskKinds),
  ...ownerFields,
  caseId: id.optional(),
  ticketId: id.optional(),
  dueAt: time.optional(),
}
const action = z.strictObject(actionFields)
type Action = z.infer<typeof action>
const decision = z.enum(['approve', 'reject', 'defer'])
const minute = z.enum([
  'capacity_reviewed',
  'priorities_agreed',
  'coverage_gap',
  'building_incident_discussed',
  'actions_assigned',
  'follow_up_required',
])
const expectedRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const changeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('assign'), itemId: id, expectedRevision, ...ownerFields }),
  z.strictObject({ kind: z.literal('complete'), itemId: id }),
  z.strictObject({ kind: z.literal('decide'), itemId: id, expectedRevision, decision }),
])
type Change = z.infer<typeof changeSchema>
export const meetingImportSchema = z.strictObject({
  kind: z.literal('meeting'),
  requestId: id,
  meetingId: id,
  expectedRevision: expectedRevision.optional(),
  reserveCapacity: z.boolean().optional(),
  startedAt: time,
  endedAt: time.optional(),
  participants: z.array(owner).min(1).max(32),
  actions: z.array(action.extend({sourceTaskId:id.optional()})).max(32).default([]),
  expectedItemRevisions: z.record(id, expectedRevision).optional(),
  minutes: z.array(minute).max(12).default([]),
  changes: z.array(changeSchema).max(32).default([]),
  transcript: z.string().max(12_000).optional(),
})
export type MeetingImport = z.input<typeof meetingImportSchema>
const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('assign'), requestId: id, itemId: id, expectedRevision, ...ownerFields }),
  z.strictObject({ kind: z.literal('decide'), requestId: id, itemId: id, expectedRevision, decision }),
  z.strictObject({ kind: z.literal('task'), requestId: id, ...actionFields }),
  z.strictObject({ kind: z.literal('complete'), requestId: id, itemId: id }),
  meetingImportSchema,
])
export class WorkloadOperationError extends Error {
  constructor(readonly status: 400 | 404 | 409) {
    super('Workload operation could not be applied')
  }
}
type Task = Action & { id: string; createdAt: string; status: 'open' | 'completed' | 'superseded'; meetingId?: string }
type Meeting = {
  revision: number
  importedBy: string
  reserveCapacity: boolean
  actions: Action[]
  id: string
  createdAt: string
  startedAt: string
  endedAt?: string
  participants: Owner[]
  minutes: z.infer<typeof minute>[]
  taskIds: string[]
  team: Team
}
type Incident = Owner & {
  id: string
  buildingId: BuildingId
  caseIds: CaseId[]
  ticketIds: TicketId[]
  kind: string
  source: 'shared_engine' | 'pilot'
  confidence: 'probable' | 'corroborated'
  status: 'open' | 'completed'
  createdAt: string
}
type Assignment = Owner & { itemId: string }
type Decision = Owner & { itemId: string; decision: z.infer<typeof decision>; at: string; by: string }
type Recorded = (
  | { kind: 'task' | 'revise'; task: Task; previous?: Owner }
  | { kind: 'meeting'; meeting: Omit<Meeting,'revision'|'importedBy'|'reserveCapacity'|'actions'> & Partial<Pick<Meeting,'revision'|'reserveCapacity'|'actions'>> }
  | { kind: 'assign'; assignment: Assignment; previous?: Owner }
  | { kind: 'decide'; decision: Decision }
  | { kind: 'complete' | 'supersede'; itemId: string; team: Team }
  | { kind: 'incident'; incident: Incident }
) & { meetingId?: string }
type Audit = Owner & {
  id: string
  itemId: string
  by: string
  at: string
  action: string
  meetingId?: string
  fromTeam?: Team
  fromMemberId?: string
  decision?: z.infer<typeof decision>
}
type Entry = { seq: number; at: string; by: string; record: Recorded }
const meetingIntegration = 'integration:meeting-notes' as const
const auditActor = (by: string) => by === 'integration-meeting-import' ? meetingIntegration : by
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const canonicalMeetingId = (sourceId: string) => 'meeting_' + digest(sourceId).slice(0,24)
export function meetingForSource<T extends {id:string}>(meetings: readonly T[], sourceId: string): T | undefined {
  const canonicalId = canonicalMeetingId(sourceId)
  return meetings.find(meeting => meeting.id === sourceId || meeting.id === canonicalId)
}

/** Local, append-only operations. Neither minutes nor task assignments enter the guest knowledge/model context.
 * Called inside the pilot store's existing SQLite write transaction alongside any ticket/office domain events. */
export function createWorkloadJournal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_workload_events (
    seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, record TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS pilot_workload_receipts (
    command TEXT PRIMARY KEY, signature TEXT NOT NULL
  ) WITHOUT ROWID`)
  const append = db.prepare('INSERT INTO pilot_workload_events(at,actor,record) VALUES(?,?,?)')
  const receipt = db.prepare('SELECT signature FROM pilot_workload_receipts WHERE command=?')
  const remember = db.prepare('INSERT INTO pilot_workload_receipts(command,signature) VALUES(?,?)')
  const all = db.prepare('SELECT seq,at,actor,record FROM pilot_workload_events ORDER BY seq')
  const sequence = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM pilot_workload_events')
  return {
    revision() {
      return Number(sequence.get()?.seq ?? 0)
    },
    entries(): Entry[] {
      return all.all().map((e) => ({
        seq: Number(e.seq),
        at: String(e.at),
        by: String(e.actor),
        record: JSON.parse(String(e.record)) as Recorded,
      }))
    },
    seen(key: string, signature: string) {
      const prior = receipt.get(key)
      if (prior && prior.signature !== signature) throw new WorkloadOperationError(409)
      return Boolean(prior)
    },
    commit(key: string, signature: string, at: string, by: string, records: Recorded[]) {
      if (!db.isTransaction) throw new Error('Workload changes require the pilot transaction')
      for (const record of records) append.run(at, by, JSON.stringify(record))
      remember.run(key, signature)
    },
  }
}

function uniqueParticipants(participants: Owner[]) {
  return [...new Map(participants.map(p => [JSON.stringify([p.team,p.memberId]), p])).values()]
}
function actionFieldsOf(task: Action): Action {
  const { taskKind, team, memberId, caseId, ticketId, dueAt } = task
  return { taskKind, team, memberId, caseId, ticketId, dueAt }
}
function projection(entries: Entry[]) {
  const tasks = new Map<string, Task>(),
    meetings = new Map<string, Meeting>(),
    incidents = new Map<string, Incident>()
  const assignments = new Map<string, Assignment>(),
    decisions = new Map<string, Decision>(),
    audit: Audit[] = []
  const itemRevisions: Record<string, number> = Object.create(null)
  const originalActions = new Map<string, Action>()
  for (const { seq, at, by: savedActor, record } of entries) {
    const by = auditActor(savedActor)
    let itemId: string, responsible: Owner
    switch (record.kind) {
      case 'revise':
      case 'task':
        itemId = record.task.id
        responsible = record.task
        tasks.set(itemId, record.task)
        originalActions.set(itemId, actionFieldsOf(record.task))
        break
      case 'meeting':
        itemId = record.meeting.id
        responsible = record.meeting
        meetings.set(itemId, {
          ...record.meeting, revision: record.meeting.revision ?? 1, importedBy: by,
          reserveCapacity: by !== meetingIntegration && record.meeting.reserveCapacity === true,
          participants: uniqueParticipants(record.meeting.participants), actions: record.meeting.actions ?? [],
        })
        break
      case 'incident':
        itemId = record.incident.id
        responsible = record.incident
        incidents.set(itemId, record.incident)
        break
      case 'assign': {
        const a = record.assignment
        itemId = a.itemId
        responsible = a
        // Map.set preserves the first insertion position. A new write must follow other targets.
        assignments.delete(itemId)
        assignments.set(itemId, a)
        const task = tasks.get(itemId)
        if (task) tasks.set(itemId, { ...task, team: a.team, memberId: a.memberId })
        break
      }
      case 'decide':
        itemId = record.decision.itemId
        responsible = record.decision
        decisions.set(itemId, { ...record.decision, by })
        break
      case 'supersede':
      case 'complete': {
        itemId = record.itemId
        responsible = assignments.get(itemId) ?? { team: record.team }
        const task = tasks.get(itemId)
        if (task) tasks.set(itemId, { ...task, status: record.kind === 'complete' ? 'completed' : 'superseded' })
        break
      }
    }
    if (['assign','decide','complete','revise','supersede'].includes(record.kind)) itemRevisions[itemId] = seq
    audit.push({
      id: 'op-' + seq,
      at,
      by,
      itemId,
      team: responsible.team,
      memberId: responsible.memberId,
      action: record.kind,
      meetingId: record.meetingId ?? (record.kind === 'task' ? record.task.meetingId : undefined),
      ...((record.kind === 'assign' || record.kind === 'revise') && record.previous
        ? { fromTeam: record.previous.team, fromMemberId: record.previous.memberId }
        : {}),
      ...(record.kind === 'decide' ? { decision: record.decision.decision } : {}),
    })
  }
  for (const meeting of meetings.values()) {
    if (!meeting.actions.length && meeting.taskIds.length) meeting.actions = meeting.taskIds.flatMap(id => originalActions.get(id) ?? [])
  }
  for (const [id, incident] of incidents) {
    const assigned = assignments.get(id)
    if (assigned) incidents.set(id, { ...incident, team: assigned.team, memberId: assigned.memberId })
  }
  return {
    itemRevisions,
    tasks: [...tasks.values()],
    meetings: [...meetings.values()],
    incidents: [...incidents.values()],
    assignments: [...assignments.values()],
    decisions: [...decisions.values()],
    audit: audit.reverse(),
  }
}
type View = ReturnType<typeof projection>
type OwnerSuggestion = {
  itemId: TicketId
  team: Team
  sampleCount: number
  exampleTicketId: TicketId
  source: 'reviewed_history'
}

const extractedTasks: readonly { kind: Action['taskKind']; team: Team; match: RegExp }[] = [
  {
    kind: 'contact_building_management',
    team: 'local_ops',
    match: /contact (?:the )?building management|hausverwaltung (?:kontaktieren|anrufen)/i,
  },
  {
    kind: 'inspect_hot_water',
    team: 'maintenance',
    match: /inspect (?:the )?hot water|warmwasser(?:anlage)? (?:kontrollieren|prüfen)/i,
  },
  {
    kind: 'schedule_cleaning',
    team: 'cleaning',
    match: /schedule (?:the )?cleaning|reinigung (?:einplanen|organisieren)/i,
  },
  { kind: 'update_guest', team: 'guest_comms', match: /update (?:the )?guests?|gäste? informieren/i },
  { kind: 'review_capacity', team: 'central_ops', match: /review (?:the )?capacity|kapazität(?:en)? prüfen/i },
]
function localActions(text: string): Action[] {
  const clauses = text.split(/[.!?;\n]+/)
  return extractedTasks
    .filter(({ match }) =>
      clauses.some(
        (c) => match.test(c) && !/\b(?:nicht|kein|vielleicht|falls|not|never|don't|no|might|if|whether)\b/i.test(c)
      )
    )
    .map((t) => ({ taskKind: t.kind, team: t.team }))
}

type Options = {
  directory?: Pick<Directory, 'getUnit' | 'getContractor' | 'getJob'>
  members?: readonly { id: string; team: Team; external?: boolean }[]
}
const hours = 3_600_000
const negatedLoss =
  /\b(?:no (?:problem|issue) (?:with )?(?:the )?hot water|hot water (?:is back|works)|warmwasser (?:geht|funktioniert) wieder|wieder warmes wasser|kein problem mit (?:dem )?warmwasser)\b/i
const hotLoss =
  /\b(?:no hot water|without hot water|hot water (?:is (?:cold|out)|has failed)|kein(?:e[sn]?)? (?:heißes|heisses|warmes) wasser|kein warmwasser|warmwasser (?:ist (?:ausgefallen|kalt)|fehlt)|(?:only|nur) (?:cold|kaltes) (?:water|wasser))\b/i
const atOne =
  /\b(?:only (?:the|in|at) (?:shower|sink)|just (?:the )?(?:shower|sink)|nur (?:in|an|unter|bei) (?:der |dem )?(?:dusche|waschbecken))\b/i
const atAll =
  /every (?:tap|faucet)|all (?:taps|fixtures)|throughout|whole (?:unit|apartment)|an allen (?:hähnen|wasserhähnen)|überall|ganzen wohnung/i
export function hotWaterEvidence(c: CaseState, directory: Pick<Directory, 'getUnit'> | undefined, now: number) {
  if (c.status === 'resolved' || (c.category !== null && c.category !== 'hot_water')) return
  const fact = (key: string) => (isConfirmed(c.facts[key]) ? c.facts[key].value : undefined)
  const where = fact('hot_water.where'),
    status = fact('hot_water.status')
  const unit = directory?.getUnit(c.unitId)
  if (unit && unit.buildingId !== c.buildingId) return
  const scope = fact('hot_water.scope') ?? unit?.attributes['hot_water.scope']
  if (
    scope === 'unit' ||
    unit?.attributes['hot_water.scope'] === 'unit' ||
    where === 'one_fixture' ||
    fact('hot_water.restored') === true ||
    ['runs_out', 'fluctuates'].includes(String(status))
  )
    return
  const last = c.transcript.findLast(
    (t) => t.from === 'guest' && (hotLoss.test(t.text) || negatedLoss.test(t.text) || atOne.test(t.text))
  )
  if (last && (negatedLoss.test(last.text) || atOne.test(last.text))) return
  const confirmed = status === 'none' && (where === 'everywhere' || scope === 'building')
  if (
    !confirmed &&
    (!last ||
      !hotLoss.test(last.text) ||
      (/shower|dusche|faucet|wasserhahn/i.test(last.text) && !atAll.test(last.text) && where !== 'everywhere'))
  )
    return
  const at = Date.parse(confirmed ? c.facts['hot_water.status'].at : last!.at)
  if (!Number.isFinite(at) || now - at > 12 * hours || at - now > 300_000) return
  return { c, at, central: scope === 'building' }
}
const closedTicket = (t: TicketState) =>
  t.status === 'closed' || t.status === 'declined' || t.status === 'done_unconfirmed' || Boolean(t.mergedInto)
function concreteWorker(ticket: TicketState) {
  const id = ticket.contractorId
  if (id !== 'pilot-operational-queue-' + ticket.team && id !== 'pilot-external-queue-' + ticket.team && id !== 'pilot-simulated-queue-' + ticket.team) return id
}
function rosterMember(options: Options, id: string) {
  return options.directory?.getContractor(asId(id)) ?? options.members?.find((m) => m.id === id)
}
function ticketBoardAssignments(view: View) {
  const result = new Map<string, Assignment>()
  const incidents = new Map(view.incidents.map((i) => [i.id, i.ticketIds]))
  for (const a of view.assignments) {
    for (const id of incidents.get(a.itemId) ?? [a.itemId]) result.set(id, a)
  }
  return result
}
function ticketOwner(ticket: TicketState, assignment: Assignment | undefined, options: Options): Owner {
  const worker = concreteWorker(ticket)
  if (worker) return { team: ticket.team, memberId: worker }
  if (assignment && (!ticket.contractorId || assignment.team === ticket.team) &&
      !(assignment.memberId && rosterMember(options, assignment.memberId)?.external)) return assignment
  return { team: ticket.team }
}
/** The shared engine's merged tickets and linked issues are authoritative even on a replay without pilot records. */
function withDomainIncidents(view: View, world: WorldState): View {
  const tickets = Object.values(world.tickets),
    incidents = [...view.incidents]
  function include(item: Incident) {
    const idx = incidents.findIndex(
      (i) =>
        i.buildingId === item.buildingId &&
        i.kind === item.kind &&
        (i.id === item.id || i.caseIds.some((id) => item.caseIds.includes(id)))
    )
    const old = idx < 0 ? undefined : incidents[idx]
    const id = old?.id ?? item.id
    const assignment = view.assignments.find((a) => a.itemId === id)
    const merged = {
      ...item,
      id,
      team: item.memberId ? item.team : (assignment?.team ?? item.team),
      memberId: item.memberId ?? (assignment ? assignment.memberId : old?.memberId),
      ticketIds: [...new Set([...(old?.ticketIds ?? []), ...item.ticketIds])].sort(),
      caseIds: [...new Set([...(old?.caseIds ?? []), ...item.caseIds])].sort(),
    }
    if (idx < 0) incidents.push(merged)
    else incidents[idx] = merged
  }
  for (const issue of Object.values(world.issues)) {
    if (!issue.buildingId || issue.unitId) continue
    const ids = Object.values(world.cases)
      .filter(
        (c) =>
          c.buildingId === issue.buildingId &&
          (issue.caseIds.includes(c.id) ||
            issue.reservationIds.includes(c.reservationId) ||
            issue.evidence.includes('case:' + c.id))
      )
      .map((c) => c.id)
    if (new Set(ids.map((id) => world.cases[id].unitId)).size < 2) continue
    include({
      id: 'incident_' + digest(['issue', issue.issueKey]).slice(0, 24),
      kind: issue.category,
      buildingId: issue.buildingId,
      caseIds: ids,
      ticketIds: [],
      team: 'local_ops',
      createdAt: issue.detectedAt,
      status: issue.status === 'open' ? 'open' : 'completed',
      confidence: 'corroborated',
      source: 'shared_engine',
    })
  }
  for (const t of tickets) {
    if (t.scope.level !== 'building' || t.mergedInto || t.caseIds.length < 2) continue
    const combined = tickets.filter((other) => other.mergedInto === t.id && other.team === t.team)
    if (!combined.length && new Set(t.caseIds.map((id) => world.cases[id]?.unitId)).size < 2) continue
    include({
      id: 'incident_' + digest(['ticket', t.id]).slice(0, 24),
      kind: t.category,
      buildingId: t.scope.buildingId,
      team: t.team,
      memberId: concreteWorker(t),
      caseIds: t.caseIds,
      ticketIds: [t.id, ...combined.map((x) => x.id)],
      createdAt: t.createdAt,
      status: closedTicket(t) ? 'completed' : 'open',
      confidence: 'corroborated',
      source: 'shared_engine',
    })
  }
  // An incident assignment also changes the owners shown for its constituent tickets.
  const itemRevisions = { ...view.itemRevisions }
  for (const incident of incidents) {
    const groupRevision = view.itemRevisions[incident.id] ?? 0
    itemRevisions[incident.id] = Math.max(groupRevision, ...incident.ticketIds.map(id => view.itemRevisions[id] ?? 0))
    if (groupRevision) for (const id of incident.ticketIds) itemRevisions[id] = Math.max(itemRevisions[id] ?? 0, groupRevision)
  }
  return { ...view, incidents, itemRevisions }
}
function resource(view: View, world: WorldState, itemId: string, options: Options): Owner {
  const task = view.tasks.find((t) => t.id === itemId),
    incident = view.incidents.find((i) => i.id === itemId)
  const ticket = world.tickets[asId<TicketId>(itemId)],
    cs = world.cases[asId<CaseId>(itemId)],
    q = world.questions[asId<QuestionId>(itemId)]
  const job = options.directory?.getJob(itemId)
  if (
    (task && task.status !== 'open') ||
    incident?.status === 'completed' ||
    (ticket && closedTicket(ticket)) ||
    cs?.status === 'resolved' ||
    (q && q.status !== 'open') ||
    (job && ['finished', 'cancelled'].includes(job.status))
  )
    throw new WorkloadOperationError(409)
  const found =
    task ??
    incident ??
    ticket ??
    q ??
    (cs
      ? { team: 'guest_comms' as const }
      : job
        ? { team: job.department === 'maintenance' ? ('maintenance' as const) : ('cleaning' as const) }
        : undefined)
  if (!found) throw new WorkloadOperationError(404)
  if (ticket) return ticketOwner(ticket, ticketBoardAssignments(view).get(ticket.id), options)
  if (incident) return incident
  return (
    view.assignments.find((a) => a.itemId === itemId) ?? {
      team: found.team,
      memberId: task?.memberId ?? (cs?.owner.kind === 'staff' ? cs.owner.staffId : undefined),
    }
  )
}

/** Use only resolved, earlier human-owned work at this building. A tie leaves the next manager to decide. */
function ownerSuggestions(world: WorldState, assignments: Map<string, Assignment>, options: Options): OwnerSuggestion[] {
  const knownCategories = new Set<string>(CASE_CATEGORIES.filter((c) => c !== 'other'))
  const history = new Map<string, { at: string; ticketId: TicketId; team: Team }[]>()
  const key = (t: TicketState) =>
    JSON.stringify([
      t.scope.buildingId,
      t.scope.level === 'building' ? 'building' : 'unit',
      t.category,
      t.derivedFrom.playbookId,
    ])
  for (const t of Object.values(world.tickets)) {
    if (
      t.mergedInto ||
      !knownCategories.has(t.category) ||
      (t.closedReason && !['guest_confirmed', 'staff_closed'].includes(t.closedReason))
    )
      continue
    const assignment = assignments.get(t.id)
    const assigned = assignment ?? (t.caseIds.length === 1 ? assignments.get(t.caseIds[0]) : undefined)
    if (!assigned) continue
    if ((assignment || t.contractorId) && ticketOwner(t, assignment, options).team !== assigned.team) continue
    const cases = t.caseIds.map((id) => world.cases[id])
    const completed =
      t.status === 'closed' && t.closedAt && ['guest_confirmed', 'staff_closed'].includes(t.closedReason ?? '')
        ? t.closedAt
        : cases.length &&
            cases.every(
              (c) => c?.status === 'resolved' && c.resolution.confirmedBy !== 'timeout' && c.resolution.resolvedAt
            )
          ? cases
              .map((c) => c.resolution.resolvedAt!)
              .sort()
              .at(-1)
          : undefined
    if (!completed) continue
    const k = key(t),
      prior = history.get(k) ?? []
    prior.push({ at: completed, ticketId: t.id, team: assigned.team })
    history.set(k, prior)
  }
  const output: OwnerSuggestion[] = []
  for (const t of Object.values(world.tickets)) {
    if (closedTicket(t) || assignments.has(t.id) || !knownCategories.has(t.category)) continue
    const examples = history.get(key(t))?.filter((e) => e.ticketId !== t.id && e.at <= t.createdAt)
    if (!examples?.length) continue
    const votes = new Map<Team, { count: number; exampleTicketId: TicketId }>()
    for (const e of examples.sort((a, b) => a.at.localeCompare(b.at)))
      votes.set(e.team, { count: (votes.get(e.team)?.count ?? 0) + 1, exampleTicketId: e.ticketId })
    const sorted = [...votes].sort((a, b) => b[1].count - a[1].count)
    const [team, winner] = sorted[0]
    if (winner.count * 2 <= examples.length) continue
    output.push({
      itemId: t.id,
      team,
      sampleCount: winner.count,
      exampleTicketId: winner.exampleTicketId,
      source: 'reviewed_history',
    })
  }
  return output
}

function humanActivity(store: PilotStore, world: WorldState) {
  const seen = new Map<string, Audit>()
  const types = new Set([
    'case.handed_over',
    'case.taken_over',
    'case.returned_to_agent',
    'question.answered',
    'ticket.updated',
    'ticket.scheduled',
    'ticket.work_reported',
    'case.resolved',
    'ticket.closed',
    'compensation.decided',
    'rule.decided',
    'ticket.accepted',
    'ticket.dispatch_requested',
    'ticket.dispatched',
    'ticket.merged',
    'plan.confirmed',
  ])
  for (const c of Object.values(world.cases))
    for (const e of store.engine.eventsOfCase(c.id)) {
      if (
        seen.has(e.id) ||
        !types.has(e.payload.type) ||
        (e.actor.kind !== 'staff' &&
          e.actor.kind !== 'contractor' &&
          !['case.handed_over', 'ticket.dispatch_requested', 'ticket.dispatched', 'ticket.merged'].includes(
            e.payload.type
          ))
      )
        continue
      const p = e.payload
      const itemId =
        p.type === 'ticket.merged'
          ? p.survivorTicketId
          : 'ticketId' in p && p.ticketId
            ? p.ticketId
            : 'questionId' in p && p.questionId
              ? p.questionId
              : c.id
      const team =
        world.tickets[asId<TicketId>(itemId)]?.team ?? world.questions[asId<QuestionId>(itemId)]?.team ?? 'guest_comms'
      seen.set(e.id, {
        id: e.id,
        at: e.at,
        by:
          e.actor.kind === 'staff'
            ? auditActor(e.actor.staffId)
            : e.actor.kind === 'contractor'
              ? e.actor.contractorId
              : e.payload.type === 'case.handed_over'
                ? 'case-routing'
                : 'ticket-system',
        itemId,
        team,
        action: e.payload.type,
      })
    }
  return [...seen.values()]
}

export function createWorkloadOperations(store: PilotStore, options: Options = {}) {
  const journal = store.workloadJournal
  function view(): View & { ownerSuggestions: OwnerSuggestion[]; ticketAssignments: Assignment[] } {
    const world = store.engine.world(),
      v = withDomainIncidents(projection(journal.entries()), world)
    const assignments = ticketBoardAssignments(v)
    return {
      ...v,
      ticketAssignments: Object.values(world.tickets).map((t) => {
        const owner = ticketOwner(t, assignments.get(t.id), options)
        return { itemId: t.id, team: owner.team, memberId: owner.memberId }
      }),
      ownerSuggestions: ownerSuggestions(world, assignments, options),
      audit: [...v.audit, ...humanActivity(store, world)].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 500),
    }
  }
  function validOwner(o: Owner) {
    if (!o.memberId) return
    if (/^(?:ai|agent|assistant|system|bot)$/i.test(o.memberId)) throw new WorkloadOperationError(400)
    const known = rosterMember(options, o.memberId)
    if (known) {
      if (known.team !== o.team) throw new WorkloadOperationError(400)
      return
    }
    throw new WorkloadOperationError(400)
  }
  function validateRouting(change: Extract<Change, {kind: 'assign'}>, current: View, world: WorldState) {
    const direct = world.tickets[asId<TicketId>(change.itemId)]
    const incident = current.incidents.find((i) => i.id === change.itemId)
    if (!direct && !incident) return
    const tickets = direct ? [direct] : incident!.ticketIds.map((id) => world.tickets[id]).filter((t) => t && !closedTicket(t))
    const external = change.memberId && rosterMember(options, change.memberId)?.external
    if (external && !tickets.length) throw new WorkloadOperationError(409)
    for (const ticket of tickets) {
      const worker = concreteWorker(ticket)
      if ((ticket.contractorId && change.team !== ticket.team) ||
          (worker && change.memberId !== worker) || (external && worker !== change.memberId)) {
        throw new WorkloadOperationError(409)
      }
    }
  }
  function linked(action: Action, world: WorldState): Action {
    validOwner(action)
    const cs = action.caseId && world.cases[asId<CaseId>(action.caseId)]
    const t = action.ticketId && world.tickets[asId<TicketId>(action.ticketId)]
    if ((action.caseId && !cs) || (action.ticketId && !t)) throw new WorkloadOperationError(404)
    if (cs && t && !t.caseIds.includes(cs.id)) throw new WorkloadOperationError(409)
    return { ...action, ...(!action.caseId && t && t.caseIds.length === 1 ? { caseId: t.caseIds[0] } : {}) }
  }
  interface MeetingReceipt {
    saved: true
    meetingId: string
    acceptedRevision: number
    revision: number
    taskIds: string[]
    itemRevisions: Record<string,number>
  }
  function receiptFor(id:string, acceptedRevision:number, actor:string): MeetingReceipt {
    const entries = journal.entries()
    const current = projection(entries)
    const meeting = current.meetings.find(m => m.id === id)
    const accepted = entries.find(e => e.record.kind === 'meeting' && e.record.meeting.id === id &&
      (e.record.meeting.revision ?? 1) === acceptedRevision)
    if (!meeting || accepted?.record.kind !== 'meeting') throw new WorkloadOperationError(409)
    // An exact retry may arrive after staff have edited the meeting. Only disclose tasks in the
    // caller's accepted version. A caller replaying another actor's receipt gets no task metadata.
    const taskIds = auditActor(accepted.by) === actor ? accepted.record.meeting.taskIds : []
    return {saved:true,meetingId:id,acceptedRevision,revision:meeting.revision,taskIds,
      itemRevisions:Object.fromEntries(taskIds.map(taskId => [taskId,current.itemRevisions[taskId] ?? 0]))}
  }
  async function execute(by: StaffId | typeof meetingIntegration, input: unknown, receiptOnly = false) {
    const parsed = commandSchema.safeParse(input)
    if (!parsed.success) throw new WorkloadOperationError(400)
    const cmd = parsed.data
    if (receiptOnly && cmd.kind !== 'meeting') throw new WorkloadOperationError(400)
    let saved: MeetingReceipt | undefined
    if (by === meetingIntegration && (cmd.kind !== 'meeting' || cmd.changes.length || cmd.reserveCapacity)) throw new WorkloadOperationError(400)
    const at = store.clock.now().toISOString()
    await store.transact((world) => {
      const history = journal.entries(),
        records: Recorded[] = [],
        domain: NewEvent[] = []
      const requestKey = 'request/' + digest([by, cmd.requestId])
      const baseView = withDomainIncidents(projection(history), world)
      let meetingId: string | undefined, previous: Meeting | undefined
      let key = requestKey
      const { requestId: _request, ...body } = cmd
      let normalized: unknown = body
      let actions: (Action & {sourceTaskId?:string})[] = []
      if (cmd.kind === 'meeting') {
        if (cmd.endedAt && cmd.endedAt <= cmd.startedAt) throw new WorkloadOperationError(400)
        cmd.participants = uniqueParticipants(cmd.participants)
        for (const p of cmd.participants) validOwner(p)
        previous = meetingForSource(baseView.meetings,cmd.meetingId)
        meetingId = previous?.id ?? canonicalMeetingId(cmd.meetingId)
        key = cmd.expectedRevision ? 'meeting-revision/' + meetingId + '/' + cmd.expectedRevision
          : 'meeting/' + digest(cmd.meetingId)
        actions = cmd.actions.length ? cmd.actions : localActions(cmd.transcript ?? '')
        normalized = {
          kind: 'meeting',
          meetingId: cmd.expectedRevision ? meetingId : cmd.meetingId,
          ...(cmd.expectedRevision ? {expectedRevision:cmd.expectedRevision} : {}),
          ...(cmd.reserveCapacity ? {reserveCapacity:true} : {}),
          ...(cmd.expectedItemRevisions ? {expectedItemRevisions:cmd.expectedItemRevisions} : {}),
          startedAt: cmd.startedAt,
          endedAt: cmd.endedAt,
          participants: cmd.participants,
          minutes: cmd.minutes,
          changes: cmd.changes,
          actions,
        }
      }
      const signature = digest(normalized)
      function finish() {
        if (receiptOnly && cmd.kind === 'meeting' && meetingId) saved = receiptFor(meetingId, (cmd.expectedRevision ?? 0) + 1, by)
        return domain
      }
      if (journal.seen(requestKey, signature)) return finish()
      if (key !== requestKey && journal.seen(key, signature)) {
        journal.commit(requestKey, signature, at, by, [])
        return finish()
      }
      if (cmd.kind === 'meeting') {
        if ((previous?.revision ?? 0) !== (cmd.expectedRevision ?? 0)) throw new WorkloadOperationError(409)
        if (previous && by === meetingIntegration && previous.importedBy !== meetingIntegration) throw new WorkloadOperationError(409)
        const now = Date.parse(at), start = Date.parse(cmd.startedAt), end = cmd.endedAt ? Date.parse(cmd.endedAt) : undefined
        if (by === meetingIntegration && (end ?? start) > now + 5 * 60_000) throw new WorkloadOperationError(400)
        if (cmd.reserveCapacity && (end === undefined || end - start > 8 * 3_600_000 || start > now + 30 * 86_400_000))
          throw new WorkloadOperationError(400)
      }
      function applyChange(change: Change, meetingId?: string) {
        if (by === meetingIntegration) throw new WorkloadOperationError(400)
        const pending = records.map((r, i) => ({ seq: history.length + i + 1, by, at, record: r }))
        const current = withDomainIncidents(projection([...history, ...pending]), world)
        const old = resource(current, world, change.itemId, options)
        // All changes in a single atomic request share the same observed board snapshot.
        if (change.kind !== 'complete' && change.expectedRevision !== (baseView.itemRevisions[change.itemId] ?? 0))
          throw new WorkloadOperationError(409)
        if (change.kind === 'assign') {
          validOwner(change)
          validateRouting(change, current, world)
          records.push({
            kind: 'assign',
            meetingId,
            previous: { team: old.team, memberId: old.memberId },
            assignment: { itemId: change.itemId, team: change.team, memberId: change.memberId },
          })
        } else if (change.kind === 'complete') {
          if (!current.tasks.some((t) => t.id === change.itemId)) throw new WorkloadOperationError(400)
          records.push({ kind: 'complete', meetingId, itemId: change.itemId, team: old.team })
        } else {
          const q = world.questions[asId<QuestionId>(change.itemId)]
          if (q && q.subject.kind !== 'free' && change.decision !== 'defer') throw new WorkloadOperationError(409)
          records.push({
            kind: 'decide',
            meetingId,
            decision: {
              itemId: change.itemId,
              decision: change.decision,
              team: old.team,
              memberId: old.memberId,
              at,
              by,
            },
          })
          if (q && change.decision !== 'defer')
            domain.push({
              actor: { kind: 'staff', staffId: by },
              payload: {
                type: 'question.answered',
                questionId: q.id,
                staffId: by,
                via: 'tap',
                answerText: change.decision,
                understoodAs: change.decision,
                decision: change.decision,
                store: { as: 'none', scope: { level: 'case' } },
              },
            })
        }
      }
      if (cmd.kind === 'task' || cmd.kind === 'meeting') {
        if (cmd.kind === 'task')
          actions = [
            action.parse(Object.fromEntries(Object.entries(cmd).filter(([k]) => k !== 'kind' && k !== 'requestId'))),
          ]
        const sourceActions = actions.map(actionFieldsOf)
        type Prior = { id: string; source: Action; signature: string; listed: boolean }
        const remaining: Prior[] = []
        if (previous) {
          if (previous.actions.length !== previous.taskIds.length) throw new WorkloadOperationError(409)
          const sources = new Map<string,Action>()
          const listed = new Set(previous.taskIds)
          for (const entry of history) {
            const r = entry.record
            if (r.kind === 'task' && r.task.meetingId === previous.id) sources.set(r.task.id,actionFieldsOf(r.task))
            if (r.kind === 'meeting' && r.meeting.id === previous.id)
              r.meeting.actions?.forEach((source,i) => sources.set(r.meeting.taskIds[i],source))
          }
          previous.actions.forEach((source,i) => remaining.push({id:previous.taskIds[i],source,signature:digest(actionFieldsOf(source)),listed:true}))
          for (const task of baseView.tasks) {
            const source = sources.get(task.id)
            if (task.meetingId === previous.id && !listed.has(task.id) && task.status === 'completed' && source)
              remaining.push({id:task.id,source,signature:digest(actionFieldsOf(source)),listed:false})
          }
        }
        const effective = sourceActions.map(a => actionFieldsOf(linked(a,world)))
        const matches: (Prior | undefined)[] = Array(actions.length)
        function take(i:number,index:number) {
          if (index >= 0) matches[i] = remaining.splice(index,1)[0]
        }
        // Reserve every explicit/exact row before inferring an edit. A new similar action listed
        // first must never consume a completed or assigned task that a later row identifies exactly.
        for (const [i,a] of actions.entries()) {
          if (!a.sourceTaskId) continue
          const index = remaining.findIndex(prior => prior.id === a.sourceTaskId)
          if (index < 0) throw new WorkloadOperationError(409)
          take(i,index)
        }
        for (const [i,a] of sourceActions.entries()) {
          if (!matches[i]) take(i,remaining.findIndex(prior => prior.signature === digest(a)))
        }
        for (const [i,a] of effective.entries()) {
          if (!matches[i]) take(i,remaining.findIndex(prior => prior.signature === digest(a)))
        }
        for (const [i,a] of sourceActions.entries()) {
          if (matches[i]) continue
          const same = remaining.filter(prior => prior.listed && prior.source.taskKind === a.taskKind &&
            prior.source.ticketId === a.ticketId && prior.source.caseId === a.caseId)
          if (same.length > 1) throw new WorkloadOperationError(409)
          if (same.length) take(i,remaining.indexOf(same[0]))
        }
        const additions: string[] = []
        const touchedRevision = (id:string) => {
          const actual = baseView.itemRevisions[id] ?? 0
          const expected = cmd.kind === 'meeting' ? cmd.expectedItemRevisions?.[id] : undefined
          if (actual !== (expected ?? 0)) throw new WorkloadOperationError(409)
          return actual
        }
        const tasks: Recorded[] = []
        const taskIds = sourceActions.map((a,i) => {
          const prior = matches[i], fields = effective[i]
          if (prior) {
            if (prior.signature === digest(a) || prior.signature === digest(fields)) return prior.id
            touchedRevision(prior.id)
            const existing = baseView.tasks.find(t => t.id === prior.id)!
            const assigned = baseView.assignments.some(owner => owner.itemId === prior.id)
            const decided = baseView.decisions.some(decision => decision.itemId === prior.id)
            if (by === meetingIntegration && (assigned || decided || existing.status !== 'open')) throw new WorkloadOperationError(409)
            const newSubject = prior.source.taskKind !== a.taskKind || existing.ticketId !== fields.ticketId || existing.caseId !== fields.caseId
            if (newSubject && existing.status !== 'open') throw new WorkloadOperationError(409)
            const owner = assigned || decided || existing.status !== 'open' ? {team:existing.team,memberId:existing.memberId} : {}
            tasks.push({kind:'revise',meetingId,previous:{team:existing.team,memberId:existing.memberId},task:{...existing,...fields,...owner}})
            return prior.id
          }
          const id = 'task_' + digest([key,i]).slice(0,24)
          additions.push(id)
          tasks.push({kind:'task',task:{...fields,id,createdAt:at,status:'open',...(meetingId ? {meetingId} : {})}})
          return id
        })
        for (const {id,listed} of remaining) {
          if (!listed) continue
          const old = baseView.tasks.find(t => t.id === id)
          if (!old) continue
          if (old.status !== 'open') {
            // An old integration omitting row IDs cannot turn previously completed work into a new task.
            if (additions.length) touchedRevision(id)
            continue
          }
          const rev = touchedRevision(id)
          if (by === meetingIntegration && rev && (baseView.assignments.some(a=>a.itemId===id) || baseView.decisions.some(d=>d.itemId===id)))
            throw new WorkloadOperationError(409)
          records.push({kind:'supersede',itemId:id,team:old.team,meetingId})
        }
        if (cmd.kind === 'meeting' && meetingId)
          records.push({
            kind: 'meeting',
            meeting: {
              id: meetingId, revision: (previous?.revision ?? 0) + 1,
              reserveCapacity: cmd.reserveCapacity === true,
              startedAt: cmd.startedAt, endedAt: cmd.endedAt,
              team: cmd.participants[0].team, createdAt: previous?.createdAt ?? at,
              participants: cmd.participants, minutes: cmd.minutes, taskIds, actions: sourceActions,
            },
          })
        records.push(...tasks)
        if (cmd.kind === 'meeting') {
          const seen = new Set<string>()
          for (const change of cmd.changes) {
            const key = change.kind + '/' + change.itemId
            if (seen.has(key)) throw new WorkloadOperationError(400)
            seen.add(key)
            applyChange(change, meetingId)
          }
        }
      } else applyChange(cmd)
      journal.commit(key, signature, at, by, records)
      if (key !== requestKey) journal.commit(requestKey, signature, at, by, [])
      return finish()
    })
    return saved
  }
  async function persistMeeting(by: StaffId | typeof meetingIntegration, input: unknown) {
    const receipt = await execute(by, input, true)
    if (!receipt) throw new WorkloadOperationError(409)
    return receipt
  }
  async function syncIncidents() {
    await store.transact((world) => {
      const at = store.clock.now().toISOString(),
        now = Date.parse(at),
        v = withDomainIncidents(projection(journal.entries()), world)
      const events: NewEvent[] = [],
        matches = new Map<BuildingId, NonNullable<ReturnType<typeof hotWaterEvidence>>[]>()
      for (const c of Object.values(world.cases)) {
        const found = hotWaterEvidence(c, options.directory, now)
        if (found) {
          const group = matches.get(c.buildingId) ?? []
          group.push(found)
          matches.set(c.buildingId, group)
        }
      }
      function save(i: Incident) {
        const signature = digest(i),
          key = 'incident/' + signature
        if (!journal.seen(key, signature))
          journal.commit(key, signature, at, 'building-monitor', [{ kind: 'incident', incident: i }])
      }
      for (const i of v.incidents.filter((i) => i.status === 'open' && i.source === 'pilot')) {
        if (i.caseIds.every((id) => !world.cases[id] || world.cases[id].status === 'resolved'))
          save({ ...i, status: 'completed' })
      }
      for (const [buildingId, group] of matches) {
        group.sort((a, b) => a.at - b.at || a.c.id.localeCompare(b.c.id))
        const old = v.incidents.find(
          (i) =>
            i.status === 'open' &&
            i.kind === 'hot_water' &&
            i.buildingId === buildingId &&
            group.some((g) => i.caseIds.includes(g.c.id))
        )
        const ids = group.map((g) => g.c.id)
        const allTickets = Object.values(world.tickets)
        const sameIssue = (t: TicketState) =>
          t.category === 'hot_water' &&
          t.scope.buildingId === buildingId &&
          t.caseIds.every((id) => ids.includes(id) || old?.caseIds.includes(id))
        const communal = allTickets.find(
          (t) => !closedTicket(t) && t.scope.level === 'building' && sameIssue(t) && t.caseIds.length >= 2
        )
        if (!old && new Set(group.map((g) => g.c.unitId)).size < (communal ? 2 : 3)) continue
        const incidentId = old?.id ?? 'incident_' + digest([buildingId, 'hot_water', ids[0]]).slice(0, 24)
        const relevant = allTickets.filter((t) => sameIssue(t) && (!closedTicket(t) || old?.ticketIds.includes(t.id)))
        const eligible = relevant.filter((t) => t.team === (communal?.team ?? 'maintenance'))
        const knownCentral = group.every((g) => g.central) || Boolean(communal)
        // Only merge uncommitted communal work. Separate flat entry permissions, appointments,
        // external dispatches and different maintenance rules keep their original ticket and crew.
        if (knownCentral) {
          const centralCases = new Set([
            ...group.filter((g) => g.central).map((g) => g.c.id),
            ...(communal?.caseIds ?? []),
          ])
          const sameRule = new Map<string, TicketState[]>()
          for (const t of eligible) {
            if (
              t.needsAccess ||
              t.window ||
              t.reports.length ||
              closedTicket(t) ||
              !t.caseIds.every((id) => centralCases.has(id))
            )
              continue
            const rule = JSON.stringify([
              t.team,
              t.derivedFrom.playbookId,
              t.derivedFrom.playbookVersion,
              // In this specific playbook the workRuleId is the individual guest's approval ID.
              // Each separate approval remains in its source ledger after the central job is grouped.
              t.derivedFrom.playbookId === 'pilot_guest_plan' ? 'central_hot_water' : t.derivedFrom.workRuleId,
            ])
            const list = sameRule.get(rule) ?? []
            list.push(t)
            sameRule.set(rule, list)
          }
          for (const group of sameRule.values()) {
            group.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
            const cluster =
              communal && group.some((t) => t.id === communal.id)
                ? { survivor: communal, merged: group.filter((t) => t.id !== communal.id) }
                : clusterToMerge(group, 3, 12)
            if (!cluster) continue
            const merge = cluster.merged.filter(
              (t) =>
                t.status === 'open' &&
                !t.externalId &&
                !t.contractorId &&
                !t.caseIds.some((id) =>
                  Object.keys(world.cases[id]?.facts ?? {}).some((k) => k.startsWith('pilot.ticket_submit.'))
                )
            )
            if (!merge.length) continue
            events.push({
              actor: { kind: 'system', component: 'building-monitor' },
              payload: {
                type: 'ticket.merged',
                survivorTicketId: cluster.survivor.id,
                mergedTicketIds: merge.map((t) => t.id),
                scope: { level: 'building', buildingId },
                reason: 'Compatible reports from separate units indicate a shared hot-water interruption.',
              },
            })
          }
        }
        const i: Incident = {
          id: incidentId,
          kind: 'hot_water',
          buildingId,
          source: 'pilot',
          confidence: knownCentral ? 'corroborated' : 'probable',
          team: old?.team ?? communal?.team ?? 'local_ops',
          caseIds: [...new Set([...(old?.caseIds ?? []), ...ids])].sort(),
          ticketIds: [...new Set([...(old?.ticketIds ?? []), ...eligible.map((t) => t.id)])].sort(),
          status: 'open',
          createdAt: old?.createdAt ?? at,
        }
        if (
          !old ||
          i.confidence !== old.confidence ||
          i.caseIds.join() !== old.caseIds.join() ||
          i.ticketIds.join() !== old.ticketIds.join()
        )
          save(i)
      }
      return events
    })
    return view()
  }
  return {
    view,
    apply: async (staffId: StaffId, input: unknown) => { await execute(staffId,input); return view() },
    importMeeting: async (input: unknown) => { await execute(meetingIntegration,input); return view() },
    staffMeetingReceipt: (staffId:StaffId,input:unknown) => persistMeeting(staffId,input),
    importMeetingReceipt: (input:unknown) => persistMeeting(meetingIntegration,input),
    syncIncidents,
  }
}
