import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
  type ContractorId,
  type StaffId,
  type TicketId,
  type UnitId,
} from '../../core/contracts/ids'
import type { NewEvent } from '../../core/contracts/events'
import { opened, questionAsked, ticketCreated } from '../../core/state/fixtures'
import { openPilotStore, type PilotStore } from './store'
import { createWorkloadOperations } from './workload-operations'
import { createDirectory } from '../directory'
import { loadPilotReference } from './reference'
import { createWorkloadService } from './workload-service'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const manager = asId<StaffId>('manager_1'),
  reviewer = asId<StaffId>('staff_2')
const staff = { kind: 'staff', staffId: manager } as const
const options = {
  members: [
    { id: 'member_1', team: 'local_ops' as const },
    { id: 'member_2', team: 'central_ops' as const },
  ],
}
function fixture() {
  const store = openPilotStore(':memory:')
  cleanups.push(() => store.close())
  return { store, ops: createWorkloadOperations(store, options) }
}
const building = asId<BuildingId>('building-A')
async function report(
  store: PilotStore,
  n: number,
  settings: {
    building?: BuildingId
    unit?: string
    text?: string
    scope?: string
    pilotPlan?: boolean
    rule?: string
    ticket?: boolean
    access?: boolean
  } = {}
) {
  const unitId = asId<UnitId>(settings.unit ?? 'unit-' + n),
    buildingId = settings.building ?? building
  const id = asId<CaseId>('case-' + n),
    ticketId = asId<TicketId>('ticket-' + n)
  const at = isoTime(store.clock.now())
  const cs = opened(id, { unitId, buildingId, reservationId: asId('stay-' + n) })
  const guest = { kind: 'guest' as const, reservationId: cs.reservationId }
  const events: NewEvent[] = [
    { actor: guest, payload: cs },
    {
      actor: guest,
      payload: {
        type: 'guest.message_received',
        caseId: id,
        messageId: asId('message-' + n),
        mediaIds: [],
        via: 'chat',
        text: settings.text ?? 'There is no hot water at any tap.',
      },
    },
    {
      actor: staff,
      payload: {
        type: 'case.classified',
        caseId: id,
        category: 'hot_water',
        playbookId: 'hot_water',
        model: { provider: 'test', model: 'local' },
        confidence: 1,
      },
    },
  ]
  if (settings.scope)
    events.push({
      actor: staff,
      payload: {
        type: 'facts.asserted',
        caseId: id,
        source: 'staff_answer',
        assertions: [{ key: 'hot_water.scope', value: settings.scope, provenance: 'staff_stated', at }],
      },
    })
  if (settings.ticket)
    events.push({
      actor: staff,
      payload: ticketCreated(ticketId, [id], {
        scope: { level: 'unit', unitId, buildingId },
        category: 'hot_water',
        needsAccess: settings.access ?? false,
        derivedFrom: settings.pilotPlan
          ? { playbookId: 'pilot_guest_plan', playbookVersion: 1, workRuleId: 'approved-plan-' + n }
          : { playbookId: 'hot_water', playbookVersion: 2, workRuleId: settings.rule ?? 'central_hot_water' },
      }),
    })
  await store.engine.submit(events)
  return { id, ticketId }
}

test('creates and reassigns a real linked task, records decisions and retains authenticated actors across retries', async () => {
  const { store, ops } = fixture()
  const { id, ticketId } = await report(store, 1, { ticket: true })
  const create = {
    kind: 'task',
    requestId: 'r1',
    taskKind: 'arrange_repair',
    ticketId,
    team: 'local_ops',
    memberId: 'member_1',
  }
  const first = await ops.apply(manager, create)
  const itemId = first.tasks[0].id
  expect(first.tasks[0]).toMatchObject({ caseId: id, ticketId, memberId: 'member_1', status: 'open' })
  await Promise.all([ops.apply(manager, create), ops.apply(manager, create)])
  expect(store.workloadJournal.revision()).toBe(1)
  await expect(ops.apply(manager, { ...create, team: 'cleaning' })).rejects.toMatchObject({ status: 409 })
  await expect(
    ops.apply(manager, { kind: 'assign', expectedRevision: 0, requestId: 'invalid', itemId, memberId: 'member_1', team: 'finance' })
  ).rejects.toMatchObject({ status: 400 })
  await expect(
    ops.apply(manager, { kind: 'assign', expectedRevision: 0, requestId: 'invalid', itemId, memberId: 'AI', team: 'finance' })
  ).rejects.toMatchObject({ status: 400 })
  await ops.apply(reviewer, { kind: 'assign', expectedRevision: 0, requestId: 'r2', itemId, team: 'central_ops', memberId: 'member_2' })
  await ops.apply(manager, { kind: 'decide', expectedRevision: ops.view().itemRevisions[itemId], requestId: 'r3', itemId, decision: 'defer' })
  const v = await ops.apply(reviewer, { kind: 'complete', requestId: 'r4', itemId })
  expect(v.tasks[0]).toMatchObject({ status: 'completed', team: 'central_ops', memberId: 'member_2' })
  expect(v.decisions[0]).toMatchObject({ decision: 'defer', by: manager, team: 'central_ops' })
  expect(v.audit.filter((a) => a.itemId === itemId).map((a) => [a.action, a.by])).toEqual([
    ['complete', reviewer],
    ['decide', manager],
    ['assign', reviewer],
    ['task', manager],
  ])
  await expect(ops.apply(manager, { kind: 'assign', expectedRevision: 0, requestId: 'r5', itemId, team: 'finance' })).rejects.toMatchObject({
    status: 409,
  })
})

test('replays a structured meeting atomically and stores only known participants and safe minutes, decisions and actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workload-meeting-')),
    file = join(dir, 'db')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let store = openPilotStore(file)
  cleanups.push(() => store.close())
  let ops = createWorkloadOperations(store, options)
  const { ticketId } = await report(store, 1, { ticket: true })
  const input = {
    kind: 'meeting',
    requestId: 'r1',
    meetingId: 'provider-record-204',
    startedAt: '2026-11-28T08:00:00Z',
    endedAt: '2026-11-28T08:30:00Z',
    participants: [{ team: 'local_ops', memberId: 'member_1' }],
    minutes: ['coverage_gap'],
    transcript: 'Private Person lives on Private Street. Phone 555-8122. Do not schedule cleaning.',
    actions: [{ taskKind: 'inspect_hot_water', team: 'maintenance', ticketId }],
    changes: [
      { kind: 'assign', expectedRevision: 0, itemId: ticketId, team: 'local_ops', memberId: 'member_1' },
      { kind: 'decide', expectedRevision: 0, itemId: ticketId, decision: 'approve' },
    ],
  }
  const v = await ops.apply(manager, input)
  expect(v.meetings[0]).toMatchObject({ team: 'local_ops', minutes: ['coverage_gap'], taskIds: [v.tasks[0].id] })
  expect(v.decisions[0]).toMatchObject({ itemId: ticketId, team: 'local_ops', decision: 'approve', by: manager })
  expect(v.audit.find((e) => e.action === 'assign')).toMatchObject({
    fromTeam: 'maintenance',
    team: 'local_ops',
    meetingId: v.meetings[0].id,
    by: manager,
  })
  expect(v.assignments[0]).toMatchObject({ team: 'local_ops', memberId: 'member_1' })
  expect(JSON.stringify(store.workloadJournal.entries())).not.toMatch(
    /Private Person|Private Street|555-8122|provider-record-204/
  )
  await ops.apply(reviewer, { ...input, requestId: 'resend' })
  await expect(ops.apply(manager, { ...input, minutes: ['priorities_agreed'] })).rejects.toMatchObject({ status: 409 })
  const revision = store.workloadJournal.revision()
  await expect(
    ops.apply(manager, {
      ...input,
      meetingId: 'invalid',
      requestId: 'invalid',
      changes: [{ kind: 'assign', expectedRevision: 0, itemId: 'unknown', team: 'cleaning' }],
    })
  ).rejects.toMatchObject({ status: 404 })
  expect(store.workloadJournal.revision()).toBe(revision)
  store.close()
  store = openPilotStore(file)
  ops = createWorkloadOperations(store, options)
  expect(ops.view().meetings).toEqual(v.meetings)
  expect(ops.view().tasks).toEqual(v.tasks)
  expect(ops.view().audit.length).toBe(v.audit.length)
})

test('locally extracts known meeting actions, excludes negated actions, validates links and empty meetings', async () => {
  const { store, ops } = fixture()
  const a = await report(store, 1, { ticket: true }),
    b = await report(store, 2)
  const base = {
    kind: 'meeting',
    meetingId: 'm1',
    requestId: 'r1',
    startedAt: '2026-11-28T08:00:00Z',
    participants: [{ team: 'local_ops' }],
  }
  const v = await ops.apply(manager, {
    ...base,
    transcript: 'Please contact building management. Do not schedule cleaning. Lisa lives in Berlin.',
  })
  expect(v.tasks.map((t) => t.taskKind)).toEqual(['contact_building_management'])
  await expect(
    ops.apply(manager, {
      ...base,
      meetingId: 'm2',
      requestId: 'r2',
      actions: [{ taskKind: 'follow_up', team: 'local_ops', caseId: b.id, ticketId: a.ticketId }],
    })
  ).rejects.toMatchObject({ status: 409 })
  expect((await ops.apply(manager, { ...base, meetingId: 'm3', requestId: 'r3' })).meetings).toHaveLength(2)
})

test('groups three compatible reports from different units, keeps guest cases open and avoids duplicate dispatch', async () => {
  const { store, ops } = fixture()
  const a = await report(store, 1, { scope: 'building', ticket: true }),
    b = await report(store, 2, { scope: 'building', ticket: true })
  expect((await ops.syncIncidents()).incidents).toEqual([])
  const c = await report(store, 3, { scope: 'building', ticket: true })
  const v = await ops.syncIncidents()
  expect(v.incidents).toHaveLength(1)
  expect(v.incidents[0]).toMatchObject({
    confidence: 'corroborated',
    kind: 'hot_water',
    caseIds: [a.id, b.id, c.id],
    ticketIds: [a.ticketId, b.ticketId, c.ticketId],
  })
  const tickets = Object.values(store.engine.world().tickets)
  expect(tickets.filter((t) => t.mergedInto)).toHaveLength(2)
  expect(Object.values(store.engine.world().cases).every((cs) => cs.status !== 'resolved')).toBe(true)
  expect(Object.values(store.engine.world().effects)).toHaveLength(0)
  const seq = store.engine.world().seq,
    rev = store.workloadJournal.revision()
  expect((await ops.syncIncidents()).incidents).toHaveLength(1)
  expect(store.engine.world().seq).toBe(seq)
  expect(store.workloadJournal.revision()).toBe(rev)
})

test('rejects repeated unit, separate property, fixture-only, restored, private-boiler and stale reports', async () => {
  const { store, ops } = fixture()
  await report(store, 1)
  await report(store, 2, { unit: 'unit-1' })
  await report(store, 3, { building: asId('elsewhere') })
  await report(store, 4, { text: 'There is no hot water only in the shower.' })
  await report(store, 5, { text: 'Hot water is back.' })
  await report(store, 6, { scope: 'unit' })
  expect((await ops.syncIncidents()).incidents).toEqual([])
  await report(store, 7, { ticket: true, access: true })
  await report(store, 8, { ticket: true, access: true })
  const v = await ops.syncIncidents()
  expect(v.incidents[0]?.confidence).toBe('probable')
  expect(v.incidents[0]?.caseIds).not.toContain('case-5')
  expect(Object.values(store.engine.world().tickets).every((t) => !t.mergedInto)).toBe(true)
})

test('reads shared incidents, real staff decisions and handovers with no workload import', async () => {
  const { store, ops } = fixture()
  const a = await report(store, 1, { ticket: true }),
    b = await report(store, 2, { ticket: true })
  const q = asId<import('../../core/contracts/ids').QuestionId>('office-q')
  await store.engine.submit([
    {
      actor: staff,
      payload: {
        type: 'ticket.merged',
        survivorTicketId: a.ticketId,
        mergedTicketIds: [b.ticketId],
        scope: { level: 'building', buildingId: building },
        reason: 'Shared system',
      },
    },
    { actor: staff, payload: { type: 'case.taken_over', caseId: a.id, staffId: manager } },
    { actor: staff, payload: questionAsked(q, [a.id], { kind: 'other', subject: { kind: 'free' } }) },
  ])
  const v = ops.view()
  expect(store.workloadJournal.revision()).toBe(0)
  expect(v.incidents[0]).toMatchObject({ source: 'shared_engine', team: 'maintenance', caseIds: [a.id, b.id] })
  expect(v.audit.some((a) => a.action === 'case.taken_over' && a.by === manager)).toBe(true)
  await ops.apply(manager, { kind: 'decide', expectedRevision: 0, requestId: 'q', itemId: q, decision: 'reject' })
  expect(store.engine.world().questions[q].status).toBe('answered')
})

test('suggests the historically responsible team from a verified comparable result and requires acceptance', async () => {
  const { store, ops } = fixture()
  const previous = await report(store, 1, { ticket: true })
  await ops.apply(manager, { kind: 'assign', expectedRevision: 0, itemId: previous.ticketId, team: 'local_ops', requestId: 'actual' })
  await store.engine.submit([
    { actor: staff, payload: { type: 'ticket.closed', ticketId: previous.ticketId, reason: 'staff_closed' } },
  ])
  const current = await report(store, 2, { ticket: true }),
    other = await report(store, 3, { ticket: true, building: asId('different') })
  const v = ops.view()
  expect(v.ownerSuggestions).toEqual([
    {
      itemId: current.ticketId,
      team: 'local_ops',
      sampleCount: 1,
      exampleTicketId: previous.ticketId,
      source: 'reviewed_history',
    },
  ])
  expect(v.assignments.some((a) => a.itemId === current.ticketId || a.itemId === other.ticketId)).toBe(false)
  expect(
    (await ops.apply(reviewer, { kind: 'assign', expectedRevision: 0, itemId: current.ticketId, team: 'local_ops', requestId: 'accept' }))
      .ownerSuggestions
  ).toEqual([])
})

test('reads a shared issue and related guest cases independent of the pilot grouping rule', async () => {
  const { store, ops } = fixture()
  const a = await report(store, 1),
    b = await report(store, 2)
  await store.engine.submit([
    {
      actor: { kind: 'agent', component: 'proactive' },
      payload: {
        type: 'issue.detected',
        issueKey: 'existing-building-issue',
        kind: 'device_offline',
        category: 'wifi',
        buildingId: building,
        reservationIds: [asId('stay-1'), asId('stay-2')],
        priority: 'high',
        summary: 'Do not expose this free text',
        evidence: [],
      },
    },
  ])
  const v = ops.view()
  expect(v.incidents[0]).toMatchObject({
    kind: 'wifi',
    source: 'shared_engine',
    buildingId: building,
    caseIds: [a.id, b.id],
  })
  expect(JSON.stringify(v)).not.toContain('Do not expose')
})

test('reports from different shifts do not form a fallback incident outside the 12-hour window', async () => {
  let now = Date.parse('2026-11-28T00:00:00Z')
  const store = openPilotStore(':memory:', { clock: { now: () => new Date(now) } })
  cleanups.push(() => store.close())
  const ops = createWorkloadOperations(store, options)
  await report(store, 1)
  now += 13 * 3600_000
  await report(store, 2)
  await report(store, 3)
  expect((await ops.syncIncidents()).incidents).toHaveLength(0)
})

test('groups distinct approved central pilot plans but leaves unrelated work rules intact', async () => {
  const { store, ops } = fixture()
  for (const n of [1, 2, 3]) await report(store, n, { scope: 'building', ticket: true, pilotPlan: true })
  for (const n of [4, 5]) await report(store, n, { scope: 'building', ticket: true, rule: 'unit_pressure' })
  await ops.syncIncidents()
  const tickets = Object.values(store.engine.world().tickets)
  expect(tickets.filter((t) => t.mergedInto)).toHaveLength(2)
  expect(
    tickets
      .filter((t) => t.derivedFrom.workRuleId === 'unit_pressure')
      .every((t) => t.status === 'open' && !t.mergedInto)
  ).toBe(true)
})

test('a balanced history produces no preference between teams', async () => {
  const { store, ops } = fixture()
  for (const [n, team] of [
    [1, 'cleaning'],
    [2, 'local_ops'],
  ] as const) {
    const { ticketId } = await report(store, n, { ticket: true })
    await ops.apply(manager, { kind: 'assign', expectedRevision: 0, requestId: 'vote-' + n, itemId: ticketId, team })
    await store.engine.submit([
      { actor: staff, payload: { type: 'ticket.closed', ticketId, reason: 'guest_confirmed' } },
    ])
  }
  await report(store, 3, { ticket: true })
  expect(ops.view().ownerSuggestions).toEqual([])
})

test('orders overlapping incident and ticket owners by the last applied change, including repeated writes to either target', async () => {
  const { store, ops } = fixture()
  const a = await report(store, 1, { ticket: true, access: true })
  const b = await report(store, 2, { ticket: true, access: true })
  await report(store, 3, { ticket: true, access: true })
  const [incident] = (await ops.syncIncidents()).incidents
  const assign = (itemId: string, team: string, requestId: string) => ops.apply(manager, { kind: 'assign', expectedRevision: ops.view().itemRevisions[itemId] ?? 0, itemId, team, requestId })
  await assign(incident.id, 'central_ops', 'first')
  await expect(ops.apply(reviewer,{kind:'assign',itemId:a.ticketId,requestId:'stale-ticket',team:'cleaning',expectedRevision:0})).rejects.toMatchObject({status:409})
  const groupRevision = ops.view().itemRevisions[incident.id]
  await assign(a.ticketId, 'cleaning', 'second')
  await expect(ops.apply(reviewer,{kind:'decide',itemId:incident.id,requestId:'stale-group',decision:'defer',expectedRevision:groupRevision})).rejects.toMatchObject({status:409})
  const third = await assign(incident.id, 'finance', 'third')
  expect(third.assignments.map((a) => a.itemId)).toEqual([a.ticketId, incident.id])
  expect(third.ticketAssignments.map((a) => a.team)).toEqual(['finance', 'finance', 'finance'])
  const fourth = await assign(a.ticketId, 'guest_comms', 'fourth')
  expect(fourth.assignments.map((a) => a.itemId)).toEqual([incident.id, a.ticketId])
  expect(fourth.ticketAssignments.find((x) => x.itemId === a.ticketId)?.team).toBe('guest_comms')
  expect(fourth.ticketAssignments.find((x) => x.itemId === b.ticketId)?.team).toBe('finance')
  expect(fourth.audit[0]).toMatchObject({ itemId: a.ticketId, fromTeam: 'finance', team: 'guest_comms' })
})

test('respects confirmed workers, records the actual previous owner, and rejects external execution routing for an entire incident atomically', async () => {
  const { store } = fixture()
  const worker = asId<ContractorId>('external-on-call'), other = asId<ContractorId>('second-external')
  const members = [...options.members, ...[worker, other].map(id => ({id, team: 'maintenance' as const}))]
  const ops = createWorkloadOperations(store, {
    members,
    directory: {
      getUnit: () => undefined,
      getJob: () => undefined,
      getContractor: (id) => [worker, other].includes(id) ? {
        id, name: 'On-call provider', team: 'maintenance', skills: [], serviceBuildingIds: 'all', external: true,
        contact: {channel: 'whatsapp', addressE164: '', verified: false}, workingHours: {},
      } : undefined,
    },
  })
  const a = await report(store, 1, { ticket: true, access: true })
  const b = await report(store, 2, { ticket: true, access: true })
  await report(store, 3, { ticket: true, access: true })
  const [incident] = (await ops.syncIncidents()).incidents
  const assign = (itemId: string, team: string, requestId: string, memberId?: string) =>
    ops.apply(manager, { kind: 'assign', expectedRevision: ops.view().itemRevisions[itemId] ?? 0, itemId, team, memberId, requestId })
  await expect(assign(a.ticketId, 'maintenance', 'unapproved-external', worker)).rejects.toMatchObject({status:409})
  await assign(a.ticketId, 'local_ops', 'organizational')
  await store.engine.submit([{actor: {kind: 'contractor', contractorId: worker}, payload: {type: 'ticket.accepted', ticketId: a.ticketId, contractorId: worker}}])
  expect(ops.view().ticketAssignments.find(x => x.itemId === a.ticketId)).toMatchObject({ team: 'maintenance', memberId: worker })
  const rev = store.workloadJournal.revision()
  await expect(assign(a.ticketId, 'maintenance', 'clear-worker')).rejects.toMatchObject({status:409})
  await expect(assign(a.ticketId, 'local_ops', 'transfer-worker', 'member_1')).rejects.toMatchObject({status:409})
  await expect(assign(a.ticketId, 'maintenance', 'replace-worker', other)).rejects.toMatchObject({status:409})
  await expect(assign(incident.id, 'maintenance', 'group-unapproved', worker)).rejects.toMatchObject({status:409})
  await expect(assign(incident.id, 'local_ops', 'group-wrong-team')).rejects.toMatchObject({status:409})
  expect(store.workloadJournal.revision()).toBe(rev)
  const captured = await assign(a.ticketId, 'maintenance', 'capture', worker)
  expect(captured.audit[0]).toMatchObject({action:'assign', by:manager, itemId:a.ticketId, fromTeam:'maintenance', fromMemberId:worker, memberId:worker})
  const tasks = await ops.apply(manager, {kind:'task',requestId:'follow-up',ticketId:b.ticketId,taskKind:'follow_up',team:'local_ops',memberId:'member_1'})
  const routed = await assign(tasks.tasks[0].id, 'central_ops', 'organizational-task', 'member_2')
  expect(routed.tasks[0]).toMatchObject({team:'central_ops',memberId:'member_2'})
  expect(store.engine.world().tickets[a.ticketId].contractorId).toBe(worker)
  expect(Object.values(store.engine.world().effects)).toHaveLength(0)
})

test('captures the existing central worker on the first incident assignment when constituent jobs were merged', async () => {
  const {store} = fixture()
  const worker = asId<ContractorId>('field-worker')
  const ops = createWorkloadOperations(store, {members: [{id:worker, team:'maintenance',external:true}]})
  const a = await report(store,1,{ticket:true}), b = await report(store,2,{ticket:true})
  await store.engine.submit([
    {actor:staff,payload:{type:'ticket.merged',survivorTicketId:a.ticketId,mergedTicketIds:[b.ticketId],scope:{level:'building',buildingId:building},reason:'Confirmed building system'}},
    {actor:staff,payload:{type:'ticket.dispatched',ticketId:a.ticketId,contractorId:worker,channelMessageId:'dispatch'}},
  ])
  const [incident] = ops.view().incidents
  expect(incident.memberId).toBe(worker)
  const v = await ops.apply(reviewer,{kind:'assign',expectedRevision: 0, requestId:'confirmed-central',itemId:incident.id,team:'maintenance',memberId:worker})
  expect(v.audit[0]).toMatchObject({itemId:incident.id,by:reviewer,fromTeam:'maintenance',fromMemberId:worker,memberId:worker})
})

test('attributes imported minutes and action creation to a machine and keeps staff decisions under the staff credential', async () => {
  const { store, ops } = fixture()
  const {id,ticketId} = await report(store,1,{ticket:true})
  const question = asId<import('../../core/contracts/ids').QuestionId>('office-q')
  await store.engine.submit([{actor:staff,payload:questionAsked(question,[id],{kind:'other',subject:{kind:'free'}})}])
  const body = {kind:'meeting',meetingId:'minutes',requestId:'imported',startedAt:store.clock.now().toISOString(),participants:[{team:'maintenance'}],
    actions:[{taskKind:'follow_up',team:'local_ops',ticketId}],minutes:['capacity_reviewed']}
  const imported = await ops.importMeeting(body)
  expect(imported.audit.filter(a => a.action === 'meeting' || a.action === 'task').map(a => a.by))
    .toEqual(['integration:meeting-notes','integration:meeting-notes'])
  const revision = store.workloadJournal.revision()
  const changes = [{kind:'decide',expectedRevision: 0, itemId:question,decision:'approve'}]
  await expect(ops.importMeeting({...body,meetingId:'changed',requestId:'changes',changes})).rejects.toMatchObject({status:400})
  await expect(ops.importMeeting({...changes[0],requestId:'direct'})).rejects.toMatchObject({status:400})
  expect(store.workloadJournal.revision()).toBe(revision)
  expect(store.engine.world().questions[question].status).toBe('open')
  await ops.apply(manager,{...body,requestId:'staff',meetingId:'staff-reviewed',changes})
  const answer = store.engine.eventsOfCase(id).findLast(e => e.payload.type === 'question.answered')
  expect(answer?.actor).toEqual(staff)
})

test('a summary is historical and only explicit bounded staff reservations consume calendar capacity', async () => {
  const {store,ops} = fixture()
  const now = store.clock.now().valueOf()
  const relative = (minutes:number) => new Date(now + minutes * 60_000).toISOString()
  const input = {kind:'meeting',requestId:'summary',meetingId:'summary',startedAt:relative(-30),endedAt:relative(-1),
    participants:[{team:'maintenance'},{team:'maintenance'},{team:'local_ops',memberId:'member_1'},{team:'local_ops',memberId:'member_1'}]}
  const summary = (await ops.importMeeting(input)).meetings[0]
  expect(summary).toMatchObject({reserveCapacity:false,revision:1,importedBy:'integration:meeting-notes'})
  expect(summary.participants).toHaveLength(2)
  await expect(ops.importMeeting({...input,requestId:'future',meetingId:'future',endedAt:relative(43200)})).rejects.toMatchObject({status:400})
  await expect(ops.importMeeting({...input,reserveCapacity:true})).rejects.toMatchObject({status:400})
  await expect(ops.apply(manager,{...input,meetingId:'long',reserveCapacity:true,endedAt:relative(500)})).rejects.toMatchObject({status:400})
  await expect(ops.apply(manager,{...input,meetingId:'distant',reserveCapacity:true,startedAt:relative(45000),endedAt:relative(45030)})).rejects.toMatchObject({status:400})
  const staff = await ops.apply(manager,{...input,meetingId:summary.id,expectedRevision:1,reserveCapacity:true,requestId:'review'})
  expect(staff.meetings[0]).toMatchObject({reserveCapacity:true,revision:2,importedBy:manager})
  await expect(ops.importMeeting({...input,meetingId:summary.id,expectedRevision:2,requestId:'machine-edit'})).rejects.toMatchObject({status:409})
})

test('versioned corrections retain completed and unchanged tasks, supersede withdrawn work, and replay once', async () => {
  const {store,ops} = fixture()
  const actions = [
    {taskKind:'review_capacity',team:'local_ops'}, {taskKind:'follow_up',team:'local_ops'},
    {taskKind:'coordinate_access',team:'local_ops'}, {taskKind:'prepare_arrival',team:'local_ops'},
  ]
  const input = {kind:'meeting',requestId:'minutes',meetingId:'provider-1',startedAt:store.clock.now().toISOString(),
    participants:[{team:'local_ops'}],actions}
  const original = (await ops.importMeeting(input)).meetings[0]
  const [finished,removed,retained,completedAndRemoved] = original.taskIds
  await ops.apply(manager,{kind:'complete',requestId:'done',itemId:finished})
  await ops.apply(manager,{kind:'complete',requestId:'done-other',itemId:completedAndRemoved})
  await ops.apply(manager,{kind:'assign',requestId:'route',itemId:retained,team:'central_ops',expectedRevision:0})
  await expect(ops.importMeeting({...input,requestId:'rewrite-routed-action',expectedRevision:1,expectedItemRevisions:ops.view().itemRevisions,
    actions:[actions[0],actions[1],{sourceTaskId:retained,taskKind:'arrange_repair',team:'maintenance'},actions[3]]})).rejects.toMatchObject({status:409})
  const correction = {...input,requestId:'correction',expectedRevision:1,expectedItemRevisions:{[completedAndRemoved]:ops.view().itemRevisions[completedAndRemoved]},actions:[actions[2],actions[0],{taskKind:'arrange_repair',team:'maintenance'}]}
  const result = await ops.importMeeting(correction)
  const updated = result.meetings[0]
  expect(updated).toMatchObject({id:original.id,revision:2})
  expect(updated.taskIds.slice(0,2)).toEqual([retained,finished])
  expect(updated.taskIds[2]).not.toBe(removed)
  expect(result.tasks.find(t=>t.id===retained)).toMatchObject({status:'open',team:'central_ops'})
  expect(result.tasks.find(t=>t.id===removed)?.status).toBe('superseded')
  expect(result.tasks.find(t=>t.id===finished)?.status).toBe('completed')
  expect(result.tasks.find(t=>t.id===completedAndRemoved)?.status).toBe('completed')
  expect(result.audit.find(e=>e.action==='supersede')).toMatchObject({itemId:removed,by:'integration:meeting-notes',meetingId:original.id})
  const count = store.workloadJournal.revision()
  await ops.importMeeting(correction)
  await ops.importMeeting({...correction,requestId:'retry'})
  await expect(ops.importMeeting({...input,requestId:'stale',expectedRevision:1,actions:[]})).rejects.toMatchObject({status:409})
  await expect(ops.importMeeting({...input,requestId:'blind',actions:[]})).rejects.toMatchObject({status:409})
  await expect(ops.importMeeting({...input,requestId:'edited-task',expectedRevision:2,actions:[]})).rejects.toMatchObject({status:409})
  expect(store.workloadJournal.revision()).toBe(count)
  const staff = await ops.apply(reviewer,{...input,meetingId:original.id,requestId:'staff-review',expectedRevision:2,expectedItemRevisions:ops.view().itemRevisions,actions:[]})
  expect(staff.meetings[0]).toMatchObject({revision:3,taskIds:[],importedBy:reviewer})
  expect(staff.tasks.filter(t=>t.status==='open')).toEqual([])
})

test('competing board actions compare the observed item revision in the write transaction', async () => {
  const {store,ops} = fixture()
  const {ticketId} = await report(store,1,{ticket:true})
  const owner = {kind:'assign',requestId:'manager-sees-0',itemId:ticketId,team:'local_ops',expectedRevision:0}
  const decision = {kind:'decide',requestId:'reviewer-sees-0',itemId:ticketId,decision:'approve',expectedRevision:0}
  const attempts = await Promise.allSettled([ops.apply(manager,owner),ops.apply(reviewer,decision)])
  expect(attempts.filter(a=>a.status==='fulfilled')).toHaveLength(1)
  expect(attempts.find(a=>a.status==='rejected')).toMatchObject({reason:{status:409}})
  const revision = ops.view().itemRevisions[ticketId]
  expect(revision).toBeGreaterThan(0)
  const second = {...decision,requestId:'reviewer-refreshed',expectedRevision:revision}
  await ops.apply(reviewer,second)
  const count = store.workloadJournal.revision()
  await ops.apply(reviewer,second)
  expect(store.workloadJournal.revision()).toBe(count)
  await expect(ops.apply(manager,{...owner,requestId:'missing',expectedRevision:undefined})).rejects.toMatchObject({status:400})
})

test('a pre-versioned meeting cannot reserve capacity and keeps its original linked task on correction', async () => {
  const {store,ops} = fixture()
  const {id:caseId,ticketId} = await report(store,1,{ticket:true})
  const at = store.clock.now().toISOString(), meetingId = 'meeting_existing', taskId = 'task_existing'
  await store.transact(() => {
    store.workloadJournal.commit('old','receipt',at,'integration-meeting-import',[
      {kind:'meeting',meeting:{id:meetingId,createdAt:at,startedAt:at,endedAt:new Date(Date.parse(at)+2592000000).toISOString(),
        participants:[{team:'maintenance'},{team:'maintenance'}],team:'maintenance',minutes:[],taskIds:[taskId]}},
      {kind:'task',task:{id:taskId,createdAt:at,status:'open',taskKind:'arrange_repair',team:'maintenance',caseId,ticketId,meetingId}},
    ])
    return []
  })
  expect(ops.view().meetings[0]).toMatchObject({revision:1,reserveCapacity:false,participants:[{team:'maintenance'}]})
  const directory = {...createDirectory(loadPilotReference().reference),listContractors:()=>[],listParties:()=>[]}
  const service = createWorkloadService(store,directory,25,{maintenance:1})
  const eta = service.view().jobs.find(job=>job.ticketId===ticketId)?.eta
  expect(eta).toBeTruthy()
  expect(Date.parse(eta!) - Date.parse(at)).toBeLessThan(4 * 3_600_000)
  const updated = await ops.importMeeting({kind:'meeting',requestId:'correct-legacy',meetingId,expectedRevision:1,
    startedAt:at,participants:[{team:'maintenance'}],actions:[{taskKind:'arrange_repair',team:'maintenance',ticketId}]})
  expect(updated.meetings[0]).toMatchObject({revision:2,taskIds:[taskId]})
  expect(updated.tasks).toHaveLength(1)
})

test('meeting corrections retain real task identity, completion and human ownership after a due-date edit', async () => {
  const {store,ops} = fixture()
  const start = store.clock.now().toISOString(), dueAt = new Date(Date.parse(start)+86_400_000).toISOString()
  const action = {taskKind:'follow_up',team:'local_ops'}
  const input = {kind:'meeting',meetingId:'stable-items',requestId:'initial',startedAt:start,participants:[{team:'local_ops'}],actions:[action]}
  const first = await ops.apply(manager,input)
  const itemId = first.tasks[0].id
  const corrected = {...input,expectedRevision:1,requestId:'rescheduled',actions:[{...action,sourceTaskId:itemId,dueAt}]}
  await ops.apply(reviewer,{kind:'assign',itemId,expectedRevision:0,team:'central_ops',memberId:'member_2',requestId:'take'})
  await expect(ops.apply(manager,corrected)).rejects.toMatchObject({status:409})
  await expect(ops.apply(manager,{...corrected,requestId:'drop',actions:[],expectedItemRevisions:{[itemId]:0}})).rejects.toMatchObject({status:409})
  const second = await ops.apply(manager,{...corrected,expectedItemRevisions:ops.view().itemRevisions})
  expect(second.tasks).toMatchObject([{id:itemId,dueAt,status:'open',memberId:'member_2',team:'central_ops'}])
  const done = await ops.apply(reviewer,{kind:'complete',itemId,requestId:'finish'})
  const later = {...input,requestId:'post-completion',expectedRevision:2}
  await expect(ops.apply(manager,later)).rejects.toMatchObject({status:409})
  const third = await ops.apply(manager,{...later,expectedItemRevisions:done.itemRevisions})
  expect(third.tasks).toMatchObject([{id:itemId,status:'completed',memberId:'member_2',team:'central_ops'}])
  expect(third.meetings[0].taskIds).toEqual([itemId])
  const ambiguous = {...input,requestId:'ambiguous',expectedRevision:3,actions:[{taskKind:'arrange_repair',team:'maintenance'}]}
  await expect(ops.apply(manager,ambiguous)).rejects.toMatchObject({status:409})
})

test('reinstating a previously omitted completed meeting action keeps its historical identity',async()=>{
  const {store,ops}=fixture()
  const a={taskKind:'follow_up',team:'local_ops'}
  const input={kind:'meeting',meetingId:'round-trip',requestId:'one',startedAt:store.clock.now().toISOString(),participants:[{team:'local_ops'}],actions:[a]}
  const first=await ops.importMeeting(input), id=first.tasks[0].id
  await ops.apply(manager,{kind:'complete',itemId:id,requestId:'finished'})
  await ops.importMeeting({...input,actions:[],requestId:'omit',expectedRevision:1})
  const restored=await ops.importMeeting({...input,requestId:'restore',expectedRevision:2})
  expect(restored.meetings[0].taskIds).toEqual([id])
  expect(restored.tasks).toMatchObject([{id,status:'completed'}])
  const dueAt=new Date(store.clock.now().getTime()+86_400_000).toISOString()
  const reordered=await ops.importMeeting({...input,requestId:'addition-first',expectedRevision:3,actions:[{...a,dueAt},a]})
  expect(reordered.meetings[0].taskIds[1]).toBe(id)
  expect(reordered.tasks.find(t=>t.id===id)).toMatchObject({status:'completed'})
  expect(reordered.tasks.filter(t=>t.status==='open')).toMatchObject([{dueAt}])
})
